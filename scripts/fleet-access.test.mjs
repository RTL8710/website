// node --test scripts/fleet-access.test.mjs (Node 22.15+). No browser session or AWS access.
import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { registerHooks } from 'node:module';

const mocks = {
  '../config.js': "export const COGNITO={region:'test'}, S3_BUCKET='fixture'",
  '../lib/auth.js': "export const currentIdToken=()=>null, resolvedCreds=async()=>({accessKeyId:'mock'})",
  '../lib/sigv4.js': 'export const getS3Object=(_,o)=>o.key.endsWith("/operations.json")?(globalThis.readOpsFixture?.(o)??Promise.reject(Error("S3 GET 404: NoSuchKey"))):globalThis.readIndex(o), listS3Objects=(_,o)=>o.prefix?.endsWith("/operations.json")?{items:globalThis.readOpsFixture?[{key:o.prefix}]:[]}:globalThis.listTest(o), putS3Object=(_,o)=>globalThis.writeIndex(o), presignS3Get=(_,url)=>url+"?X-Amz-Signature=mock"',
  '../lib/iot-rpc.js': 'export const sendCommand=(...args)=>globalThis.testCommand(...args)',
  '../lib/ui.js': 'export const h=(tag,props,...kids)=>({tag,props,kids,style:props?.style,setAttribute(k,v){props[k]=v}}); export const loading=text=>h("div",{class:"ahs-load"},text)',
  './i18n.js': "export const getLang=()=> 'zh', t=k=>k",
  './admin-diagnostics.js': "export const diagnostics=(_state,_devices,allowed)=>allowed?'ALLOWED':'DENIED'",
};
const hooks = registerHooks({
  resolve(specifier,context,next) {
    const mock = mocks[specifier.split('?')[0]];
    if (mock) return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(mock)};
    return next(specifier,context);
  },
});
const {loadFleetState,viewFleet,applyFleetOtaPush,watchTests} = await import('../console/admin/admin-fleet.js');
const {advance,updateTransfer,transferView}=await import('../console/admin/fleet-progress.js');
hooks.deregister();
const makeState = (account='ops')=>({session:{account},fleetFaultCatalog:[{code:'A'}]});
const index = (id='ops')=>Buffer.from(JSON.stringify({
  schema:'fleet-state/v1',allowlists:{person:[{id}],device:[],code:[]},reports:[],jobs:[]
}));
const render = state=>JSON.stringify(viewFleet(state,{}));
function renderDiagnostics(state) {
  const ui=uploadFixture(state,{render(){}});
  if (state.fleet && state.fleetUI?.tab!=='diag') ui.click('远程诊断');
  return render(state);
}

test('no permissions verdict or empty success until the index has loaded',async()=>{
  const state=makeState();
  const pending=Promise.withResolvers();
  globalThis.readIndex=()=>pending.promise;
  assert.doesNotMatch(render(state),/DENIED|ALLOWED|一切正常/);
  const loading=loadFleetState(state);
  assert.match(render(state),/ahs-load/);
  assert.doesNotMatch(render(state),/DENIED|ALLOWED|一切正常/);
  pending.resolve(index());
  await loading;
  assert.match(renderDiagnostics(state),/ALLOWED/);
  assert.doesNotMatch(render(state),/DENIED/);
});
test('real allowlist mismatch remains read-only',async()=>{
  globalThis.readIndex=async()=>index();
  const state=makeState('another');
  await loadFleetState(state);
  assert.match(renderDiagnostics(state),/DENIED/);
  assert.doesNotMatch(render(state),/ALLOWED/);
});
test('storage, credentials, network and corrupt data show distinct retry states, never writable',async()=>{
  const state=makeState();
  for (const [reason,msg] of [['S3 GET 403: denied',/403/],['未登录',/登录凭证/],['Failed to fetch',/网络/],['bad',/格式异常/]]) {
    globalThis.readIndex=async()=>{if(reason==='bad')return Buffer.from('{}');throw Error(reason);};
    await loadFleetState(state);
    const view=render(state);
    assert.match(view,msg);
    assert.doesNotMatch(view,/ahs-load/);
    assert.match(view,/重新加载/);
    assert.doesNotMatch(view,/ALLOWED|DENIED|一切正常/);
    globalThis.readIndex=async()=>index();
    await loadFleetState(state);
    assert.match(renderDiagnostics(state),/ALLOWED/);
  }
});
test('a late response cannot override a newer refresh or authorize another account',async()=>{
  const state=makeState();
  const slow=Promise.withResolvers();
  globalThis.readIndex=()=>slow.promise;
  const old=loadFleetState(state);
  await Promise.resolve();
  globalThis.readIndex=async()=>index('someone-else');
  await loadFleetState(state);
  slow.resolve(index());
  await old;
  assert.match(renderDiagnostics(state),/DENIED/);
  state.session={account:'someone-else'};
  assert.doesNotMatch(render(state),/ALLOWED/);
});

test('reopening fleet conditionally writes timeout once and never displays a conflicted verdict',async()=>{
  globalThis.document={hidden:false};
  const c={campaignId:'fleet-'+'a'.repeat(32),state:'OTA_TEST',verificationVersion:1,uuid:'robot',deviceId:'robot',
    createdAt:new Date(0).toISOString(),verifyUntil:new Date(1800000).toISOString(),packageVersion:'1.2.15'};
  const data={...JSON.parse(index()),campaigns:[c]};
  let writes=0;
  globalThis.readIndex=async o=>{o.onETag('"original"');return Buffer.from(JSON.stringify(data));};
  globalThis.listTest=async()=>({items:[]});
  for (const conflict of [true,false]) {
    const state={...makeState(),tab:'fleet'};
    const rendered=Promise.withResolvers();
    globalThis.writeIndex=async o=>{
      writes++;
      assert.equal(o.ifMatch,'"original"');
      assert.equal(JSON.parse(await o.body.text()).verdicts[0].outcome,'timeout');
      if (conflict) throw Error('S3 PUT 412: stale');
      return {etag:'"next"'};
    };
    await loadFleetState(state,()=>rendered.resolve());
    await rendered.promise;
    await state.fleetRequest.otaDone;
    assert.equal(state.fleet.verdicts.length,conflict?0:1);
    assert.equal(state.fleetRequest.etag,conflict?'"original"':'"next"');
    assert.match(render(state),conflict?/状态冲突/:/验证超时/);
    assert.doesNotMatch(render(state),/一切正常/);
  }
  assert.equal(writes,2);
  delete globalThis.document;
});

