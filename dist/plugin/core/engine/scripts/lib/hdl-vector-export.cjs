'use strict';
const fs = require('node:fs');
const {createHash} = require('node:crypto');

const hash = bytes => createHash('sha256').update(bytes).digest('hex');

// The exporter's native stdout records the input digest map used to regenerate
// the complete batch and the output digest map it actually emitted. A consumer
// depends on the bytes it read. Its own checker, RTL and helpers remain normal
// inputs even if a project also uses them in the exporter.
function verifiedVectorOutputs(root, binding, projectFile) {
  const bytes = name => {
    const file = projectFile(root,name);
    if (!file) throw Error('missing export artifact: ' + name);
    return fs.readFileSync(file);
  };
  const text = name => bytes(name).toString('utf8').replace(/^\uFEFF/,'');
  if (!binding || !Array.isArray(binding.outputs) || !binding.outputs.length
      || new Set(binding.outputs).size !== binding.outputs.length || typeof binding.entry !== 'string') {
    throw Error('invalid per-module vector export binding');
  }
  const receipt = JSON.parse(text(binding.receipt));
  const planBytes = bytes(receipt.plan);
  const plan = JSON.parse(planBytes.toString('utf8').replace(/^\uFEFF/,''));
  if (plan.entry !== binding.entry || !Array.isArray(plan.inputs) || !plan.inputs.includes(plan.entry)
      || !Array.isArray(plan.outputs) || !binding.outputs.every(file => plan.outputs.includes(file))) {
    throw Error('module binding differs from the exporter plan');
  }
  if (receipt.log === receipt.exit || !/^0$/.test(text(receipt.exit).trim())) throw Error('vector exporter returned nonzero exit');
  const log = bytes(receipt.log);
  if (hash(log) !== receipt.logSha256) throw Error('vector exporter log differs from receipt');
  const prefix = 'HARNESS_VECTOR_EXPORT ';
  const lines = log.toString('utf8').split(/\r?\n/).filter(line => line.startsWith(prefix));
  if (lines.length !== 1) throw Error('missing unique native vector export digest record');
  const run = JSON.parse(lines[0].slice(prefix.length));
  const sameNames = (keys, expected) => Array.isArray(keys) && keys.length === expected.length
    && expected.every(key => keys.includes(key));
  if (!run.inputs || !run.outputs || run.planSha256 !== hash(planBytes)
      || !sameNames(Object.keys(run.inputs),plan.inputs) || !sameNames(Object.keys(run.outputs),plan.outputs)) {
    throw Error('vector export omits generator or outputs');
  }
  for (const [name, expected] of Object.entries(run.inputs)) {
    if (hash(bytes(name)) !== expected) throw Error('vector exporter input changed; regenerate before reuse: ' + name);
  }
  const outputs = {[receipt.plan]:hash(planBytes)};
  for (const name of binding.outputs) {
    if (Object.hasOwn(run.inputs,name) || !Object.hasOwn(run.outputs,name) || hash(bytes(name)) !== run.outputs[name]) {
      throw Error('consumed vector differs from native export: ' + name);
    }
    outputs[name] = run.outputs[name];
  }
  return outputs;
}

module.exports = {verifiedVectorOutputs};
