#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const stateByStage = {
  synth: /^Synthesized$/i, opt: /^(?:Optimized|Opt Design)$/i,
  place: /^(?:(?:Fully )?Placed|Physopt postPlace)$/i, route: /^(?:(?:Fully )?Routed|Physopt postRoute)$/i,
};
const resourceNames = ['LUT', 'DSP', 'BRAM', 'URAM'];

function field(text, name) {
  return text.match(new RegExp(`^\\|\\s*${name}\\s*:\\s*([^\\r\\n]+)`, 'mi'))?.[1].trim();
}

function devicePackage(part) {
  // Timing: "7a100t-csg324"; DRC: "xc7a100tcsg324-2".
  // Versal timing and DRC also differ by trailing speed/temperature grades.
  return part.toLowerCase().replace(/^xc/, '').replace(/-\d[^-]*(?:-.*)?$/, '').replaceAll('-', '');
}

function readTiming(text, pathType = 'Setup') {
  const row = /^\s*WNS\(ns\)[^\n]*WHS\(ns\)[^\n]*\n[^\n]*\n\s*([^\r\n]+)/m.exec(text);
  const values = row?.[1].trim().split(/\s+/).slice(0, 8).map(Number);
  if (!values || values.length !== 8 || !values.every(Number.isFinite)) throw Error('missing design-wide setup/hold table');
  const paths = [];
  for (const block of text.split(/^Slack\s*\(/m).slice(1)) {
    const get = key => block.match(new RegExp(`^\\s*${key}:\\s*(\\S+)`, 'm'))?.[1];
    if (get('Path Type') !== pathType) continue;
    const ns = key => Number.parseFloat(get(key));
    const source = get('Source'), destination = get('Destination');
    const clean = pin => pin?.replace(/\[\d+\]/g, '[]').replace(/<\d+>/g, '<>');
    if (source && destination) paths.push({source, destination, family: `${clean(source)} -> ${clean(destination)}`,
      slack: Number.parseFloat(block.split(':')[1]), requirement: ns('Requirement'), dataDelay: ns('Data Path Delay'),
      logicDelay: Number(block.match(/Data Path Delay:[^\n]+?\(logic ([\d.]+)ns/)?.[1]), levels: Number(get('Logic Levels'))});
  }
  paths.sort((a, b) => a.slack - b.slack);
  const checks = {};
  for (const m of text.matchAll(/checking (no_input_delay|no_output_delay|no_clock|unconstrained_internal_endpoints)\s*\((\d+)\)/g)) checks[m[1]] = Number(m[2]);
  const clocks = Object.fromEntries([...text.matchAll(/^(\S+)\s+\{[\d. +\-]+\}\s+([\d.]+)\s+[\d.]+\s*$/gm)].map(m => [m[1], Number(m[2])]).sort(([a], [b]) => a.localeCompare(b)));
  return {wns: values[0], tns: values[1], failingSetup: values[2], setupTotal: values[3],
    whs: values[4], ths: values[5], failingHold: values[6], holdTotal: values[7], clocks,
    checks, criticalPath: paths[0] ?? null, families: [...new Set(paths.filter(p => p.slack < 0).map(p => p.family))]};
}

function publishSynthTiming(report, checkpoint, output) {
  const bytes = fs.readFileSync(report);
  const text = bytes.toString('utf8');
  const size = fs.statSync(checkpoint).size;
  if (!size || !stateByStage.synth.test(field(text, 'Design State'))) throw Error('expected post-synthesis checkpoint and timing report');
  const timing = {wns:null, tns:null, failing_setup_endpoints:null, whs:null, ths:null,
    failing_hold_endpoints:null, timing_met:null};
  const record = {top:field(text,'Design'), device:field(text,'Device'), stage:'synth', synth_design_completed:true,
    checkpoint:path.resolve(checkpoint), checkpoint_bytes:size, report:path.resolve(report),
    report_sha256:createHash('sha256').update(bytes).digest('hex')};
  try {
    const data = readTiming(text);
    Object.assign(timing,{wns:data.wns, tns:data.tns, failing_setup_endpoints:data.failingSetup, whs:data.whs,
      ths:data.ths, failing_hold_endpoints:data.failingHold});
    if (data.failingSetup || data.failingHold || data.wns < 0 || data.whs < 0 || /^Timing constraints are not met\./m.test(text)) {
      timing.timing_met = false;
    } else if (data.setupTotal > 0 && data.holdTotal > 0 && Object.keys(data.clocks).length &&
               /^All user specified timing constraints are met\./m.test(text)) {
      timing.timing_met = true;
    }
    record.worst_setup = data.criticalPath;
    record.worst_hold = readTiming(text,'Hold').criticalPath;
  } catch (error) {
    // Unclocked resource-only synthesis can legitimately report N/A. Preserve the native report and unknown timing.
    record.timing_diagnostic = error.message;
  }
  const tmp = output + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({...record,...timing}, null, 2) + '\n');
  fs.renameSync(tmp, output);
  return timing;
}

function fullyRouted(text) {
  const counts = ['routable nets', 'fully routed nets', 'nets with routing errors'].map(name =>
    Number(text.match(new RegExp('# of '+name+'\\.*\\s*:\\s*(\\d+)\\s*:', 'i'))?.[1]));
  return counts[0] > 0 && counts[0] === counts[1] && counts[2] === 0;
}

// A route need not pass signoff to supply genuine evidence for a retry.
function readRouteObservation(timing, status, {top, part}) {
  const device = field(timing, 'Device');
  if (!fullyRouted(status) || field(timing, 'Design') !== top || !stateByStage.route.test(field(timing, 'Design State')) ||
      !device || devicePackage(device) !== devicePackage(part) ||
      (/-\d/.test(device) && device.toLowerCase() !== part.toLowerCase())) return null;
  const {wns, tns, whs, failingSetup, clocks, criticalPath} = readTiming(timing);
  const tool = field(timing, 'Tool Version');
  const version = tool?.match(/\bVivado\s+v\.?([\d]+(?:\.[\d]+)+)\b/i)?.[1];
  if (!version || !Object.keys(clocks).length || !Object.values(clocks).every(n => n > 0) || !Number.isSafeInteger(failingSetup) || failingSetup <= 0 ||
      wns >= 0 || tns >= 0 || criticalPath?.slack !== wns) return null;
  return {wns, tns, whs, failingSetup, clocks, family:criticalPath.family, version, tool};
}

function readUtilization(text) {
  const rows = text.split(/\r?\n/).filter(line => line.startsWith('|')).map(line => line.split('|').slice(1, -1).map(x => x.trim()));
  const index = rows.findIndex(cells => cells.includes('Instance') && cells.includes('Total LUTs'));
  if (index < 0 || rows[index + 1]?.[1] !== '(top)') throw Error('missing hierarchical utilization top row');
  const get = name => {
    const i = rows[index].indexOf(name);
    const value = rows[index + 1][i];
    return /^\d+$/.test(value) ? Number(value) : null;
  };
  const r36 = get('RAMB36'), r18 = get('RAMB18');
  const resources = {LUT: get('Total LUTs'), DSP: get('DSP Blocks'), BRAM: r36 === null || r18 === null ? null : r36 + r18 / 2,
    URAM: rows[index].includes('URAM') ? get('URAM') : 0, FF: get('FFs'), SRL: get('SRLs'), RAMB36: r36, RAMB18: r18};
  if (Object.values(resources).some(v => v === null)) throw Error('incomplete native utilization columns');
  return resources;
}

function readCdc(text) {
  if (!/^CDC Report\s*$/mi.test(text)) throw Error('missing CDC report header');
  const counts = {critical:0, warning:0};
  if (/^All paths are Safely Timed\.\s*$/mi.test(text)) return counts;
  const rows = [...text.matchAll(/^\s*\|?\s*CDC-\d+\s*\|?\s+(Critical|Warning|Info)\s*\|?\s+(\d+)\b/gmi)];
  if (!rows.length) throw Error('missing CDC severity/count summary');
  for (const [,level,count] of rows) {
    if (level.toLowerCase() !== 'info') counts[level.toLowerCase()] += Number(count);
  }
  return counts;
}

function readBusSkew(reportBytes, contractFile) {
  const text = reportBytes.toString('utf8');
  const raw = fs.readFileSync(contractFile);
  const contract = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''));
  if (!Array.isArray(contract) || !contract.length) throw Error('expected a nonempty bus skew contract');
  const expected = new Map();
  for (const group of contract) {
    if (typeof group?.endpoint !== 'string' || !group.endpoint.trim() || /[\s\0]/.test(group.endpoint) ||
        expected.has(group.endpoint) || !Number.isSafeInteger(group.endpoints) || group.endpoints < 2 ||
        !Number.isFinite(group.requirement_ns) || group.requirement_ns <= 0) throw Error('invalid bus skew contract group');
    expected.set(group.endpoint, group);
  }
  const blocks = text.split(/^Id:\s*(\d+)[ \t]*\r?$/gm);
  if (!/^Bus Skew Report\s*$/m.test(blocks[0]) || blocks.length !== 1 + 2*expected.size)
    throw Error('missing or extra native bus skew constraints');
  const stamp = bytes => createHash('sha256').update(bytes).digest('hex');
  const metrics = {contract_sha256:stamp(raw), report_sha256:stamp(reportBytes), groups:[]};
  const seen = new Set();
  for (let i=1; i<blocks.length; i+=2) {
    const id = blocks[i], block = blocks[i+1];
    const requirement = Number(block.match(/^Requirement:[ \t]*([\d.]+)ns[ \t]*\r?$/m)?.[1]);
    const endpoints = Number(block.match(/^Endpoints:[ \t]*(\d+)[ \t]*\r?$/m)?.[1]);
    const table = /^From Clock[ \t]+To Clock[^\n]*Actual\(ns\)\s+Slack\(ns\)[ \t]*\r?\n[- \t]+\r?\n([^\r\n]+(?:\r?\n[^\r\n]+)*)/m.exec(block)?.[1];
    if (seen.has(id) || !/^set_bus_skew\b/m.test(block) || !table || !Number.isFinite(requirement) || !Number.isSafeInteger(endpoints))
      throw Error('incomplete bus skew constraint '+id);
    seen.add(id);
    let label, worst = Infinity, maxActual = -Infinity;
    // Vivado wraps long endpoint and reference pins onto continuation lines.
    const cells = table.trim().split(/\s+/);
    if (cells.length % 7) throw Error('invalid native bus skew measurement '+id);
    for (let offset=0; offset<cells.length; offset+=7) {
      const [fromPin,toPin,corner,delay,margin] = cells.slice(offset+2,offset+7);
      if (!/^(Slow|Fast)$/.test(corner) || !/^\d+(?:\.\d+)?$/.test(delay) || !/^-?\d+(?:\.\d+)?$/.test(margin))
        throw Error('invalid native bus skew measurement '+id);
      const pins = [fromPin,toPin], actual = Number(delay), slack = Number(margin);
      const matches = [...expected.keys()].filter(key => pins.every(pin => {
        const name = '/'+pin, prefix = '/'+key;
        return name.endsWith(prefix) || name.includes(prefix+'[') || name.includes(prefix+'/');
      }));
      if (matches.length !== 1 || (label && label !== matches[0])) throw Error('unexpected or ambiguous bus skew endpoints for '+id);
      label = matches[0];
      if (!Number.isFinite(actual) || !Number.isFinite(slack) || slack < 0 || actual > requirement ||
          Math.abs(requirement-actual-slack) > 0.002) throw Error('failed native bus skew measurement for '+label);
      worst = Math.min(worst,slack); maxActual = Math.max(maxActual,actual);
    }
    const group = expected.get(label);
    if (endpoints !== group.endpoints || requirement !== group.requirement_ns || /Slack \(VIOLATED\)/i.test(block))
      throw Error('bus skew coverage or requirement mismatch for '+label);
    metrics.groups.push({endpoint:label,endpoints,requirement_ns:requirement,actual_ns:maxActual,slack_ns:worst});
    expected.delete(label);
  }
  return metrics;
}

