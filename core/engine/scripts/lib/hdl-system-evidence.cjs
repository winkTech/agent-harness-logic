'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {projectFile} = require('./hdl-phase-readiness.cjs');

const designFile = '06_doc/hdl-design-profile.json';
const simulationFile = '06_doc/simulation-profile.json';
const coverageFile = 'var/workflow/p3-plan.json';
const registryFile = 'var/workflow/system-regression.json';
const regressionFile = 'var/workflow/p6/regression.json';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

function artifact(root, name) {
  const file = projectFile(root, name);
  if (!file) throw new Error('Missing or empty project artifact: ' + name);
  return fs.readFileSync(file);
}

function artifactDigest(root, relative) {
  const file = projectFile(root,relative);
  if (!file) throw new Error('Missing measured artifact: '+relative);
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(256 * 1024);
  const fd = fs.openSync(file,'r');
  try {
    let size;
    while ((size = fs.readSync(fd,buffer,0,buffer.length,null)) > 0) {
      hash.update(buffer.subarray(0,size));
    }
  } finally { fs.closeSync(fd); }
  return hash.digest('hex');
}
function json(bytes) {
  return JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
}

function systemCases(plan) {
  const cases = plan?.systemEvidence;
  if (!cases || typeof cases !== 'object' || Array.isArray(cases) || !Object.keys(cases).length ||
      Object.keys(cases).some(id => !/^[\w./-]+$/.test(id))) throw new Error('P3 plan lacks named mandatory system scenarios');
  return Object.keys(cases).sort();
}

function workloadDigest(profile, scope) {
  const work = profile?.workload;
  require('./hdl-design-contracts.cjs').checkRates(work?.sampleInterfaces);
  if (!work || typeof work !== 'object' || Array.isArray(work))
    throw new Error('P1a requires a structured workload with peakRate, sustainedRate, maxBurst and latency');
  const described = value => typeof value === 'string' && /[\p{L}\p{N}]/u.test(value) &&
    !/^(?:tbd|todo|none|n\/?a|unknown|unspecified|pending|待定|不适用|无)$/i.test(value.trim());
  const record = value => value && typeof value === 'object' && !Array.isArray(value);
  const waived = key => {
    const item = work[key];
    if (!record(item) || !Object.hasOwn(item,'notApplicable')) return false;
    if (Object.keys(item).length !== 1 || !described(item.notApplicable))
      throw new Error('P1a workload.'+key+' needs a specific notApplicable reason');
    return true;
  };
  const peak = !waived('peakRate'), sustained = !waived('sustainedRate');
  const burst = !waived('maxBurst'), timed = !waived('latency');
  if (!peak && !sustained && !burst && !timed) throw new Error('P1a workload cannot waive every boundary');
  if ((peak || sustained) && (typeof work.rateUnit !== 'string' || !/^[\p{L}][\p{L}\p{N}_-]*\/(?:s|ms|us|µs|ns|cycles?|clocks?)$/u.test(work.rateUnit)))
    throw new Error('P1a workload.rateUnit needs a count per time or cycle');
  if (peak && (!Number.isFinite(work.peakRate) || work.peakRate <= 0))
    throw new Error('P1a workload.peakRate must be positive');
  if (sustained && (!Number.isFinite(work.sustainedRate?.value) || work.sustainedRate.value < 0 ||
      !described(work.sustainedRate.window))) throw new Error('P1a workload.sustainedRate needs value and averaging window');
  if (peak && sustained && work.sustainedRate.value > work.peakRate)
    throw new Error('P1a workload.sustainedRate exceeds peakRate');
  if (burst && (!Number.isSafeInteger(work.maxBurst?.count) || work.maxBurst.count <= 0 ||
      !described(work.maxBurst.unit))) throw new Error('P1a workload.maxBurst needs a positive count and unit');
  if (timed && (!described(work.latency?.startEvent) || !described(work.latency?.endEvent) ||
      work.latency.startEvent.trim() === work.latency.endEvent.trim() ||
      (Object.hasOwn(work.latency,'hardDeadline') && typeof work.latency.hardDeadline !== 'boolean') ||
      (Object.hasOwn(work.latency,'maxCycles') && (!Number.isSafeInteger(work.latency.maxCycles) || work.latency.maxCycles <= 0))))
    throw new Error('P1a workload.latency needs distinct startEvent and endEvent and a positive maxCycles if specified');
  const cases=require('./hdl-design-contracts.cjs').signedScheduleCases(profile);
  return sha(JSON.stringify(cases ? [scope,work,cases] : [scope,work]));
}

