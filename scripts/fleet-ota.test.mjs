import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { dispatchTest, checkReceipt, pending, recordVerdict, receiptKey } from '../console/admin/fleet-ota.js';
import { logReason } from '../console/admin/diagnostic-log.js';

const start = Date.parse('2026-12-21T00:00:00Z');
const c = {campaignId:'fleet-'+'a'.repeat(32), uuid:'robot-1', deviceId:'1', packageVersion:'1.2.15',
  state:'OTA_TEST',verificationVersion:1,createdAt:new Date(start).toISOString(),
  verifyUntil:new Date(start+1800000).toISOString()};
const key = receiptKey(c);
const batch = {schema:'device-log-batch/v1',deviceId:c.uuid,reason:'post_ota',sessionId:c.campaignId,
  campaignId:c.campaignId,candidateVersion:c.packageVersion,firmwareVersion:c.packageVersion,
  bootAttempts:1,otaResult:'confirmed',resultAt:start/1000+125,events:[],diagnosis:{faults:[]}};
const list = async opts=>{
  assert.deepEqual(opts,{prefix:key,maxKeys:1});
  return {items:[{key,size:500}]};
};
const check=patch=>checkReceipt(c,list,async k=>{
  assert.equal(k,key);
  return gzipSync(JSON.stringify({...batch,...patch}));
},start+86400000);

test('reopen after deadline: valid on-time receipt wins, verification is idempotent',async()=>{
  assert.equal(logReason({key}),'post_ota');
  const v = await check({});
  assert.equal(v.outcome,'confirmed');
  assert.equal(v.decision,'inconclusive');
  const fleet={verdicts:[]}, campaign={...c};
  assert.ok(recordVerdict(fleet,campaign,v));
  assert.equal(campaign.state,'SUMMARY');
  assert.ok(!recordVerdict(fleet,campaign,v));
  assert.equal(fleet.verdicts.length,1);
  assert.ok(!pending({...c,verificationVersion:undefined}));
});

test('reject wrong device, reused version, invalid time, ordinary snapshot or unknown result',async()=>{
  for (const patch of [{deviceId:'other'},{sessionId:'other'},{campaignId:'old'},{candidateVersion:'other'},
    {reason:'manual'},{resultAt:start/1000-80},{resultAt:start/1000+2000},{otaResult:'accepted'}])
    await assert.rejects(check(patch));
});

test('rollback, failed restore, download, install, version and crash signals cannot pass',async()=>{
  for (const [code,patch] of [
    ...['rolled_back','rollback_failed','download_failed','apply_failed'].map(otaResult=>[otaResult,{otaResult,firmwareVersion:'old'}]),
    ['restarted',{bootAttempts:2}],['no_boot',{bootAttempts:0}],['mismatch',{firmwareVersion:'old'}],
    ['crash',{diagnosis:{faults:[{code:'KER_FATAL_SIGNAL'}]}}],
  ]) {
    const v=await check(patch);
    assert.equal(v.outcome,code);
    const campaign={...c};
    recordVerdict({verdicts:[]},campaign,v);
    assert.equal(campaign.state,'ROLLBACK_OR_HOLD');
  }
});

test('only a successful empty lookup counts as missing evidence',async()=>{
  const empty=async()=>({items:[]});
  assert.equal(await checkReceipt(c,empty,null,start+1800000),null);
  assert.equal((await checkReceipt(c,empty,null,start+1860000)).outcome,'timeout');
  await assert.rejects(checkReceipt(c,async()=>{throw Error('403');},null,start+1860000),/403/);
});

