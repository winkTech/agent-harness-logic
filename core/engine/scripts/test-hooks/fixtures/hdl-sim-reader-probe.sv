// Run against two frozen phy_rebuild_pair_reader instances. One switch selects
// the archived monitor expression or a ready/valid transfer monitor.
module reader_probe;
    bit clk, rst = 1, publish, occupancy;
    always #5 clk = !clk;
    bit [1:0] ready;
    wire [1:0] valid, publish_ready;
    wire [1:0] r_re_state = ~publish_ready;
    integer counter = 0;
    string stamp;

    for (genvar i = 0; i < 2; i++) begin : readers
        phy_rebuild_pair_reader dut (
            .i_clk(clk), .i_rst(rst), .i_publish_valid(publish), .o_publish_ready(publish_ready[i]),
            .i_publish_slot(5'd0), .i_publish_tag(24'd0), .i_publish_lease(8'd1), .i_publish_symbols(4'd1),
            .i_start_ready(1'b1), .i_stat_valid(1'b1), .i_stat_addr(8'd15), .i_stat_data(36'd0),
            .i_pair_valid(1'b1), .i_pair_data(144'd0), .i_pair_first(1'b1), .i_pair_last(1'b0),
            .i_pair_tag(24'd0), .o_decision_valid(valid[i]), .i_decision_ready(ready[i]), .i_release_ready(1'b1)
        );
    end

    always @(posedge clk) if (!rst)
        counter <= counter + (occupancy ? (r_re_state == 2'b11) : (&(valid & ready)));

    task sample(input bit [1:0] mask);
        integer prior;
        @(negedge clk);
        ready = mask;
        #1;
        prior = counter;
        @(posedge clk);
        #1;
        $display("HARNESS_SAMPLE {\"metric\":\"reader_overlap\",\"before\":%0d,\"after\":%0d,\"signals\":{\"v0\":%0d,\"r0\":%0d,\"v1\":%0d,\"r1\":%0d}}",
            prior,counter,valid[0],ready[0],valid[1],ready[1]);
    endtask
    initial begin
        if (!$value$plusargs("stamp=%s",stamp)) $fatal(1,"missing stamp");
        occupancy = $test$plusargs("occupancy");
        $display("HARNESS_INPUTS %s",stamp);
        $display("HARNESS_PROFILE {}");
        $display("HARNESS_DIAGNOSTIC {\"reader_overlap\":%0d}",counter);
        repeat (2) @(negedge clk);
        rst = 0;
        publish = 1;
        @(negedge clk);
        publish = 0;
        wait (&valid);
        sample(2'b01);
        sample(2'b10);
        sample(2'b11);
        $display("HARNESS_SMOKE_PASS");
        $finish;
    end
    initial begin
        #1000;
        $fatal(1,"reader probe timed out");
    end
endmodule