function readReleaseTarget(profile) {
  if (!Object.hasOwn(profile, 'releaseTarget')) return null;
  const target = profile.releaseTarget;
  if (!['board','ooc'].includes(target?.scope) || typeof target.top !== 'string' || !/^[A-Za-z_][\w$]*$/.test(target.top) ||
      typeof target.part !== 'string' || !target.part.trim() || typeof target.strictReceipt !== 'string' ||
      !target.strictReceipt.trim()) throw new Error('Physical release requires signed scope, top, part and strictReceipt');
  if (target.busSkewContract !== undefined && (typeof target.busSkewContract !== 'string' || !target.busSkewContract.trim()))
    throw new Error('Physical bus skew signoff requires a project contract path');
  if (target.sourceManifest !== undefined && (typeof target.sourceManifest !== 'string' || !target.sourceManifest.trim()))
    throw new Error('Physical sourceManifest must name the reviewed implementation compile list');
  return {scope:target.scope,top:target.top,part:target.part,strictReceipt:target.strictReceipt,
    ...(target.sourceManifest ? {sourceManifest:target.sourceManifest} : {}),
    ...(target.busSkewContract ? {busSkewContract:target.busSkewContract} : {})};
}

// P4 can approve integration while retaining strict coding or implementation debt.
// A product request must instead present the reviewed, current-source strict receipt.
function checkStrictRelease(root, target, simulation) {
  const bytes = artifact(root,target.strictReceipt);
  const strict = json(bytes);
  if (strict.strict_release_eligible !== true || strict.receipt?.release_eligible === false ||
      strict.receipt?.hdl_redlines?.passed === false) throw new Error('P4 strict release denied by signed receipt');
  if (strict.top !== target.top || strict.part !== target.part) throw new Error('P4 strict release top or part differs from signed target');
  if (target.scope === 'ooc' && (strict.scope !== 'ooc' || target.top !== simulation.dutTop) ||
      strict.scope !== undefined && strict.scope !== target.scope) throw new Error('P4 strict release scope or system DUT differs from signed target');
  const topSource = strict.topSource || (target.top === simulation.dutTop && simulation.topSource);
  if (target.scope === 'board' && strict.scope === undefined && target.top === simulation.dutTop &&
      projectFile(root,topSource) === projectFile(root,simulation.topSource))
    throw Error('P4 strict release requires explicit board scope for a shared system DUT');
  if (target.scope === 'ooc' && topSource !== simulation.topSource) throw new Error('OOC receipt must use the signed system DUT source');
  const declarations = topSource && artifact(root,topSource).toString('utf8').replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,'')
    .matchAll(/\bmodule\s+(?:(?:automatic|static)\s+)?([A-Za-z_][\w$]*)/g);
  if (!declarations || !Array.from(declarations,m=>m[1]).includes(target.top))
    throw new Error('P4 strict release missing current top declaration');
  const plan = json(artifact(root,'var/workflow/simulation-preflight.json'));
  const {compiledInputs} = require('../hdl-simulation-preflight.cjs');
  const inputs = compiledInputs(root,simulation,plan.testbench);
  const bound = new Set([...inputs.filter(f => f !== plan.testbench), topSource, ...Object.keys(strict.source_hashes || {})]);
  if (target.scope === 'board') {
    const manifest = target.sourceManifest || simulation.sourceManifest;
    const boardSources = checkBoardCompileScope(root,target,simulation,[],topSource);
    bound.add(manifest);
    for (const name of boardSources) bound.add(name);
  }
  for (const name of bound) {
    if (strict.source_hashes?.[name] !== sha(artifact(root,name))) throw new Error('P4 strict release source changed or unbound: '+name);
  }
  return sha(bytes);
}

