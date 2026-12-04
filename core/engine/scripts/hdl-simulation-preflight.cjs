#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {isDeepStrictEqual} = require('node:util');
const {projectFile,expandLocalSources} = require('./lib/hdl-phase-readiness.cjs');

const profilePath = '06_doc/simulation-profile.json';
const defaultPlan = 'var/workflow/simulation-preflight.json';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const identifier = value => typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_.]*$/.test(value);

function fileBytes(root, name) {
  const file = projectFile(root, name);
  if (!file) throw Error('missing, empty or outside project: ' + name);
  return fs.readFileSync(file);
}

function decode(bytes) {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf16le' : 'utf8';
  return bytes.toString(encoding).replace(/^\uFEFF/, '');
}

function record(lines, prefix) {
  const matches = lines.filter(line => line.startsWith(prefix + ' '));
  if (matches.length !== 1) throw Error('expected one native ' + prefix + ' record; observed ' + matches.length);
  return JSON.parse(matches[0].slice(prefix.length + 1));
}

// The tool's exit receipt and the simulator's transcript are independent. PowerShell
// redirection on Windows may write UTF-16LE; source echoes in Tcl are not failures.
function nativeFailures(log, exitText) {
  const failures = [];
  if (!/^0$/.test(String(exitText).trim())) failures.push('native tool exit ' + String(exitText).trim().slice(0, 80));
  const lines = log.split(/\r?\n/);
  const fatal = lines.find(line =>
    /^\s*(?:#\s*)?(?:(?:\*\*\s*)?(?:fatal(?: error)?|error)(?:\s*[:(]|\s+\[)|(?:\[\d+\]\s+)?%(?:error|fatal)\b|RESULT:\s*\**\s*FAIL\b|assertion failed\b)/i.test(line)
    || /\b(?:errors|mismatches)\s*[:=]\s*0*[1-9]\d*\b|\b0*[1-9]\d*\s+(?:errors|mismatches)\b(?!\s*[:=])/i.test(line)
    || /^\s*%Warning(?:-[\w-]+)?:.*\$readmem\s+file not found\b/i.test(line)
    || /(?:readmem[hb]|memory file).*(?:could not|cannot|failed|unable|not found|no such)|(?:cannot|unable|failed|could not).*open.*(?:\.mem|\.hex|readmem)/i.test(line));
  if (fatal) failures.push('native diagnostic: ' + fatal.trim().slice(0, 400));
  // This XSim diagnostic means an implicit net already existed at the first use.
  // Keep every distinct declaration and its source location, even on exit zero.
  const implicitNets = lines.filter(line => /^\s*WARNING:\s*\[VRFC 10-2938\]/i.test(line));
  for (const warning of new Set(implicitNets.map(line => line.trim()))) failures.push('native diagnostic: ' + warning);
  return failures;
}

function romMapping(item) {
  return typeof item === 'string' ? {source:item, staged:item} : {source:item?.source, staged:item?.staged};
}

function checkSignedSpec(spec) {
  if (!object(spec) || !object(spec.parameters) || !Array.isArray(spec.metrics) || !spec.metrics.length
      || typeof spec.sourceManifest !== 'string' || !spec.sourceManifest.trim() || path.isAbsolute(spec.sourceManifest)
      || typeof spec.topSource !== 'string' || !spec.topSource.trim() || path.isAbsolute(spec.topSource)
      || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(spec.dutTop ?? '')
      || !Array.isArray(spec.roms) || spec.roms.some(item => Object.values(romMapping(item)).some(name => typeof name !== 'string' || !name))
      || (spec.probes !== undefined && (!Array.isArray(spec.probes) || !spec.probes.every(identifier)))
      || !identifier(spec.successMarker) || spec.successMarker.startsWith('HARNESS_')) {
    throw Error('signed simulation profile requires sourceManifest, topSource, dutTop, parameters, ROMs, metrics and a native successMarker');
  }
  const names = new Set();
  for (const metric of spec.metrics) {
    if (!metric || !identifier(metric.name) || names.has(metric.name)
        || !['count', 'transfer'].includes(metric.kind)
        || (metric.min === undefined && metric.max === undefined)
        || (metric.min !== undefined && !Number.isFinite(metric.min))
        || (metric.max !== undefined && !Number.isFinite(metric.max))
        || (metric.min !== undefined && metric.max !== undefined && metric.min > metric.max)) {
      throw Error('invalid or duplicate signed metric: ' + metric?.name);
    }
    names.add(metric.name);
    if (metric.kind === 'transfer' && (!Array.isArray(metric.handshakes) || !metric.handshakes.length
       || !metric.handshakes.every(h => h && identifier(h.valid) && identifier(h.ready) && h.valid !== h.ready))) {
      throw Error(metric.name + ': transfer metric requires native valid/ready pairs');
    }
  }
}

function manifestInputs(root, manifest, implementation = false) {
  // Consume the resolved compile list used by the launcher. Unsupported switches,
  // nested command files or dynamic include paths must be flattened by the tool adapter.
  return decode(fileBytes(root,manifest)).split(/\r?\n/).map(s => s.trim())
    .filter(line => line && !line.startsWith('#') && !line.startsWith('//'))
    .map(line => line.replace(/^"(.*)"$/,'$1')).map(name => {
      const local = path.isAbsolute(name) ? path.relative(root,name) : name;
      const actual = projectFile(root,local);
      if (!actual || (!implementation && !/\.(sv|v|vh|svh)$/i.test(local))) throw Error('unresolved ' + (implementation ? 'implementation' : 'simulation') + ' compile input: ' + name);
      return path.relative(fs.realpathSync(root),actual).split(path.sep).join('/');
    });
}

function compiledInputs(root, spec, testbench) {
  const listed = manifestInputs(root, spec.sourceManifest);
  const top = projectFile(root,spec.topSource);
  if (!top || top === projectFile(root,testbench) || !listed.some(name => projectFile(root,name) === top)) {
    throw Error('compile manifest does not contain the signed product top separately from the testbench');
  }
  const topCode = decode(fileBytes(root,spec.topSource)).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,'');
  if (!new RegExp('\\bmodule\\s+(?:(?:automatic|static)\\s+)?' + spec.dutTop + '\\b').test(topCode)) {
    throw Error('signed product module ' + spec.dutTop + ' missing from ' + spec.topSource);
  }
  return expandLocalSources(root,[...listed,testbench]).concat(spec.sourceManifest);
}

