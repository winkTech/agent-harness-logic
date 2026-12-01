'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { checkDesignPreflight, checkFieldSources } = require('../hdl-design-preflight.cjs');

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const kinds = ['probe', 'vector', 'oracle', 'instance', 'port', 'slices', 'service'];
function temp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hdl-design-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function profile(root, checks) {
  fs.writeFileSync(path.join(root, 'scope.json'), '{"clock_hz":320000000}');
  return { checks: [{ id: 'active clock', kind: 'scope', file: 'scope.json',
    assertions: [{ path: ['clock_hz'], equals: 320000000 }] }, ...checks],
    notApplicable: Object.fromEntries(kinds.filter(k => !checks.some(c => c.kind === k)).map(k => [k, 'Outside this isolated probe'])) };
}

test('P1 scope, missing applicable coverage and separation of phase artifacts', t => {
  const root = temp(t);
  const signed = profile(root, [{ kind: 'probe', id: 'frequency feasibility', file: 'device.json',
    assertions: [{ path: ['ports'], min: 2 }, { path: ['dsp'], max: 16 }] },
  { kind: 'vector', id: 'not generated until P2', actual: { file: 'missing.json' } }]);
  fs.writeFileSync(path.join(root, 'device.json'), '{"ports":2,"dsp":16}');
  assert.equal(checkDesignPreflight(root, signed, 'design').ok, true);
  assert.match(checkDesignPreflight(root, signed, 'vectors').failures.join(), /not generated/);
  fs.writeFileSync(path.join(root, 'device.json'), '{"ports":1,"dsp":16}');
  assert.match(checkDesignPreflight(root, signed, 'design').failures.join(), /ports: 1 violates min 2/);
  delete signed.notApplicable.service;
  assert.match(checkDesignPreflight(root, signed).failures.join(), /missing signed design coverage: service/);
  const bypass = { checks: signed.checks.slice(1), notApplicable: { scope: 'ignore' } };
  assert.equal(checkDesignPreflight(root, bypass, 'design').ok, false);
});

test('P1b resolves every critical consumer field to reviewed payload bits, context and acceptance event', t=>{
  const root = temp(t);
  const producer = {
    handle:{field:'deframer.bank',bits:[31,21],context:['frame','generation'],availableOn:'reserve_accepted'},
    payload:{field:'deframer.byte',bits:[7,0],context:['frame','generation'],availableOn:'candidate_stored'},
    tail:{field:'decoder.tail',bits:[0,0],context:['frame'],availableOn:'last_metric_accepted'},
  };
  const consumer = {
    handle:{field:'feedback.handle',source:'deframer.bank',bits:[23,13],context:['frame','generation'],requires:'reserve_accepted',critical:true},
    payload:{field:'feedback.payload',source:'deframer.byte',bits:[15,8],context:['frame','generation'],requires:'candidate_stored',critical:true},
    tail:{field:'fec.tail',source:'decoder.tail',bits:[6,6],context:['frame'],requires:'last_metric_accepted',critical:true},
  };
  const file='interfaces.json';
  function sign(keys=Object.keys(consumer)) {
    const bytes=JSON.stringify({producer,consumer});
    fs.writeFileSync(path.join(root,file),bytes);
    const ref=(side,key)=>({file,path:[side,key],sha256:sha(bytes)});
    return {fieldSources:keys.map(k=>({field:consumer[k].field,producer:ref('producer',k),consumer:ref('consumer',k)}))};
  }
  assert.equal(checkFieldSources(root,sign()).ok,true);
  const onlyHandle=checkFieldSources(root,sign(['handle']));
  assert.match(onlyHandle.failures.join(),/missing source mapping for feedback.payload/);
  assert.match(onlyHandle.failures.join(),/missing source mapping for fec.tail/);
  const original=producer.tail;
  delete producer.tail;
  assert.match(checkFieldSources(root,sign()).failures.join(),/fec.tail.*missing JSON field/);
  producer.tail=original;
  consumer.payload.requires='handle_reserved';
  assert.match(checkFieldSources(root,sign()).failures.join(),/feedback.payload.*does not wait/);
  consumer.payload.requires='candidate_stored';
  consumer.payload.context=['frame'];
  assert.match(checkFieldSources(root,sign()).failures.join(),/incompatible context/);
  consumer.payload.context=['frame','generation'];
  const signed=sign();
  fs.appendFileSync(path.join(root,file),'\n');
  assert.match(checkFieldSources(root,signed).failures.join(),/changed field contract/);
  assert.match(checkFieldSources(root,{}).failures.join(),/critical interface field sources/);
  assert.equal(checkFieldSources(root,{notApplicable:{fieldSources:'A scalar constant with no interface handoff.'}}).ok,true);
});

