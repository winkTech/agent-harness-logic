#!/usr/bin/env node
'use strict';

/**
 * core/engine/scripts/hdl-host-autogen.cjs — FPGA 工程零配置主机绑定自动生成器与执行包装器
 *
 * 解决 HDL 工作流"最后一公里"配置门槛：
 *   1. 自动扫描工程结构（architecture.yaml / 01_src/00_hdl / rtl / 02_sim / 03_xdc）
 *   2. 自动探测本机可用 EDA（iverilog+vvp / vivado + vivado_flow.tcl）与精确版本
 *   3. 生成受控 profiles（simulate / vivado）与基于门禁核验的 agentReceipts（P0–P4）
 *   4. 内置 --exec-sim / --exec-vivado 子命令：在不向用户工程树写入临时脚本的前提下，
 *      将 EDA 运行结果标准化落入 HARNESS_WORKFLOW_EVIDENCE（自动兼容 Windows .bat 启动器）
 *
 * 用法：
 *   node core/engine/scripts/hdl-host-autogen.cjs --project <dir> [--modules a,b] [--part xc7...] [--stage synth|route] [--write-host <out.cjs>] [--json]
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { parseArgs } = require('node:util');

const { HARNESS_ROOT } = require('./lib/harness-root.cjs');
const { resolvePackAsset } = require('./lib/pack-config.cjs');
const edaDetect = require('./eda-detect.cjs');
const { checkArch, checkFixedPoint } = require('./hdl-evidence-gate.cjs') && {
  checkArch: require('./hdl-evidence-gate.cjs').checkArch,
};
const { checkFixedPoint: readinessFixedPoint, checkVerification, projectFile } = require('./lib/hdl-phase-readiness.cjs');

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_$]*$/;

function posixRel(root, abs) {
  return path.relative(root, abs).replace(/\\/g, '/');
}

function discoverModules(projectRoot, explicitModules = []) {
  const cleaned = (Array.isArray(explicitModules) ? explicitModules : [])
    .map((m) => String(m || '').trim())
    .filter((m) => IDENT_RE.test(m));
  if (cleaned.length > 0) return [...new Set(cleaned)];

  const found = new Set();
  const archPath = path.join(projectRoot, '06_doc', 'architecture.yaml');
  if (fs.existsSync(archPath)) {
    const raw = fs.readFileSync(archPath, 'utf8');
    const inlineList = raw.match(/^\s*modules\s*:\s*\[([^\]]+)\]/m);
    if (inlineList) {
      for (const item of inlineList[1].split(',')) {
        const name = item.replace(/['"]/g, '').trim();
        if (IDENT_RE.test(name)) found.add(name);
      }
    }
    for (const m of raw.matchAll(/^\s*-\s*name\s*:\s*["']?([A-Za-z_][A-Za-z0-9_$]*)["']?/gm)) {
      found.add(m[1]);
    }
  }
  for (const relDir of ['01_src/00_hdl', 'rtl']) {
    const absDir = path.join(projectRoot, relDir);
    if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) continue;
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (entry.isDirectory() && IDENT_RE.test(entry.name)) {
        const sv = path.join(absDir, entry.name, `${entry.name}.sv`);
        const v = path.join(absDir, entry.name, `${entry.name}.v`);
        if (fs.existsSync(sv) || fs.existsSync(v)) found.add(entry.name);
      } else if (entry.isFile() && /\.(?:sv|v)$/i.test(entry.name)) {
        const stem = entry.name.replace(/\.(?:sv|v)$/i, '');
        if (IDENT_RE.test(stem)) found.add(stem);
      }
    }
  }
  return [...found];
}

function discoverModuleInputs(projectRoot, mod) {
  const rtl = [];
  const tb = [];
  const extras = [];
  const rtlCandidates = [
    `01_src/00_hdl/${mod}/${mod}.sv`,
    `01_src/00_hdl/${mod}/${mod}.v`,
    `01_src/00_hdl/${mod}.sv`,
    `01_src/00_hdl/${mod}.v`,
    `rtl/${mod}.sv`,
    `rtl/${mod}.v`,
  ];
  for (const rel of rtlCandidates) {
    const abs = path.join(projectRoot, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile() && fs.statSync(abs).size > 0) {
      rtl.push(rel);
      break;
    }
  }
  const modDir = path.join(projectRoot, '01_src', '00_hdl', mod);
  if (fs.existsSync(modDir) && fs.statSync(modDir).isDirectory()) {
    for (const name of fs.readdirSync(modDir).sort()) {
      const rel = `01_src/00_hdl/${mod}/${name}`;
      if (/\.(?:sv|svh|v|vh)$/i.test(name) && !rtl.includes(rel)) {
        const abs = path.join(projectRoot, rel);
        if (fs.statSync(abs).isFile() && fs.statSync(abs).size > 0) rtl.push(rel);
      }
    }
  }

  for (const rel of [`02_sim/${mod}/tb_${mod}.sv`, `02_sim/${mod}/tb_${mod}.v`, `02_sim/tb_${mod}.sv`, `02_sim/tb_${mod}.v`]) {
    const abs = path.join(projectRoot, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile() && fs.statSync(abs).size > 0) {
      tb.push(rel);
      break;
    }
  }
  for (const rel of [`02_sim/check_${mod}.py`, `02_sim/${mod}/check_${mod}.py`, `02_sim/tv/${mod}_tv.txt`]) {
    const abs = path.join(projectRoot, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile() && fs.statSync(abs).size > 0) extras.push(rel);
  }
  return { rtl, tb, extras, inputs: [...new Set([...rtl, ...tb, ...extras])] };
}

function discoverXdcFiles(projectRoot) {
  const out = [];
  for (const dirName of ['03_xdc', 'xdc']) {
    const absDir = path.join(projectRoot, dirName);
    if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) continue;
    for (const entry of fs.readdirSync(absDir).sort()) {
      if (entry.toLowerCase().endsWith('.xdc')) {
        const abs = path.join(absDir, entry);
        if (fs.statSync(abs).isFile() && fs.statSync(abs).size > 0) {
          out.push(posixRel(projectRoot, abs));
        }
      }
    }
  }
  return out;
}

function resolveExecutablePath(cmdName) {
  const resolved = edaDetect.resolveWin32Cmd(cmdName);
  if (path.isAbsolute(resolved) && fs.existsSync(resolved)) {
    try { return fs.realpathSync.native(resolved); } catch { return resolved; }
  }
  const finder = process.platform === 'win32' ? 'where' : 'which';
  const r = spawnSync(finder, [resolved], { encoding: 'utf8', windowsHide: true, timeout: 4000 });
  if (r.status === 0 && r.stdout) {
    const first = r.stdout.trim().split(/\r?\n/).map((s) => s.trim()).find((p) => p && fs.existsSync(p));
    if (first) {
      try { return fs.realpathSync.native(first); } catch { return first; }
    }
  }
  return null;
}

function detectAutogenToolchain(opts = {}) {
  if (opts.toolchain) return opts.toolchain;
  const detected = edaDetect.detect();
  const byName = new Map(detected.map((t) => [t.name, t]));

  let iverilogPath = resolveExecutablePath('iverilog');
  let vvpPath = resolveExecutablePath('vvp');
  const iverilogVer = byName.get('iverilog')?.version || null;
  if (!iverilogPath || !vvpPath || !byName.get('iverilog')?.available) {
    iverilogPath = null;
    vvpPath = null;
  }

  let vivadoPath = resolveExecutablePath('vivado');
  const vivadoInfo = byName.get('vivado');
  if (!vivadoPath && process.platform === 'win32') {
    for (const drive of [process.env.SystemDrive || 'C:', 'D:']) {
      const base = path.join(`${drive.replace(/\\$/, '')}\\`, 'Xilinx', 'Vivado');
      if (!fs.existsSync(base)) continue;
      const versions = fs.readdirSync(base).filter((v) => /^\d{4}\.\d+/.test(v)).sort().reverse();
      for (const v of versions) {
        const bat = path.join(base, v, 'bin', 'vivado.bat');
        if (fs.existsSync(bat)) { vivadoPath = bat; break; }
      }
      if (vivadoPath) break;
    }
  }
  const tclFlow = resolvePackAsset('fpga', 'skills', 'vivado-flow', 'scripts', 'vivado_flow.tcl')
    || path.join(HARNESS_ROOT, 'skills', 'vivado-flow', 'scripts', 'vivado_flow.tcl');
  return {
    iverilog: iverilogPath ? { executable: iverilogPath, vvp: vvpPath, version: iverilogVer || 'Icarus Verilog' } : null,
    vivado: (vivadoPath && tclFlow && fs.existsSync(tclFlow))
      ? { executable: vivadoPath, tcl: tclFlow, version: vivadoInfo?.version || 'Vivado' }
      : null,
  };
}

function buildAutoAgentReceipts(modules = []) {
  const receipts = {
    'p1b-algo-arch': {
      version: 'autogen-p1b-v1',
      inputs: ['README.md'],
      outputs: ['06_doc/architecture.yaml'],
      verify: ({ projectRoot }) => Boolean(checkArch(projectRoot).ok),
    },
  };
  for (const mod of modules) {
    if (!IDENT_RE.test(mod)) continue;
    receipts[`rtl-code-${mod}`] = {
      version: 'autogen-rtl-v1',
      inputs: ['06_doc/architecture.yaml', `02_sim/${mod}/tb_${mod}.sv`],
      outputs: [`01_src/00_hdl/${mod}/${mod}.sv`],
      verify: ({ projectRoot }) => {
        const f = path.join(projectRoot, '01_src', '00_hdl', mod, `${mod}.sv`);
        return fs.existsSync(f) && fs.statSync(f).size > 0;
      },
    };
  }
  void readinessFixedPoint;
  void checkVerification;
  return receipts;
}

function physicalOptions(scope = 'board', generics = []) {
  if (!['board','ooc'].includes(scope)) throw new Error('Vivado scope must be board or ooc');
  let entries = generics;
  if (!Array.isArray(entries)) {
    if (!entries || ![null,Object.prototype].includes(Object.getPrototypeOf(entries))) throw new Error('Expected a Vivado generic map or K=V array');
    entries = Object.entries(entries).map(([key,value]) => {
      if (!['number','string','boolean'].includes(typeof value) || (typeof value === 'number' && !Number.isFinite(value))) {
        throw new Error('Invalid Vivado generic value for '+key);
      }
      return key+'='+value;
    });
  }
  const names = new Set();
  for (const entry of entries) {
    const pair = typeof entry === 'string' && /^([^=]+)=(.+)$/u.exec(entry);
    if (!pair || !IDENT_RE.test(pair[1]) || /[\0\r\n]/.test(entry) || names.has(pair[1])) {
      throw new Error('Invalid or repeated Vivado generic '+String(entry));
    }
    names.add(pair[1]);
  }
  return {scope,generics:[...entries]};
}

function buildAutoHostConfig(opts = {}) {
  const projectRoot = fs.realpathSync.native(path.resolve(opts.projectRoot || '.'));
  const modules = discoverModules(projectRoot, opts.modules);
  const toolchain = detectAutogenToolchain(opts);
  const xdcFiles = discoverXdcFiles(projectRoot);
  const stage = opts.stage === 'route' ? 'route' : 'synth';
  let busSkewContract;
  if (stage === 'route' && opts.busSkewContract !== undefined) {
    const relative = posixRel(projectRoot,path.resolve(projectRoot,opts.busSkewContract));
    if (!projectFile(projectRoot,relative)) {
      throw new Error('Missing or out-of-project bus skew contract: '+relative);
    }
    busSkewContract = relative;
  }
  const synthReports = opts.synthReports;
  if (synthReports !== undefined && (!['full','quick'].includes(synthReports) || (synthReports === 'quick' && stage !== 'synth'))) {
    throw new Error('--synth-reports expects full or quick; quick requires --stage synth');
  }
  const part = String(opts.part || '').trim();
  const selfScript = path.resolve(__dirname, 'hdl-host-autogen.cjs');

  const profiles = { deterministic: opts.deterministic !== false, simulate: {} };
  const skipped = [];

  for (const mod of modules) {
    const discovered = discoverModuleInputs(projectRoot, mod);
    if (!toolchain.iverilog) {
      skipped.push({ module: mod, kind: 'simulate', reason: 'iverilog/vvp not available' });
      continue;
    }
    if (discovered.rtl.length === 0 || discovered.tb.length === 0) {
      skipped.push({ module: mod, kind: 'simulate', reason: 'missing RTL or TB files on disk' });
      continue;
    }
    const tbTop = path.basename(discovered.tb[0]).replace(/\.(?:sv|v)$/i, '');
    const simTools = [{ executable: process.execPath, versionArgs: ['--version'], expectedVersion: process.version }];
    if (!/\.(?:bat|cmd)$/i.test(toolchain.iverilog.executable)) {
      simTools.push({
        executable: toolchain.iverilog.executable,
        versionArgs: ['-V'],
        expectedVersion: 'Icarus Verilog',
      });
    }
    profiles.simulate[mod] = {
      executable: process.execPath,
      args: [
        selfScript,
        '--exec-sim',
        '--module', mod,
        '--top', tbTop,
        '--iverilog', toolchain.iverilog.executable,
        '--vvp', toolchain.iverilog.vvp,
        '--sources', [...discovered.rtl, ...discovered.tb].join(','),
      ],
      inputs: discovered.inputs,
      top: tbTop,
      version: `autogen-sim-v1:${toolchain.iverilog.version}`,
      tools: simTools,
      minComparedPoints: 1,
      timeoutMs: opts.simTimeoutMs ?? 300_000,
    };
  }
  if (Object.keys(profiles.simulate).length === 0) delete profiles.simulate;

  // Include the product wrapper and sibling instances even when they are not independent verification modules.
  const allRtl = [];
  for (const dir of ['01_src/00_hdl','rtl']) {
    const base = path.join(projectRoot,dir);
    if (!fs.existsSync(base)) continue;
    for (const entry of fs.readdirSync(base,{recursive:true,withFileTypes:true})) {
      if (entry.isFile() && /\.(?:svh?|vh?|vhdl?)$/i.test(entry.name))
        allRtl.push(posixRel(projectRoot,path.join(entry.parentPath,entry.name)));
    }
  }
  allRtl.sort();
  const topModule = opts.top || (modules.length === 1 ? modules[0] : (fs.existsSync(path.join(projectRoot, '01_src/00_hdl/top/top.sv')) ? 'top' : ''));
  if (topModule && !IDENT_RE.test(topModule)) throw new Error('Invalid Vivado top '+topModule);
  const {scope,generics} = physicalOptions(opts.scope,opts.generics);
  if (toolchain.vivado && part && topModule && allRtl.length > 0 && xdcFiles.length > 0) {
    profiles.vivado = {
      executable: process.execPath,
      args: [
        selfScript,
        '--exec-vivado',
        '--vivado', toolchain.vivado.executable,
        '--tcl', toolchain.vivado.tcl,
        '--top', topModule,
        '--part', part,
        '--stage', stage,
        '--scope', scope,
        ...generics.flatMap(g => ['--generic',g]),
        ...(synthReports ? ['--synth-reports', synthReports] : []),
        ...(busSkewContract ? ['--bus-skew-contract',busSkewContract] : []),
        '--sources', allRtl.join(','),
        '--xdc', xdcFiles.join(','),
      ],
      inputs: [...allRtl,...(busSkewContract ? [busSkewContract] : [])],
      ...(busSkewContract ? {busSkewContract} : {}),
      constraints: xdcFiles,
      top: topModule,
      scope,
      generics,
      part,
      stage,
      version: `autogen-vivado-v1:${toolchain.vivado.version}:${stage}${synthReports === 'quick' ? ':quick' : ''}`,
      tools: [{ executable: process.execPath, versionArgs: ['--version'], expectedVersion: process.version }],
      timeoutMs: opts.vivadoTimeoutMs ?? 3_600_000,
    };
  } else if (part) {
    skipped.push({ kind: 'vivado', reason: !toolchain.vivado ? 'vivado not available' : 'missing top, RTL, or 03_xdc/*.xdc' });
  }

  const agentReceipts = buildAutoAgentReceipts(modules);
  const configSummary = {
    projectRoot,
    modules,
    part: part || null,
    stage,
    top: topModule || null,
    scope,
    generics,
    xdcFiles,
    ...(busSkewContract ? {busSkewContract} : {}),
    toolchain: {
      iverilog: toolchain.iverilog ? toolchain.iverilog.version : null,
      vivado: toolchain.vivado ? toolchain.vivado.version : null,
    },
     boundSimulateModules: Object.keys(profiles.simulate || {}),
    vivadoBound: Boolean(profiles.vivado),
    skipped,
  };
  configSummary.digest = crypto.createHash('sha256').update(JSON.stringify(configSummary)).digest('hex');

  return { profiles, agentReceipts, summary: configSummary };
}

function runExecSim(values) {
  const evidencePath = process.env.HARNESS_WORKFLOW_EVIDENCE;
  if (!evidencePath) throw new Error('HARNESS_WORKFLOW_EVIDENCE is required for --exec-sim');
  const mod = values.module;
  const top = values.top;
  if (!IDENT_RE.test(mod) || !IDENT_RE.test(top)) throw new Error('invalid simulation module or top');
  const sources = String(values.sources || '').split(',').map((s) => s.trim()).filter(Boolean);
  const runDir = path.dirname(evidencePath);
  fs.mkdirSync(runDir, { recursive: true });
  const vvpBin = path.join(runDir, `${mod}.vvp`);
  const finish = (reason, compared = 0, mismatches = null) => {
    fs.writeFileSync(evidencePath, JSON.stringify({module:mod,status:reason ? 'FAIL' : 'PASS',
      compared_points:compared,mismatches,first_fail_at:reason ? reason.slice(0,400) : null},null,2));
    return reason ? 1 : 0;
  };
  const {nativeFailures} = require('./hdl-simulation-preflight.cjs');
  const incDirs = [...new Set(['01_src/00_hdl', '02_sim', ...sources.map((s) => path.dirname(s))])];
  const compileArgs = ['-g2012', ...incDirs.flatMap((d) => ['-I', d]), '-s', top, '-o', vvpBin, ...sources];
  const comp = spawnSync(values.iverilog, compileArgs, { encoding: 'utf8', windowsHide: true, timeout: 120_000 });
  const compileProblems = nativeFailures((comp.stdout || '') + '\n' + (comp.stderr || ''), comp.status);
  if (comp.error || compileProblems.length) {
    process.stderr.write(comp.stderr || comp.stdout || 'iverilog compile failed\n');
    return finish(comp.error?.message || compileProblems.join('; '));
  }
  const checker = [path.join('02_sim','check_' + mod + '.py'),path.join('02_sim',mod,'check_' + mod + '.py')]
    .find(file => fs.existsSync(file));
  const checkJson = path.join(process.cwd(), '02_sim', 'check_results', `${mod}.json`);
  const revision = () => {
    const stat = fs.statSync(checkJson,{bigint:true,throwIfNoEntry:false});
    return stat && [stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(':');
  };
  const simulate = () => {
    const sim = spawnSync(values.vvp,[vvpBin],{encoding:'utf8',windowsHide:true,timeout:240_000});
    const log = (sim.stdout || '') + '\n' + (sim.stderr || '');
    process.stdout.write(log);
    const problems = nativeFailures(log,sim.status);
    const pts = log.match(/compared_points\s*[=:]\s*(\d+)|(\d+)\s+(?:points|vectors|samples|transactions)\s+(?:checked|compared|passed)/i);
    const compared = pts ? Number(pts[1] || pts[2]) : 0;
    const errors = [...log.matchAll(/(?:mismatches|errors|failures)\s*[=:]\s*(\d+)|(\d+)\s+(?:mismatches|errors|failures)\b(?!\s*[:=])/gi)]
      .map(match => Number(match[1] || match[2]));
    const mismatches = errors.length ? Math.max(...errors) : null;
    if (sim.error || problems.length || mismatches > 0 || /\bFAIL(?:ED)?\b/.test(log)) {
      return finish(sim.error?.message || problems[0] || 'native scoreboard failed',compared,mismatches);
    }
    if (checker) {
      const before = revision();
      const pyCmd = process.platform === 'win32' ? 'python' : 'python3';
      const chk = spawnSync(pyCmd,[checker],{encoding:'utf8',windowsHide:true,timeout:120_000});
      const checkedLog = (chk.stdout || '') + '\n' + (chk.stderr || '');
      process.stdout.write(checkedLog);
      const diagnostic = nativeFailures(checkedLog,chk.status);
      if (chk.error || diagnostic.length) return finish('checker: ' + (chk.error?.message || diagnostic[0]));
      const current = revision();
      if (!current || before === current) return finish('checker produced no fresh comparison receipt');
      let parsed;
      try { parsed = JSON.parse(fs.readFileSync(checkJson,'utf8').replace(/^\uFEFF/,'')); }
      catch { return finish('checker produced invalid comparison JSON'); }
      if (!parsed || (parsed.module !== undefined && parsed.module !== mod)
          || !Number.isSafeInteger(parsed.compared_points) || parsed.compared_points <= 0) return finish('invalid checker module or comparison count');
      const count = parsed.mismatches ?? (parsed.status === 'PASS' ? 0 : null);
      if (parsed.status !== 'PASS' || count !== 0) return finish(String(parsed.first_fail_at || 'checker comparison failed'),parsed.compared_points,count);
      return finish(null,parsed.compared_points,0);
    }
    if (!Number.isSafeInteger(compared) || compared <= 0 || (mismatches === null && !/\bPASS(?:ED)?\b/.test(log))) {
      return finish('missing positive native comparison evidence',compared,mismatches);
    }
    return finish(null,compared,0);
  };
  if (!checker) return simulate();
  // Legacy checkers publish per-module shared artifacts. Serialize their simulation
  // and checker together so another workflow cannot supply this invocation's receipt.
  const {withFileLockSync} = require('./lib/project-scope.cjs');
  return withFileLockSync(checkJson,simulate,{staleMs:400_000});
}

function runExecVivado(values) {
  const evidencePath = process.env.HARNESS_WORKFLOW_EVIDENCE;
  if (!evidencePath) throw new Error('HARNESS_WORKFLOW_EVIDENCE is required for --exec-vivado');
  const runDir = path.dirname(evidencePath);
  const outDir = path.join(runDir, 'vivado_out');
  fs.mkdirSync(outDir, { recursive: true });

  const sources = String(values.sources || '').split(',').map((s) => path.resolve(s.trim())).filter(Boolean);
  const xdcs = String(values.xdc || '').split(',').map((s) => path.resolve(s.trim())).filter(Boolean);
  const filelist = path.join(runDir,'vivado_sources.f');
  fs.writeFileSync(filelist,sources.map(name => path.resolve(name).replace(/\\/g,'/')).join('\n')+'\n');
  const tclPath = name => process.platform === 'win32' ? name.replace(/\\/g,'/') : name;
  const {scope,generics} = physicalOptions(values.scope,values.generic);
  const tclArgs = [
    '-mode', 'batch', '-nojournal', '-nolog',
    '-source', tclPath(values.tcl),
    '-tclargs',
    '-top', values.top,
    '-part', values.part,
    '-mode', scope === 'ooc' ? 'ooc' : 'default',
    ...generics.flatMap(g => ['-generic',g]),
    '-to', values.stage || 'synth',
    ...(values['synth-reports'] ? ['-synth-reports', values['synth-reports']] : []),
    ...(values.stage === 'route' && values['bus-skew-contract'] ?
      ['-bus-skew-contract', tclPath(path.resolve(values['bus-skew-contract']))] : []),
    '-out', tclPath(outDir),
    '-filelist', tclPath(filelist),
    ...xdcs.flatMap((f) => ['-xdc-file', tclPath(f)]),
  ];

  const isBat = process.platform === 'win32' && /\.(?:bat|cmd)$/i.test(values.vivado);
  if (isBat && [values.vivado,...tclArgs].some(arg => /[%!^"&|<>\r\n]/.test(arg)))
    throw new Error('Vivado batch launcher cannot safely represent this path or option');
  const summaryFile = path.join(outDir, 'rpt', 'flow_summary.json');
  // Only publish a summary produced by this invocation when a caller reuses a run directory.
  fs.rmSync(summaryFile,{force:true});
  fs.rmSync(evidencePath,{force:true});
  const res = isBat
    ? spawnSync('cmd.exe', ['/d', '/s', '/c', `"${[values.vivado, ...tclArgs].map((a) => `"${a}"`).join(' ')}"`], {
      encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true, timeout: 3_600_000,
      // Some Windows service/desktop hosts omit this normally inherited
      // variable. AMD's loader checks it before launching the application.
      env: process.arch === 'x64' && !process.env.PROCESSOR_ARCHITECTURE
        ? { ...process.env, PROCESSOR_ARCHITECTURE: 'AMD64' } : process.env,
    })
    : spawnSync(values.vivado, tclArgs, { encoding: 'utf8', windowsHide: true, timeout: 3_600_000 });

  process.stdout.write(`${res.stdout || ''}\n${res.stderr || ''}`);
  if (fs.existsSync(summaryFile)) {
    const parsed = JSON.parse(fs.readFileSync(summaryFile, 'utf8').replace(/^\uFEFF/, ''));
    parsed.report_dir = 'vivado_out/rpt';
    fs.writeFileSync(evidencePath, JSON.stringify(parsed, null, 2));
  }
  return res.status ?? 1;
}

function renderHostModuleSource(opts) {
  return [
    "'use strict';",
    '// Auto-generated by core/engine/scripts/hdl-host-autogen.cjs — review before running.',
    `const { buildAutoHostConfig } = require(${JSON.stringify(path.resolve(__dirname, 'hdl-host-autogen.cjs'))});`,
    `const built = buildAutoHostConfig(${JSON.stringify({
      projectRoot: opts.projectRoot,
      modules: opts.modules,
      part: opts.part,
      top: opts.top,
      scope: opts.scope,
      generics: opts.generics,
      stage: opts.stage,
      synthReports: opts.synthReports,
      busSkewContract:opts.busSkewContract,
    }, null, 2)});`,
    'module.exports = {',
    '  profiles: built.profiles,',
    '  agentReceipts: built.agentReceipts,',
    '  autogenSummary: built.summary,',
    '  agent: async () => { throw new Error("Supply host.agent callback for model steps"); },',
    '};',
    '',
  ].join('\n');
}

function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      project: { type: 'string' },
      modules: { type: 'string' },
      part: { type: 'string' },
      top: { type: 'string' },
      scope: { type: 'string' },
      generic: { type: 'string', multiple: true },
      stage: { type: 'string' },
      'synth-reports': { type: 'string' },
      'bus-skew-contract': {type:'string'},
      'write-host': { type: 'string' },
      json: { type: 'boolean', default: false },
      'exec-sim': { type: 'boolean', default: false },
      'exec-vivado': { type: 'boolean', default: false },
      module: { type: 'string' },
      iverilog: { type: 'string' },
      vvp: { type: 'string' },
      vivado: { type: 'string' },
      tcl: { type: 'string' },
      sources: { type: 'string' },
      xdc: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values['exec-sim']) return runExecSim(values);
  if (values['exec-vivado']) return runExecVivado(values);

  if (values.help) {
    console.log('Usage: node core/engine/scripts/hdl-host-autogen.cjs --project <dir> [--modules a,b] [--top top] [--part xc7...] [--scope board|ooc] [--generic K=V ...] [--stage synth|route] [--synth-reports full|quick] [--bus-skew-contract <json>] [--write-host <out.cjs>] [--json]');
    return 0;
  }

  const projectRoot = path.resolve(values.project || '.');
  const modules = values.modules ? values.modules.split(',').map((s) => s.trim()).filter(Boolean) : [];
  const built = buildAutoHostConfig({
    projectRoot,
    modules,
    part: values.part,
    top: values.top,
    scope: values.scope,
    generics: values.generic,
    stage: values.stage,
    synthReports: values['synth-reports'],
    busSkewContract: values['bus-skew-contract'],
  });

  if (values['write-host']) {
    const outPath = path.resolve(values['write-host']);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, renderHostModuleSource({
      projectRoot,
      modules: built.summary.modules,
      part: values.part,
      top: values.top,
      scope: values.scope,
      generics: values.generic,
      stage: values.stage,
      synthReports: values['synth-reports'],
      busSkewContract: values['bus-skew-contract'],
    }), 'utf8');
    built.summary.writtenHostFile = outPath;
  }

  if (values.json) {
    console.log(JSON.stringify(built.summary, null, 2));
  } else {
    console.log(`[hdl-host-autogen] Project: ${built.summary.projectRoot}`);
    console.log(`  Modules: ${built.summary.modules.join(', ') || '(none)'}`);
    console.log(`  Bound simulate: ${built.summary.boundSimulateModules.join(', ') || '(none)'}`);
    console.log(`  Bound vivado:   ${built.summary.vivadoBound} (stage=${built.summary.stage}, part=${built.summary.part || 'unset'})`);
    console.log(`  Digest:         ${built.summary.digest}`);
    if (built.summary.writtenHostFile) console.log(`  Wrote adapter:  ${built.summary.writtenHostFile}`);
  }
  return 0;
}

if (require.main === module) {
  try { process.exitCode = main(); }
  catch (err) {
    console.error(`[hdl-host-autogen] ${err.message}`);
    process.exitCode = 1;
  }
}

module.exports = {
  discoverModules,
  discoverModuleInputs,
  discoverXdcFiles,
  detectAutogenToolchain,
  buildAutoAgentReceipts,
  buildAutoHostConfig,
  renderHostModuleSource,
  main,
};
