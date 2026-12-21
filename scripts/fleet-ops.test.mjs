import test from 'node:test';
import assert from 'node:assert/strict';
import {emptyOps,tickets,change,ignored,finished,readOps,saveOps} from '../console/admin/fleet-ops.js';
const start=Date.parse('2026-12-21T01:00:00Z');
const report={reportId:'r',devices:['robot'],source:'device',status:'WAIT_CONFIRM',updatedAt:new Date(start).toISOString(),
  findings:[{code:'IDX_DB_NOT_READY',severity:'error',lastSeen:new Date(start).toISOString(),count:4}]};
function fixture(){
 let ops=emptyOps(),time=start+1000;
 const fleet={reports:[structuredClone(report)],campaigns:[],verdicts:[]};
 function row(){return tickets(fleet,ops,time)[0];}
 function act(action,note='',extra={}){ops=change(ops,row(),{action,note,...extra},'ops',time++);}
 return {fleet,row,act,data:()=>ops};
}
test('only confirmed review closes a ticket, fresh evidence reopens it',()=>{
 const {fleet,act,row,data}=fixture();
 act('take');act('transfer','reproduced');assert.throws(()=>act('close','ok'));
 assert.throws(()=>act('recover'));act('recover','playback checked');act('close','confirmed by user');
 assert.ok(finished(data(),fleet.reports[0]));
 fleet.reports[0].findings[0].lastSeen=new Date(start+5000).toISOString();
 assert.equal(row().stage,'reopened');assert.equal(row().events.length,4);
});
test('temporary ignore expires and is isolated to the device',()=>{
 const {act,data}=fixture();act('ignore','planned reboot',{hours:1});
 assert.ok(ignored(data(),'robot','IDX_DB_NOT_READY',start+3000));
 assert.ok(!ignored(data(),'other','IDX_DB_NOT_READY',start+3000));
 assert.ok(!ignored(data(),'robot','IDX_DB_NOT_READY',start+4000000));
});
test('OTA confirmation only moves the associated device to verification',()=>{
 const {fleet,row,act}=fixture();
 act('transfer','engineering');
 fleet.campaigns.push({reportId:'r',uuid:'robot',campaignId:'c',state:'OTA_TEST',createdAt:new Date(start+1100).toISOString()});
 assert.equal(row().stage,'testing');assert.throws(()=>act('recover','unchecked'));
 fleet.campaigns[0].state='SUMMARY';
 fleet.verdicts.push({campaignId:'c',outcome:'confirmed',resultAt:start/1000+20});
 assert.equal(row().stage,'verify');
 fleet.reports[0].findings[0].lastSeen=new Date(start+21000).toISOString();
 assert.equal(row().stage,'reopened');
});
test('draft case requires closed issue and explicit review',()=>{
 const {act,data}=fixture();assert.throws(()=>act('draft','solution'));
 act('recover','ok');act('close','verified');act('draft','solution');
 assert.equal(data().cases[0].status,'draft');act('publish','reviewed');assert.equal(data().cases[0].status,'published');
});
test('CAS create, edit and stale failures never permit blind overwrites',async()=>{
 const missing=await readOps(async()=>{throw Error('S3 GET 404: NoSuchKey')});
 await saveOps(missing,emptyOps(),async o=>{assert.equal(o.ifNoneMatch,'*');return {etag:'v1'}});
 const current=await readOps(async o=>{o.onETag('v2');return Buffer.from(JSON.stringify(emptyOps()))});
 await assert.rejects(saveOps(current,emptyOps(),async o=>{assert.equal(o.ifMatch,'v2');throw Error('412')}),/412/);
 await assert.rejects(readOps(async()=>Buffer.from('{}')));
 await assert.rejects(readOps(async()=>{throw Error('S3 GET 403: denied')}));
});
