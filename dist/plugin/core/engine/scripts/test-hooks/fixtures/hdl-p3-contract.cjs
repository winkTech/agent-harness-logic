'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');

// Focused P4 fixtures bind the module to the exact plan used by the test.
function prepareModule(root, mod, plan = {}) {
  const dir = path.join(root, 'var/workflow');
  fs.mkdirSync(path.join(dir, 'p3', mod), {recursive:true});
  const rel = 'var/workflow/p3-plan.json';
  const bytes = JSON.stringify({
    leafTiming: {[mod]: {required:false, reason:'The fixture has no combinational arithmetic chain.'}},
    ...plan,
  });
  fs.writeFileSync(path.join(root, rel), bytes);
  const hashes = {[rel]:createHash('sha256').update(bytes).digest('hex')};
  const probes = {tb:{}, checker:{}};
  for (const component of ['tb','checker']) {
    for (const kind of ['good','fault']) {
      const file = 'var/workflow/p3/'+mod+'/'+component+'-'+kind+'.json';
      const counts = Object.fromEntries((plan.modules?.[mod] ?? ['normal']).map(id => [id,1]));
      const run = JSON.stringify({module:mod,component,kind,compared_points:Object.keys(counts).length,
        exitCode:Number(kind==='fault'),mismatches:Number(kind==='fault'),scenarios:counts});
      fs.writeFileSync(path.join(root,file),run);
      hashes[file] = createHash('sha256').update(run).digest('hex');
      probes[component][kind] = file;
    }
  }
  fs.writeFileSync(path.join(dir, 'p3', mod + '.json'), JSON.stringify({
    module:mod, hashes, probes,
  }));
}
// The approved test double emits a captured report into a new tool working directory.
let testStore;
function captureFixtureRun(root, mod, nativeText, controlInputs={}) {
  if (!testStore) {
    testStore=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'hdl-ooc-test-'));
    process.env.HDL_LEAF_RUN_STORE=testStore;
    fs.mkdirSync(path.join(testStore,'profiles'));
    process.on('exit',()=>fs.rmSync(testStore,{recursive:true,force:true,maxRetries:3}));
  }
  const profile=path.join(testStore,'profiles',require('node:crypto').randomUUID()+'.json');
  fs.writeFileSync(profile,JSON.stringify({controlInputs,executable:process.execPath,args:['-e',
    "require('node:fs').writeFileSync('native.rpt',Buffer.from(process.argv[1],'base64'))",Buffer.from(nativeText).toString('base64')],report:'native.rpt'}));
  return require('../../lib/hdl-leaf-ooc.cjs').runLeaf(root,mod,profile);
}
module.exports = {prepareModule,captureFixtureRun};