// The approved routing profile supplies an independent list of implementation
// inputs. Require its design files to appear in the reviewed board compile set.
function checkBoardCompileScope(root, target, simulation, routeInputs, topSource) {
  const manifest = target.sourceManifest || simulation.sourceManifest;
  const sources = require('../hdl-simulation-preflight.cjs').manifestInputs(root,manifest,true);
  const compiled = new Set(sources.map(name=>projectFile(root,name)));
  if (topSource && !compiled.has(projectFile(root,topSource)))
    throw Error('Board sourceManifest must include the implementation top and its compile inputs');
  const {instances} = require('../hdl-lint/logic-analyzer.cjs');
  const project = fs.realpathSync(root);
  const directories = [...new Set([project,...[...compiled].map(f=>path.dirname(f))])];
  const references = new Set(), units = new Set();
  const definitions = text => [...text.matchAll(/\b(?:module|interface|package)\s+(?:(?:automatic|static)\s+)?([A-Za-z_$][\w$]*)/g)].map(m=>m[1]);
  const svText = text => text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\])*"/g,s=>s[0]==='"' ? s : ' ');
  for (const file of compiled) {
    if (!/\.(?:svh?|vh?)$/i.test(file)) {
      if (/\.(?:xci|xcix|bd|dcp|edif?|edf|ngc)$/i.test(file)) units.add(path.parse(file).name);
      continue;
    }
    const text = svText(fs.readFileSync(file,'utf8'));
    // Includes may be implicit compile inputs. ROM data must be named by the
    // implementation inventory, since changes to its contents change the DUT.
    for (const match of text.matchAll(/^[ \t]*\x60include\s+"([^"\r\n]+)"|\$readmem[hb]\s*\(\s*"([^"\r\n]+)"/gm)) {
      const literal = match[1] ?? match[2];
      const names = [path.dirname(file),...directories].map(dir=>path.relative(project,path.resolve(dir,literal)));
      const candidates = [...new Set(names.map(name=>projectFile(root,name)).filter(Boolean))];
      if (!candidates.length) throw Error('Board sourceManifest cannot resolve implementation dependency: '+literal);
      if (match[2] && !candidates.some(f=>compiled.has(f)))
        throw Error('Board sourceManifest omits ROM input: '+literal);
      if (match[1]) for (const candidate of candidates) compiled.add(candidate);
    }
    const code = text.replace(/"(?:\\.|[^"\\])*"/g,' ');
    for (const name of definitions(code)) units.add(name);
    for (const {type} of instances(code.replace(/\b(?:function|task)\b[\s\S]*?\bend(?:function|task)\b/g,' '))) references.add(type);
    for (const match of code.matchAll(/\b([A-Za-z_$][\w$]*)\s*::/g)) references.add(match[1]);
  }
  for (const name of routeInputs) {
    if (/\.(?:svh?|vh?|vhdl?|xci|xcix|bd|dcp|edif?|edf|ngc|mem|hex|coe|mif)$/i.test(name) &&
        !compiled.has(projectFile(root,name))) throw Error('Board sourceManifest omits approved implementation input: '+name);
  }
  for (const name of units) references.delete(name);
  // A library primitive without a local definition is resolved by the native
  // implementation. A project-owned module/package must come from the manifest,
  // even when both the board list and the approved tool inventory forgot it.
  if (references.size) {
    const pending = [project];
    while (pending.length) {
      const dir = pending.pop();
      for (const entry of fs.readdirSync(dir,{withFileTypes:true})) {
        const file = path.join(dir,entry.name);
        if (entry.isDirectory() && !['.git','.Xil','node_modules','02_sim','var'].includes(entry.name)) pending.push(file);
        if (!entry.isFile() || compiled.has(file) || !/\.(?:svh?|vh?)$/i.test(file)) continue;
        const declared = definitions(svText(fs.readFileSync(file,'utf8')).replace(/"(?:\\.|[^"\\])*"/g,' '));
        const missing = declared.find(name=>references.has(name));
        if (missing) throw Error('Board sourceManifest omits local implementation unit '+missing+' in '+path.relative(project,file));
      }
    }
  }
  return [...compiled].map(file=>path.relative(project,file).split(path.sep).join('/'));
}