test('86-bit and archived 72-bit vector errors survive JS numeric precision; a shared oracle is rejected', t => {
  const root = temp(t);
  const data = word => JSON.stringify({ rows: [{ data: word }, { data: '0x00' }] });
  // First differing RRC beat, wide-iq/rrc_rx-full-diff.json. The upper
  // eight bits of Q were omitted by the old exporter's uint64 intermediate.
  const expected = data('0xE9ABD000016542FFD3');
  fs.writeFileSync(path.join(root,'ref.json'), expected);
  fs.writeFileSync(path.join(root,'tv.json'), data('0x00ABD000016542FFD3'));
  const check = { id: 'RRC packed IQ', kind: 'vector', bits: 72,
    actual: { file: 'tv.json', path: ['rows'], field: 'data' },
    reference: { file: 'ref.json', path: ['rows'], field: 'data', sha256: sha(expected) } };
  const signed = profile(root, [check]);
  assert.match(checkDesignPreflight(root, signed).failures.join(), /1\/2 vector mismatches; beat 0/);
  fs.writeFileSync(path.join(root,'tv.json'),expected);
  assert.equal(checkDesignPreflight(root,signed).ok, true);
  check.actual.file = 'ref.json';
  assert.match(checkDesignPreflight(root,signed).failures.join(), /independently sourced/);
  check.actual.file = 'tv.json';
  const larger = data('0x3' + 'f'.repeat(21));
  fs.writeFileSync(path.join(root,'ref.json'), larger);
  fs.writeFileSync(path.join(root,'tv.json'), larger);
  check.reference.sha256 = sha(larger);
  assert.match(checkDesignPreflight(root,signed).failures.join(), /vector mismatches/);
  check.bits = 86;
  assert.equal(checkDesignPreflight(root,signed).ok, true);
});

test('truth is permitted for scoring but an extra receiver argument is detected', t => {
  const root = temp(t);
  const src = path.join(root, 'runMain.m');
  const p = profile(root, [{ kind:'oracle', id:'blind RX', file:'runMain.m', callee:'receive_capture', arguments:['iq'] }]);
  fs.writeFileSync(src, '% receive_capture(iq, truth)\npackets=receive_capture(iq);\nerrors=compare(packets,truth);');
  assert.equal(checkDesignPreflight(root,p).ok,true);
  fs.writeFileSync(src, 'packets=receive_capture(iq, truth.starts);');
  assert.match(checkDesignPreflight(root,p).failures.join(), /iq,truth.starts/);
});

test('P4 checks actual selected generate branch and named endpoint; same-width tag cannot stand in for last', t => {
  const root = temp(t);
  fs.writeFileSync(path.join(root,'mux.sv'), 'module wrapper; mux #(.W(48)) u_retire(.o_word({data,tag})); endmodule');
  fs.writeFileSync(path.join(root,'top.vvp'), ':ivl_version "12";\nS_1 .scope module, "dut" "top" 8 3;\n' +
    'S_2 .scope generate, "g_feedback" "g_feedback" 9 258, 9 258 0, S_1;\n' +
    'S_3 .scope module, "u_fec" "scalar" 64 237, 82 2 0, S_2;\n' +
    'S_4 .scope module, "loose_pool" "wide_pool" 3 1;');
  const instance = {kind:'instance', id:'signed FEC', file:'top.vvp', sources:['mux.sv'],
    instances:{'dut.g_feedback.u_fec':'wide_pool'}};
  const port = {kind:'port', id:'retire boundary', file:'mux.sv', owner:'wrapper', instance:'u_retire',
    port:'o_word', expression:'{data,last}'};
  const signed = profile(root,[instance,port]);
  assert.match(checkDesignPreflight(root,signed).failures.join(), /expected wide_pool, found scalar/);
  assert.match(checkDesignPreflight(root,signed).failures.join(), /bound to \{data,tag\}/);
  fs.writeFileSync(path.join(root,'mux.sv'), 'module wrapper; mux u_retire(.o_word({data,last})); endmodule');
  const file = path.join(root,'top.vvp');
  fs.writeFileSync(file, fs.readFileSync(file,'utf8').replace('"scalar"','"wide_pool"'));
  assert.equal(checkDesignPreflight(root,signed).ok,true);
  fs.utimesSync(file, new Date(1), new Date(1));
  assert.match(checkDesignPreflight(root,signed).failures.join(), /elaboration predates/);
});

