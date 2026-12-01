#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const readline = require('node:readline');
const { isDeepStrictEqual } = require('node:util');
const fields = ['input_tokens', 'cached_input_tokens', 'output_tokens', 'reasoning_output_tokens', 'total_tokens'];
const zero = () => Object.fromEntries(fields.map(k => [k, 0]));

function* files(root) {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const file = path.join(root, entry.name);
    if (entry.isDirectory()) yield* files(file);
    if (entry.isFile() && entry.name.endsWith('.jsonl')) yield file;
  }
}
function metadata(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const chunks = [];
    const block = Buffer.alloc(8192);
    let n;
    while ((n = fs.readSync(fd, block)) > 0) {
      const end = block.subarray(0,n).indexOf(10);
      if (end < 0) { chunks.push(Buffer.from(block.subarray(0,n))); continue; }
      chunks.push(block.subarray(0,end));
      const first = JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/,''));
      return first.type === 'session_meta' ? first : null;
    }
    return null; // A newly opened rollout may still have no flushed line.
  } finally { fs.closeSync(fd); }
}
function time(stamp) {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(stamp) ||
    !Number.isFinite(Date.parse(stamp))) throw Error('expected an ISO timestamp with timezone: ' + stamp);
  return Date.parse(stamp);
}
function discover(root, cutoff) {
  const threads = new Map();
  for (const file of files(root)) {
    const event = metadata(file);
    if (!event || time(event.timestamp) > cutoff) continue;
    const meta = event.payload;
    if (!meta || typeof meta.id !== 'string') throw Error('invalid session metadata: ' + file);
    const parent = meta.source?.subagent?.thread_spawn?.parent_thread_id ?? null;
    const record = threads.get(meta.id) ?? { parents: new Set(), files: [] };
    record.parents.add(parent);
    record.files.push(file);
    threads.set(meta.id,record);
  }
  return threads;
}
function measured(usage, file) {
  const row = {};
  for (const key of fields) {
    if (!Number.isSafeInteger(usage[key]) || usage[key] < 0) throw Error('invalid counter ' + key + ': ' + file);
    row[key] = usage[key];
  }
  if (row.input_tokens + row.output_tokens !== row.total_tokens || row.cached_input_tokens > row.input_tokens ||
    row.reasoning_output_tokens > row.output_tokens) throw Error('inconsistent counters: ' + file);
  return row;
}
async function scan(file, marker, cutoff) {
  const events = [];
  const approvals = [];
  const inputs = fs.createReadStream(file, { encoding: 'utf8' });
  const lines = readline.createInterface({ input: inputs, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      // Large lines hold tool calls/outputs. Parse token samples and user
      // messages only; never expose transcript content in the result.
      if (!line.includes('"token_count"') && !(marker && line.includes('"user"') && line.includes('"response_item"'))) continue;
      const e = JSON.parse(line);
      const stamp = time(e.timestamp);
      if (stamp > cutoff) continue;
      const p = e.payload;
      if (e.type === 'response_item' && p.role === 'user' && Array.isArray(p.content) &&
        p.content.some(piece => typeof piece.text === 'string' && piece.text.trim() === marker.trim())) approvals.push(stamp);
      if (e.type === 'event_msg' && p.type === 'token_count' && p.info?.total_token_usage) {
        events.push({ stamp, value: measured(p.info.total_token_usage,file) });
      }
    }
  } finally { lines.close(); inputs.destroy(); }
  return { file, events, approvals };
}
function difference(a,b) {
  const result = Object.fromEntries(fields.map(k => [k, b[k]-a[k]]));
  result.uncached_input_tokens = result.input_tokens - result.cached_input_tokens;
  return result;
}
function reconcile(segments, start, issues, thread) {
  const byTime = new Map();
  const samples = segments.filter(s=>s.events.length).sort((a,b)=>a.events[0].stamp-b.events[0].stamp);
  let previous;
  for (const {file,events} of samples) {
    const after = events.filter(e=>e.stamp>=start);
    const baseline = events.filter(e=>e.stamp<start).at(-1);
    if (!after.length && previous?.last.stamp >= start) continue;
    // Different files with cumulative counters need a common timestamp and
    // identical counter, or an unchanged carry at their boundary. Monotonic
    // totals alone do not prove that two segments share the same counter.
    if (previous && after.length && (events[0].stamp >= start || previous.last.stamp >= start)) {
      const anchored = events.some(e=>isDeepStrictEqual(byTime.get(e.stamp), e.value)) ||
        (events[0].stamp >= previous.last.stamp && isDeepStrictEqual(previous.last.value,events[0].value));
      if (!anchored) {
        issues.push({thread, reason:'unanchored rollover', previousFile:previous.file, file,
          previousUTC:new Date(previous.last.stamp).toISOString(), previousTotal:previous.last.value.total_tokens,
          nextUTC:new Date(events[0].stamp).toISOString(), nextTotal:events[0].value.total_tokens});
        return null;
      }
    }
    for (const e of [...(baseline ? [baseline] : []), ...after]) {
      if (byTime.has(e.stamp) && !isDeepStrictEqual(byTime.get(e.stamp), e.value)) {
        issues.push({thread,file,reason:'conflicting counters at ' + new Date(e.stamp).toISOString()});
        return null;
      }
      byTime.set(e.stamp,e.value);
    }
    const last = events.at(-1);
    if (!previous || last.stamp > previous.last.stamp) previous = {file,last};
  }
  const sorted = [...byTime.entries()].sort(([a],[b])=>a-b);
  if (!sorted.length) return null;
  const prior = sorted.filter(([t])=>t<start).at(-1);
  let latest = prior?.[1] ?? zero();
  for (const [stamp,counters] of sorted) {
    if (stamp < start) continue;
    if (fields.some(k=>counters[k]<latest[k]) ||
      counters.input_tokens-counters.cached_input_tokens < latest.input_tokens-latest.cached_input_tokens) {
      issues.push({thread,reason:'counter decreased at ' + new Date(stamp).toISOString()});
      return null;
    }
    latest = counters;
  }
  return difference(prior?.[1] ?? zero(), latest);
}

