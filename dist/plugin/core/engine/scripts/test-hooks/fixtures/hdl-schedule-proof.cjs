'use strict';
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {createHash}=require('node:crypto');
const {describeArchive}=require('../../lib/hdl-schedule-proof.cjs');

// Simulate an archive reviewer only inside a disposable host store owned by this fixture.
function scheduleFixture() {
  const previous=process.env.HDL_LEAF_RUN_STORE;
  const store=fs.mkdtempSync(path.join(os.tmpdir(),'hdl-schedule-test-'));
  process.env.HDL_LEAF_RUN_STORE=store;
  function approve(root,profile,receipt,raw) {
    if (!raw) {
      raw='test-observations.json';
      const observations=JSON.stringify({...receipt,inputs:undefined});
      fs.writeFileSync(path.join(root,raw),observations);
      receipt.inputs[raw]=createHash('sha256').update(observations).digest('hex');
    }
    fs.mkdirSync(path.join(root,'06_doc'),{recursive:true});
    fs.writeFileSync(path.join(root,'06_doc/hdl-design-profile.json'),JSON.stringify(profile));
    fs.writeFileSync(path.join(root,profile.scheduleReceipt),JSON.stringify(receipt));
    const {destination,record}=describeArchive(root,[raw]);
    if (path.dirname(destination)!==path.join(fs.realpathSync(store),'schedules')) throw Error('wrong test store');
    fs.writeFileSync(destination,JSON.stringify({...record,approvedBy:'isolated test reviewer'}));
  }
  function close() {
    if (previous===undefined) delete process.env.HDL_LEAF_RUN_STORE;
    else process.env.HDL_LEAF_RUN_STORE=previous;
    fs.rmSync(store,{recursive:true,force:true,maxRetries:3});
  }
  return {store,approve,close};
}
module.exports={scheduleFixture};