test('P4 three signed OOC slices must all have current native files and correct routing/timing', t => {
  const root = temp(t);
  const required = ['feedback','lease','w'].map(name => ({ name, top:'top_'+name, directory:name }));
  const result = {};
  for (const slice of required) {
    fs.mkdirSync(path.join(root, slice.name,'rpt'), {recursive:true});
    const artifacts = {};
    for (const key of ['route_status','route_timing_summary','route_utilization']) {
      const name = 'rpt/'+key+'.rpt';
      const reportText = {route_status:'# of routable nets... : 8 :\n# of fully routed nets... : 8 :\n# of nets with routing errors... : 0 :',
        route_timing_summary:'| Design : '+slice.top+'\n| Design State : Routed\nAll user specified timing constraints are met.'};
      const bytes = reportText[key] ?? slice.name+' '+key;
      fs.writeFileSync(path.join(root,slice.name,name),bytes);
      artifacts[name] = sha(bytes);
    }
    result[slice.name] = {top:slice.top, ooc:true, pass:true, part:'FPGA', period_ns:3.125, artifacts,
      clock_group:{setup_failing:0, hold_failing:0},
      route_status:{'routable nets':8,'fully routed nets':8,'nets with routing errors':0}};
  }
  const save = data => fs.writeFileSync(path.join(root,'routes.json'), JSON.stringify(data));
  const signed = profile(root,[{kind:'slices', id:'release intake', file:'routes.json', path:[],
    part:'FPGA', periodNs:3.125, required }]);
  save({feedback:result.feedback, lease:result.lease});
  assert.match(checkDesignPreflight(root,signed).failures.join(), /missing JSON field.*w/);
  save(result);
  assert.equal(checkDesignPreflight(root,signed).ok,true);
  fs.appendFileSync(path.join(root,'w/rpt/route_status.rpt'),'changed');
  assert.match(checkDesignPreflight(root,signed).failures.join(), /native report digest changed/);
});

test('signed blocked arcs, reviewed ready/valid paths, clock boundaries and unresolved drivers stay separate', t=>{
  const root = temp(t);
  const f = path.join(root,'ctx.sv');
  const row = {kind:'port',id:'release/fault arc',file:'ctx.sv',owner:'ctx',
    arc:{from:'i_release',to:'o_fault_ready',policy:'block'}};
  const p=profile(root,[row]);
  const moduleText = body => 'module ctx(input wire clk, input wire i_release, output wire o_fault_ready);\n'+body+'\nendmodule';
  fs.writeFileSync(f,moduleText('wire intermediate = !i_release; assign o_fault_ready = intermediate;'));
  assert.match(checkDesignPreflight(root,p).failures.join(), /i_release -> intermediate -> o_fault_ready/);
  row.arc = {...row.arc,policy:'reviewed-allow',rationale:'Interface signoff permits this specific combinational ready arc.'};
  assert.equal(checkDesignPreflight(root,p).checks.at(-1).classification,'reviewed-allow');
  row.arc.policy = 'block';
  fs.writeFileSync(f,moduleText('logic q; always_ff @(posedge clk) begin\nq <= i_release;\nend\nassign o_fault_ready = q;'));
  assert.equal(checkDesignPreflight(root,p).checks.at(-1).classification,'no-continuous-path');
  fs.writeFileSync(f,moduleText('submodule u(.out(o_fault_ready), .in(i_release));'));
  assert.match(checkDesignPreflight(root,p).failures.join(), /unresolved driver/);
});

