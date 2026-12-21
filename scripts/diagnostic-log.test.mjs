import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { listLogs, logPrefix, readLog, matchesRequest, summarize } from '../console/admin/diagnostic-log.js';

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
  assert.deepEqual(summarize(batch,rules),{errors:1,warnings:1,codes:['broken']});
});
