module retire_probe #(parameter WITH_LAST = 0);
    bit clk, rst = 1;
    always #5 clk = !clk;
    bit [1:0] valid;
    bit [23:0] tag0;
    wire [47:0] lane0 = {24'd7,tag0};
    wire [47:0] lane1 = {24'd9,24'd3};
    wire [1:0] ready;
    wire out_valid;
    integer even_count, odd_count;
    string stamp;
    if (WITH_LAST) begin
        rx_clip_mux #(.P_WIDTH(49)) dut (.i_clk(clk),.i_rst(rst),.i_valid(valid),
            .i_word_zero({lane0,1'b1}),.i_word_one({lane1,1'b1}),.o_ready(ready),
            .o_valid(out_valid),.i_ready(1'b1),.o_word());
    end else begin
        rx_clip_mux #(.P_WIDTH(48)) dut (.i_clk(clk),.i_rst(rst),.i_valid(valid),
            .i_word_zero(lane0),.i_word_one(lane1),.o_ready(ready),
            .o_valid(out_valid),.i_ready(1'b1),.o_word());
    end

    task check_lane(input bit parity, output integer accepted);
        @(negedge clk);
        rst = 1;
        valid = 0;
        @(negedge clk);
        rst = 0;
        tag0 = parity;
        valid = 2'b01;
        @(posedge clk);
        if (!(ready[0] && out_valid)) $fatal(1,"lane 0 not accepted");
        @(negedge clk);
        valid = 2'b10;
        accepted = 0;
        repeat (4) begin
            @(posedge clk);
            if (out_valid && ready[1]) accepted++;
        end
    endtask

    initial begin
        if (!$value$plusargs("stamp=%s",stamp)) $fatal(1,"missing stamp");
        $display("HARNESS_INPUTS %s",stamp);
        $display("HARNESS_PROFILE {}");
        check_lane(0,even_count);
        check_lane(1,odd_count);
        $display("HARNESS_DIAGNOSTIC {\"even_accepts\":%0d}",even_count);
        $display("LANE1 even=%0d odd=%0d",even_count,odd_count);
        if (even_count != 4 || odd_count != 4) $fatal(1,"tag parity controls retirement: even=%0d odd=%0d",even_count,odd_count);
        $display("HARNESS_PROBE_PASS tag_parity");
        $display("HARNESS_SMOKE_PASS");
        $finish;
    end
endmodule
