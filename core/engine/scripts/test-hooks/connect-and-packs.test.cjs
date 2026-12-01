#!/usr/bin/env node
'use strict';

/**
 * core/engine/scripts/test-hooks/connect-and-packs.test.cjs
 *
 * 锁定跨宿主统一接入 CLI（scripts/connect.cjs）、Pack 按需裁剪（core / core,office / all）
 * 以及 consumer-scheduler 实时积压追赶契约。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const packConfig = require(path.join(ROOT, 'core/engine/scripts/lib/pack-config.cjs'));
const { collectSkillSources } = require(path.join(ROOT, 'core/engine/scripts/sync-skills.cjs'));
const { isDue } = require(path.join(ROOT, 'core/engine/scripts/consumer-scheduler.cjs'));
const agSync = require(path.join(ROOT, 'hosts/antigravity/sync-from-claude.cjs'));
const connectCli = require(path.join(ROOT, 'scripts/connect.cjs'));

test('resolveEnabledPacks supports core, core+office, fpga, all, and HARNESS_PACKS_DISABLED', () => {
  const all = packConfig.resolveEnabledPacks({ root: ROOT, env: {} });
  assert.ok(all.includes('fpga') && all.includes('office'), `expected fpga and office, got ${all}`);

  assert.deepEqual(packConfig.resolveEnabledPacks({ root: ROOT, packs: 'core', env: {} }), []);
  assert.deepEqual(packConfig.resolveEnabledPacks({ root: ROOT, packs: 'none', env: {} }), []);
  assert.deepEqual(packConfig.resolveEnabledPacks({ root: ROOT, packs: 'core,office', env: {} }), ['office']);
  assert.deepEqual(packConfig.resolveEnabledPacks({ root: ROOT, packs: 'fpga', env: {} }), ['fpga']);
  assert.deepEqual(packConfig.resolveEnabledPacks({ root: ROOT, packs: 'all', env: {} }), all);
  assert.deepEqual(
    packConfig.resolveEnabledPacks({ root: ROOT, packs: 'all', env: { HARNESS_PACKS_DISABLED: '1' } }),
    [],
    'HARNESS_PACKS_DISABLED=1 must override pack selection',
  );
  assert.throws(
    () => packConfig.resolveEnabledPacks({ root: ROOT, packs: 'nonexistent-pack', env: {} }),
    /Unknown pack/,
  );
});

test('collectSkillSources filters skills cleanly by pack profile', () => {
  const coreOnly = collectSkillSources(ROOT, { packs: 'core', env: {} }).map((s) => s.name);
  const coreOffice = collectSkillSources(ROOT, { packs: 'core,office', env: {} }).map((s) => s.name);
  const full = collectSkillSources(ROOT, { packs: 'all', env: {} }).map((s) => s.name);

  assert.ok(coreOnly.includes('tdd') && coreOnly.includes('debugging') && coreOnly.includes('code-review'));
  assert.ok(!coreOnly.includes('hdl-coding') && !coreOnly.includes('vivado-flow'), 'core profile must exclude FPGA skills');
  assert.ok(!coreOnly.includes('pdf') && !coreOnly.includes('presentation'), 'core profile must exclude Office skills');

  assert.ok(coreOffice.includes('pdf') && coreOffice.includes('doc-gen'));
  assert.ok(!coreOffice.includes('hdl-coding'), 'core,office profile must exclude FPGA skills');

  assert.ok(full.includes('hdl-coding') && full.includes('pdf') && full.includes('tdd'));
  assert.ok(full.length > coreOffice.length && coreOffice.length > coreOnly.length);
});

test('Antigravity syncPlugin respects --packs core (no FPGA agents, no MATLAB/PDF MCP, domain-neutral rules)', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-core-pack-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const summary = agSync.syncPlugin({
    root: ROOT,
    target: tmp,
    portable: false,
    copyRuntime: true,
    packs: 'core',
  });

  assert.deepEqual(summary.packs, []);
  assert.equal(summary.agentsDeployed, 0, 'core-only plugin must not bundle FPGA agents');
  assert.deepEqual(summary.mcpServers, ['codegraph'], 'core-only plugin must expose only codegraph/console MCP');

  const manifest = JSON.parse(fs.readFileSync(path.join(tmp, 'plugin.json'), 'utf8'));
  assert.ok(!manifest.suggestedPrompts.some((p) => /RTL/i.test(p)), 'core-only prompts must be domain-neutral');

  const rules = fs.readFileSync(path.join(tmp, 'rules', 'AGENTS.md'), 'utf8');
  assert.ok(!rules.includes('packs/fpga/rules/'), 'core-only rules must omit FPGA pack rule references');

  const check = agSync.checkAssets(tmp, null, { root: ROOT, portable: false, packs: 'core' });
  assert.deepEqual(check.drift, [], `core-only asset check drifted: ${check.drift.join(', ')}`);
});

test('scripts/connect.cjs plans host actions accurately and rejects invalid inputs', () => {
  const claudePlugin = connectCli.parseCli(['claude-code', '--packs', 'core']);
  const claudeActions = connectCli.planActions(claudePlugin, ROOT);
  assert.equal(claudeActions.length, 1);
  assert.ok(claudeActions[0].script.endsWith('sync-plugin-dist.cjs'));
  assert.deepEqual(claudeActions[0].args, ['--packs=core']);
  assert.match(claudeActions[0].nextStep, /claude --plugin-dir/);

  const agPortable = connectCli.parseCli(['ag', '--portable', '--packs=core,office', '--no-seal']);
  const agActions = connectCli.planActions(agPortable, ROOT);
  assert.equal(agActions.length, 1);
  assert.ok(agActions[0].script.endsWith(path.join('hosts', 'antigravity', 'connect.cjs')));
  assert.ok(agActions[0].args.includes('--portable'));
  assert.ok(agActions[0].args.includes('--packs=core,office'));
  assert.ok(agActions[0].args.includes('--no-seal'));

  const allCheck = connectCli.parseCli(['all', '--check']);
  const allActions = connectCli.planActions(allCheck, ROOT);
  assert.ok(allActions.length >= 5, 'all --check must cover all 5 hosts');

  assert.throws(() => connectCli.parseCli(['unknown-host']), /Unknown host/);
  assert.throws(() => connectCli.parseCli(['claude-code', '--mode', 'invalid']), /Invalid --mode/);
});

test('consumer-scheduler wakes up on live SQLite backlog even when stale heartbeat pending is low', () => {
  const now = Date.parse('2026-11-25T01:36:00.000Z');
  const staleHeartbeat = {
    status: 'skipped',
    lastCompletedAt: '2026-11-24T09:32:22.692Z',
    nextDueAt: '2026-11-25T09:32:22.692Z',
    pending: 25,
  };
  assert.equal(
    isDue(staleHeartbeat, 24 * 3600_000, now, { maxBatch: 100, livePending: 25 }),
    false,
    'low live backlog should stay asleep during 24h cooldown',
  );
  assert.equal(
    isDue(staleHeartbeat, 24 * 3600_000, now, { maxBatch: 100, livePending: 101 }),
    true,
    'live backlog >= maxBatch must wake up consumer after 60s backlog cooldown',
  );
});

test('detectEnvironment surfaces Antigravity enabled=false from config.json', (t) => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-doctor-cfg-'));
  t.after(() => fs.rmSync(fakeHome, { recursive: true, force: true }));
  const pluginDir = path.join(fakeHome, '.gemini', 'config', 'plugins', 'logical-paradox');
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(path.join(pluginDir, 'plugin.json'), '{"name":"logical-paradox"}\n');
  fs.writeFileSync(
    path.join(fakeHome, '.gemini', 'config', 'config.json'),
    JSON.stringify({ plugins: { 'logical-paradox': { enabled: false } } }),
  );

  const envReport = connectCli.detectEnvironment({ home: fakeHome, root: ROOT });
  assert.equal(envReport.hosts.antigravity.installed, true);
  assert.equal(envReport.hosts.antigravity.enabled, false);
});

test('OFDM 24h replay regressions: SV typedef static init, DSP cascade, datapath reset, and FPGA timing streak', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ofdm-fix-reg-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const scanner = require(path.join(ROOT, 'packs/fpga/engine/hdl-redline-scanner.cjs'));
  const oracle = require(path.join(ROOT, 'core/engine/scripts/hooks/rtl-semantic-oracle.cjs'));
  const hdlGate = require(path.join(ROOT, 'core/engine/scripts/hooks/hdl-gate.cjs'));
  const watchdog = require(path.join(ROOT, 'core/engine/hooks/session/progress-watchdog.cjs'));

  // 1. typedef variable inline static init is blocked, while wire/localparam/for(int i=0) pass
  const buggySv = [
    'module sync_coarse_metric(input logic i_clk, input logic signed [49:0] i_s0, output logic o_good);',
    '  typedef logic signed [27:0] dc_sum_t;',
    '  localparam int P_W = 28;',
    '  wire dc_sum_t w_ok = dc_sum_t\'(i_s0);',
    '  dc_sum_t w_d0 = dc_sum_t\'(i_s0);',
    '  always_ff @(posedge i_clk) o_good <= (w_d0 == w_ok);',
    'endmodule',
  ].join('\n');
  const scanRes = scanner.scanContent(buggySv, 'sync_coarse_metric.sv');
  assert.equal(scanRes.ok, false);
  assert.equal(scanRes.findings.filter((f) => f.rule === 'sv-var-decl-static-init').length, 1);

  // 2. Single-cycle chained runtime multiplication triggers unguarded-dsp-cascade warning
  const dspSv = [
    'module ceq_fit(input logic i_clk, input logic signed [17:0] i_a, i_b, i_c, output logic signed [53:0] ro_p);',
    '  always_ff @(posedge i_clk) ro_p <= i_a * i_b * i_c;',
    'endmodule',
  ].join('\n');
  const dspRes = scanner.scanContent(dspSv, 'ceq_fit.sv');
  assert.ok(dspRes.findings.some((f) => f.rule === 'unguarded-dsp-cascade'));

  // 3. Pure BRAM / datapath module without reset does not spam reset-audit
  const bramSv = [
    'module tx_bb_ram(input logic i_clk, input logic i_we, input logic [7:0] i_addr, input logic [31:0] i_din, output logic [31:0] o_dout);',
    '  (* ram_style = "block" *) logic [31:0] r_mem [0:255];',
    '  logic [31:0] ro_dout;',
    '  assign o_dout = ro_dout;',
    '  always_ff @(posedge i_clk) begin',
    '    if (i_we) r_mem[i_addr] <= i_din;',
    '    ro_dout <= r_mem[i_addr];',
    '  end',
    'endmodule',
  ].join('\n');
  const oRes = oracle.analyzeRtl(bramSv, 'tx_bb_ram.sv');
  assert.ok(!oRes.findings.some((f) => f.rule === 'reset-audit'));

  // 4. Flat rtl/ directory still enforces Testbench-First on second new module unless sim/tb_<mod>.sv exists
  const rtlDir = path.join(tmp, 'route_b', 'rtl');
  const simDir = path.join(tmp, 'route_b', 'sim');
  fs.mkdirSync(rtlDir, { recursive: true });
  fs.mkdirSync(simDir, { recursive: true });
  fs.writeFileSync(path.join(rtlDir, 'mod_a.sv'), 'module mod_a(input logic i_clk, output logic o_y); endmodule\n');
  const modBPath = path.join(rtlDir, 'mod_b.sv');
  const gBlock = hdlGate.evaluate({
    hook_event_name: 'PreToolUse',
    tool_name: 'Write',
    tool_input: { file_path: modBPath, content: 'module mod_b(input logic i_clk, output logic o_y); assign o_y = i_clk; endmodule\n' },
  });
  assert.equal(gBlock.decision, 'block');
  fs.writeFileSync(path.join(simDir, 'tb_mod_b.sv'), 'module tb_mod_b; endmodule\n');
  const gAllow = hdlGate.evaluate({
    hook_event_name: 'PreToolUse',
    tool_name: 'Write',
    tool_input: { file_path: modBPath, content: 'module mod_b(input logic i_clk, output logic o_y); assign o_y = i_clk; endmodule\n' },
  });
  assert.equal(gAllow.decision, 'allow');

  // 5. Watchdog warns on 3rd failing Vivado OOC check even when interleaved xsim smoke passes
  const wdState = path.join(tmp, 'wd-state.json');
  const wdArch = path.join(tmp, 'wd-arch');
  for (let round = 1; round <= 3; round++) {
    watchdog.updateProgress({
      hook_event_name: 'PostToolUse',
      session_id: 's-timing',
      cwd: tmp,
      tool_name: 'Bash',
      tool_input: { command: 'xsim tb_top --runall' },
      tool_response: { exit_code: 0, stdout: 'SMOKE_OK=True\n' },
    }, { stateFile: wdState, archiveDir: wdArch });
    const vRes = watchdog.updateProgress({
      hook_event_name: 'PostToolUse',
      session_id: 's-timing',
      cwd: tmp,
      tool_name: 'Bash',
      tool_input: { command: '.\\var\\workflow\\p6b\\native-vivado.ps1 -VivadoArgs @("-mode","batch")' },
      tool_response: { exit_code: 0, stdout: '=== ALL_DONE any_fail=1 ===\n' },
    }, { stateFile: wdState, archiveDir: wdArch });
    if (round < 3) assert.equal(vRes.status, 'no_progress');
    else {
      assert.equal(vRes.status, 'warning');
      assert.match(vRes.session.lastWarning, /fpga_timing_non_convergence_streak\(3\)/);
    }
  }
});
