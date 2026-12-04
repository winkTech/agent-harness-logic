'use strict';
const fs=require('node:fs'), os=require('node:os'), path=require('node:path');
const {createHash}=require('node:crypto');

// Simulate an independent host review only in a disposable store.
module.exports=t=>{
  const previous=process.env.HDL_LEAF_RUN_STORE;
  const store=fs.mkdtempSync(path.join(os.tmpdir(),'resource-host-'));
  const dir=path.join(store,'profiles','resource-baselines');
  fs.mkdirSync(dir,{recursive:true});
  process.env.HDL_LEAF_RUN_STORE=store;
  t.after(()=>{
    if(previous===undefined) delete process.env.HDL_LEAF_RUN_STORE;
    else process.env.HDL_LEAF_RUN_STORE=previous;
    fs.rmSync(store,{recursive:true,force:true});
  });
  return (baseline,reviewedBy='TEST ONLY')=>{
    const {sha256,top,part,instance}=baseline.report;
    const bytes=JSON.stringify({reviewedBy,rationale:'fixture archive mapping',
      baseline:{sha256:baseline.sha256,path:baseline.path,report:{sha256,top,part,instance}}});
    baseline.reviewSha256=createHash('sha256').update(bytes).digest('hex');
    fs.writeFileSync(path.join(dir,baseline.reviewSha256+'.json'),bytes);
  };
};