function checkRegressionRegistry(root, cases) {
  const registry = json(artifact(root, registryFile));
  // The registry names test entrypoints. Project-controlled paths are never executed by the gate.
  const inputs = Object.create(null);
  const deps = registry.dependencies === undefined ? {} : registry.dependencies;
  if (!deps || typeof deps !== 'object' || Array.isArray(deps) ||
      Object.keys(deps).some(id => !Object.hasOwn(registry.cases || {},id)))
    throw new Error('Regression dependencies must map registered scenario IDs to project files');
  for (const id of cases) {
    const entry = registry.cases?.[id];
    if (!projectFile(root, entry) || !/(?:\.(?:sv|v|vhd|vhdl|py|m|tcl|do|sh|cmd|bat|ps1|c?js|mjs|mk)|(?:^|[/\\])(?:GNUmakefile|Makefile))$/i.test(entry))
      throw new Error('No runnable regression entry registered for ' + id);
    inputs[entry] ??= sha(artifact(root, entry));
    if (Object.hasOwn(deps,id)) {
      if (!Array.isArray(deps[id]) || deps[id].some(file => typeof file !== 'string' || !file.trim()))
        throw new Error('Regression dependencies must be a list of input files for '+id);
      for (const file of deps[id]) inputs[file] ??= sha(artifact(root,file));
    }
  }
  return sha(JSON.stringify([cases.map(id => Object.hasOwn(deps,id)
    ? [id, registry.cases[id],deps[id]] : [id, registry.cases[id]]), inputs]));
}

// A case writer can put its measured result immediately before its coverage marker.
// Only that result's direct evidence list belongs to the named case in a shared log.
function loggedEvidence(lines, p5Digest) {
  const byMarker = new Map();
  let hasIdentity = false;
  for (const [i,line] of lines.entries()) {
    if (/^P5_EVIDENCE\b/.test(line)) {
      if (line !== 'P5_EVIDENCE ' + p5Digest) throw new Error('conflicting P5_EVIDENCE in system log');
      hasIdentity = true;
    }
    const match = /^SYSTEM_COVERAGE ([\w./-]+) (\d+)$/.exec(line);
    if (!match) continue;
    if (!hasIdentity) throw new Error('coverage precedes current P5_EVIDENCE: '+match[1]);
    if (byMarker.has(match[1])) throw new Error('ambiguous coverage records for '+match[1]);
    const measured = {hits:Number(match[2]),evidence:[]};
    byMarker.set(match[1], measured);
    if (!lines[i-1]?.startsWith('{')) continue;
    let row;
    try { row=JSON.parse(lines[i-1]); } catch { throw new Error('invalid JSON before coverage for '+match[1]); }
    for (const key of ['scene','caseId','scenarioId']) {
      if (Object.hasOwn(row,key) && row[key] !== match[1])
        throw new Error('measured '+key+' differs from coverage marker '+match[1]);
    }
    if (!['status','hits','evidence','mismatches'].some(key => Object.hasOwn(row,key))) continue;
    if (typeof row.status !== 'string' || !/^PASS(?:_|$)/.test(row.status) ||
        row.hits !== measured.hits || (row.mismatches !== undefined && row.mismatches !== 0) ||
        (row.evidence !== undefined && !Array.isArray(row.evidence)))
      throw new Error('failed or conflicting measured result for '+match[1]);
    measured.evidence = row.evidence || [];
  }
  return byMarker;
}