// Set HDL_WIFI_AUDIT to the unmodified p1b-burst-01 archive for full replay.
// The portable cases above stay active on clean installations.
const archive = process.env.HDL_WIFI_AUDIT;
test('archived WiFi RX, P3 IQ vectors, pool deadlines and actual product hierarchy', {skip: !archive}, t => {
  const scope = {kind:'scope',id:'B4 signed scope',file:'project/06_doc/system_context.md',
    assertions:['2.56 Gsample/s','原日历的 1/4','固定四帧组','首个前导 ADC 样本至 PSDU/状态提交'].map(contains=>({contains}))};
  const run = row => {
    const data = {checks:[scope,row],notApplicable:Object.fromEntries(kinds.filter(k=>k!==row.kind).map(k=>[k,'separate archive probe']))};
    return checkDesignPreflight(archive, data);
  };
  const scopeCheck = run({kind:'oracle', id:'IQ-only receiver', file:'project/07_mat/golden/runMain.m',
    callee:'receive_capture', arguments:['iq']});
  assert.equal(scopeCheck.ok, true, scopeCheck.failures.join());
  const fromAuditRoot = profile => checkDesignPreflight(path.dirname(archive), {
    checks:[{...scope,file:path.basename(archive)+'/'+scope.file}, profile],
    notApplicable:Object.fromEntries(kinds.filter(k=>k!==profile.kind).map(k=>[k,'isolated archive check']))
  });
  assert.match(fromAuditRoot({kind:'oracle', id:'historical equalizer inputs',file:'golden/entry/04_platform/runMain.m',
    callee:'equalizerOfdm',forbiddenIdentifiers:['payload','txParms']}).failures.join(), /consumes forbidden input payload/);
  assert.match(fromAuditRoot({kind:'probe', id:'a supported part meets the signed arithmetic budget',
    file:'device-capacity/capacity.json',assertions:[{path:['all_catalog','meet_individual_requirements','dsp'],min:1}]})
    .failures.join(), /dsp: 0 violates min 1/);
  const dir = 'verification-revisions/wide-iq/';
  const refFile = dir + 'regenerated/rrc_rx.json';
  const packet = JSON.parse(fs.readFileSync(path.join(archive,refFile),'utf8'));
  const idx = packet.scenarios.findIndex(s=>s.id==='wide_dual_branch_extrema');
  const ref = {file:refFile,path:['scenarios',idx,'phases',0,'outputs','rec_base'],field:'data',
    sha256:'362334939858af440c9ab78a164e40f7cfb6c0a1c0bdca390ca970ff1cc57d45'};
  const iq = {kind:'vector',id:'independently checked 36+36 bits', bits:72,reference:ref,
    actual:{...ref,file:dir+'original/02_sim/tv/rrc_rx.json'}};
  assert.match(run(iq).failures.join(), /2300\/2304 vector mismatches/);
  iq.actual.file = 'project/02_sim/tv/rrc_rx.json';
  assert.equal(run(iq).ok, true);
  const service = {kind:'service',id:'deadline and finite W slots', file:'p4-routed-20261124/fifo-v5-f10-functional-replay.json',
    assertions:['misses','W_rejected_short','W_rejected_long'].map(key=>({path:['totals',key],max:0}))};
  assert.match(run(service).failures.join(), /W_rejected_short: 69/);
  service.file = 'p4-routed-20261124/paced-functional-replay.json';
  assert.equal(run(service).ok,true);
  const short = {kind:'service',id:'first valid frequency bin',file:'lease-bin-calendar-7fab38ad2485/offset-56.log',
    summaryPrefix:'PASS',assertions:[{path:['bins'],equals:365568},{path:['offset'],equals:57},{path:['cadence'],equals:1152}]};
  assert.match(run(short).failures.join(), /MISS.*t=56.*valid=0/);
  short.file = 'lease-bin-calendar-7fab38ad2485/offset-57.log';
  assert.equal(run(short).ok,true);
  const ifftDir='project/var/workflow/p4/ifft_cp-coding/';
  const ifft = {kind:'service',id:'first CP at signed lead, continuous sink',
    file:ifftDir+'3135-cycle-version/directed.log',summaryPrefix:'15-symbol signed tone/CP/gain check gap=128',
    assertions:[{path:['first_in_to_out'],max:2152},{path:['count'],equals:17280}]};
  assert.match(run(ifft).failures.join(),/first_in_to_out: 3135 violates max 2152/);
  ifft.file=ifftDir+'directed.log';
  ifft.summaryPrefix='15 symbols gap=128 scheduled=0';
  ifft.assertions[0].path=['first_cp'];
  assert.equal(run(ifft).ok,true);
  const qamDir='project/var/workflow/p4/qam_mapper/';
  const bench=path.join(archive,qamDir,'tb_mapper_stations.sv');
  const history=JSON.parse(fs.readFileSync(path.join(archive,'qam-throughput-ab.json'),'utf8'));
  const rate={kind:'service',id:'three QAM stations, continuous source',file:'qam-throughput-ab.json',
    assertions:[{path:['first','full_rate','exit'],equals:0}]};
  assert.match(run(rate).failures.join(),/first.full_rate.exit: expected 0, got 1/);
  rate.assertions[0].path[0]='corrected';
  assert.equal(run(rate).ok,true);
  const work=temp(t);
  for (const [revision,file] of [['first',qamDir+'revision-1/qam_mapper.sv.txt'],['corrected','project/01_src/00_hdl/qam_mapper/qam_mapper.sv']]) {
    const rtl=path.join(archive,file), signed=history[revision];
    assert.equal(signed.frozen.exit,0); // Both passed the old 38,941-point comparator.
    assert.equal(sha(fs.readFileSync(bench)),signed.full_rate.tb_sha256);
    assert.equal(sha(fs.readFileSync(rtl)),signed.rtl_sha256);
    const build=spawnSync('iverilog',['-g2012','-s','tb_mapper_stations','-o','qam.vvp',rtl,bench],
      {cwd:work,encoding:'utf8',timeout:20000});
    assert.equal(build.status,0,build.stderr);
    const sim=spawnSync('vvp',['qam.vvp'],{cwd:work,encoding:'utf8',timeout:20000});
    assert.equal(sim.status,signed.full_rate.exit,sim.stdout);
    if (revision==='first') {
      assert.equal((sim.stdout.match(/bubble with continuous source at point 6/g)??[]).length,3);
    } else assert.match(sim.stdout,/258 post-reset outputs; 86 concurrent beats/);
  }
  // This is the routing change in the archived architecture, independent
  // of the new structured field-level contract exercised by the unit case.
  const ports = {kind:'scope',id:'validated DATA metadata at deinterleaver',
    file:'verification-revisions/rx-data-lease/original/project/06_doc/architecture.yaml',
    assertions:[{contains:'"frame":"validated RX DATA snapshot; reserve and confirm before dispatch"'}]};
  assert.match(run(ports).failures.join(),/missing signed scope text/);
  ports.file='project/06_doc/architecture.yaml';
  assert.equal(run(ports).ok,true);
  const packing = {kind:'service',id:'physical to dense adjacent-lane keep',
    file:'project/var/workflow/p4/channel_equalizer/repack-red.log',summaryPrefix:'PASS',assertions:[{path:['mismatches'],equals:0}]};
  assert.match(run(packing).failures.join(), /keep=8\/f/);
  packing.file='project/var/workflow/p4/channel_equalizer/packed-link/calendar-ready-compare.log';
  delete packing.summaryPrefix;
  packing.assertions=[{path:['frames',0,'first_input_keep'],equals:'1111'},{path:['exact_compacted_tones'],equals:33320}];
  assert.equal(run(packing).ok,true);
  const instancePath = 'tb_top_b4.dut.g_feedback.u_chain.u_rx.u_decode.u_deinterleaver';
  const instance = {kind:'instance',id:'active RX FEC path',file:'project/02_sim/top/runs/b4-p8-gap-schedule-v2/top.vvp',
    sources:['project/01_src/00_hdl/top/wifi_phy_rx_decode.sv'],instances:{[instancePath]:'wide_lease_rx'}};
  assert.match(run(instance).failures.join(), /expected wide_lease_rx, found deinterleaver/);
  instance.instances[instancePath] = 'deinterleaver';
  assert.equal(run(instance).ok,true);
  const port = {kind:'port', id:'retire last binding',file:'project/01_src/00_hdl/top/phy_clip_controller.sv',
    owner:'phy_clip_controller', instance:'u_retire', port:'o_word', expression:'{o_retire_data,o_retire_last}'};
  assert.match(run(port).failures.join(), /bound to \{o_retire_data,o_retire_tag\}/);
  port.instance = 'u_out_copy_req';
  port.expression = '{o_copy_req_data,o_copy_req_tag,o_copy_req_keep,o_copy_req_first,o_copy_req_last}';
  assert.equal(run(port).ok,true);
});

