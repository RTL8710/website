import {test} from 'node:test';
import assert from 'node:assert/strict';
import {intake, policy, selectRows, effectiveRule} from '../console/admin/fleet-intake.js';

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

const code='REMOTE_MQTT_CONNECT_FAIL';
test('sparse per-field inheritance, legacy module inference, zero cooldown, detached policy drafts',()=>{
  const old=policy();
  assert.deepEqual(policy(old),old);
  assert.deepEqual(effectiveRule(undefined,code),{minSeverity:'error',minHits:1,cooldownMin:30,recovery:''});
  const p={...old,recovery:'global',moduleRules:{mqtt:{minSeverity:'warn',minHits:2,recovery:'module'}},
    codeRules:{[code]:{minHits:3,cooldownMin:0}}};
  const draft=policy(p);
  assert.deepEqual(effectiveRule(draft,code),{minSeverity:'warn',minHits:3,cooldownMin:0,recovery:'module'});
  assert.equal(effectiveRule(draft,'OTHER','camera').recovery,'global');
  assert.equal(effectiveRule(draft,'OTHER','mqtt').minHits,2);
  draft.codeRules[code].recovery='code';
  assert.equal(effectiveRule(draft,code,'mqtt').recovery,'code');
  assert.equal(p.codeRules[code].recovery,undefined);
});
test('code rules and module rules control severity, threshold, cooldown and never bypass module allowlist',()=>{
  const taskPolicy={...policy(),minSeverity:'critical',minHits:4,
    moduleRules:{mqtt:{minSeverity:'error',minHits:2,cooldownMin:1}},
    codeRules:{[code]:{minSeverity:'warn',cooldownMin:0}}};
  const fresh=()=>({...empty(),taskPolicy});
  assert.equal(step({...empty(),taskPolicy:{...taskPolicy,modules:['camera']}},1,sample(1,10,'fatal')).reports.length,0);
  let f=step(fresh(),1,sample(1,1,'warn'));
  assert.equal(f.reports.length,0);
  f=step(f,2,sample(2,1,'warn'));
  assert.equal(f.reports[0].findings[0].count,2);
  f.reports[0].status='REJECTED';
  assert.equal(step(f,3,sample(3,2,'warn')).reports.length,2);
  const other=(n,severity)=>{
    const b=sample(n,2,severity);
    Object.assign(b.diagnosis.faults[0],{code:'OTHER',module:'mqtt'});
    return b;
  };
  f=step(fresh(),1,other(1,'warn'));
  assert.equal(f.reports.length,0);
  f=step(f,2,other(2,'error'));
  f.reports[0].status='REJECTED';
  assert.equal(step(f,61,other(61,'error')).reports.length,1);
  assert.equal(step(f,62,other(62,'error')).reports.length,2);
});
test('terminal issues cannot absorb new findings while the original report awaits approval',()=>{
  const f=step(empty(),1);
  const terminal=r=>r.reportId===f.reports[0].reportId;
  const next=(fleet,n)=>intake(fleet,[{row:row(n),batch:sample(n)}],base+n*1000,terminal);
  assert.deepEqual(next(f,2).fleet.reports,f.reports);
  const reopened=next(f,1801);
  assert.equal(reopened.created,1);
  assert.equal(next(reopened.fleet,1802).merged,1);
  assert.deepEqual(reopened.fleet.reports[0],f.reports[0]);
});
test('malformed overrides fail closed',()=>{
  for (const invalid of [{minSeverity:'fatal'},{minSeverity:['warn']},{minHits:1.5},{minHits:1001},
      {cooldownMin:-1},{cooldownMin:43201},{recovery:{}},{recovery:'x'.repeat(501)},{modules:['mqtt']},null,[]]) {
    assert.throws(()=>policy({...policy(),codeRules:{[code]:invalid}}));
    assert.throws(()=>policy({...policy(),moduleRules:{mqtt:invalid}}));
  }
  for (const invalid of [{recovery:false},{moduleRules:{bad:{}}},{codeRules:null},{codeRules:[]},
    {codeRules:{HEALTHY:{}}},{codeRules:{bad:{}}},{codeRules:{['__proto__']:{}}}])
    assert.throws(()=>policy({...policy(),...invalid}));
});

test('ignore uses fault timestamp, clears pending hits and consumes the snapshot even on late arrival',()=>{
  const f=step({...empty(),taskPolicy:{...policy(),minHits:2}},1);
  const ignored=(id,c,sec)=>id==='bot' && c===code && sec===base/1000+2;
  const skipped=intake(f,[{row:row(10),batch:sample(2,3)}],base+10000,undefined,ignored).fleet;
  assert.equal(skipped.taskScan.hits['bot:'+code].last,base/1000+2);
  assert.equal(skipped.taskScan.hits['bot:'+code].count,0);
  const replay=step(skipped,11,sample(2,3));
  const fresh=step(replay,12);
  assert.equal(fresh.reports.length,0);
  assert.equal(step(fresh,13).reports[0].findings[0].count,2);
});
test('closure isolates late evidence and allows real recurrence within cooldown',()=>{
 const fleet=step(empty(),1);
 const closed=base+9000;
 const scan=(f,n,b)=>intake(f,[{row:row(n),batch:b}],base+n*1000,
   r=>r.reportId===fleet.reports[0].reportId,()=>false,()=>closed).fleet;
 const old=scan(fleet,10,sample(8));
 assert.deepEqual(old.reports,fleet.reports);
 const batch=sample(12,8);
 batch.diagnosis.faults[0].firstSeenAt=base/1000+5;
 batch.truncated=true;
 const next=scan(old,12,batch);
 assert.equal(next.reports.length,2);
 assert.equal(next.reports[1].findings[0].count,1);
 assert.equal(next.reports[1].evidenceTruncated,true);
 assert.equal(scan(next,13,sample(13)).reports.length,2);
});

test('test baseline rejects delayed old evidence and counts only the new endpoint of an overlapping window',()=>{
  const resetAt=base+2000;
  let f={...empty(),taskScan:{resetAt,start:resetAt+1,marks:{},hits:{}}};
  f=step(f,3,sample(2,17));
  assert.equal(f.reports.length,0);
  const overlap=sample(4,23);
  overlap.diagnosis.faults[0].firstSeenAt=base/1000;
  overlap.dnsAt=base+1000;
  f=step(f,5,overlap);
  const finding=f.reports[0].findings[0];
  assert.equal(finding.firstSeen,finding.lastSeen);
  assert.equal(finding.count,1);
  assert.ok(!finding.dnsFailure);
  assert.equal(step(f,6,overlap).reports[0].findings[0].count,1);
});

test('only later device health updates MQTT evidence, without copying raw events',()=>{
  const b=sample(1);
  b.dnsAt=base+1000;
  let f=step(empty(),1,b);
  assert.ok(f.reports[0].findings[0].dnsFailure);
  b.diagnosis.faults=[];
  b.diagnosis.health={sampledAt:base/1000+70,mqtt:true};
  f=step(f,70,b);
  b.diagnosis.health={sampledAt:base/1000+30,mqtt:false};
  f=step(f,80,b);
  assert.deepEqual(f.taskScan.mqtt['d:bot'],{at:base+70000,connected:true});
  assert.doesNotMatch(JSON.stringify(f),/private/);
});
