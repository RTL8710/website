// Exercise the actual admin boot and tab handlers offline. Replace DOM and service dependencies only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { setImmediate as tick } from 'node:timers/promises';

const source = readFileSync(new URL('../console/admin/admin.js', import.meta.url), 'utf8')
  .replace(/^import \{[^}]*\} from '[^']+';/gm, '')
  .replace('(async function boot()', 'globalThis.booted = (async function boot()');
const admin = {account:'ops', userRow:{id:'test'}};

function start() {
  const auth = Promise.withResolvers();
  const calls = [], screens = [];
  const noop = () => {};
  const list = key => async () => { calls.push(key); return []; };
  const env = {
    auth, calls, screens, noop, console:{log:noop, warn:noop, error:assert.fail},
    document:{getElementById:noop, addEventListener:noop}, window:{addEventListener:noop},
    location:{}, setTimeout:noop, COGNITO:{userPoolClientId:'test'},
    localStorage:{getItem:key=>key.endsWith('.LastAuthUser')?'ops':null, setItem:noop},
    getRegion:()=> 'ap', getTheme:noop, applyTheme:noop, setLangChangeHandler:noop,
    warmupAuth:noop, isAdminAccount:s=>s.account==='ops',
    restoreSession:()=>{calls.push('restore');return auth.promise;},
    listAllUsers:list('users'), getOpsLogShipAllowlist:list('allowlist'),
    listAllDevices:list('devices'), listAllDeviceUsers:list('bindings'),
    listCloudRecordsAdmin:async()=>({items:[]}), loadFleetState:list('index'),
    viewFleet:()=> 'fleet',
  };
  runInNewContext(source + `
    function viewOverview(){return 'overview'}
    function shell(body){screens.push(body)}
    function viewLogin(){screens.push('login')}
    function viewDenied(){screens.push('denied')}
    function restoreSearchFocus(){}
    function dismissAdminBoot(){}
    async function loadOverviewTab(){await refreshOverviewSecondary()}
    async function loadDiagLogs(){calls.push('logs')}
    globalThis.openTab = id => { state.tab=id; return loadTab(id); };
  `, env);
  return env;
}

test('fast fleet entry and overview logs wait for the same login, latest tab wins', async()=>{
  const app = start();
  const first = app.openTab('fleet');
  const latest = app.openTab('fleet');
  await tick();
  assert.deepEqual(app.calls,['restore']);
  app.auth.resolve(admin);
  await Promise.all([app.booted, first, latest]);
  assert.deepEqual(app.calls.filter(x=>x!=='logs'),['restore','users','allowlist','devices','bindings','index']);
  assert.equal(app.calls.filter(x=>x==='logs').length,1);
  assert.equal(app.screens.at(-1),'fleet');
});

for (const outcome of ['login','denied']) {
  test('failed restore cannot load logs or replace the '+outcome+' screen', async()=>{
    const app = start();
    const pending = app.openTab('fleet');
    if (outcome==='login') app.auth.reject(Error('offline'));
    else app.auth.resolve({...admin,account:'other'});
    await Promise.all([app.booted,pending]);
    await tick();
    assert.deepEqual(app.calls,['restore']);
    assert.equal(app.screens.at(-1),outcome);
  });
}

test('leaving fleet cancels waiting work, later entry and refresh still work', async()=>{
  const app = start();
  const pending = app.openTab('fleet');
  const overview = app.openTab('overview');
  app.auth.resolve(admin);
  await Promise.all([app.booted,pending,overview]);
  assert.ok(!app.calls.includes('index'));
  await app.openTab('fleet');
  await app.openTab('fleet');
  assert.equal(app.calls.filter(x=>x==='index').length,2);
  assert.equal(app.calls.filter(x=>x==='restore').length,1);
});