async function audit({sessions, root, marker, until}) {
  if (!root || typeof marker !== 'string' || !marker.trim()) throw Error('root and exact user marker required');
  const cutoff = time(until);
  const threads = discover(sessions,cutoff);
  if (!threads.has(root)) throw Error('root thread not found before cutoff');
  const scope = new Set([root]);
  for (const id of scope) {
    for (const [candidate,info] of threads) if (info.parents.has(id)) scope.add(candidate);
  }
  const result = {status:'insufficient_evidence', root, cutoffUTC:new Date(cutoff).toISOString(),
    selectedRoot:null, approvalUTC:null, discoveredThreads:scope.size, meteredThreads:0, totals:null,
    issues:[], withoutCounters:[]};
  const segments = [];
  for (const file of threads.get(root).files.sort()) segments.push(await scan(file,marker,cutoff));
  const markers = [...new Set(segments.flatMap(s=>s.approvals))];
  if (markers.length !== 1) {
    result.issues.push({thread:root, reason:'expected one distinct approval timestamp; found ' + markers.length});
    return result;
  }
  const start = markers[0];
  result.approvalUTC = new Date(start).toISOString();
  result.selectedRoot = segments.find(s=>s.approvals.includes(start)).file;
  const total = difference(zero(),zero());
  for (const id of scope) {
    if (threads.get(id).parents.size > 1) {
      result.issues.push({thread:id,reason:'conflicting parent IDs for same thread'});
      return result;
    }
    const parts = id === root ? segments : [];
    if (id !== root) for (const file of threads.get(id).files) parts.push(await scan(file,null,cutoff));
    const usage = reconcile(parts,start,result.issues,id);
    if (result.issues.length) return result;
    if (!usage) { result.withoutCounters.push(id); continue; }
    result.meteredThreads++;
    for (const k of Object.keys(total)) {
      total[k] += usage[k];
      if (!Number.isSafeInteger(total[k])) throw Error('counter overflow: ' + k);
    }
  }
  if (result.withoutCounters.length) {
    result.issues.push({reason:'threads without flushed counters; total unavailable'});
    return result;
  }
  result.status = 'measured';
  result.totals = total;
  return result;
}

if (require.main === module) {
  (async () => {
    const options = { sessions:path.join(os.homedir(),'.codex','sessions'), until:new Date().toISOString() };
    const args = process.argv.slice(2);
    if (args.length === 1 && args[0] === '--help') {
      console.log('workflow-token-audit.cjs --root ID --marker "exact user message" [--until ISO] [--sessions DIR]');
      return;
    }
    for (let i=0;i<args.length;i+=2) {
      const key = args[i].slice(2);
      if (!['--root','--marker','--until','--sessions'].includes(args[i]) || args[i+1] == null) throw Error('invalid option '+args[i]);
      options[key]=args[i+1];
    }
    const result = await audit(options);
    console.log(JSON.stringify(result,null,2));
    process.exitCode = result.status === 'measured' ? 0 : 1;
  })().catch(e=>{console.error(e.message);process.exitCode=2;});
}
module.exports = {audit};