test('replace a staged candidate without dispatching or changing the approved report',async()=>{
  const state=makeState();
  const data={...JSON.parse(index()),reports:[{reportId:'r1',status:'APPROVED'}],
    candidates:[{reportId:'r1',packageVersion:'1.3.1',objectKey:'old'}],campaigns:[]};
  globalThis.readIndex=async o=>{o.onETag('"prior"');return Buffer.from(JSON.stringify(data));};
  const writes=[];
  globalThis.writeIndex=async o=>{writes.push(o);return {etag:'"new"'};};
  await loadFleetState(state);
  const api={render(){},toast(){}};
  const button=(node,name)=>{
    if (node?.tag==='button' && node.kids.includes(name)) return node;
    return (node?.kids||[]).map(child=>button(child,name)).find(Boolean);
  };
  const click=name=>button(viewFleet(state,api),name).props.onclick();
  click('更换候选包');
  assert.equal(state.fleetModal.reportId,'r1');
  const draft=state.fleetUploadDraft;
  draft.version='1.3.2';
  draft.file={name:'robot_system_v1.3.2_test.tar.gz'};
  await click('上传');
  assert.equal(writes.length,0);
  draft.file={name:'robot_system_v1.3.2.tar.gz'};
  await click('上传');
  assert.equal(writes.length,2);
  assert.equal(writes[1].ifMatch,'"prior"');
  const saved=JSON.parse(await writes[1].body.text());
  assert.deepEqual(saved.reports,data.reports);
  assert.equal(saved.campaigns.length,0);
  assert.equal(saved.candidates.at(-1).packageVersion,'1.3.2');
  assert.match(render(state),/修复包 1.3.2 已就绪/);
  state.fleet.campaigns.push({reportId:'r1',state:'OTA_TEST'});
  assert.doesNotMatch(render(state),/更换候选包/);
});

function uploadFixture(state,api) {
  const find=(node,match)=>match(node) ? node : (node?.kids || []).map(k=>find(k,match)).find(Boolean);
  const element=match=>find(viewFleet(state,api),match);
  const click=name=>element(n=>n?.tag==='button' && n.kids.includes(name)).props.onclick();
  const select=file=>element(n=>n?.props?.type==='file').props.onchange({target:{files:[file]}});
  return {click,select,element};
}
async function startUpload() {
  const state=makeState();
  const data={...JSON.parse(index()),reports:[{reportId:'r',status:'APPROVED'}]};
  globalThis.readIndex=async o=>{o.onETag('"prior"');return Buffer.from(JSON.stringify(data));};
  await loadFleetState(state);
  const api={render(){viewFleet(state,api);},toast(){}};
  const ui=uploadFixture(state,api);
  ui.click('上传修复包');
  return {state,...ui};
}
test('file selection replaces stale version, reports transfer and registration, and resets on failure',async()=>{
  const {state,click,select,element}=await startUpload();
  await select({name:'robot_system_v1.3.2.tar.gz',size:200});
  const draft=state.fleetUploadDraft;
  assert.equal(draft.version,'1.3.2');
  await select({name:'robot_system_v1.3.3-rc1.tar.gz',size:200});
  assert.equal(draft.version,'1.3.3-rc1');
  const transfer=Promise.withResolvers(), registration=Promise.withResolvers();
  let calls=0;
  globalThis.writeIndex=async o=>{
    calls++;
    if (o.onProgress) {
      o.onProgress(47);
      return transfer.promise;
    }
    return registration.promise;
  };
  const request=click('上传');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(element(n=>n?.props?.role==='progressbar').props['aria-valuenow'],'47');
  await click('上传中…');
  assert.equal(calls,1);
  transfer.resolve({});
  await new Promise(resolve=>setImmediate(resolve));
  assert.match(render(state),/正在登记候选包/);
  assert.equal(state.fleet.candidates.length,0);
  registration.reject(Error('S3 PUT 412: stale'));
  await request;
  assert.equal(draft.busy,false);
  assert.equal(state.fleet.candidates.length,0);
  assert.equal(draft.file.name,'robot_system_v1.3.3-rc1.tar.gz');
});
test('cancel aborts the file transfer and cannot save or close a newer draft',async()=>{
  const {state,click,select}=await startUpload();
  await select({name:'robot_all_v1.3.2.tar.gz',size:200});
  const transfer=Promise.withResolvers();
  let signal,calls=0;
  globalThis.writeIndex=async o=>{signal=o.signal;calls++;return transfer.promise;};
  const request=click('上传');
  await new Promise(resolve=>setImmediate(resolve));
  click('取消');
  assert.equal(signal.aborted,true);
  click('上传修复包');
  transfer.resolve({});
  await request;
  assert.equal(calls,1);
  assert.equal(state.fleetUploadDraft.version,'');
  assert.equal(state.fleet.candidates.length,0);
});

async function workspaceFixture(account='ops') {
  const state=makeState(account);
  state.fleetFaultCatalog=[{code:'A',title_i18n:{zh:'连接异常'}}];
  const reports=['A','A','A','A','B'].map((code,i)=>({reportId:'r'+i,devices:['robot'],jobId:'j'+i,
    updatedAt:'2026-12-1'+i+'T12:00:00Z',status:'PENDING',findings:[{code,severity:i===4?'warn':'error',count:1}]}));
  const jobs=reports.map(r=>({jobId:r.jobId,state:'PENDING'}));
  const data={...JSON.parse(index()),reports,jobs};
  globalThis.readIndex=async o=>{o.onETag('"prior"');return Buffer.from(JSON.stringify(data));};
  const writes=[];
  globalThis.writeIndex=async o=>{writes.push(JSON.parse(await o.body.text()));return {etag:'"next"'};};
  await loadFleetState(state);
  return {state,writes,...uploadFixture(state,{render(){},toast(){}})};
}

test('task-first navigation groups major findings and retains the filter and expansion across tabs',async()=>{
  const {state,writes,click,element}=await workspaceFixture();
  const home=render(state);
  assert.match(home,/连接异常/);
  assert.match(home,/4 份报告/);
  assert.match(home,/仅观察 1/);
  assert.doesNotMatch(home,/ALLOWED|r0|高级设置/);
  const stat=element(n=>n?.props?.class==='glass fw-stat fw-review');
  assert.equal(stat.kids.at(-1).kids[0],'1');
  stat.props.onclick();
  click('展开 4');
  click('远程诊断');
  assert.match(render(state),/ALLOWED/);
  click('系统设置');
  assert.match(render(state),/人员白名单/);
  click('任务中心');
  assert.equal(state.fleetUI.filter,'review');
  assert.match(render(state),/收起/);
  click('查看详情');
  assert.match(render(state),/fw-drawer/);
  click('✕');
  click('全部驳回');
  assert.match(render(state),/确认驳回 \(4\)/);
  click('取消');
  assert.equal(writes.length,0);
  await click('批准');
  assert.equal(writes.length,1);
  const {reports,jobs}=writes[0];
  assert.deepEqual(reports.map(r=>r.status),['REJECTED','REJECTED','REJECTED','APPROVED','PENDING']);
  assert.deepEqual(jobs.map(j=>j.state),['OBSERVE','OBSERVE','OBSERVE','APPROVED','PENDING']);
  assert.equal(reports[0].approveNote,'合并到 r3');
  click('升级管理');
  assert.match(render(state),/上传修复包/);
});

