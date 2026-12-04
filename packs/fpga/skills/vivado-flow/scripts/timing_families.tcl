# An endpoint belongs to the nearest retained HDL cell. For flattened logic and
# direct top-level registers use the source location of the primitive instead.
# current_design NAME is often "design_1", even for a different RTL top.
proc setup_source_module {file line cacheName} {
    upvar 1 $cacheName cache
    if {![regexp {^[1-9][0-9]*$} $line]} { return "" }
    if {![dict exists $cache $file]} {
        dict set cache $file {}
        if {![file isfile $file]} { return "" }
        set fh [open $file r]
        set text [read $fh]
        close $fh
        set ranges {}
        set start 0
        set cursor 0
        set number 1
        # Match comments, strings and escaped identifiers before keywords. Without
        # the elaborated token stream a macro or conditional can change ownership.
        # Keep the same conservative subset as setupSourceOwners in the sealer.
        set tokens {/\*(?:[^*]|\*+[^*/])*\*+/|//[^\n]*|"(?:\\.|[^"\\])*"|\\\S+|`\w*|\mmodule\M(?:\s+(?:(?:automatic|static)\s+)?[A-Za-z_][A-Za-z_0-9$]*)?|\mendmodule\M}
        foreach pair [regexp -all -inline -indices $tokens $text] {
            lassign $pair first last
            incr number [regexp -all {\n} [string range $text $cursor [expr {$first-1}]]]
            set cursor $first
            set token [string range $text $first $last]
            if {[string index $token 0] eq "`"} {
                if {$token ni {`timescale `default_nettype `resetall `celldefine `endcelldefine}} { return "" }
            } elseif {[regexp {^module\s+(?:(?:automatic|static)\s+)?([A-Za-z_][A-Za-z_0-9$]*)} $token -> name]} {
                if {$start || $name in {automatic static}} { return "" }
                set start $number
                set owner $name
            } elseif {$token eq "module"} {
                return ""
            } elseif {$token eq "endmodule"} {
                if {!$start} { return "" }
                lappend ranges [list $start $number $owner]
                set start 0
            }
        }
        if {!$start} { dict set cache $file $ranges }
    }
    set found {}
    foreach range [dict get $cache $file] {
        lassign $range first last owner
        if {$line >= $first && $line <= $last} { lappend found $owner }
    }
    if {[llength $found] == 1} { return [lindex $found 0] }
    return ""
}

proc setup_owner {end top} {
    upvar 1 owners owners sourceRanges sourceRanges
    set cellName [file dirname $end]
    set parent [file dirname $cellName]
    if {![dict exists $owners $parent]} {
        set module ""
        if {$parent ni {. /}} {
            set cell [get_cells -quiet [list $parent]]
            if {[llength $cell] == 1 && ![get_property IS_PRIMITIVE $cell]} {
                set module [get_property -quiet ORIG_REF_NAME $cell]
            }
        }
        dict set owners $parent $module
    }
    set module [dict get $owners $parent]
    if {$module ne ""} { return [list $module original - 0] }
    if {$cellName eq "." && $top ne "" && [llength [get_ports -quiet [list $end]]] == 1} {
        return [list $top port - 0]
    }
    set cell [get_cells -quiet [list $cellName]]
    if {[llength $cell] == 1} {
        set file [get_property -quiet FILE_NAME $cell]
        set line [get_property -quiet LINE_NUMBER $cell]
        set module [setup_source_module $file $line sourceRanges]
        if {$module ne ""} { return [list $module source [file normalize $file] $line] }
    }
    return [list "unknown($parent)" unresolved - 0]
}

proc export_setup_families {file failing {top ""}} {
    if {![string is integer -strict $failing] || $failing < 0} {error "invalid setup endpoint count: $failing"}
    set detail [string map {_families.tsv _endpoints.tsv} $file]
    if {$detail eq $file} { set detail "$file.endpoints.tsv" }
    set groups {}
    set owners {}
    set sourceRanges {}
    set seen {}
    set out [open $detail w]
    fconfigure $out -encoding utf-8 -translation lf
    set failed [catch {
        puts $out "group\tsource\tdestination\tslack_ns\tmodule\torigin\tfile\tline"
        set paths {}
        if {$failing} {
            set paths [get_timing_paths -quiet -setup -slack_lesser_than 0 -nworst 1 -max_paths $failing]
        }
        foreach p $paths {
            set end [get_property ENDPOINT_PIN $p]
            set source [get_property STARTPOINT_PIN $p]
            set slack [get_property SLACK $p]
            set group [get_property GROUP $p]
            set key [list $group $end]
            if {[dict exists $seen $key]} { error "duplicate setup endpoint: $key" }
            dict set seen $key 1
            set info [setup_owner $end $top]
            lassign $info owner origin
            puts $out [join [list $group $source $end $slack {*}$info] "\t"]
            set count 0
            if {[dict exists $groups $owner]} {
                lassign [dict get $groups $owner] count worst selected basis
                if {$basis ne $origin} { set origin mixed }
            }
            if {!$count || $slack < $worst} {set worst $slack; set selected $p}
            dict set groups $owner [list [incr count] $worst $selected $origin]
        }
    } message opts]
    close $out
    if {$failed} {return -options $opts $message}
    set out [open $file w]
    fconfigure $out -encoding utf-8 -translation lf
    set failed [catch {
        puts $out "module\tendpoints\tworst_setup_ns\tlogic_percent\troute_percent\tsource\tdestination\torigin"
        dict for {name row} $groups {
            lassign $row count slack p origin
            set source [get_property STARTPOINT_PIN $p]
            set dest [get_property ENDPOINT_PIN $p]
            set delay [get_property DATAPATH_DELAY $p]
            set cellDelay [get_property DATAPATH_LOGIC_DELAY $p]
            set netDelay [get_property DATAPATH_NET_DELAY $p]
            set logic NA
            set routing NA
            # Vivado rounds each property independently to ps. Validate the total
            # first, then divide by the component sum so the shares still add up.
            if {[string is double -strict $delay] && [string is double -strict $cellDelay] &&
                [string is double -strict $netDelay] && $delay > 0 && $delay < Inf &&
                $cellDelay >= 0 && $netDelay >= 0 && $cellDelay + $netDelay > 0 &&
                abs($cellDelay + $netDelay - $delay) <= 0.001000001} {
                set total [expr {$cellDelay + $netDelay}]
                set logic [format %.3f [expr {100.0 * $cellDelay / $total}]]
                set routing [format %.3f [expr {100.0 * $netDelay / $total}]]
            }
            puts $out [join [list $name $count $slack $logic $routing $source $dest $origin] "\t"]
        }
    } message opts]
    close $out
    if {$failed} {return -options $opts $message}
    # A short query is still useful diagnostic evidence. The consumer compares
    # its actual count to the native summary and refuses incomplete coverage.
}