const routeArchive = process.env.HDL_WIFI_ROUTE_ARCHIVE;
test('frozen P4 receipt, three actual route reports per slice, two-slice and strict release counterexamples',
  {skip: !archive || !routeArchive}, t => {
    const root = temp(t);
    const report = JSON.parse(fs.readFileSync(path.join(archive,'native-p4-interface-release.json'),'utf8'));
    const releaseFile = path.join(root,'release.json');
    fs.writeFileSync(releaseFile,JSON.stringify(report));
    const candidate = JSON.parse(fs.readFileSync(path.join(routeArchive,'release/candidate-set-route-paths-combined-v1.json'),'utf8'));
    const required = Object.entries(candidate.slices).map(([name,info])=>{
      const directory = name === 'w' ? 'build' : 'native/build';
      for (const reportName of ['route_status.rpt','route_timing_summary.rpt','route_utilization.rpt']) {
        fs.mkdirSync(path.join(root,name,'rpt'),{recursive:true});
        fs.copyFileSync(path.join(routeArchive,info.root,directory,'rpt',reportName),path.join(root,name,'rpt',reportName));
      }
      return {name,top:report.receipt.routes[name].top,directory:name};
    });
    const intake = {kind:'slices', id:'all signed slice routes', file:'release.json',path:['receipt','routes'],
      required,part:'xcvp1802-lsvc4072-2MHP-i-S',periodNs:3.125};
    const signed = profile(root,[intake]);
    assert.equal(required.length,3);
    assert.equal(checkDesignPreflight(root,signed).ok,true);
    signed.checks.push({kind:'scope',id:'strict release',file:'release.json',
      assertions:[{path:['strict_release_eligible'],equals:true}]});
    assert.match(checkDesignPreflight(root,signed).failures.join(), /strict_release_eligible: expected true, got false/);
    delete report.receipt.routes.w;
    fs.writeFileSync(releaseFile,JSON.stringify(report));
    assert.match(checkDesignPreflight(root,signed).failures.join(), /missing JSON field.*w/);
    const old = 'v20-hdl-boundary-revision/ingress-pop-cut/rtl/rx_clip_physical_ctx.sv';
    const repaired = 'v20-hdl-boundary-revision/hdl-route-paths-combined/rtl/rx_clip_physical_ctx.sv';
    fs.copyFileSync(path.join(routeArchive,old),path.join(root,'old.sv'));
    fs.copyFileSync(path.join(routeArchive,repaired),path.join(root,'repaired.sv'));
    const arc = {kind:'port', id:'release does not change fault ready in cycle', file:'old.sv',
      owner:'rx_clip_physical_ctx', arc:{from:'i_release_advertised',to:'o_fault_ready',policy:'block'}};
    const policy=profile(root,[arc]);
    assert.match(checkDesignPreflight(root,policy).failures.join(), /i_release_advertised -> o_fault_ready/);
    arc.file = 'repaired.sv';
    arc.arc.from = 'i_release_due_next';
    assert.equal(checkDesignPreflight(root,policy).checks.at(-1).classification,'no-continuous-path');
    // Sensitize the reported arc within the release window on both frozen
    // modules; only internal state/window conditions are forced in this probe.
    for (const registered of [false,true]) {
      const input = registered ? 'i_release_due_next' : 'i_release_advertised';
      const state = registered ? 'force dut.w_fault_window_next=1; force dut.w_release_state_next=1; force dut.w_fault_pending_next=0;' :
        'force dut.r_state=dut.ST_RELEASE; force dut.r_fault_pending=0;';
      fs.writeFileSync(path.join(root,'probe.sv'), 'module probe; reg clk=0, advertised=0; wire ready;\n' +
        'rx_clip_physical_ctx dut(.i_clk(clk),.i_rst(1\'b0),.'+input+'(advertised),.o_fault_ready(ready));\n' +
        'initial begin '+state+' #1; clk=1; #1; clk=0; #1; if(ready!==1) $fatal(1,"precondition");\n' +
        'advertised=1; #1; if(ready!==1\'b'+(registered?'1':'0')+') $fatal(1,"mid-cycle");\n' +
        'clk=1; #1; if(ready!==0) $fatal(1,"next edge"); $display("ARC_PROBE_PASS"); $finish; end endmodule');
      const build = spawnSync('iverilog',['-g2012','-s','probe','-o','probe.vvp',registered?'repaired.sv':'old.sv','probe.sv'],
        {cwd:root,encoding:'utf8',timeout:15000});
      assert.equal(build.status,0,build.stderr || build.error?.message);
      const sim = spawnSync('vvp',['probe.vvp'],{cwd:root,encoding:'utf8',timeout:15000});
      assert.equal(sim.status,0,sim.stdout || sim.stderr || sim.error?.message);
      assert.match(sim.stdout,/ARC_PROBE_PASS/);
    }
  });