function checkRoms(root, workDir, roms, hashes, failures) {
  if (typeof workDir !== 'string' || path.isAbsolute(workDir)
      || !Array.isArray(roms)) throw Error('plan requires workDir and roms (use [] for no ROM)');
  const dir = fs.realpathSync(path.resolve(root, workDir));
  const relative = path.relative(fs.realpathSync(root), dir);
  if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep) || !fs.statSync(dir).isDirectory()) {
    throw Error('simulation workDir outside project or not a directory');
  }
  const staged = new Set();
  for (const entry of roms) {
    try {
      const {source, staged: name} = entry;
      if (staged.has(name)) throw Error('duplicate ROM destination: ' + name);
      staged.add(name);
      const sourceHash = sha(fileBytes(root, source));
      const destination = projectFile(dir, name);
      if (!destination || sha(fs.readFileSync(destination)) !== sourceHash) {
        throw Error('staged ROM missing or differs from source: ' + name);
      }
      hashes.push(['rom', source, name, sourceHash]);
    } catch (error) { failures.push(error.message); }
  }
}

// This narrow check recognizes the silent compound $fatal idiom in a signed
// metric's own end-of-run assertion. A split assertion or failure branch which
// emits its operand values is checked behaviorally by the short diagnostic probe.
function silentMetricAssertions(source, names) {
  const text = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ' ');
  const failures = [];
  for (const match of text.matchAll(/\bif\s*\(([^;]*?)\)\s*\$fatal\s*\(\s*\d+\s*,\s*"([^"]*)"\s*\)\s*;/g)) {
    const expression = match[1];
    if (!expression.includes('||')) continue;
    const operands = new Set(expression.match(/[A-Za-z_][A-Za-z0-9_]*/g));
    const affected = names.filter(name => operands.has(name));
    if (affected.length) failures.push('compound $fatal omits values for ' + affected.join(', ') + ': ' + match[2]);
  }
  return failures;
}

