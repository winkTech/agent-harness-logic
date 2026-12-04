'use strict';

// Checks selected at design signoff. All paths are relative to the project;
// the caller pins the profile digest, so a later phase cannot relax a limit.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { projectFile } = require('./lib/hdl-phase-readiness.cjs');
const { checkCapacityDocument, checkRates, checkSchedule, checkReuse } = require('./lib/hdl-design-contracts.cjs');

const groups = {
  design: ['scope', 'probe'],
  vectors: ['oracle', 'vector'],
  integration: ['service', 'instance', 'port', 'slices'],
};

function requireThat(condition, message) {
  if (!condition) throw Error(message);
}
function nonempty(rows, label) {
  requireThat(Array.isArray(rows) && rows.length > 0, 'missing ' + label);
  return rows;
}
function string(value, label) {
  requireThat(typeof value === 'string' && value.trim(), 'invalid ' + label);
  return value;
}
function keyAt(object, keys) {
  requireThat(Array.isArray(keys), 'expected JSON key path');
  for (const key of keys) {
    requireThat((typeof key === 'string' || Number.isSafeInteger(key)) && object != null &&
      Object.hasOwn(object, key), 'missing JSON field ' + JSON.stringify(keys));
    object = object[key];
  }
  return object;
}
function projectReader(root) {
  const cache = new Map();
  return name => {
    if (!cache.has(name)) {
      const file = projectFile(root, name);
      requireThat(file, 'missing or outside project: ' + name);
      const bytes = fs.readFileSync(file);
      let json;
      const text = bytes.toString('utf8').replace(/^\uFEFF/, '');
      cache.set(name, { file, text, json: () => json ??= JSON.parse(text),
        hash: () => createHash('sha256').update(bytes).digest('hex') });
    }
    return cache.get(name);
  };
}