test('history supports local dates, device, code and status filters, with independent pages',async()=>{
  const {state,writes,click}=await workspaceFixture();
  state.fleet.audit=Array.from({length:11},(_,i)=>({action:'entry-'+i}));
  click('历史记录');
  state.fleetFilter={code:'A',device:'robot',from:'2026-12-09',to:'2026-12-14',status:'PENDING'};
  assert.match(render(state),/4 \/ 5/);
  state.fleetFilter.status='APPROVED';
  assert.match(render(state),/0 \/ 5/);
  click('重置');
  click('审计流水 · 11');
  assert.match(render(state),/1 \/ 2 · 11/);
  click('下一页');
  assert.match(render(state),/2 \/ 2 · 11/);
  click('全部报告 · 5');
  assert.match(render(state),/5 \/ 5/);
  assert.equal(writes.length,0);
});

test('read-only users cannot approve in the drawer or use package and settings actions',async()=>{
  const {state,writes,click,element}=await workspaceFixture('reader');
  state.fleet.reports[4].status='APPROVED';
  assert.doesNotMatch(render(state),/上传修复包|全部驳回/);
  click('展开 4');
  click('查看详情');
  assert.equal(element(n=>n?.tag==='button' && n.kids.includes('批准')),undefined);
  click('✕');
  click('升级管理');
  assert.doesNotMatch(render(state),/上传修复包/);
  click('系统设置');
  assert.doesNotMatch(render(state),/请求分析|加入/);
  assert.equal(element(n=>n?.tag==='button' && n.kids.includes('自动')).props.disabled,true);
  assert.equal(writes.length,0);
});

test('verification exceptions precede groups, show actual evidence and cannot imply a successful installation',async()=>{
  const {state,click}=await workspaceFixture();
  state.fleet.reports[4].status='APPROVED';
  state.fleet.campaigns.push({campaignId:'c',reportId:'r4',state:'ROLLBACK_OR_HOLD',packageVersion:'1.3.2',deviceId:'robot'});
  state.fleet.verdicts.push({campaignId:'c',source:'ota-verification/v1',outcome:'timeout',summary:'验证超时'});
  const home=render(state);
  assert.ok(home.indexOf('验证超时')>=0 && home.indexOf('验证超时')<home.indexOf('连接异常'));
  click('查看验证');
  assert.match(render(state),/任务已登记/);
  assert.doesNotMatch(render(state),/已收到回执|已转正/);
});

test('standalone uploads require no report, coexist with report packages and wait for explicit dispatch',async()=>{
  const {state,click,writes,select,element}=await workspaceFixture();
  state.fleet.reports=[];
  const linked={reportId:'old',packageVersion:'1.3.2',objectKey:'original'};
  state.fleet.candidates=[linked];
  click('升级管理');
  click('独立上传升级包');
  await select({name:'robot_system_v1.3.2.tar.gz',size:123});
  await click('上传');
  assert.equal(writes.length,0); // direct uploads require a verified manifest
  const header=Buffer.alloc(512);
  header.write('MANIFEST.json');
  const payload=Buffer.from(JSON.stringify({version:'1.3.2',type:'system',reboot:true}));
  header.write(payload.length.toString(8).padStart(11,'0'),124);
  const packageFile=new File([gzipSync(Buffer.concat([header,payload,Buffer.alloc(2048)]))],'robot_system_v1.2.0.tar.gz');
  await select(packageFile);
  assert.equal(state.fleetUploadDraft.version,'1.3.2');
  const save=globalThis.writeIndex;
  globalThis.writeIndex=async o=>o.body===packageFile?{}:save(o);
  await click('上传');
  assert.equal(writes.length,1);
  const saved=writes[0];
  assert.deepEqual(saved.candidates,[linked]);
  assert.deepEqual(saved.reports,[]);
  assert.deepEqual(saved.campaigns,[]);
  assert.equal(saved.buildRequested,undefined);
  assert.equal(saved.standaloneCandidates[0].latestPackage,false);
  assert.equal(saved.standaloneCandidates[0].packageVersion,'1.3.2');
  const ready=element(n=>n?.props?.class==='glass fw-stat fw-ready');
  assert.equal(ready.kids.at(-1).kids[0],'1');
  ready.props.onclick();
  click('下发到测试机');
  assert.match(render(state),/请先在「系统设置」/);
  assert.equal(state.fleetModal.objectKey,saved.standaloneCandidates[0].objectKey);
  assert.equal(writes.length,1);
});

test('standalone uploads retain different builds and replace only the matching build',async()=>{
  const {state,click,select}=await workspaceFixture();
  const save=globalThis.writeIndex;
  globalThis.writeIndex=async o=>o.body instanceof File?{}:save(o);
  click('升级管理');
  for (const deviceBuildType of ['Release','Test','Debug','Test']) {
    click('独立上传升级包');
    const header=Buffer.alloc(512);
    header.write('MANIFEST.json');
    const payload=Buffer.from(JSON.stringify({version:'1.3.8',type:'system',reboot:true,deviceBuildType}));
    header.write(payload.length.toString(8).padStart(11,'0'),124);
    await select(new File([gzipSync(Buffer.concat([header,payload,Buffer.alloc(2048)]))],'robot_system_v1.3.8.tar.gz'));
    assert.equal(state.fleetUploadDraft.deviceBuildType,deviceBuildType);
    assert.ok(render(state).includes(deviceBuildType));
    await click('上传');
  }
  assert.deepEqual(state.fleet.standaloneCandidates.map(p=>p.deviceBuildType),['Release','Debug','Test']);
});

