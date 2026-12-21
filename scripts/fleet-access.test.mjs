// node --test scripts/fleet-access.test.mjs (Node 22.15+). No browser session or AWS access.
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

const mocks = {
  '../config.js': "export const COGNITO={region:'test'}, S3_BUCKET='fixture'",
  '../lib/auth.js': "export const resolvedCreds=async()=>({accessKeyId:'mock'})",
  '../lib/sigv4.js': 'export const getS3Object=()=>globalThis.readIndex(), putS3Object=null, presignS3Get=null',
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