function simulationInputs(root, planPath, result) {
  const profile = fileBytes(root, profilePath);
  result.profileSha256 = sha(profile);
  const spec = JSON.parse(decode(profile)).simulation;
  checkSignedSpec(spec);
  const planBytes = fileBytes(root, planPath);
  const plan = JSON.parse(decode(planBytes));
  if (!isDeepStrictEqual(plan.parameters, spec.parameters)) result.failures.push('launch parameters differ from signed profile');
  if (!Array.isArray(plan.inputs) || !plan.inputs.length || !plan.inputs.includes(plan.testbench)) {
    throw Error('plan inputs must include the actual testbench and elaboration/launch inputs');
  }
  const romList = list => list.map(item => JSON.stringify(romMapping(item))).sort();
  if (!Array.isArray(plan.roms) || !isDeepStrictEqual(romList(plan.roms), romList(spec.roms))) {
    result.failures.push('ROM staging list differs from signed inventory');
  }
  const hashes = [['profile', result.profileSha256], ['plan', sha(planBytes)]];
  const files = new Set([...plan.inputs,...compiledInputs(root,spec,plan.testbench)]);
  for (const input of [...files].sort()) hashes.push(['input', input, sha(fileBytes(root, input))]);
  checkRoms(root, plan.workDir, plan.roms, hashes, result.failures);
  result.failures.push(...silentMetricAssertions(decode(fileBytes(root, plan.testbench)), spec.metrics.map(m => m.name)));
  result.inputSha256 = sha(JSON.stringify(hashes));
  return {plan, spec};
}

function checkTransferSamples(lines, metric, failures) {
  // One all-accepted sample plus one isolated backpressure sample per reader.
  // This distinguishes simultaneous accepted transfers from both readers busy.
  const samples = lines.filter(line => line.startsWith('HARNESS_SAMPLE ')).map(line => JSON.parse(line.slice(15)))
    .filter(row => row.metric === metric.name);
  const witnessed = new Set();
  for (const row of samples) {
    const signals = row.signals;
    const pairs = metric.handshakes;
    if (!object(signals) || !pairs.every(({valid, ready}) => [0, 1].includes(signals[valid]) && [0, 1].includes(signals[ready]))
        || !Number.isSafeInteger(row.before) || !Number.isSafeInteger(row.after)) {
      failures.push(metric.name + ': invalid native handshake sample');
      continue;
    }
    const accepted = pairs.map(({valid, ready}) => Boolean(signals[valid] && signals[ready]));
    if (row.after - row.before !== Number(accepted.every(Boolean))) failures.push(metric.name + ': counter differs from actual valid/ready transfers');
    if (accepted.every(Boolean)) witnessed.add('accepted');
    for (let i = 0; i < pairs.length; i++) {
      if (signals[pairs[i].valid] && !signals[pairs[i].ready] && accepted.every((value, j) => j === i || value)) witnessed.add(i);
    }
  }
  if (witnessed.size !== metric.handshakes.length + 1) failures.push(metric.name + ': missing short accept/backpressure comparisons');
}

function nativeReport(root, descriptor) {
  const bytes = fileBytes(root, descriptor.log);
  const exit = fileBytes(root, descriptor.exit);
  const log = decode(bytes);
  return {log, problems:nativeFailures(log,decode(exit)), hashes:[sha(bytes),sha(exit)]};
}