function checkSystemRegression(root, receipt, cases, p5Digest, registryDigest) {
  const failures = [];
  if (!/^[a-f0-9]{64}$/.test(p5Digest || '') || receipt?.integration_sha256 !== p5Digest)
    failures.push('P6 is missing the current P5 evidence digest');
  if (receipt?.registry_sha256 !== registryDigest || !registryDigest) failures.push('P6 regression entrypoints changed or unbound');
  if (receipt?.status !== 'PASS' || receipt.mismatches !== 0 || !Number.isSafeInteger(receipt.compared_points) ||
      receipt.compared_points <= 0) failures.push('P6 has no passing comparisons');
  const logs = new Set();
  const readLogs = new Map();
  const digests = new Map();
  for (const id of cases) {
    const run = receipt?.system_runs?.[id];
    if (!run || run.exitCode !== 0 || (run.mismatches !== undefined && run.mismatches !== 0) ||
        (run.status !== undefined && (typeof run.status !== 'string' || !/^PASS(?:_|$)/.test(run.status))) ||
        !Number.isSafeInteger(run.hits) || run.hits <= 0 ||
        typeof run.log !== 'string') { failures.push('Missing actual system run: ' + id); continue; }
    try {
      if (!readLogs.has(run.log)) {
        const bytes = artifact(root, run.log);
        const {decode,nativeFailures} = require('../hdl-simulation-preflight.cjs');
        const text = decode(bytes);
        const lines=text.split(/\r?\n/).map(line=>line.trim().replace(/^#\s+/, '')).filter(Boolean);
        readLogs.set(run.log, {hash:sha(bytes),coverage:loggedEvidence(lines,p5Digest),
          failed:nativeFailures(text,'0').length > 0});
      }
      const log = readLogs.get(run.log);
      const measured = log.coverage.get(id);
      if (log.failed || log.hash !== run.sha256 || measured?.hits !== run.hits)
        throw new Error('log does not confirm this run');
      const reported=new Map();
      if (Object.hasOwn(run,'artifacts')) {
        if (!Array.isArray(run.artifacts)) throw new Error('Invalid system run artifacts');
        for (const ref of run.artifacts) {
          if (typeof ref?.path !== 'string' || !/^[a-f0-9]{64}$/.test(ref.sha256 || '')) throw new Error('Invalid measured artifact reference');
          if (!digests.has(ref.path)) digests.set(ref.path,artifactDigest(root,ref.path));
          if (digests.get(ref.path) !== ref.sha256) throw new Error('Changed measured artifact: '+ref.path);
          reported.set(ref.path,ref.sha256);
        }
      }
      for (const ref of measured.evidence) {
        if (typeof ref?.path!=='string' || !/^[a-f0-9]{64}$/.test(ref.sha256 || ''))
          throw new Error('Invalid measured artifact reference in system log');
        if (reported.get(ref.path)!==ref.sha256) throw new Error('Measured artifact from system log missing or different: '+ref.path);
      }
      logs.add(run.log);
    } catch (e) { failures.push(id + ': ' + e.message); }
  }
  return {ok:!failures.length, failures, cases, logs:[...logs]};
}

function checkSystemPhase(root, stage, {p5Digest, modules = []} = {}) {
  const out = {stage, failures:[]};
  try {
    const design = artifact(root, designFile);
    const profile = json(design);
    const scope = Array.isArray(profile?.checks) ? profile.checks.filter(row => row?.kind === 'scope') : [];
    const scopeSources = [...new Set(scope.map(row => row.file))].map(file => [file,sha(artifact(root,file))]);
    out.loadScopeSha256 = workloadDigest(profile,[scope,scopeSources]);
    if (stage === 'load') {
      const checked = require('../hdl-design-preflight.cjs').checkDesignPreflight(root,
        {checks:scope,notApplicable:{probe:'device probing follows in microarchitecture'}},'design');
      return {...out,scopeSha256:out.loadScopeSha256,ok:checked.ok,failures:checked.failures};
    }
    const simulation = artifact(root, simulationFile);
    const coverage = artifact(root, coverageFile);
    const budgetFiles = new Set();
    function includeBudgetEvidence(value) {
      if(!value || typeof value!=='object') return;
      if(value.basis==='estimate' && value.source?.file) budgetFiles.add(value.source.file);
      if(['slice','whole'].includes(value.basis) && value.measurement) {
        if(value.measurement.report?.file) budgetFiles.add(value.measurement.report.file);
        for(const file of Object.keys(value.measurement.inputs??{})) budgetFiles.add(file);
        if(value.basis==='whole') budgetFiles.add(profile.releaseTarget?.sourceManifest??json(simulation).simulation?.sourceManifest);
      }
      for(const child of Object.values(value)) includeBudgetEvidence(child);
    }
    const { findCapacityLedgers, scheduleInputFiles } = require('./hdl-design-contracts.cjs');
    for (const row of profile.checks ?? []) {
      if (row?.kind !== 'probe' || row.assertions?.some(rule => Object.hasOwn(rule,'contains'))) continue;
      includeBudgetEvidence(row);
      if(row.capacityLedger===true && row.file) budgetFiles.add(row.file);
      if(row.file && row.summaryPrefix!==undefined) {
        const {nativeMetrics}=require('./hdl-design-contracts.cjs');
        const lines=artifact(root,row.file).toString('utf8').replace(/^\uFEFF/,'').split(/\r?\n/);
        for(const line of lines) if(line.startsWith(row.summaryPrefix+' ')) {
          try { if(nativeMetrics(line,row).ledger) budgetFiles.add(row.file); }
          catch { budgetFiles.add(row.file); } // The preflight reports malformed metrics.
        }
      }
      if (row.file && row.summaryPrefix===undefined) {
        try {
          const data=json(artifact(root,row.file));
          if (findCapacityLedgers(data,row.assertions,false).length > 0) {
            budgetFiles.add(row.file);
            includeBudgetEvidence(data);
          }
        } catch { /* checkDesignPreflight handles unreadable probe files */ }
      }
    }
    const budgets = [...budgetFiles];
    const scheduleFiles = profile.scheduleReceipt && Array.isArray(profile.scheduleContract?.inputs)
      ? scheduleInputFiles(profile.scheduleContract,json(artifact(root,profile.scheduleReceipt))) : [];
    const external=new Set([...budgets,profile.scheduleReceipt,...scheduleFiles,
      ...(profile.budgetReuse??[]).flatMap(row=>[row.baseline.file,row.target.file,row.baseline.report?.file])].filter(Boolean));
    if (profile.releaseTarget?.scope === 'board') external.add(profile.releaseTarget.sourceManifest || json(simulation).simulation?.sourceManifest);
    const signed=[design,simulation,coverage].map(sha);
    for(const name of [...external].sort()) signed.push([name,artifactDigest(root,name)]);
    out.scopeSha256 = sha(JSON.stringify(signed));
    const cases = systemCases(json(coverage));
    out.cases = cases;
    const simSpec = json(simulation)?.simulation;
    require('../hdl-simulation-preflight.cjs').checkSignedSpec(simSpec);
    out.releaseTarget = readReleaseTarget(profile);
    if (['design','vectors','integration','result','regression','physical'].includes(stage)) {
      const {checkDesignPreflight,checkFieldSources} = require('../hdl-design-preflight.cjs');
      // Reopen the reviewed inputs on resume. External run records can disappear
      // even if all project files still have the same digest.
      const preflightStage = ['result','regression','physical'].includes(stage) ? 'design' : stage;
      const checked = checkDesignPreflight(root, profile, preflightStage);
      out.budgetEvidence=checked.checks.flatMap(row=>row.budgetEvidence??[]);
      if (checked.scheduleEvidence) {
        out.scheduleEvidence=checked.scheduleEvidence;
        out.scopeSha256=sha(JSON.stringify([signed,checked.scheduleEvidence]));
      }
      out.failures.push(...checked.failures);
      if (!checked.ok && !checked.failures.length) out.failures.push('Design preflight rejected ' + stage);
      out.failures.push(...checkFieldSources(root,profile).failures);
    }
    if (stage !== 'design') out.registrySha256 = checkRegressionRegistry(root, cases);
    if (stage === 'physical') {
      const name = '04_prj/rpt/flow_summary.json';
      const summary = json(artifact(root,name));
      const stageName = summary.stages_run?.includes('route') ? 'route' : 'synth';
      const scope = summary.mode === 'ooc' ? 'ooc' : 'board';
      const checked = require('../hdl-physical-preflight.cjs').checkPhysicalReports(path.dirname(projectFile(root,name)),{
        stage:stageName,scope,part:summary.part,top:summary.top,minWns:0,minWhs:0,requireCdc:true,
        requireSetupInventory:true,stageSummary:summary[stageName]});
      out.failures.push(...checked.failures);
      if (!summary.ok || !['default','ooc'].includes(summary.mode) || !summary.top || !summary.part ||
          checked.metrics.wns !== summary[stageName]?.wns || checked.metrics.whs !== summary[stageName]?.whs)
        out.failures.push('Physical summary differs from native timing or scope');
      if (['LUT','DSP','BRAM','URAM'].some(k=> checked.metrics.resources?.[k] !== summary[stageName]?.[k.toLowerCase()]))
        out.failures.push('Physical summary differs from native utilization');
      out.physical = {scope,stage:stageName,top:summary.top,part:summary.part,wns:checked.metrics.wns,whs:checked.metrics.whs};
    }
    if (stage === 'integration') {
      const scan = require('../hdl-evidence-gate.cjs').checkRedlines(root);
      if (!scan.available || !scan.filesScanned) out.failures.push('Missing design-wide HDL redline scan');
      out.redlines = {files:scan.filesScanned,errors:scan.errorCount,warnings:scan.warningCount};
      for (const row of scan.findings.filter(f => f.severity === 'error'))
        out.failures.push(row.file+':'+row.line+' '+row.rule+' '+row.message);
    }
    if (stage === 'integration' || stage === 'result' || stage === 'regression') {
      const {checkSimulationPreflight, checkSimulationResult} = require('../hdl-simulation-preflight.cjs');
      const sim = stage === 'integration' ? checkSimulationPreflight(root) : checkSimulationResult(root);
      out.failures.push(...sim.failures);
      if (!sim.ok && !sim.failures.length) out.failures.push('System simulation evidence rejected');
      if (sim.profileSha256 !== sha(simulation)) out.failures.push('Simulation profile differs from design review');
      if (stage !== 'integration') {
        out.evidenceSha256 = sim.evidenceSha256;
        out.evidencePath = sim.evidencePath;
        if (!/^[a-f0-9]{64}$/.test(out.evidenceSha256 || '')) out.failures.push('Missing P5 execution digest');
      }
    }
    if (stage === 'regression') {
      if (!p5Digest || p5Digest !== out.evidenceSha256) out.failures.push('P5 changed since execution');
      const bytes = artifact(root, regressionFile);
      const receipt = json(bytes);
      const planned = json(coverage).modules || {};
      const requiredModules = new Set([...Object.keys(planned),...modules]);
      if (!Array.isArray(receipt?.modules) || [...requiredModules].some(mod => !receipt.modules.includes(mod))) out.failures.push('P6 module scope incomplete');
      for (const mod of requiredModules) {
        for (const bin of planned[mod] || []) {
          const id = mod+'/'+bin;
          const measured = receipt.cases?.[id];
          if (measured?.status !== 'PASS' || !Number.isSafeInteger(measured.compared_points) || measured.compared_points <= 0)
            out.failures.push('P6 module coverage missing: '+id);
        }
      }
      for (const [id, row] of Object.entries(receipt.cases ?? {})) {
        if (row?.status !== 'PASS' || (row.mismatches !== undefined && row.mismatches !== 0))
          out.failures.push('P6 failed or contradictory module result: '+id);
      }
      out.failures.push(...checkSystemRegression(root, receipt, cases, p5Digest, out.registrySha256).failures);
      out.regressionSha256 = sha(bytes);
    }
    if (out.releaseTarget && ['integration','result','regression'].includes(stage)) {
      out.strictReleaseSha256 = checkStrictRelease(root,out.releaseTarget,simSpec);
    }
  } catch (e) { out.failures.push(e.message); }
  return {...out, ok:!out.failures.length};
}

module.exports = {checkSystemPhase, checkSystemRegression, checkRegressionRegistry, systemCases, readReleaseTarget, checkStrictRelease, checkBoardCompileScope};