function checkPhysicalReports(reportsDir, options = {}) {
  const {stage = 'synth', scope, limits = {}} = options;
  const failures = [], metrics = {};
  let design, device, criticalPath = null, families = [];
  const report = (suffix, header = true, raw = false) => {
    const name = `${stage}_${suffix}.rpt`;
    const bytes = fs.readFileSync(path.join(reportsDir, name));
    const data = bytes.toString('utf8');
    if (!data.trim()) throw Error(`empty ${name}`);
    if (header) {
      const state = field(data, 'Design State'), top = field(data, 'Design'), part = field(data, 'Device');
      if (!stateByStage[stage].test(state) || !top || !part) throw Error(`${name}: incomplete or wrong design state (${state})`);
      if ((design && top !== design) || (options.top && top !== options.top)) throw Error(`${name}: different top ${top}`);
      // Timing reports can omit speed/temperature grades. Match the exact device and package tokens.
      const packageId = devicePackage(part);
      if (device && packageId !== device) throw Error(`${name}: different device/package ${part}`);
      if (options.part && (devicePackage(options.part) !== packageId ||
          (/-\d/.test(part) && part.toLowerCase() !== options.part.toLowerCase()))) throw Error(`${name}: unexpected part ${part}`);
      design = top; device = packageId;
    }
    return raw ? bytes : data;
  };
  const attempt = fn => { try { fn(); } catch (e) { failures.push(e.message); } };
  if (!Object.hasOwn(stateByStage, stage) || !['board', 'ooc'].includes(scope)) {
    return {pass: false, stage, scope, failures: ['expected valid stage and explicit board/ooc scope'], metrics, criticalPath, families};
  }
  attempt(() => {
    const parsed = readTiming(report('timing_summary'));
    ({criticalPath, families} = parsed);
    const {checks} = parsed;
    Object.assign(metrics, {wns: parsed.wns, tns: parsed.tns, whs: parsed.whs, failingSetup: parsed.failingSetup, failingHold: parsed.failingHold, clocks:parsed.clocks, checks});
    for (const key of ['no_clock', 'unconstrained_internal_endpoints', ...(scope === 'board' ? ['no_input_delay', 'no_output_delay'] : [])]) {
      if (checks[key] !== 0) failures.push(`check_timing ${key}=${checks[key] ?? 'missing'}`);
    }
    for (const [key, value] of [['wns', options.minWns], ['whs', options.minWhs]]) {
      const threshold = stage === 'route' ? Math.max(0, value ?? 0) : value;
      if (threshold !== undefined && (!Number.isFinite(threshold) || metrics[key] < threshold)) failures.push(`${key}=${metrics[key]} ns below ${threshold}`);
    }
    if (stage !== 'route' && metrics.wns < 0) {
      if (!criticalPath || !Number.isFinite(criticalPath.requirement) || !Number.isFinite(criticalPath.logicDelay)) failures.push('missing critical setup path budget and logic delay');
      else if (criticalPath.slack < -criticalPath.requirement && criticalPath.logicDelay > criticalPath.requirement) failures.push(`logic delay ${criticalPath.logicDelay} ns exceeds ${criticalPath.requirement} ns budget with over one period of negative slack; review RTL pipeline`);
    }
  });
  attempt(() => {
    const drc = report('drc');
    const total = drc.match(/Violations found:\s*(\d+)/i);
    if (!total) throw Error('missing DRC summary');
    let seen = 0;
    for (const row of drc.matchAll(/^\|\s*([\w-]+)\s*\|\s*([^|]+?)\s*\|[^|\r\n]*\|\s*(\d+)\s*\|\s*$/gm)) {
      seen += Number(row[3]);
      if (Number(row[3]) && /^(Error|Critical Warning)$/i.test(row[2]) && !(scope === 'ooc' && /^(UCIO-1|NSTD-[12])$/.test(row[1]))) failures.push(`DRC ${row[1]} ${row[2]} (${row[3]})`);
    }
    if (seen !== Number(total[1])) failures.push('incomplete DRC summary rows');
    const pin = drc.match(/contains ([\d,]+) unplaced [^\n.]*? ports while [^\n.]*? has ([\d,]+) remaining available/i);
    if (pin) metrics.packagePins = {requested: Number(pin[1].replaceAll(',', '')), available: Number(pin[2].replaceAll(',', ''))};
  });
  if (stage === 'synth' || stage === 'route' || Object.keys(limits).length || fs.existsSync(path.join(reportsDir, `${stage}_utilization.rpt`))) attempt(() => {
    metrics.resources = readUtilization(report('utilization'));
    for (const [key, max] of Object.entries(limits)) {
      if (!resourceNames.includes(key) || !Number.isFinite(max) || max < 0 || metrics.resources[key] == null) failures.push(`invalid or missing resource budget evidence for ${key}`);
      else if (metrics.resources[key] > max) failures.push(`${key}=${metrics.resources[key]} exceeds ${max}`);
    }
  });
  if (stage === 'route') attempt(() => {
    const status = report('status', false);
    if (!fullyRouted(status)) failures.push('route status incomplete or contains routing errors');
  });
  if (stage === 'route' && options.busSkewContract) attempt(() => {
    metrics.busSkew = readBusSkew(report('bus_skew', true, true), options.busSkewContract);
  });
  if (options.requireCdc) attempt(() => {
    metrics.cdc = readCdc(report('cdc'));
    if (metrics.cdc.critical) failures.push(`CDC critical=${metrics.cdc.critical}`);
  });
  return {pass: failures.length === 0, stage, scope, design, device, failures, metrics, criticalPath, families};
}

