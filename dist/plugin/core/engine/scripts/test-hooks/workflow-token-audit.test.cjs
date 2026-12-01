'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { audit } = require('../../../../hosts/codex/workflow-token-audit.cjs');
const stamp = sec => new Date(Date.UTC(2026,10,22,12,0,sec)).toISOString();
const event = (sec,type,payload) => ({timestamp:stamp(sec),type,payload});
const marker = '接受 P4 证据，继续';
const approval = sec => event(sec,'response_item',{role:'user',content:[{type:'input_text',text:marker+'\n'}]});
const count = (sec,n) => event(sec,'event_msg',{type:'token_count',info:{total_token_usage:{
  input_tokens:6*n,cached_input_tokens:2*n,output_tokens:4*n,reasoning_output_tokens:n,total_tokens:10*n}}});
function setup(t) {
  const sessions = fs.mkdtempSync(path.join(os.tmpdir(),'codex-token-audit-'));
  t.after(()=>fs.rmSync(sessions,{recursive:true,force:true}));
  function write(name,id,parent,events,born=0) {
    const source = parent ? {subagent:{thread_spawn:{parent_thread_id:parent}}} : 'desktop';
    const header = event(born,'session_meta',{id,source});
    fs.writeFileSync(path.join(sessions,name+'.jsonl'),[header,...events].map(x=>JSON.stringify(x)).join('\n')+'\n');
  }
  return {write,run:(config={})=>audit({sessions,root:'r',marker,until:stamp(9),...config})};
}
test('counts the signed interval over recursive descendants, overlaps deduplicated, cutoff inclusive', async t=>{
  const {write,run} = setup(t);
  write('original','r',null,[count(1,1),approval(2),count(4,2),count(6,3)]);
  write('resume','r',null,[count(6,3),count(9,5),count(10,200)],6);
  write('child','c','r',[count(3,2),count(9,4)],3);
  write('grandchild','g','c',[count(6,1)],5);
  write('unrelated','x',null,[count(5,900)]);
  const result = await run();
  assert.equal(result.status,'measured');
  assert.equal(result.discoveredThreads,3);
  assert.ok(result.selectedRoot.endsWith('original.jsonl'));
  assert.deepEqual(result.totals,{input_tokens:54,cached_input_tokens:18,uncached_input_tokens:36,
    output_tokens:36,reasoning_output_tokens:9,total_tokens:90});
});
test('counter rollback at rollover, conflict at shared timestamp and repeated approvals fail closed', async t=>{
  const {write,run} = setup(t);
  write('a','r',null,[count(1,1),approval(2),count(4,2),count(6,3)]);
  write('b','r',null,[count(7,1),count(9,4)],6);
  let result = await run();
  assert.equal(result.status,'insufficient_evidence');
  assert.equal(result.totals,null);
  assert.equal(result.issues[0].reason,'unanchored rollover');
  write('b','r',null,[count(4,2),count(6,7)],3);
  result = await run();
  assert.match(result.issues[0].reason,/conflicting counters/);
  write('b','r',null,[approval(3),count(4,2)],3);
  assert.match((await run()).issues[0].reason,/approval timestamp; found 2/);
});
test('missing counters, strict matching, isolated tasks and corruption produce no invented token totals', async t=>{
  const {write,run} = setup(t);
  write('a','r',null,[count(1,1),approval(2),count(4,2)]);
  write('b','c','r',[],3);
  const absent = await run();
  assert.deepEqual(absent.withoutCounters,['c']);
  assert.equal(absent.totals,null);
  assert.equal((await run({marker:'接受 P4'})).selectedRoot, null);
  write('b','c','r',[count(5,2),count(9,1)],3);
  assert.match((await run()).issues[0].reason,/decreased/);
});
