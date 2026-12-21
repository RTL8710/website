import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { listLogs, logPrefix, readLog, matchesRequest, summarize, filterHistory, logReason } from '../console/admin/diagnostic-log.js';

const prefix = logPrefix('robot');
const one = {key:prefix + '2026-12-21T02-00-00Z-manual-ticket-1234567890abcdef.json.gz',lastModified:'2026-12-21'};
const two = {key:prefix + 'timer.json.gz',lastModified:'2026-12-20'};
const batch = {schema:'device-log-batch/v1',deviceId:'robot',reason:'manual',requestId:'ticket',
  events:[{level:'WARN',message:'slow'},{level:'ERROR',message:'broken'},
    {level:'INFO',message:'ignore'},{level:'ERROR',message:'[RSS_FN] probe'}]};
test('history is isolated by device, paginated, deduplicated and newest first', async()=>{
  const rows = await listLogs('robot',async opts=>{
    assert.equal(opts.prefix,prefix);
    if (opts.continuationToken) return {items:[one,two]};
    return {items:[two,{key:logPrefix('other')+'x.json.gz'},{key:prefix+'../x.json.gz'}],nextToken:'next'};
  });
  assert.deepEqual(rows,[one,two]);
  assert.throws(()=>logPrefix('../'));
  await assert.rejects(listLogs('robot',async()=>({items:[],nextToken:'loop'})),/Repeated/);
});
test('only the exact manual request key matches',()=>{
  assert.ok(matchesRequest(one,'ticket'));
  assert.ok(!matchesRequest(one,'tick'));
  assert.ok(!matchesRequest(two,'ticket'));
  assert.ok(!matchesRequest({...one,key:one.key.replace('-manual-','-timer-')},'ticket'));
});
test('gzip validation binds the payload to the selected device and limits expansion',async()=>{
  const data = gzipSync(JSON.stringify(batch));
  assert.deepEqual(await readLog('robot',one,async()=>data),batch);
  await assert.rejects(readLog('other',one,async()=>data),/Invalid key/);
  await assert.rejects(readLog('robot',one,async()=>gzipSync(JSON.stringify({...batch,deviceId:'other'}))),/mismatch/);
  await assert.rejects(readLog('robot',one,async()=>gzipSync(Buffer.alloc(8388609))),/8 MiB/);
  await assert.rejects(readLog('robot',{...one,size:2097153},async()=>data),/size/);
});
test('browser rules exclude probes and INFO-only false positives',()=>{
  const rules = ['broken','ignore','probe'].map(code=>({code,detect:{logRegex:code}}));
  const {errors,warnings,codes,ignored} = summarize(batch,rules);
  assert.deepEqual({errors,warnings,codes,ignored},{errors:1,warnings:1,codes:['broken'],ignored:1});
});
test('maintenance warnings are excluded without hiding genuine storage errors',()=>{
  const events = [{level:'WARNING',message:'SdCardService.cpp:357] File deleted successfully: first.MP4'},
    {level:'ERROR',message:'SdCardService.cpp:357] No space left on device'}];
  const s=summarize({events},[{code:'HW_DISK_FULL',severity:'critical',detect:{logRegex:'No space left',healthCounter:'full'}}]);
  assert.equal(s.ignored,1);
  assert.equal(s.warnings,0);
  assert.equal(s.errors,1);
  assert.deepEqual(s.codes,['HW_DISK_FULL']);
  assert.equal(s.health,null);
});
test('device count wins over matching browser rules. Legacy times are sorted and weighted',()=>{
  const rules=[{code:'A',severity:'warn',detect:{logRegex:'abc',logRegexAnyLevel:'abc'}},
    {code:'B',severity:'critical',detect:{logRegex:'abc'}}];
  const events=[{level:'ERROR',message:'abc',ts:'2026-12-22T00:00:00Z',count:4},
    {level:'ERROR',message:'abc',ts:'2026-12-20T00:00:00Z'}];
  const diagnosis={version:1,health:{mqtt:false},faults:[{code:'B',severity:'critical',count:8,firstSeenAt:1,updatedAt:100}]};
  const s=summarize({events,diagnosis},rules);
  assert.deepEqual(s.codes,['B','A']);
  assert.deepEqual(s.findings[0],{code:'B',severity:'critical',count:8,first:1000,last:100000,source:'device'});
  assert.equal(s.findings[1].count,5);
  assert.equal(s.findings[1].first,Date.parse(events[1].ts));
  assert.equal(s.findings[1].last,Date.parse(events[0].ts));
  assert.equal(s.health.mqtt,false);
});
test('history filters separate uninspected batches, selected dates and known reasons',()=>{
  assert.equal(logReason(one),'manual');
  assert.equal(logReason(two),'');
  const index=new Map();
  const a={...one,lastModified:'2026-12-21T02:00:00'};
  const b={...two,lastModified:'2026-12-19T01:00:00'};
  assert.deepEqual(filterHistory([a,b],index,{reason:'manual'}),{matches:[a],unknown:[b]});
  assert.deepEqual(filterHistory([a,b],index,{from:'2026-12-21',until:'2026-12-21',code:'mqtt'}),{matches:[],unknown:[a]});
  index.set(b.key,{reason:'trigger',codes:['MQTT_INTERRUPTED']});
  assert.deepEqual(filterHistory([a,b],index,{code:'mqtt',reason:'trigger'}),{matches:[b],unknown:[]});
  assert.deepEqual(filterHistory([a,b],index,{code:'other',reason:'trigger'}),{matches:[],unknown:[]});
});

test('shutdown and MQTT messages do not imply repair failure, index timeout or camera driver errors',async()=>{
  const {readFileSync}=await import('node:fs');
  const catalog=JSON.parse(readFileSync(new URL('../console/device/fault-catalog.json',import.meta.url))).faults;
  const codes=message=>summarize({events:[{message,level:'ERROR'}]},catalog).codes;
  assert.ok(!codes('SystemControl.cpp:563] RestartEvent kind=graceful_exit signal=15').includes('IDX_DB_REPAIR_FAIL'));
  const mqtt=codes('AwsIotMqttService.cpp:372] AwsIotMqtt connection interrupted: AWS_ERROR_MQTT_TIMEOUT');
  assert.ok(!mqtt.includes('KER_CAMERA_DRIVER') && !mqtt.includes('KER_VI_TIMEOUT'));
  const db=codes('RecordIndexModule.cpp:1352] DB not initialized');
  assert.ok(db.includes('IDX_DB_NOT_READY') && !db.includes('IDX_WAIT_TIMEOUT'));
  assert.ok(codes('addRecordAllIndex: DB init timeout').includes('IDX_WAIT_TIMEOUT'));
  assert.ok(codes('VI capture timeout').includes('KER_VI_TIMEOUT'));
  assert.ok(codes('DB repair failed 3 times, exiting for watchdog restart').includes('IDX_DB_REPAIR_FAIL'));
});
