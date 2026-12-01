# Group each failing setup endpoint by the nearest retained HDL hierarchy.
# Return the group counts even when several leaf instances share a module type.
proc export_setup_families {file failing} {
    if {![string is integer -strict $failing] || $failing < 0} {error "invalid setup endpoint count: $failing"}
    set groups [dict create]
    set owners [dict create]
    set seen [dict create]
    if {$failing > 0} {
        foreach p [get_timing_paths -quiet -setup -slack_lesser_than 0 -nworst 1 -max_paths $failing] {
            set end [get_property ENDPOINT_PIN $p]
            set slack [get_property SLACK $p]
            set endpoint_key [list [get_property GROUP $p] $end]
            if {[dict exists $seen $endpoint_key]} continue
            dict set seen $endpoint_key 1
            set parent [file dirname [file dirname $end]]
            if {![dict exists $owners $parent]} {
                set name [get_property NAME [current_design]]
                set scope $parent
                while {$scope ne "." && $scope ne "/"} {
                    set cell [get_cells -quiet [list $scope]]
                    if {[llength $cell] && ![get_property IS_PRIMITIVE $cell]} {
                        set name [get_property -quiet ORIG_REF_NAME $cell]
                        if {$name eq ""} {set name [get_property REF_NAME $cell]}
                        break
                    }
                    set scope [file dirname $scope]
                }
                dict set owners $parent $name
            }
            set owner [dict get $owners $parent]
            set count 0
            if {[dict exists $groups $owner]} {lassign [dict get $groups $owner] count worst selected}
            if {!$count || $slack < $worst} {set worst $slack; set selected $p}
            dict set groups $owner [list [incr count] $worst $selected]
        }
    }
    set out [open $file w]
    set failed [catch {
        puts $out "module\tendpoints\tworst_setup_ns\tlogic_percent\troute_percent\tsource\tdestination"
        dict for {name row} $groups {
            lassign $row count slack p
            set source [get_property STARTPOINT_PIN $p]
            set dest [get_property ENDPOINT_PIN $p]
            set delay [get_property DATAPATH_DELAY $p]
            set logic NA
            set routing NA
            if {$delay > 0} {
                set logic [format %.3f [expr {100.0 * [get_property DATAPATH_LOGIC_DELAY $p] / $delay}]]
                set routing [format %.3f [expr {100.0 * [get_property DATAPATH_NET_DELAY $p] / $delay}]]
            }
            puts $out [join [list $name $count $slack $logic $routing $source $dest] "\t"]
        }
    } detail opts]
    close $out
    if {$failed} {return -options $opts $detail}
    if {[dict size $seen] < $failing} {error "setup inventory incomplete: [dict size $seen]/$failing endpoints"}
}