function main(argv, retryOnly = false) {
  const options = {limits: {}};
  let reports, previous, family;
  for (let i = 0; i < argv.length;) {
    const key = argv[i++];
    if (key === '--require-cdc') { options.requireCdc = true; continue; }
    const value = argv[i++];
    if (value === undefined || value.startsWith('--')) throw Error(`missing value for ${key}`);
    if (key === '--reports') reports = value;
    else if (key === '--bus-skew-contract') options.busSkewContract = value;
    else if (['--stage', '--scope', '--part', '--top'].includes(key)) options[key.slice(2)] = value;
    else if (key === '--min-wns' || key === '--min-whs') {
      if (!value.trim() || !Number.isFinite(Number(value))) throw Error(`invalid ${key}`);
      options[key === '--min-wns' ? 'minWns' : 'minWhs'] = Number(value);
    } else if (key === '--limit') {
      const [name, max] = value.split('=');
      if (!resourceNames.includes(name) || !/^\d+(?:\.\d+)?$/.test(max) || value.split('=').length !== 2) throw Error(`invalid resource limit ${value}`);
      options.limits[name] = Number(max);
    } else if (key === '--previous-reports') previous = value;
    else if (key === '--retry-family') family = value;
    else throw Error(`unknown option ${key}`);
  }
  if (!reports || !options.scope) throw Error('expected --reports DIR --scope board|ooc');
  const result = checkPhysicalReports(reports, options);
  if (retryOnly || previous || family) {
    if (!previous || !family) throw Error('compare retries with --previous-reports DIR and --retry-family FAMILY');
    const baseline = checkPhysicalReports(previous, options);
    let reason;
    if (!Number.isFinite(result.metrics.wns) || !Number.isFinite(baseline.metrics.wns) || !Object.keys(baseline.metrics.clocks ?? {}).length ||
        JSON.stringify(baseline.metrics.clocks) !== JSON.stringify(result.metrics.clocks) || baseline.device !== result.device ||
        baseline.design !== result.design || !baseline.families.includes(family)) reason = 'missing retry family or mismatched baseline clock, design or device';
    else if (result.families.includes(family) && !(result.metrics.wns > baseline.metrics.wns || result.metrics.tns > baseline.metrics.tns || result.metrics.failingSetup < baseline.metrics.failingSetup)) reason = 'retry did not improve WNS, TNS or failing endpoints; change hypothesis before another implementation';
    if (retryOnly) return {pass: !reason, stage: options.stage ?? 'synth', family, failures:reason ? [reason] : []};
    if (reason) result.failures.push(reason);
    result.pass = result.failures.length === 0;
  }
  return result;
}

module.exports = {checkPhysicalReports, readRouteObservation, fullyRouted, readTiming, field, devicePackage};
if (require.main === module) {
  try {
    const argv = process.argv.slice(2);
    if (argv.length === 4 && argv[0] === '--tcl-synth-timing') {
      const timing = publishSynthTiming(...argv.slice(1));
      console.log(Object.entries(timing).map(([key,value]) => key + ' ' + String(value)).join(' '));
    } else if (argv.length === 2 && ['--tcl-resources','--tcl-cdc'].includes(argv[0])) {
      const parsed = (argv[0] === '--tcl-cdc' ? readCdc : readUtilization)(fs.readFileSync(argv[1], 'utf8'));
      console.log(Object.entries(parsed).flatMap(([k, v]) => [k.toLowerCase(), v]).join(' '));
    } else {
      const result = argv[0] === '--retry-only' ? main(argv.slice(1), true) : main(argv);
      console.log(JSON.stringify(result));
      process.exitCode = result.pass ? 0 : 1;
    }
  } catch (error) { console.error(error.message); process.exitCode = 2; }
}