test('ready counts actionable reports and standalone packages, never historical versions or active tests',async()=>{
  const {state,element,click}=await workspaceFixture();
  state.fleet.reports.slice(0,2).forEach((r,i)=>{
    r.status='APPROVED';
    for (const v of ['1.3.1','1.3.2']) state.fleet.candidates.push({reportId:r.reportId,packageVersion:v});
  });
  const count=()=>element(n=>n?.props?.class==='glass fw-stat fw-ready').kids.at(-1).kids[0];
  assert.equal(count(),'2');
  state.fleet.standaloneCandidates=[{packageVersion:'1.4.0',objectKey:'solo',standalone:true,channel:'candidate',latestPackage:false}];
  assert.equal(count(),'3');
  state.fleet.campaigns.push({objectKey:'solo',state:'OTA_TEST',campaignId:'solo-test',deviceId:'robot'});
  assert.equal(count(),'2');
  click('升级管理');
  assert.match(render(state),/独立上传升级包/);
  state.fleet.allowlists.person=[{id:'someone-else'}];
  assert.doesNotMatch(render(state),/独立上传升级包|下发到测试机/);
});

test('standalone test uses the exact selected package, registers before arming and awaits verification',async()=>{
  const {state,click,writes}=await workspaceFixture();
  state.tab='fleet';
  state.fleet.allowlists.device=[{id:'robot',role:'test'}];
  state.fleet.reports=[];
  const objectKey='public/diagnostics/fleet-candidates/1.4.0/pkg.tar.gz';
  state.fleet.standaloneCandidates=[{standalone:true,channel:'candidate',latestPackage:false,packageVersion:'1.4.0',deviceBuildType:'Test',objectKey}];
  const calls=[];
  globalThis.document={hidden:true};
  globalThis.testCommand=async (id,method,params)=>{
    calls.push({id,method,params,registered:writes.length});
    if (method==='getLogShipCommand') return {status:1123,params:{logShipService:{otaVerificationVersion:1,mode:'off',deviceVersion:'1.3.3'}}};
    if (method==='setLogShipCommand') return {status:1124,params:{logShipService:{
      accepted:true,sessionId:params.logShipService.sessionId,mode:'ota_diag',remainingSec:1800}}};
    return {status:1055};
  };
  try {
    click('升级管理');
    click('下发到测试机');
    assert.equal(calls.length,0);
    await click('下发测试升级');
    assert.deepEqual(calls.map(c=>[c.id,c.method,c.registered]),[
      ['robot','getLogShipCommand',0],['robot','setLogShipCommand',1],['robot','setRemoteOtaServiceCommand',1]]);
    const [campaign]=writes[0].campaigns;
    assert.equal(campaign.state,'OTA_TEST');
    assert.equal(campaign.reportId,undefined);
    assert.equal(campaign.objectKey,objectKey);
    assert.equal(calls[1].params.logShipService.durationSec,1800);
    const cmd=calls[2].params.remoteOtaService;
    assert.equal(cmd.upgradeOther,campaign.campaignId);
    assert.equal(new URL(cmd.upgradeFileUrl).pathname,'/'+objectKey);
    assert.equal(state.fleet.verdicts.length,0);
    assert.match(render(state),/后台跟踪/);
    const push=(uuid,status,progress)=>applyFleetOtaPush(state,{deviceUuid:uuid,method:'updateRemoteOtaStatusCommand',
      params:{remoteOtaStatus:{status,progress}}});
    push('another',4,64);
    assert.doesNotMatch(render(state),/64%/);
    push('robot',4,64);
    assert.match(render(state),/64%/);
    click('后台跟踪');
    assert.match(render(state),/64%/);
    click('查看进度');
    push('robot',2,43);
    push('robot',4,96);
    assert.match(render(state),/43%/);
    assert.doesNotMatch(render(state),/96%/);
    push('robot',6,100);
    assert.match(render(state),/重启与试运行/);
    assert.equal(state.fleet.verdicts.length,0);
    assert.equal(calls.length,3);
    assert.equal(writes.length,1);
    assert.doesNotMatch(render(state),/下发到测试机/);
  } finally {
    await state.fleetRequest.otaDone;
    clearTimeout(state.fleetRequest.otaTimer);
    delete globalThis.testCommand;
    delete globalThis.document;
  }
});

test('opening task center reads bound device diagnosis once, no automatic AI, AI button targets one report',async()=>{
  const state={...makeState(),tab:'fleet',devices:[{uuid:'robot'}]};
  const row={key:'public/diagnostics/fleet-logs/robot/x.json.gz',lastModified:new Date().toISOString()};
  const at=Math.floor(Date.now()/1000);
  const batch={schema:'device-log-batch/v1',deviceId:'robot',events:[],diagnosis:{version:1,faults:[
    {code:'OTA_APPLY_FAIL',severity:'error',count:2,firstSeenAt:at,updatedAt:at}]}};
  let data=JSON.parse(index()),gets=0,puts=0;
  globalThis.readIndex=async o=>{
    if(o.key===row.key){gets++;return gzipSync(JSON.stringify(batch));}
    o.onETag('"v'+puts+'"');return Buffer.from(JSON.stringify(data));
  };
  globalThis.listTest=async()=>({items:[row]});
  globalThis.writeIndex=async o=>{
    assert.equal(o.ifMatch,'"v'+puts+'"');
    data=JSON.parse(await o.body.text());puts++;return {etag:'"v'+puts+'"'};
  };
  await loadFleetState(state);
  await state.fleetRequest.scanDone;
  assert.equal(data.reports.length,1);
  assert.equal(data.jobs.length,1);
  assert.equal(data.jobs[0].state,'WAIT_CONFIRM');
  await loadFleetState(state);
  await state.fleetRequest.scanDone;
  assert.equal(gets,1);
  assert.equal(puts,1);
  const {click}=uploadFixture(state,{render(){},toast(){}});
  click('查看详情');
  assert.match(render(state),/云端 AI 尚未启用/);
  assert.equal(data.jobs.length,1);
  await click('提交离线分析请求');
  assert.equal(data.jobs.length,2);
  assert.equal(data.jobs[1].parentReportId,data.reports[0].reportId);
  assert.equal(data.jobs[1].objectKey,row.key);
  assert.equal(data.jobs[1].analysisRequested,true);
  assert.equal(data.reports[0].status,'WAIT_CONFIRM');
});

