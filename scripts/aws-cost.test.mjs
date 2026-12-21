import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
globalThis.localStorage={getItem:()=>null};
const g=await import('../console/lib/graphql.js');
const src=readFileSync(new URL('../console/admin/admin.js',import.meta.url),'utf8');
const range=g.awsCostMonthUtcRange();
const row=(date,amount)=>({TimePeriod:{Start:date},Total:{UnblendedCost:{Amount:amount,Unit:'USD'}}});
const raw={ResultsByTime:[row(range.start,'2.11')]};
function run(cache,fetch){
  const state={session:{},tab:'cloudsub'};
  const ctx={...g,state,getAwsCostSummary:fetch,readAwsCostS3Cache:async()=>cache,writeAwsCostS3Cache:async()=>{},
    currentIdToken:()=>true,render(){},getLang:()=> 'zh',t:k=>k,COGNITO:{region:'ap'},S3_BUCKET:'ap',
    console:{warn(){}},setTimeout:f=>f()};
  runInNewContext(src.slice(src.indexOf('function applyAwsCostCache'),src.indexOf('function awsCostLineChart')),ctx);
  return ctx;
}
test('rate limited without cache never produces a zero balance or refresh timestamp',async()=>{
  const a=run(null,async()=>{throw Error('Rate limit exceeded')});
  await a.loadAwsCost().catch(()=>{});
  assert.equal(a.state.awsCost.month,null);
  assert.equal(a.state.awsCost.err,'awsRateLimited');
  assert.equal(a.state.awsCost.refreshedAt,'');
});
test('empty CE is missing, measured zero is valid, past dates excluded from month',async()=>{
  const a=run(null,async()=>({ResultsByTime:[]}));
  await a.loadAwsCost().catch(()=>{});
  assert.equal(a.state.awsCost.month,null);
  const b=run(null,async()=>({ResultsByTime:[row('2000-01-01','4.8'),row(range.start,'0')]}));
  await b.loadAwsCost();
  assert.equal(b.state.awsCost.month.totalUsd,0);
});
test('stale cache retained with original date on throttling, fresh cache avoids calls',async()=>{
  let n=0;
  const cache={monthRaw:raw,monthRange:range,refreshedAt:new Date().toISOString()};
  const a=run(cache,async()=>{n++;throw Error('Rate limit exceeded')});
  await a.loadAwsCost();
  assert.equal(n,0);
  cache.refreshedAt='2026-01-01T00:00:00Z';
  await a.loadAwsCost().catch(()=>{});
  assert.equal(n,1);
  assert.equal(a.state.awsCost.month.totalUsd,2.11);
  assert.equal(a.state.awsCost.refreshedAt,cache.refreshedAt);
  assert.equal(a.state.awsCost.err,'awsRateLimited');
});
