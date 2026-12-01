'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {atomicWriteJson,withFileLockSync} = require('./project-scope.cjs');
const {readJob,submitJob,waitJob} = require('./workflow-job.cjs');
const {readRouteObservation} = require('../hdl-physical-preflight.cjs');

const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const active = job => job.status === 'running' || job.status === 'queued';

function routeObservation(state, job, profile) {
  if (!['succeeded','failed'].includes(job.status) || !Number.isInteger(job.exitCode)) return null;
  // Only use this actual job's private outputs, including failed timing runs.
  const dir = path.join(state,job.jobId,'result');
  function readPrivate(file) {
    const rel = path.relative(dir,fs.realpathSync.native(file));
    if (rel === '..' || rel.startsWith('..'+path.sep) || path.isAbsolute(rel)) throw Error('invalid report location');
    return fs.readFileSync(file,'utf8');
  }
  try {
    if (job.evidencePath !== path.join(dir,'evidence.json')) return null;
    const data = JSON.parse(readPrivate(job.evidencePath).replace(/^\uFEFF/,''));
    if (data.tool !== 'vivado_flow' || data.top !== profile.top || data.part !== profile.part ||
        !['default','ooc'].includes(data.mode) || (data.mode === 'ooc') !== (profile.scope === 'ooc') ||
        !data.stages_run?.includes('route') || !data.report_dir) return null;
    const reports = path.resolve(dir,data.report_dir);
    const native = readRouteObservation(readPrivate(path.join(reports,'route_timing_summary.rpt')),
      readPrivate(path.join(reports,'route_status.rpt')),profile);
    const version = String(data.vivado_version || '').match(/\d+(?:\.\d+)+/)?.[0];
    if (!native || !version || (native.version !== version && !native.version.startsWith(version+'.')) ||
        (profile.vivadoVersion && !String(data.vivado_version).includes(profile.vivadoVersion)) ||
        native.wns !== data.route?.wns || native.whs !== data.route?.whs) return null;
    return {jobId:job.jobId,...native};
  } catch { return null; }
}

function noGain(first, next) {
  return first && next && first.family === next.family && first.tool === next.tool && JSON.stringify(first.clocks) === JSON.stringify(next.clocks) &&
    next.wns <= first.wns && next.tns <= first.tns && next.failingSetup >= first.failingSetup;
}

function routeRetryGuard(state, root, profile, inputs, inputsCurrent) {
  const names = Object.keys(inputs);
  if (!names.some(name => /\.(?:v|sv|vhd|vhdl)$/i.test(name)) ||
      !profile.constraints.some(name => /\.xdc$/i.test(name)) || !['board','ooc'].includes(profile.scope || 'board')) return null;
  const managed = profile.args.indexOf('--vivado');
  const launchers = [profile.executable,...(profile.tools || []).map(t => t.executable)];
  if (managed >= 0 && path.isAbsolute(profile.args[managed+1] || '')) launchers.push(profile.args[managed+1]);
  const tools = [...new Set(launchers)].map(file => {
    const real = fs.realpathSync.native(file), stat = fs.statSync(real);
    return [real,stat.size,stat.mtimeMs];
  });
  if (!profile.vivadoVersion && !tools.some(([file]) => /^vivado(?:\.(?:bat|cmd|exe))?$/i.test(path.basename(file)))) return null;
  const scope = digest([root,profile.top,profile.part,profile.scope || 'board',profile.inputs,profile.constraints,inputs,
    profile.version,profile.vivadoVersion,tools,profile.tools]);
  const file = path.join(state,'vivado-retries',scope+'.json');
  const write = record => atomicWriteJson(file,record,{retryBusyRename:true});
  function transaction(op) {
    return withFileLockSync(file,() => {
      const record = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file,'utf8')) : {known:{},pending:null,last:[]};
      if (record.pending) {
        const prior = readJob(state,record.pending);
        if (!active(prior)) {
          const observed = inputsCurrent() ? routeObservation(state,prior,profile) : null;
          record.last = observed ? [...record.last.slice(-1),observed] : [];
          record.pending = null;
          write(record);
        }
      }
      return op(record);
    });
  }
  return {
    async submit(spec) {
      const key = digest([spec.inputDigest,spec.evidenceScope,spec.attempt]);
      for (;;) {
        const result = transaction(record => {
          if (record.known[key]) {
            const job = readJob(state,record.known[key]);
            if (!spec.recoverDead || !['lost','cancelled','timed_out'].includes(job.status)) return {job:{...job,reused:true}};
          }
          if (record.pending) return {wait:record.pending};
          const [first,next] = record.last;
          if (noGain(first,next)) {
            const reason = 'Vivado route retry blocked before submission: '+next.family+
              ' made no improvement in WNS ('+first.wns+' -> '+next.wns+' ns), TNS ('+first.tns+' -> '+next.tns+
              ' ns) or failing endpoints ('+first.failingSetup+' -> '+next.failingSetup+'); revise RTL or constraints';
            return {reason,previousJobs:[first.jobId,next.jobId]};
          }
          if (!inputsCurrent()) throw Error('Inputs changed before Vivado submission');
          const job = submitJob(spec);
          record.known[key] = job.jobId;
          record.pending = job.jobId;
          write(record);
          return {job};
        });
        if (!result.wait) return result;
        await waitJob(state,result.wait);
      }
    },
    finish() { transaction(() => {}); },
  };
}

module.exports = {routeRetryGuard};