test('paused or read-only users never scan, rejected writes cannot create phantom tasks',async()=>{
  let mode='paused',calls=0;
  const state={...makeState(),tab:'fleet',devices:[{uuid:'robot'}]};
  const row={key:'public/diagnostics/fleet-logs/robot/x.json.gz',lastModified:new Date().toISOString()};
  globalThis.readIndex=async o=>{
    if(o.key===row.key)return gzipSync(JSON.stringify({schema:'device-log-batch/v1',deviceId:'robot',events:[],
      diagnosis:{version:1,faults:[{code:'OTA_APPLY_FAIL',severity:'error',count:1,firstSeenAt:1,updatedAt:2}]}}));
    o.onETag('"old"');return Buffer.from(JSON.stringify({...JSON.parse(index()),mode}));
  };
  globalThis.listTest=async()=>{calls++;return {items:[row]};};
  globalThis.writeIndex=async()=>{throw Error('S3 PUT 412: conflict');};
  for(const account of ['ops','reader','ops']){
    state.session.account=account;
    await loadFleetState(state);
    await state.fleetRequest.scanDone;
    mode='manual';
    assert.equal(state.fleet.reports.length,0);
  }
  assert.equal(calls,1);
  assert.equal(state.fleetRequest.stale,true);
  assert.equal(state.fleet.taskScan,undefined);
});

test('rules persist independently of diagnostic grants and retain dedupe and cooldown boundaries',async()=>{
  const {state,click,writes}=await workspaceFixture();
  state.fleet.taskScan={start:1,marks:{},hits:{'bot:A':{last:10,count:3,opened:1}}};
  click('系统设置');
  const root=viewFleet(state,{render(){},toast(){}});
  const nodes=[];
  function visit(n){if(n?.tag){nodes.push(n);n.kids.flat(Infinity).forEach(visit);}}
  visit(root);
  nodes.find(n=>n.tag==='select' && n.kids.flat().some(o=>o?.kids?.includes('ERROR+'))).props.onchange({target:{value:'warn'}});
  nodes.find(n=>n.props?.max===1000).props.oninput({target:{valueAsNumber:4}});
  nodes.find(n=>n.props?.max===43200).props.oninput({target:{valueAsNumber:60}});
  nodes.find(n=>n.props?.type==='checkbox').props.onchange({target:{checked:false}});
  await nodes.find(n=>n.tag==='button' && n.kids.includes('保存建单规则')).props.onclick();
  assert.equal(writes.length,1);
  assert.deepEqual(writes[0].taskPolicy,{minSeverity:'warn',minHits:4,cooldownMin:60,
    modules:['crash','mqtt','camera','record','memory','agora','kvs','ota']});
  assert.deepEqual(writes[0].taskScan.hits['bot:A'],{last:10,count:0,opened:1});
  assert.deepEqual(writes[0].jobs,state.fleet.jobs);
});

test('malformed gzip does not block later diagnoses; changing account during a read prevents saves',async()=>{
  const state={...makeState(),tab:'fleet',devices:[{uuid:'robot'}]};
  const rows=['bad','good'].map(k=>({key:'public/diagnostics/fleet-logs/robot/'+k+'.json.gz',lastModified:new Date().toISOString()}));
  let swap=true,writes=0;
  globalThis.readIndex=async o=>{
    if(o.key===rows[0].key)return Buffer.from('bad');
    if(o.key===rows[1].key){
      if(swap) state.session={account:'other'};
      return gzipSync(JSON.stringify({schema:'device-log-batch/v1',deviceId:'robot',events:[],diagnosis:{version:1,
        faults:[{code:'OTA_APPLY_FAIL',severity:'error',count:1,firstSeenAt:1,updatedAt:2}]}}));
    }
    o.onETag('"old"');return index();
  };
  globalThis.listTest=async()=>({items:rows});
  globalThis.writeIndex=async()=>{writes++;return {etag:'"new"'};};
  await loadFleetState(state);
  await state.fleetRequest.scanDone;
  assert.equal(writes,0);
  swap=false;
  state.session={account:'ops'};
  await loadFleetState(state);
  await state.fleetRequest.scanDone;
  assert.equal(writes,1);
  assert.equal(state.fleet.reports.length,1);
  assert.match(state.fleetRequest.scanNote,/无效批次 1/);
});

test('pending OTA reconciles off the fleet tab and merges a concurrent index change without overwriting it',async()=>{
  globalThis.document={hidden:true};
  const campaignId='fleet-'+'d'.repeat(32), start=Date.now()-240000;
  const c={campaignId,state:'OTA_TEST',verificationVersion:1,uuid:'robot',deviceId:'robot',
    createdAt:new Date(start).toISOString(),verifyUntil:new Date(start+1800000).toISOString(),packageVersion:'1.3.3'};
  const state={...makeState(),tab:'fleet'};
  const data={...JSON.parse(index()),campaigns:[c]};
  let reads=0, writes=0;
  const key='public/diagnostics/fleet-logs/robot/post_ota-'+campaignId+'.json.gz';
  globalThis.readIndex=async o=>{
    if(o.key===key)return gzipSync(JSON.stringify({schema:'device-log-batch/v1',deviceId:'robot',events:[],
      reason:'post_ota',sessionId:campaignId,campaignId,candidateVersion:'1.3.3',firmwareVersion:'1.3.3',
      bootAttempts:1,otaResult:'confirmed',resultAt:Math.floor(start/1000)+130}));
    o.onETag('"v'+(++reads)+'"');
    return Buffer.from(JSON.stringify(data));
  };
  globalThis.listTest=async()=>({items:[{key,size:100}]});
  globalThis.writeIndex=async o=>{
    writes++;
    if(writes===1){
      data.reports=[{reportId:'elsewhere',status:'APPROVED'}];
      throw Error('S3 PUT 412: stale');
    }
    assert.equal(o.ifMatch,'"v'+reads+'"');
    const saved=JSON.parse(await o.body.text());
    assert.deepEqual(saved.reports,data.reports);
    assert.equal(saved.campaigns[0].state,'SUMMARY');
    return {etag:'"done"'};
  };
  try{
    await loadFleetState(state);
    state.tab='overview';
    await state.fleetRequest.otaDone;
    assert.equal(writes,2);
    assert.equal(state.fleet.verdicts[0].outcome,'confirmed');
    assert.equal(state.fleet.reports[0].status,'APPROVED');
    assert.ok(!state.fleetRequest.stale);
  }finally{clearTimeout(state.fleetRequest.otaTimer);delete globalThis.document;}
});