function checkValues(read, row, profile) {
  const doc = read(row.file);
  let budgetEvidence;
  const options={assertions:row.assertions,explicitLedger:row.capacityLedger===true,
    reuse:profile.budgetReuse,ledgerId:row.id,read,profile,owner:row};
  if (row.kind === 'probe' && !row.summaryPrefix && !row.assertions?.some(rule => Object.hasOwn(rule,'contains'))) {
    const data = doc.json();
    if (data || row.capacityLedger === true) {
      budgetEvidence=checkCapacityDocument(data,options);
    }
  }
  let metrics;
  if (row.summaryPrefix !== undefined) {
    const fatal = doc.text.match(/^\s*(?:#\s*)?(?:\*\*\s*)?(?:fatal\b|error:|RESULT:\s*FAIL\b)[^\r\n]*/im);
    requireThat(!fatal, 'native probe: ' + fatal?.[0].trim().slice(0,240));
    const prefix = string(row.summaryPrefix,'native summary marker');
    const lines = doc.text.split(/\r?\n/).filter(line=>line.startsWith(prefix+' '));
    requireThat(lines.length === 1, 'missing or ambiguous native summary '+prefix);
    const parsed=require('./lib/hdl-design-contracts.cjs').nativeMetrics(lines[0],row);
    metrics=parsed.metrics;
    if(parsed.ledger) budgetEvidence=checkCapacityDocument(parsed.ledger,options);
  }
  for (const rule of nonempty(row.assertions, 'measured assertions')) {
    if (Object.hasOwn(rule, 'contains')) {
      requireThat(row.kind === 'scope' && doc.text.includes(string(rule.contains, 'scope text')),
        'missing signed scope text ' + rule.contains);
      continue;
    }
    const value = keyAt(metrics ?? doc.json(), nonempty(rule.path, 'field path'));
    const key = rule.path.join('.');
    if (Object.hasOwn(rule, 'equals')) {
      requireThat(['number', 'string', 'boolean'].includes(typeof rule.equals) &&
        value === rule.equals, key + ': expected ' + rule.equals + ', got ' + value);
    } else {
      requireThat((Object.hasOwn(rule, 'min') || Object.hasOwn(rule, 'max')) &&
        Number.isFinite(value), key + ': missing numeric measurement or limits');
      for (const [bound, satisfies] of [['min', value >= rule.min], ['max', value <= rule.max]]) {
        if (Object.hasOwn(rule, bound)) requireThat(Number.isFinite(rule[bound]) && satisfies,
          key + ': ' + value + ' violates ' + bound + ' ' + rule[bound]);
      }
    }
  }
  if(budgetEvidence?.length) return {budgetEvidence};
}

// Check the direct production call boundary. An explicit list prevents a
// debug call with a TX mode, length or start index from satisfying the gate.
function checkOracle(read, row) {
  requireThat(/^[A-Za-z_]\w*$/.test(string(row.callee, 'callee')), 'invalid callee');
  const args = row.arguments && nonempty(row.arguments, 'receiver arguments').map(arg => string(arg, 'argument')).join(',');
  const forbidden = row.forbiddenIdentifiers ?? [];
  requireThat(Array.isArray(forbidden) && forbidden.every(id=>typeof id === 'string' && /^[A-Za-z_]\w*$/.test(id)) &&
    (args || forbidden.length), 'missing receiver input policy');
  let source = read(row.file).text;
  source = source.replace(/"(?:\\.|[^"\\\r\n])*"|'(?:''|\\.|[^'\\\r\n])*'/g, '""');
  if (/\.m$/i.test(row.file)) source = source.replace(/%\{[\s\S]*?%\}/g, '').replace(/%[^\n]*/g, '').replace(/\.\.\.\s*\n/g, '');
  else source = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|#[^\n]*/g, '');
  const calls = [...source.matchAll(new RegExp('\\b' + row.callee + '\\s*\\(', 'g'))];
  requireThat(calls.length > 0, 'missing production call ' + row.callee);
  for (const call of calls) {
    const start = call.index + call[0].length;
    let depth = 1;
    let end = start;
    for (; depth && end < source.length; end++) {
      if (source[end] === '(') depth++;
      if (source[end] === ')') depth--;
    }
    const actual = source.slice(start, end - 1).replace(/\s/g, '');
    requireThat(!depth, 'unterminated receiver call ' + row.callee);
    const identifiers = actual.match(/[A-Za-z_]\w*/g) ?? [];
    for (const id of forbidden) requireThat(!identifiers.includes(id), row.callee + ' consumes forbidden input ' + id);
    if (args) requireThat(actual === args.replace(/\s/g, ''), row.callee + ' inputs: ' + actual + ', expected ' + args);
  }
}

function word(value) {
  if (typeof value === 'number') requireThat(Number.isSafeInteger(value), 'wide vector value lost precision');
  else requireThat(typeof value === 'string' && /^(?:0x[\da-f]+|\d+)$/i.test(value), 'expected unsigned vector word');
  return BigInt(value);
}
function checkVector(read, row) {
  const actual = read(row.actual.file);
  const reference = read(row.reference.file);
  requireThat(actual.file !== reference.file, 'expected independently sourced reference');
  requireThat(reference.hash() === row.reference.sha256, 'reference digest changed');
  const left = nonempty(keyAt(actual.json(), row.actual.path), 'actual vectors');
  const right = nonempty(keyAt(reference.json(), row.reference.path), 'reference vectors');
  requireThat(Number.isSafeInteger(row.bits) && row.bits > 0, 'missing packed width');
  requireThat(left.length === right.length, 'vector length ' + left.length + ' vs ' + right.length);
  let mismatches = 0;
  let first;
  for (let i = 0; i < left.length; i++) {
    const a = word(row.actual.field == null ? left[i] : keyAt(left[i], [row.actual.field]));
    const b = word(row.reference.field == null ? right[i] : keyAt(right[i], [row.reference.field]));
    if (a !== b || a < 0n || b < 0n || a.toString(2).length > row.bits) {
      first ??= 'beat ' + i + ': got 0x' + a.toString(16) + ', expected 0x' + b.toString(16);
      mismatches++;
    }
  }
  requireThat(!mismatches, mismatches + '/' + left.length + ' vector mismatches; ' + first);
}

function checkInstance(read, row) {
  // Icarus .scope records contain parent IDs even under named generate blocks.
  const file = read(row.file);
  requireThat(file.text.includes(':ivl_version '), 'expected Icarus elaboration');
  const mtime = fs.statSync(file.file).mtimeMs;
  for (const source of nonempty(row.sources, 'elaboration inputs')) {
    requireThat(fs.statSync(read(source).file).mtimeMs <= mtime, 'elaboration predates ' + source);
  }
  const scopes = new Map();
  const records = /^(S_\w+) \.scope (module|generate), "([^"]+)" "([^"]+)" [^;]*?;/gm;
  for (const match of file.text.matchAll(records)) {
    const parent = /, (S_\w+);$/.exec(match[0])?.[1];
    scopes.set(match[1], { type: match[2], name: match[3].replace(/\\x([\da-f]{2})/gi,
      (_, code) => String.fromCharCode(parseInt(code, 16))), module: match[4], parent });
  }
  const hierarchy = new Map();
  for (const entry of scopes.values()) {
    if (entry.type !== 'module') continue;
    const names = [entry.name];
    let scope = entry;
    while (scope.parent) {
      scope = scopes.get(scope.parent);
      if (!scope) break;
      requireThat(names.length <= scopes.size, 'cyclic VVP hierarchy');
      names.unshift(scope.name);
    }
    hierarchy.set(names.join('.'), entry.module);
  }
  for (const [name, module] of Object.entries(row.instances ?? {})) {
    requireThat(hierarchy.get(name) === module, name + ': expected ' + module + ', found ' + (hierarchy.get(name) ?? 'absent'));
  }
  requireThat(Object.keys(row.instances ?? {}).length, 'missing expected elaborated instance');
}

function checkArc(source, row) {
  const {from,to,policy} = row.arc;
  for (const name of [from,to]) requireThat(typeof name==='string' && /^[A-Za-z_]\w*$/.test(name), 'invalid arc endpoint');
  requireThat(policy === 'block' || (policy === 'reviewed-allow' && string(row.arc.rationale, 'signed interface rationale')),
    'missing arc policy');
  requireThat(!/`(?:ifdef|ifndef|include)|\bgenerate\b|\bbegin\s*:\s*\w+/.test(source),
    'conditional hierarchy requires an elaborated or short behavioral probe');
  const ports = direction => [...source.matchAll(new RegExp('\\b'+direction+'\\s+([\\s\\S]*?)(?=\\b(?:input|output|inout)\\b|\\)\\s*;|;)','g'))]
    .flatMap(m=>m[1].replace(/\[[^\]]*\]/g,'').match(/[A-Za-z_]\w*/g)??[]);
  requireThat(ports('input').includes(from) && ports('output').includes(to), 'arc endpoints absent from selected module: '+from+' -> '+to);
  const drivers = new Map();
  for (const m of source.matchAll(/\b(?:assign|wire(?:\s+(?:signed|unsigned))?(?:\s*\[[^\]]+\])?)\s+(\w+)\s*=\s*([^;]+);/g)) {
    requireThat(!drivers.has(m[1]), 'multiple continuous drivers: '+m[1]);
    drivers.set(m[1],m[2].replace(/\b(?:\d+)?'[bBdDhHoO][0-9a-fA-F_xXzZ]+/g,'0').match(/[A-Za-z_]\w*/g)??[]);
  }
  // For a no-path result, accept only a provable FF cut or other input leaf.
  // Unknown procedural logic, macros, and indirect instance drivers require
  // a native elaboration/short probe. They cannot turn an unknown into PASS.
  const regs = new Set();
  for (const m of source.matchAll(/\balways_ff\s*@\s*\(\s*(?:pos|neg)edge\s+\w+\s*\)\s*(\w+)\s*<=\s*[^;]+;/g)) regs.add(m[1]);
  for (const m of source.matchAll(/\balways_ff\s*@\s*\(\s*(?:pos|neg)edge\s+\w+\s*\)\s*begin\b/g)) {
    const nested = /\b(begin|end)\b/g;
    nested.lastIndex = m.index + m[0].length;
    let depth = 1, end;
    while (depth && (end = nested.exec(source))) depth += end[1]==='begin' ? 1 : -1;
    requireThat(depth === 0, 'unterminated sequential block');
    for (const q of source.slice(m.index+m[0].length,end.index).matchAll(/(?:^|[;\n])\s*(\w+)\s*<=/g)) regs.add(q[1]);
  }
  const inputs = new Set(ports('input'));
  const queue = [[to]], seen = new Set(), unresolved = new Set();
  for (const nodes of queue) {
    const name = nodes.at(-1);
    if (name === from) {
      const arc = [...nodes].reverse().join(' -> ');
      requireThat(policy === 'reviewed-allow', 'forbidden continuous path '+arc);
      return {arc, classification:'reviewed-allow'};
    }
    if (seen.has(name)) continue;
    seen.add(name);
    if (drivers.has(name)) {
      for (const signal of drivers.get(name)) queue.push([...nodes,signal]);
    } else if (!regs.has(name) && !inputs.has(name)) unresolved.add(name);
  }
  requireThat(!unresolved.size, 'unresolved driver(s) for '+to+': '+[...unresolved].join(', ')+'; supply an elaborated probe');
  return {classification:'no-continuous-path'};
}

function checkPort(read, row) {
  for (const name of row.arc ? ['owner'] : ['owner', 'instance', 'port']) {
    requireThat(/^[A-Za-z_]\w*$/.test(string(row[name], name)), 'invalid ' + name);
  }
  const source = read(row.file).text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\])*"/g, ' ');
  const modules = [...source.matchAll(new RegExp('\\bmodule\\s+' + row.owner + '\\b([\\s\\S]*?)\\bendmodule\\b', 'g'))];
  requireThat(modules.length === 1, 'missing or ambiguous source module ' + row.owner);
  if (row.arc) return checkArc(modules[0][1],row);
  const instances = [...modules[0][1].matchAll(new RegExp('\\b' + row.instance + '\\s*\\(([^;]*)\\)\\s*;', 'g'))];
  requireThat(instances.length === 1, 'missing or ambiguous instance ' + row.instance);
  // Accept simple named signal, bit-select or concatenation bindings. A
  // function/macro/dynamic expression requires an elaborated-interface probe.
  const binds = [...instances[0][1].matchAll(new RegExp('\\.' + row.port + '\\s*\\(\\s*([^()]+?)\\s*\\)', 'g'))];
  requireThat(binds.length === 1, 'missing or unresolved named port ' + row.port);
  const actual = binds[0][1].replace(/\s/g, '');
  requireThat(actual === string(row.expression, 'expected expression').replace(/\s/g, ''),
    row.instance + '.' + row.port + ' bound to ' + actual + ', expected ' + row.expression);
}

function checkSlices(read, row) {
  const data = read(row.file).json();
  const routes = keyAt(data, row.path);
  const declared = nonempty(row.required, 'required physical slices');
  requireThat(new Set(declared.map(r => r.name)).size === declared.length, 'duplicate slice');
  for (const slice of declared) {
    const route = keyAt(routes, [string(slice.name, 'slice name')]);
    requireThat(route.pass === true && route.ooc === true && route.top === string(slice.top, 'slice top') &&
      route.part === string(row.part, 'part') && Number.isFinite(row.periodNs) && row.periodNs > 0 &&
      route.period_ns === row.periodNs, 'scope, part, clock or failure on slice ' + slice.name);
    const counts = route.route_status ?? {};
    requireThat(Number.isSafeInteger(counts['routable nets']) && counts['routable nets'] > 0 &&
      counts['fully routed nets'] === counts['routable nets'] && counts['nets with routing errors'] === 0,
      'incomplete routing for ' + slice.name);
    requireThat(route.clock_group?.setup_failing === 0 && route.clock_group?.hold_failing === 0,
      'timing failures for ' + slice.name);
    for (const name of ['rpt/route_status.rpt', 'rpt/route_timing_summary.rpt', 'rpt/route_utilization.rpt']) {
      const report = read(path.join(string(slice.directory, 'native report directory'), name));
      requireThat(report.hash() === route.artifacts?.[name], 'native report digest changed for ' + slice.name + '/' + name);
      if (name.endsWith('/route_status.rpt')) {
        for (const key of ['routable nets','fully routed nets','nets with routing errors']) {
          const actual = report.text.match(new RegExp('# of ' + key + '\\.*\\s*:\\s*(\\d+)\\s*:','i'));
          requireThat(actual && Number(actual[1]) === counts[key], 'native ' + key + ' disagrees on ' + slice.name);
        }
      }
      if (name.endsWith('/route_timing_summary.rpt')) {
        const top = /^\|\s*Design\s*:\s*([^\r\n]+)/m.exec(report.text)?.[1].trim();
        requireThat(top === slice.top && /^\|\s*Design State\s*:\s*(?:Fully Routed|Routed|Physopt postRoute)\s*$/mi.test(report.text) &&
          /^All user specified timing constraints are met\.\s*$/m.test(report.text), 'native routed timing did not close for ' + slice.name);
      }
    }
  }
  // Passing this check grants exactly OOC slice coverage; product/board scope
  // and strict coding-policy approval must be checked by their own gates.
}

const inspect = { scope: checkValues, probe: checkValues, oracle: checkOracle, vector: checkVector,
  service: checkValues, instance: checkInstance, port: checkPort, slices: checkSlices };

// Design-time field provenance. Each locator selects a field record from the
// reviewed producer or consumer contract, independently of generated RTL.
function checkFieldSources(root, profile) {
  const failures = [];
  const read = projectReader(root);
  const required = new Set(), covered = new Set();
  const hashed = new Map();
  function endpoint(ref) {
    const file = read(ref?.file);
    if (!hashed.has(file.file)) hashed.set(file.file,file.hash());
    requireThat(hashed.get(file.file) === ref.sha256, 'changed field contract: '+ref.file);
    return keyAt(file.json(), nonempty(ref.path, 'endpoint JSON path'));
  }
  function width(bits) {
    requireThat(Array.isArray(bits) && bits.length === 2 && bits.every(Number.isSafeInteger) &&
      bits[0] >= bits[1] && bits[1] >= 0, 'invalid [msb,lsb] payload range');
    return bits[0]-bits[1]+1;
  }
  try {
    const exemption = profile?.notApplicable?.fieldSources;
    if (exemption !== undefined) {
      string(exemption,'field provenance exemption');
      requireThat(profile.fieldSources === undefined,'field source coverage and exemption both provided');
      return {ok:true,failures};
    }
    for (const row of nonempty(profile?.fieldSources,'critical interface field sources')) {
      try {
        const sink = endpoint(row.consumer), source = endpoint(row.producer);
        const name = string(row.field,'qualified consumer field');
        requireThat(!covered.has(name), 'duplicate critical consumer field '+name);
        requireThat(sink.field === name && source.field !== name && sink.source === string(source.field,'qualified producer field'),
          'missing or incorrect producer for '+name);
        requireThat(width(sink.bits) === width(source.bits), 'producer/consumer payload widths differ');
        requireThat(Array.isArray(sink.context) && Array.isArray(source.context) &&
          sink.context.every(k=>typeof k==='string' && k.trim()) && new Set(sink.context).size===sink.context.length &&
          JSON.stringify(sink.context) === JSON.stringify(source.context), 'incompatible context keys');
        requireThat(sink.requires === string(source.availableOn,'producer availability event'),
          'consumer does not wait for producer event '+source.availableOn);
        covered.add(name);
        // One intentionally omitted field must not disappear from a signed
        // consumer's own critical-field inventory when other rows still pass.
        const table = keyAt(read(row.consumer.file).json(),row.consumer.path.slice(0,-1));
        for (const item of Object.values(table)) if (item?.critical === true) required.add(string(item.field,'critical consumer field'));
      } catch (error) { failures.push((row?.field || 'field source')+': '+error.message); }
    }
    for (const field of required) if (!covered.has(field)) failures.push('missing source mapping for '+field);
  } catch (error) { failures.push(error.message); }
  return {ok:failures.length===0,failures};
}

function checkDesignPreflight(root, profile, stage = 'integration') {
  const failures = [];
  const checks = [];
  const read = projectReader(root);
  read.root=root;
  let scheduleEvidence;
  try {
    const stages = Object.keys(groups);
    for (const check of [
      () => checkRates(profile.workload?.sampleInterfaces),
      () => { scheduleEvidence=checkSchedule(read, profile); },
      () => { read.reuseEvidence=checkReuse(read,profile.budgetReuse); },
    ]) {
      try { check(); } catch (error) { failures.push(error.message); }
    }
    requireThat(Object.hasOwn(groups, stage), 'unknown design preflight stage ' + stage);
    const due = stages.slice(0, stages.indexOf(stage) + 1).flatMap(name => groups[name]);
    const rows = nonempty(profile?.checks, 'signed design checks');
    const ids = new Set();
    for (const row of rows) {
      requireThat(row && Object.hasOwn(inspect, row.kind) && !ids.has(string(row.id, 'check id')), 'invalid or duplicate design check');
      ids.add(row.id);
    }
    for (const kind of due) {
      const selected = rows.filter(row => row.kind === kind);
      if (!selected.length) {
        if (kind === 'scope' || !Object.hasOwn(profile.notApplicable ?? {}, kind) ||
          typeof profile.notApplicable[kind] !== 'string' || !profile.notApplicable[kind].trim()) failures.push('missing signed design coverage: ' + kind);
        continue;
      }
      for (const row of selected) {
        try { const detail = inspect[kind](read, row, profile); checks.push({ id: row.id, kind, ok: true, ...detail }); }
        catch (error) {
          const message=error.message.startsWith(row.id+': ') ? error.message : row.id+': '+error.message;
          if(!failures.includes(message)) failures.push(message);
          checks.push({ id: row.id, kind, ok: false });
        }
      }
    }
  } catch (error) { failures.push(error.message); }
  return { ok: failures.length === 0, failures, checks, ...(scheduleEvidence && {scheduleEvidence}) };
}

function checkImplementationPorts(root, inputNames) {
  const profile = '06_doc/hdl-design-profile.json';
  if (!fs.existsSync(path.join(root,profile))) return;
  const read = projectReader(root);
  const inputs = new Set(inputNames.map(name=>projectFile(root,name)));
  for (const row of read(profile).json().checks ?? []) {
    if (row.kind !== 'port' || !inputs.has(projectFile(root,row.file))) continue;
    try { checkPort(read,row); }
    catch (error) { throw Error('Vivado input violates design check '+row.id+': '+error.message); }
  }
}

module.exports = { checkDesignPreflight, checkFieldSources, checkImplementationPorts, projectReader };
