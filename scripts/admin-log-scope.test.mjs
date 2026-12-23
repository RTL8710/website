import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
const source=readFileSync(new URL('../console/admin/admin.js',import.meta.url),'utf8');
const scope=source.slice(source.indexOf('const DIAG_PREFIX'),source.indexOf('const DIAG_ZIP_CACHE'));
const deletion=source.slice(source.indexOf('async function deleteOneDiagLog'),source.indexOf('function askDeleteDiagLogs'));
const prefix='public/diagnostics/';
test('support log listing and deletion exclude firmware, telemetry, state and malformed keys',async()=>{
  const good=['app/user/ABCD2345/log.zip','device/robot/id/user/ABCD2345/log.zip','device/robot/user/ABCD2345/log.out.gz','user/ABCD2345/log.zip'];
  const bad=['fleet-logs/id/log.json.gz','fleet-candidates/1.3.3/a.tar.gz','fleet-state/index.json','fleet-state/ABCD2345/x','app/user/1.3.3/x','../ABCD2345/log.zip'];
  const state={},env={state,COGNITO:{region:'r'},S3_BUCKET:'b',resolvedCreds:async()=>({accessKeyId:'test'}),
    listS3Objects:async()=>({items:[...good,...bad].map(k=>({key:prefix+k}))}),deleteS3Object:()=>assert.fail('delete'),DIAG_ZIP_CACHE:new Map()};
  runInNewContext(scope+deletion,env);
  await env.loadDiagLogs();
  assert.deepEqual(Array.from(state.diagLogs,x=>x.key),good.map(k=>prefix+k));
  for(const k of bad) await assert.rejects(env.deleteOneDiagLog({key:prefix+k},{}),/support log/);
});

test('manual report on a later fleet page appears once as a read-only device log',async()=>{
  const key=prefix+'fleet-logs/robot-1/2026-12-23T08-05-36Z-manual-ticket-e89059fce40ad639.json.gz';
  const state={},env={state,COGNITO:{region:'r'},S3_BUCKET:'b',resolvedCreds:async()=>({accessKeyId:'test'}),
    listS3Objects:async(_,q)=>q.prefix===prefix?{items:[{key}]}:
      q.continuationToken?{items:[{key}]}:{items:[],nextToken:'next'}};
  runInNewContext(scope+deletion,env);
  await env.loadDiagLogs();
  assert.equal(state.diagLogs.length,1);
  assert.equal(state.diagLogs[0].source,'device');
  assert.equal(state.diagLogs[0].deviceId,'robot-1');
  await assert.rejects(env.deleteOneDiagLog({key},{}),/support log/);
});
