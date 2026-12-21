import test from 'node:test';
import assert from 'node:assert/strict';
import {enabled,analyzeOnce} from '../console/admin/fleet-ai.js';

const result={cause:'a',evidence:'b',steps:'c',verification:'d'};
function fixture(){
 const request={region:'ap-northeast-1'};
 const report={source:'device',reportId:'r-device-'+crypto.randomUUID(),devices:['robot'],
    findings:[{code:'IDX_DB_NOT_READY',excerpt:'private'}],objectKey:'private'};
 const sent=[];
 return {request,report,sent,live:()=>true,confirm:()=>true,token:()=> 'mock',apiId:'test123456',
  send:async(url,opts)=>{sent.push({url,opts});return Response.json({...result,extra:'private'});}};
}
test('no token or calls on disabled, wrong region, cancelled, stale or legacy views',async()=>{
 assert.equal(enabled('ap-northeast-1'),false);
 const f=fixture();
 for(const override of [{apiId:''},{request:{region:'eu-west-1'}},{apiId:'test.fail/'},
   {confirm:()=>false},{live:()=>false},{report:{...f.report,source:'other'}}]){
   await analyzeOnce({...f,...override,token:()=>assert.fail('unexpected token lookup')});
 }
 assert.equal(f.sent.length,0);
});
test('only confirmed clicks send identifiers, suppress duplicates and bind cache to evidence',async()=>{
 const f=fixture();
 const [r,s]=await Promise.all([analyzeOnce(f),analyzeOnce(f)]);
 assert.deepEqual(r,result);assert.equal(s,undefined);
 assert.deepEqual(await analyzeOnce(f),result);
 assert.equal(f.sent.length,1);
 const {url,opts}=f.sent[0];
 assert.equal(url,'https://test123456.execute-api.ap-northeast-1.amazonaws.com/analyze');
 assert.equal(opts.redirect,'error');
 assert.deepEqual(Object.keys(JSON.parse(opts.body)).sort(),['code','deviceId','reportId','requestId']);
 assert.doesNotMatch(opts.body,/private/);
 f.report.objectKey='new';await analyzeOnce(f);assert.equal(f.sent.length,2);
});
test('explicit retries reuse the id, stale and invalid responses cannot populate results',async()=>{
 const f=fixture(),ids=[];
 for(const response of [new Response(null,{status:429}),Response.json({cause:'partial'})]){
  await assert.rejects(analyzeOnce({...f,send:async(_,o)=>{ids.push(JSON.parse(o.body).requestId);return response;}}));
 }
 assert.equal(ids[0],ids[1]);
 let active=true;
 assert.equal(await analyzeOnce({...f,live:()=>active,send:async()=>{active=false;return Response.json(result);}}),undefined);
 assert.equal([...f.request.aiResults.values()][0].result,undefined);
});