async function readyFixture() {
  const ui=await workspaceFixture(), f=ui.state.fleet;
  const r=f.reports[0];r.status='APPROVED';
  const pkg={reportId:r.reportId,packageVersion:'1.3.2',builtAt:'2026-12-21T08:00:00Z',objectKey:'fix'};
  f.candidates.push(pkg);
  ui.count=()=>ui.element(n=>n?.props?.class==='glass fw-stat fw-ready').kids.at(-1).kids[0];
  return {...ui,f,r,pkg};
}
test('remove and restore ready task with confirmation, retaining approval, package and history',async()=>{
  const {state,click,writes,f,count}=await readyFixture();
  assert.equal(count(),'1');
  click('移出待下发');click('取消');assert.equal(writes.length,0);
  click('移出待下发');await click('确认移出');
  assert.equal(count(),'0');assert.equal(writes[0].reports[0].status,'APPROVED');
  assert.equal(writes[0].candidates[0].objectKey,'fix');assert.equal(writes[0].audit.at(-1).action,'archive-ready');
  click('升级管理');assert.doesNotMatch(render(state),/下发到测试机/);
  await click('恢复待下发');assert.equal(count(),'1');
  assert.equal(f.audit.at(-1).action,'restore-ready');assert.equal(f.campaigns.length,0);
});
test('only a newer confirmed firmware on every affected device supersedes a ready package',async()=>{
  const {f,pkg,r,count,click,state,writes}=await readyFixture();
  const c={campaignId:'c',verificationVersion:1,state:'SUMMARY',uuid:'robot',packageVersion:'1.3.10',createdAt:'2026-12-21T09:00:00Z'};
  const v={campaignId:'c',source:'ota-verification/v1',firmwareVersion:'1.3.10',outcome:'confirmed',resultAt:1797844000};
  f.campaigns=[c];f.verdicts=[v];assert.equal(count(),'0');
  assert.equal(writes.length,0);
  for (const field of [{uuid:'other'},{state:'OTA_TEST'},{packageVersion:'1.3.1'}]){
    f.campaigns=[{...c,...field}];assert.equal(count(),'1');
  }
  f.campaigns=[c];r.devices.push('other');assert.equal(count(),'1');r.devices.pop();
  v.outcome='rolled_back';assert.equal(count(),'1');v.outcome='confirmed';
  pkg.packageVersion='1.3.2-beta';assert.equal(count(),'1');pkg.packageVersion='1.3.2';
  click('已移出 1 · 查看或恢复');assert.match(render(state),/新版已转正/);
  await click('恢复待下发');assert.equal(count(),'1');
});
test('failed removal never disappears locally and read-only accounts cannot archive',async()=>{
  const {state,click,count,f}=await readyFixture();
  globalThis.writeIndex=async()=>{throw Error('S3 PUT 412: stale')};
  click('移出待下发');await click('确认移出');assert.equal(count(),'1');assert.equal(f.audit.length,0);
  assert.doesNotMatch(render(state),/移出待下发/);
});
test('standalone ready task is removable but an active test is not',async()=>{
  const {state,click,writes}=await workspaceFixture();
  const f=state.fleet;
  f.standaloneCandidates=[{standalone:true,channel:'candidate',latestPackage:false,objectKey:'solo',packageVersion:'1.5.0'}];
  click('移出待下发');await click('确认移出');
  assert.ok(writes[0].standaloneCandidates[0].archivedAt);
  click('已移出 1 · 查看或恢复');await click('恢复待下发');
  assert.match(render(state),/移出待下发/);
  f.campaigns.push({objectKey:'solo',state:'OTA_TEST',campaignId:'test'});
  assert.doesNotMatch(render(state),/移出待下发/);
});
test('ledger errors block automated intake without blocking diagnostics',async()=>{
  globalThis.readOpsFixture=async()=>{throw Error('S3 GET 403: denied')};
  globalThis.readIndex=async()=>index();
  try {
    const state={...makeState(),tab:'fleet',devices:[{uuid:'robot'}]};
    await loadFleetState(state);await state.fleetRequest.scanDone;
    assert.equal(state.fleetRequest.opsError,true);
    assert.match(renderDiagnostics(state),/ALLOWED/);
  } finally {delete globalThis.readOpsFixture;}
});

test('offline preflight stays visible in dialog and does not register or dispatch',async()=>{
  const {state,click,writes}=await workspaceFixture();
  state.tab='fleet';
  state.fleet.allowlists.device=[{id:'robot',role:'test'}];
  state.fleet.standaloneCandidates=[{standalone:true,channel:'candidate',latestPackage:false,packageVersion:'1.3.4',deviceBuildType:'Release',
    objectKey:'public/diagnostics/fleet-candidates/1.3.4/pkg.tar.gz'}];
  const calls=[];
  globalThis.testCommand=async (_,method)=>{calls.push(method);throw Error('IoT 应答超时: getLogShipCommand');};
  try {
    click('升级管理');click('下发到测试机');await click('下发测试升级');
    assert.match(render(state),/设备.*超时/);
    assert.match(render(state),/未发送升级命令/);
    assert.deepEqual(calls,['getLogShipCommand']);
    assert.equal(writes.length,0);
  } finally {delete globalThis.testCommand;}
});

test('a progress dialog never blocks receipt verification, view after reload does not resend',async()=>{
  const c={campaignId:'fleet-'+'b'.repeat(32),state:'OTA_TEST',verificationVersion:1,uuid:'robot',deviceId:'robot',
    createdAt:new Date(0).toISOString(),verifyUntil:new Date(1800000).toISOString(),packageVersion:'1.3.4'};
  const state={...makeState(),tab:'fleet',fleetModal:{type:'progress',track:{id:c.campaignId,restored:true,deviceId:'robot',version:'1.3.4'}}};
  const data={...JSON.parse(index()),campaigns:[c]};
  const batch=gzipSync(JSON.stringify({schema:'device-log-batch/v1',deviceId:c.uuid,reason:'post_ota',sessionId:c.campaignId,
    campaignId:c.campaignId,candidateVersion:c.packageVersion,firmwareVersion:c.packageVersion,bootAttempts:1,
    otaResult:'confirmed',resultAt:125,events:[],diagnosis:{faults:[]}}));
  globalThis.readIndex=async o=>{
    if (o.key.endsWith('.gz')) return batch;
    o.onETag('"original"');return Buffer.from(JSON.stringify(data));
  };
  globalThis.writeIndex=async()=>({etag:'"saved"'});
  globalThis.listTest=async o=>({items:[{key:o.prefix,size:batch.length}]});
  await loadFleetState(state);
  await state.fleetRequest.otaDone;
  clearTimeout(state.fleetRequest.otaTimer);
  assert.match(render(state),/升级成功 · 已转正/);
  assert.match(render(state),/02:05/);
  globalThis.listTest=async()=>({items:[]});
});

