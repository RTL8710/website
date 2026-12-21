// node --test scripts/fleet-access.test.mjs (Node 22.15+). No browser session or AWS access.
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

const mocks = {
  '../config.js': "export const COGNITO={region:'test'}, S3_BUCKET='fixture'",
  '../lib/auth.js': "export const resolvedCreds=async()=>({accessKeyId:'mock'})",
  '../lib/sigv4.js': 'export const getS3Object=(_,o)=>globalThis.readIndex(o), listS3Objects=(_,o)=>globalThis.listTest(o), putS3Object=(_,o)=>globalThis.writeIndex(o), presignS3Get=null',
  '../lib/iot-rpc.js': 'export const sendCommand=null',
  '../lib/ui.js': 'export const h=(tag,props,...kids)=>({tag,props,kids})',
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
const {loadFleetState,viewFleet} = await import('../console/admin/admin-fleet.js');
hooks.deregister();
const makeState = (account='ops')=>({session:{account},fleetFaultCatalog:[{code:'A'}]});
const index = (id='ops')=>Buffer.from(JSON.stringify({
  schema:'fleet-state/v1',allowlists:{person:[{id}],device:[],code:[]},reports:[],jobs:[]
}));
const render = state=>JSON.stringify(viewFleet(state,{}));

test('no permissions verdict or empty success until the index has loaded',async()=>{
  const state=makeState();
  const pending=Promise.withResolvers();
  globalThis.readIndex=()=>pending.promise;
  assert.doesNotMatch(render(state),/DENIED|ALLOWED|一切正常/);
  const loading=loadFleetState(state);
  assert.match(render(state),/正在读取/);
  assert.doesNotMatch(render(state),/DENIED|ALLOWED|一切正常/);
  pending.resolve(index());
  await loading;
  assert.match(render(state),/ALLOWED/);
  assert.doesNotMatch(render(state),/DENIED/);
});
test('real allowlist mismatch remains read-only',async()=>{
  globalThis.readIndex=async()=>index();
  const state=makeState('another');
  await loadFleetState(state);
  assert.match(render(state),/DENIED/);
  assert.doesNotMatch(render(state),/ALLOWED/);
});
test('storage, credentials, network and corrupt data show distinct retry states, never writable',async()=>{
  const state=makeState();
  for (const [reason,msg] of [['S3 GET 403: denied',/403/],['未登录',/登录凭证/],['Failed to fetch',/网络/],['bad',/格式异常/]]) {
    globalThis.readIndex=async()=>{if(reason==='bad')return Buffer.from('{}');throw Error(reason);};
    await loadFleetState(state);
    const view=render(state);
    assert.match(view,msg);
    assert.match(view,/重新加载/);
    assert.doesNotMatch(view,/ALLOWED|DENIED|一切正常/);
    globalThis.readIndex=async()=>index();
    await loadFleetState(state);
    assert.match(render(state),/ALLOWED/);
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
  assert.match(render(state),/DENIED/);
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