function inspectTranscript(root, descriptor, spec, result, smoke) {
  const {log, problems, hashes} = nativeReport(root,descriptor);
  const lines = log.split(/\r?\n/).map(line => line.trim().replace(/^#\s+/, ''));
  result.failures.push(...problems);
  const identities = lines.filter(line => /^HARNESS_INPUTS\b/.test(line));
  if (!identities.includes('HARNESS_INPUTS ' + result.inputSha256)) {
    result.failures.push('native run does not bind current inputs');
  } else if (new Set(identities).size > 1) {
    result.failures.push('native transcript contains conflicting HARNESS_INPUTS records');
  }
  if (!isDeepStrictEqual(record(lines, 'HARNESS_PROFILE'), spec.parameters)) result.failures.push('executed parameters differ from signed profile');
  const values = record(lines, smoke ? 'HARNESS_DIAGNOSTIC' : 'HARNESS_METRICS');
  for (const metric of spec.metrics) {
    const value = values?.[metric.name];
    if (!Number.isFinite(value)) result.failures.push(metric.name + ': missing observed value');
    else if (!smoke && (value < (metric.min ?? -Infinity) || value > (metric.max ?? Infinity))) {
      result.failures.push(metric.name + ': observed ' + value + ', expected [' + (metric.min ?? '-inf') + ', ' + (metric.max ?? 'inf') + ']');
    }
    if (smoke && metric.kind === 'transfer') checkTransferSamples(lines, metric, result.failures);
  }
  if (smoke) {
    for (const id of spec.probes ?? []) {
      if (!identifier(id) || !lines.includes('HARNESS_PROBE_PASS ' + id)) result.failures.push('missing directed probe: ' + id);
    }
  }
  const marker = smoke ? 'HARNESS_SMOKE_PASS' : spec.successMarker;
  if (!lines.some(line => line.split(/\s+/)[0] === marker)) result.failures.push('missing native completion marker ' + marker);
  return hashes;
}

function check(root, planPath, stage) {
  const result = {ok: false, failures: [], profileSha256: null};
  try {
    const {spec, plan} = simulationInputs(root, planPath, result);
    if (stage !== 'inputs') {
      // Optional compiler and elaborator reports use the same {log, exit} form as smoke and run.
      const builds = ['compile','elaborate'].filter(stage => Object.hasOwn(plan,stage));
      const names = [plan.smoke,plan.run,...builds.map(stage => plan[stage])].flatMap(report => [report?.log,report?.exit]);
      if (names.some(name => typeof name !== 'string' || !name) || new Set(names.map(name => projectFile(root,name) || path.resolve(root,name))).size !== names.length) {
        throw Error('short probe, long run and declared build reports require separate native evidence files');
      }
      const buildHashes = [];
      for (const build of builds) {
        try {
          const {problems,hashes} = nativeReport(root,plan[build]);
          result.failures.push(...problems.map(message => `${build} (${plan[build].log}): ${message}`));
          buildHashes.push([build,...hashes]);
        } catch (err) { result.failures.push(`${build}: ${err.message}`); }
      }
      let smoke;
      try { smoke = inspectTranscript(root, plan.smoke, spec, result, true); }
      catch (err) { result.failures.push('short probe: ' + err.message); }
      if (stage === 'result') {
        const run = inspectTranscript(root, plan.run, spec, result, false);
        result.evidencePath = plan.run.log;
        if (!result.failures.length) result.evidenceSha256 = sha(JSON.stringify([result.inputSha256, ...buildHashes, smoke, run]));
      }
    }
  } catch (err) { result.failures.push(err.message); }
  result.ok = result.failures.length === 0;
  return result;
}

const checkSimulationPreflight = (root, plan = defaultPlan) => check(root, plan, 'before');
const checkSimulationResult = (root, plan = defaultPlan) => check(root, plan, 'result');
const simulationFingerprint = (root, plan = defaultPlan) => check(root, plan, 'inputs');
module.exports = {checkSimulationPreflight, checkSimulationResult, simulationFingerprint,
  nativeFailures, silentMetricAssertions, checkRoms, checkSignedSpec, compiledInputs, manifestInputs, decode};

if (require.main === module) {
  const {parseArgs} = require('node:util');
  try {
    const {values} = parseArgs({options: {'project-root': {type:'string', default:'.'}, plan:{type:'string',default:defaultPlan},
      fingerprint:{type:'boolean'}, result:{type:'boolean'}}});
    if (values.fingerprint && values.result) throw Error('choose one stage');
    const report = check(values['project-root'], values.plan, values.fingerprint ? 'inputs' : values.result ? 'result' : 'before');
    console.log(JSON.stringify(report));
    process.exitCode = report.ok ? 0 : 1;
  } catch (err) { console.error(err.message); process.exitCode = 2; }
}