test('same version prompts before registration, cancellation does nothing, confirmation rechecks live identity',async()=>{
  const {state,click,writes}=await workspaceFixture();
  state.tab='fleet';
  state.fleet.reports=[];
  state.fleet.allowlists.device=[{id:'robot',role:'test'}];
  state.fleet.standaloneCandidates=[{standalone:true,channel:'candidate',latestPackage:false,packageVersion:'1.3.8',
    deviceBuildType:'Test',objectKey:'public/diagnostics/fleet-candidates/1.3.8/pkg.tar.gz'}];
  const calls=[];
  globalThis.testCommand=async (_,method,p)=>{
    calls.push(method);
    if (method==='getLogShipCommand') return {status:1123,params:{logShipService:{
      otaVerificationVersion:1,mode:'off',deviceVersion:'1.3.8',deviceBuildType:'Release'}}};
    if (method==='setLogShipCommand') return {status:1124,params:{logShipService:{
      ...p.logShipService,accepted:true,remainingSec:1800}}};
    assert.equal(p.remoteOtaService.upgradeDeviceVersion,'1.3.8');
    return {status:1055};
  };
  try {
    click('升级管理');
    for(const cancel of [true,false]){
      click('下发到测试机');await click('下发测试升级');
      assert.match(render(state),/确认切换构建类型/);
      assert.equal(writes.length,0);
      if(cancel) click('取消');
    }
    await click('确认切换');
    const [campaign]=writes[0].campaigns;
    assert.equal(campaign.verificationVersion,2);
    assert.equal(campaign.targetBuildType,'Test');
    assert.equal(campaign.fromBuildType,'Release');
    assert.equal(campaign.buildSwitch,true);
    assert.deepEqual(calls,['getLogShipCommand','getLogShipCommand','getLogShipCommand','setLogShipCommand','setRemoteOtaServiceCommand']);
  } finally {
    await state.fleetRequest.otaDone;
    clearTimeout(state.fleetRequest.otaTimer);
    delete globalThis.testCommand;
  }
});

test('lost OTA response is ambiguous, the UI keeps tracking and never repeats the command',async()=>{
  const {state,click,writes}=await workspaceFixture();
  state.tab='fleet';
  state.fleet.allowlists.device=[{id:'robot',role:'test'}];
  state.fleet.standaloneCandidates=[{standalone:true,channel:'candidate',latestPackage:false,packageVersion:'1.3.4',deviceBuildType:'Release',
    objectKey:'public/diagnostics/fleet-candidates/1.3.4/pkg.tar.gz'}];
  const calls=[];
  globalThis.listTest=async()=>({items:[]});
  globalThis.testCommand=async (_,method,p)=>{
    calls.push(method);
    if (method==='getLogShipCommand') return {status:1123,params:{logShipService:{otaVerificationVersion:1,mode:'off',deviceVersion:'1.3.3'}}};
    if (method==='setLogShipCommand') return {status:1124,params:{logShipService:{
      ...p.logShipService,accepted:true,remainingSec:1800}}};
    throw Error('timeout');
  };
  try {
    click('升级管理');click('下发到测试机');await click('下发测试升级');
    assert.match(render(state),/未收到下发应答/);
    click('后台跟踪');click('查看进度');click('核查回执');
    await state.fleetRequest.otaDone;
    assert.match(render(state),/请勿重复下发/);
    assert.equal(writes.length,1);
    assert.deepEqual(calls,['getLogShipCommand','setLogShipCommand','setRemoteOtaServiceCommand']);
  }finally{
    clearTimeout(state.fleetRequest.otaTimer);
    delete globalThis.testCommand;
  }
});

test('legacy OTA starts at 100%, receipts and progress must not be inferred from duplicate messages',async()=>{
  const track={uuid:'robot',id:'test',start:Date.now()-61000,sent:true};
  advance(track,'send');
  const paint=(v)=>JSON.stringify(transferView({track,zh:true,v}));
  const push=(status,progress)=>updateTransfer(track,{method:'updateRemoteOtaStatusCommand',deviceUuid:'robot',
    params:{remoteOtaStatus:{status,progress,type:'system'}}});
  push(4,100);
  assert.match(paint(),/下载进度待确认/);
  assert.doesNotMatch(paint(),/100%|progressbar|升级成功/);
  track.updated=Date.now()-32000;
  const old=track.updated;
  push(4,100);
  assert.equal(track.updated,old);
  assert.match(paint(),/进度暂未更新/);
  push(4,75);
  assert.match(paint(),/75%/);
  push(4,100);
  assert.match(paint(),/等待安装确认/);
  assert.doesNotMatch(paint(),/100%/);
  push(1,0);
  assert.match(paint(),/0%/);
  push(2,71);
  push(4,100);
  assert.match(paint(),/71%/);
  push(6,100);
  assert.match(paint(),/重启与试运行/);
  assert.doesNotMatch(paint(),/升级成功|100%/);
  track.updated=Date.now()-151000;
  assert.match(paint(),/等待升级回执/);
  assert.doesNotMatch(paint(),/升级成功|升级失败/);
  assert.match(paint({outcome:'rolled_back',firmwareVersion:'1.3.3',summary:'已回滚'}),/已回滚/);
  assert.match(paint({outcome:'confirmed',firmwareVersion:'1.3.4',summary:'版本一致'}),/升级成功/);
});

test('OTA telemetry uses measured bytes and monotonic duration, excludes stalls and stale frames',()=>{
  const t={uuid:'robot',id:'test',start:Date.now(),sent:true};
  advance(t,'send');
  const push=(progress,downloadBytes,downloadMs,totalBytes=4194304,campaignId='test')=>updateTransfer(t,{
    deviceUuid:'robot',method:'updateRemoteOtaStatusCommand',
    params:{remoteOtaStatus:{status:4,progress,downloadBytes,totalBytes,downloadMs,campaignId}}});
  const view=()=>JSON.stringify(transferView({track:t,zh:true}));
  push(25,1048576,4000);
  assert.match(view(),/256 KiB\/s/);
  assert.match(view(),/00:12/);
  push(19,200000,5000);
  push(80,3500000,7000,4194304,'foreign');
  assert.match(view(),/256 KiB\/s/);
  push(25,1048576,12000);
  assert.doesNotMatch(view(),/KiB\/s|00:12/);
  push(50,2097152,13000);
  assert.match(view(),/KiB\/s/);
  push(100,4194304,14500);
  assert.doesNotMatch(view(),/预计剩余/);
  assert.match(view(),/等待安装确认/);
  const u={...t,phase:'send',progress:null,downloadBoundary:false,download:null};
  updateTransfer(u,{deviceUuid:'robot',method:'updateRemoteOtaStatusCommand',params:{remoteOtaStatus:{
    status:4,progress:0,downloadBytes:2048,totalBytes:0,downloadMs:2000,campaignId:'test'}}});
  const unknown=JSON.stringify(transferView({track:u,zh:true}));
  assert.match(unknown,/1 KiB\/s/);
  assert.doesNotMatch(unknown,/预计剩余|NaN|Infinity/);
});

