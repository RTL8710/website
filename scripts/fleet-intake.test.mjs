import {test} from 'node:test';
import assert from 'node:assert/strict';
import {intake, policy, selectRows} from '../console/admin/fleet-intake.js';

const base=Date.parse('2026-12-21T12:00:00Z');
const row=(n,id='bot')=>({key:'public/diagnostics/fleet-logs/'+id+'/'+n+'.json.gz',lastModified:new Date(base+n*1000).toISOString()});
const sample=(n,count=1,severity='error',id='bot')=>({deviceId:id,firmwareVersion:'1.3.1',diagnosis:{version:1,faults:[
  {code:'REMOTE_MQTT_CONNECT_FAIL',severity,count,firstSeenAt:base/1000+n,updatedAt:base/1000+n}]},events:[{message:'private'}]});
const empty=()=>({reports:[],jobs:[],audit:[]});
function step(f,n,b=sample(n)) {return intake(f,[{row:row(n,b.deviceId),batch:b}],base+1000*n).fleet;}
test('device result alone creates review, no raw text, no AI, repeated lookback cannot re-count',()=>{
  const first=step(empty(),1);
  assert.equal(first.reports.length,1);
  assert.equal(first.jobs[0].state,'WAIT_CONFIRM');
  assert.equal(first.reports[0].findings[0].module,'mqtt');
  assert.doesNotMatch(JSON.stringify(first),/private|analysisRequested/);
  const dup=step(first,2,sample(1));
  assert.deepEqual(dup.reports,first.reports);
  const merged=step(dup,3);
  assert.equal(merged.reports.length,1);
  assert.equal(merged.reports[0].findings[0].count,2);
  assert.equal(first.reports[0].findings[0].count,1);
  merged.reports[0].status='REJECTED';
  const cool=step(merged,60);
  assert.deepEqual(cool.reports,merged.reports);
  assert.equal(step(cool,1810).reports.length,2);
});
test('threshold counts independent events per device and module, configured WARN, no browser inference',()=>{
  let f={...empty(),taskPolicy:{minSeverity:'warn',minHits:3,cooldownMin:0,modules:['mqtt']}};
  f=step(f,1,sample(1,2,'warn'));
  f=step(f,2,sample(2,1,'warn','other'));
  assert.equal(f.reports.length,0);
  f=step(f,3,sample(3,1,'warn'));
  assert.equal(f.reports[0].findings[0].count,3);
  assert.equal(step({...empty(),taskPolicy:{...f.taskPolicy,modules:['ota']}},4,sample(4,4)).reports.length,0);
  assert.equal(step(empty(),4,sample(4,4,'warn')).reports.length,0);
  assert.equal(step(empty(),5,{deviceId:'bot',events:[{message:'FATAL SIGNAL 11'}]}).reports.length,0);
  assert.throws(()=>policy({...f.taskPolicy,minHits:0}));
  assert.throws(()=>policy({...f.taskPolicy,modules:[]}));
});
test('initial lookback, same-second cursor, device scope and bounded reads',()=>{
  const rows=[row(-90000),row(0),row(0,'other'),row(1),...Array.from({length:40},(_,i)=>row(i+2))];
  const ids=new Set(['bot']);
  assert.equal(selectRows(rows,ids,null,base+60000).length,20);
  assert.deepEqual(selectRows(rows,ids,null,base+60000)[0],row(0));
  const f=step(empty(),1);
  assert.equal(selectRows(rows,ids,f.taskScan,base+60000)[0].key,row(2).key);
  assert.equal(selectRows([row(1,'other')],new Set(['other']),f.taskScan,base+60000).length,1);
});