function fixture(options={}) {
  const calls=[];
  let campaign;
  const args={candidate:{reportId:'r',packageVersion:c.packageVersion,deviceBuildType:'Test',objectKey:'candidate'},uuid:c.uuid,
    deviceId:c.deviceId,actor:'ops',signed:'test-only', live:()=>true,
    register:async entry=>{
      calls.push('register');
      if (options.conflict) throw Error('412');
      campaign=entry;
      assert.ok(pending(entry));
      assert.doesNotMatch(JSON.stringify(entry),/test-only/);
    },
    finish:async (entry,v)=>calls.push(v.outcome),
    send:async(id,method,p)=>{
      assert.equal(id,c.uuid);
      if (method==='getLogShipCommand') {
        calls.push('get');
        return {status:1123,params:{logShipService:{mode:'off',deviceVersion:options.version || '1.2.14',deviceBuildType:options.build,otaVerificationVersion:options.old?0:1}}};
      }
      if (method==='getDeviceGeneralInformationCommand') return {params:{deviceGeneralInformation:{
        deviceVersion:options.version,deviceBuildType:options.build}}};
      if (method==='setLogShipCommand') {
        const grant=p.logShipService;
        assert.equal(grant.sessionId,campaign.campaignId);
        calls.push(grant.action);
        if (grant.action==='start') {
          assert.equal(grant.candidateVersion,c.packageVersion);
          assert.equal(grant.durationSec,1800);
          assert.deepEqual(grant.modules,['ota','crash']);
        }
        return {status:1124,params:{logShipService:{...grant,accepted:!options.denied,remainingSec:1800}}};
      }
      assert.equal(method,'setRemoteOtaServiceCommand');
      assert.equal(p.remoteOtaService.upgradeOther,campaign.campaignId);
      calls.push('send');
      if (options.lost) throw Error('timeout');
      return {status:options.rejected?-1:1055};
    }};
  return {args,calls};
}
test('1055 and missing ACK both stay pending without resending or stopping',async()=>{
  for (const lost of [false,true]) {
    const {calls,args}=fixture({lost});
    assert.equal(await dispatchTest(args),!lost);
    assert.deepEqual(calls,['get','register','start','send']);
  }
});
test('capability, conditional registration, grant and explicit rejection gates',async()=>{
  for (const [option,expected] of [
    ['old',['get']],['conflict',['get','register']],
    ['denied',['get','register','start','stop','unarmed']],
    ['rejected',['get','register','start','send','stop','rejected']],
  ]) {
    const {calls,args}=fixture({[option]:true});
    await assert.rejects(dispatchTest(args));
    assert.deepEqual(calls,expected);
  }
});

test('diagnostic detail belongs only to the same verified result, no raw events in the index',async()=>{
  const {readTestDetail}=await import('../console/admin/fleet-ota.js');
  const d={health:{mqtt:true},otaMetrics:{before:{mqtt:false}},faults:[]};
  const v=await check({diagnosis:d});
  assert.equal(Object.hasOwn(v,'diagnosis'),false);
  const get=async path=>{
    assert.equal(path,key);
    return gzipSync(JSON.stringify({...batch,diagnosis:d}));
  };
  assert.deepEqual(await readTestDetail(c,v,get),{health:d.health,ota:d.otaMetrics});
  for (const patch of [{receipt:'other'},{outcome:'rolled_back'},{resultAt:99},{firmwareVersion:'other'}])
    await assert.rejects(readTestDetail(c,{...v,...patch},get));
  await assert.rejects(readTestDetail(c,v,async()=>gzipSync(JSON.stringify({...batch,campaignId:'other'}))));
});

test('all three test builds support cross-version upgrades and six confirmed same-version switches',async()=>{
  for (const target of ['Debug','Test','Release']) {
    const fresh=fixture();
    fresh.args.candidate.deviceBuildType=target;
    assert.equal(await dispatchTest(fresh.args),true);
    for (const build of ['Debug','Test','Release',undefined]) {
      const {args,calls}=fixture({version:c.packageVersion,build});
      args.candidate.deviceBuildType=target;
      if (!build || target===build) {
        await assert.rejects(dispatchTest(args),/相同版本|未返回构建类型/);
        assert.deepEqual(calls,['get']);
        continue;
      }
      let approval;
      await assert.rejects(dispatchTest(args),err=>!!(approval=err.switchRequest));
      assert.deepEqual(calls,['get']);
      for(const patch of [{uuid:'other'},{objectKey:'other'},{fromBuildType:target},{targetBuildType:build},{expiresAt:0}])
        await assert.rejects(dispatchTest({...args,approval:{...approval,...patch}}),/重新下发/);
      assert.ok(calls.every(call=>call==='get'));
      assert.equal(await dispatchTest({...args,approval}),true);
      assert.deepEqual(calls.slice(-4),['get','register','start','send']);
    }
  }
});

test('a v2 receipt must match the installed build even when the version number matches',async()=>{
  for(const deviceBuildType of ['Debug','Test','Release',undefined]){
    const campaign={...c,verificationVersion:2,targetBuildType:'Test'};
    const result=await checkReceipt(campaign,list,async()=>gzipSync(JSON.stringify({...batch,deviceBuildType})),start+200000);
    const ok=deviceBuildType==='Test';
    assert.equal(result.outcome,ok?'confirmed':'build_mismatch');
    assert.ok(recordVerdict({verdicts:[]},campaign,result));
    assert.equal(campaign.state,ok?'SUMMARY':'ROLLBACK_OR_HOLD');
  }
});