test('OTA compares measured health separately from confirmation, no imputed baseline',()=>{
  const before={mqtt:true,indexReady:true,loopEnabled:true,activeCameras:2,
    cameras:[0,1].map(index=>({index,fps:25,stalled:false,loopOpen:true}))};
  const after={mqtt:false,indexReady:false,loopEnabled:true,activeCameras:1,cameras:before.cameras.slice(0,1)};
  const c={createdAt:new Date(100000).toISOString()};
  const v={outcome:'confirmed',firmwareVersion:'1.3.5',resultAt:254,at:new Date(259000).toISOString()};
  const ota={before:{...before,sampledAt:102},downloadMs:20500,installMs:2500,writtenAt:125,bootAt:134,downloadBytes:1048576};
  const view=(detail)=>JSON.stringify(transferView({c,v,detail,zh:true}));
  const html=view({ota,health:after});
  assert.match(html,/已转正/);
  assert.match(html,/4 项需核查/);
  for (const text of ['录像索引','循环录像','MQTT','摄像头','00:20','00:02','00:09','02:00','00:05']) assert.ok(html.includes(text),text);
  assert.match(view({health:after}),/未采集/);
  assert.doesNotMatch(view({health:after}),/4 项变差|全部正常|NaN/);
  assert.doesNotMatch(view({ota:{...ota,bootAt:9999},health:{}}),/02:00|全部正常|NaN/);
});

test('opening a settled test after cloud reconciliation reads only the bound receipt once',async()=>{
  const c={campaignId:'fleet-'+'c'.repeat(32),state:'SUMMARY',verificationVersion:1,uuid:'robot',deviceId:'robot',
    createdAt:new Date(0).toISOString(),verifyUntil:new Date(1800000).toISOString(),packageVersion:'1.3.5'};
  const receipt='public/diagnostics/fleet-logs/robot/post_ota-'+c.campaignId+'.json.gz';
  const v={campaignId:c.campaignId,receipt,outcome:'confirmed',resultAt:125,bootAttempts:1,otaResult:'confirmed',firmwareVersion:'1.3.5'};
  const data={...JSON.parse(index()),campaigns:[c],verdicts:[v]};
  const batch=gzipSync(JSON.stringify({schema:'device-log-batch/v1',deviceId:c.uuid,reason:'post_ota',sessionId:c.campaignId,
    campaignId:c.campaignId,candidateVersion:c.packageVersion,firmwareVersion:c.packageVersion,bootAttempts:1,
    otaResult:'confirmed',resultAt:125,events:[],diagnosis:{health:{mqtt:true,indexReady:false},faults:[]}}));
  let reads=0;
  globalThis.readIndex=async o=>{
    if(o.key===receipt) {reads++; return batch;}
    o.onETag('"original"');return Buffer.from(JSON.stringify(data));
  };
  const state={...makeState(),tab:'fleet'};
  await loadFleetState(state);
  const {click}=uploadFixture(state,{render(){},toast(){}});
  click('升级管理');
  assert.equal(reads,0);
  await click('查看结果');
  assert.match(render(state),/1 项需核查/);
  assert.match(render(state),/未采集/);
  assert.equal(reads,1);
  click('关闭');
  await click('查看结果');
  assert.equal(reads,1);
});

test('OTA summary keeps live progress visible and only expands health for issues',()=>{
  const parts=(n,tag)=>n && typeof n==='object'?
    [...(n.tag===tag?[n]:[]),...(n.kids||[]).flatMap(k=>parts(k,tag))]:[];
  const track={phase:'download',progress:47,start:Date.now()-8000,updated:Date.now(),phaseAt:Date.now()-3000};
  const live=transferView({track,zh:true});
  assert.match(JSON.stringify(live),/47%/);
  assert.doesNotMatch(JSON.stringify(live),/阶段计时按|仅显示设备上报的进度|剩余时间按平均速度估算/);
  assert.equal(parts(live,'details').length,1);
  assert.equal(parts(live,'li').length,4);
  assert.equal(parts(live,'li').filter(n=>n.props['aria-current']==='step').length,1);
  const v={outcome:'confirmed',firmwareVersion:'1.3.5',resultAt:124,at:new Date(127000).toISOString()};
  const good={indexReady:true,mqtt:true,activeCameras:1,loopEnabled:true,cameras:[{index:0,fps:24,loopOpen:true,stalled:false}]};
  const paint=health=>transferView({v,zh:true,detail:{ota:{before:good},health}});
  assert.equal(parts(paint(good),'details').length,2);
  assert.equal(parts(paint(good),'details').filter(x=>x.props.open).length,0);
  const risk=parts(paint({...good,indexReady:false}),'details').filter(x=>x.props.open);
  assert.equal(risk.length,1);
  assert.match(JSON.stringify(risk),/录像索引/);
  assert.doesNotMatch(JSON.stringify(paint({})),/全部正常|4 项正常/);
  assert.equal(parts(transferView({track,zh:true,compact:true}),'details').length,0);
});

test('approved MQTT failure offers triage actions, not a mandatory firmware upload',async()=>{
  const {state,click,writes}=await workspaceFixture();
  await state.fleetRequest.opsDone;
  const f=state.fleet;
  f.reports=[{...f.reports[0],source:'device',status:'APPROVED',findings:[{code:'REMOTE_MQTT_CONNECT_FAIL',severity:'error',count:24,dnsFailure:true}]}];
  assert.match(render(state),/检查 DNS/);
  assert.doesNotMatch(render(state),/上传修复包/);
  click('忽略');
  assert.equal(state.fleetTicketAction,'ignore');
  assert.match(render(state),/仅忽略本次/);
  assert.equal(writes.length,0);
});

test('a superseded device report cannot return as a second pending fix',async()=>{
  const {state,element}=await workspaceFixture();
  await state.fleetRequest.opsDone;
  state.fleet.reports=[1,2].map(n=>({reportId:'r'+n,devices:['robot'],source:'device',
    status:n===1?'APPROVED':'WAIT_CONFIRM',updatedAt:new Date(n*10000).toISOString(),
    findings:[{code:'REMOTE_MQTT_CONNECT_FAIL',severity:'error',count:4,lastSeen:new Date(n*10000).toISOString()}]}));
  assert.equal(element(n=>n?.props?.class==='glass fw-stat fw-triage').kids.at(-1).kids[0],'1');
  assert.equal(element(n=>n?.props?.class==='glass fw-stat fw-need_pkg').kids.at(-1).kids[0],'0');
});
