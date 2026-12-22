import { advance, updateTransfer, transferView } from './fleet-progress.js?v=20261222f';
import { analyzeOnce, enabled as cloudEnabled } from './fleet-ai.js?v=20261221p';
import { emptyOps, readOps, saveOps, tickets, finished, ignored, closedAt, change, taskStage } from './fleet-ops.js?v=20261222g';
import { ticketPanel, opsPage } from './fleet-ops-view.js?v=20261222g';
import { guidePanel, knowledgeBase } from './fleet-guides.js?v=20261221m';
// Fleet index, permissions and actions. The workspace renders one section at a time.
import { policyPanel } from './fleet-policy.js?v=20261221m';
import { intake, policy, selectRows, prefix, deviceOf } from './fleet-intake.js?v=20261222g';
import { readLog } from './diagnostic-log.js?v=20261221f';
import { workspace } from './fleet-workspace.js?v=20261222g';
import {
  COGNITO, S3_BUCKET,
} from '../config.js';
import { resolvedCreds, currentIdToken } from '../lib/auth.js';
import { putS3Object, presignS3Get, getS3Object, listS3Objects } from '../lib/sigv4.js?v=20261221h';
import { filenameVersion, packageManifest, packageBuildType, buildBadge } from './fleet-package.js?v=20261222f';
import { dispatchTest, checkReceipt, readTestDetail, pending, recordVerdict, reconcileReceipts } from './fleet-ota.js?v=20261222f';
import { sendCommand as iotSend } from '../lib/iot-rpc.js?v=20261221q';
import { h } from '../lib/ui.js';
import { t, getLang } from './i18n.js';
import { diagnostics } from './admin-diagnostics.js?v=20261222d';

const INDEX_KEY = 'public/diagnostics/fleet-state/index.json';
const CAND_PREFIX = 'public/diagnostics/fleet-candidates/';

function label(key, fallback) {
  const v = t(key);
  return !v || v === key ? fallback : v;
}

function emptyFleet() {
  return {
    schema: 'fleet-state/v1',
    mode: 'manual',
    brainPresent: false,
    allowlists: { person: [], device: [], code: [] },
    batches: [],
    jobs: [],
    reports: [],
    candidates: [],
    standaloneCandidates: [],
    campaigns: [],
    verdicts: [],
    catalogOverlay: [],
    audit: [],
  };
}

function actorOf(state) {
  const s = state.session || {};
  return s.account || (s.userRow && s.userRow.awsUserName) || s.email || 'admin';
}

function personCanAct(fleet, actor) {
  const people = ((fleet.allowlists && fleet.allowlists.person) || []).filter((p) => p && p.enabled !== false);
  if (!people.length) return true;
  return people.some((p) => p.id === actor);
}

function deviceIsTest(fleet, deviceId) {
  return ((fleet.allowlists && fleet.allowlists.device) || []).some(
    (d) => d && d.enabled !== false && d.id === deviceId && (d.role || 'test') === 'test',
  );
}

// A missing in-memory index is not an empty allowlist. Keep the page unavailable
// until the current account/region has a result, even during concurrent refreshes.
function currentRequest(state, request) {
  return request && request === state.fleetRequest && state.session &&
    request.session === state.session && request.actor === actorOf(state) && request.bucket === S3_BUCKET && request.region === COGNITO.region;
}

function decodeIndex(buf) {
  const data = JSON.parse(new TextDecoder().decode(buf));
  if (data?.schema !== 'fleet-state/v1' || !Array.isArray(data.allowlists?.person) ||
    !Array.isArray(data.reports) || !Array.isArray(data.jobs) ||
    ['campaigns','verdicts','audit'].some(k=>data[k]!==undefined && !Array.isArray(data[k])) ||
    (data.standaloneCandidates !== undefined && !Array.isArray(data.standaloneCandidates))) throw new Error('invalid-index');
  return Object.assign(emptyFleet(),data);
}

// Ephemeral progress never goes into the shared index. Re-entry uses the stored receipt.
function transfers(state) {
  const old=state.fleetTransfers;
  if (!old || old.session!==state.session || old.bucket!==S3_BUCKET)
    state.fleetTransfers={session:state.session,bucket:S3_BUCKET,byId:new Map()};
  return state.fleetTransfers.byId;
}

export function applyFleetOtaPush(state,data) {
  if (data?.method!=='updateRemoteOtaStatusCommand' || !data.deviceUuid ||
      !currentRequest(state,state.fleetRequest) || !state.fleet) return false;
  const matches=state.fleet.campaigns.filter(c=>pending(c) && c.uuid===data.deviceUuid);
  if (matches.length!==1 || Date.parse(matches[0].verifyUntil)<Date.now()) return false;
  const track=transfers(state).get(matches[0].campaignId);
  if (!track?.sent) return false;
  updateTransfer(track,data);
  return true;
}

export async function loadFleetState(state, onCatalogReady) {
  const request = { session:state.session, actor: actorOf(state), bucket: S3_BUCKET, region: COGNITO.region };
  clearTimeout(state.fleetRequest?.otaTimer);
  state.fleetRequest = request;
  state.fleet = null;
  state.fleetError = null;
  let timer;
  async function readIndex() {
    const creds = await resolvedCreds();
    if (!creds?.accessKeyId) throw new Error('no-credentials');
    if (!currentRequest(state,request)) return;
    let buf;
    try {
      buf = await getS3Object(creds, { bucket: request.bucket, region: request.region, key: INDEX_KEY,
        onETag: value => { request.etag = value; } });
    } catch (err) {
      // Preserve the existing initialization policy for a new region only.
      if (/^S3 GET 404:/.test(err.message) && !/NoSuchBucket/.test(err.message)) {
        request.create = true;
        return emptyFleet();
      }
      throw err;
    }
    return decodeIndex(buf);
  }
  try {
    const timeout = new Promise((_,reject)=>{
      timer = setTimeout(()=>reject(new Error('timeout')),15000);
    });
    const fleet = await Promise.race([readIndex(),timeout]);
    if (!currentRequest(state,request)) return;
    state.fleet = fleet;
    state.fleetFilter ||= { device: '', code: '', q: '' };
  } catch (err) {
    if (!currentRequest(state,request)) return;
    const msg = String(err?.message || '');
    state.fleetError = err instanceof SyntaxError || msg === 'invalid-index' ? 'invalid'
      : msg === 'timeout' ? 'timeout'
      : /未登录|no-credentials|NotAuthorized|ExpiredToken|token expired/i.test(msg) ? 'login'
      : /^S3 GET 403:/.test(msg) ? 'storage' : 'network';
    return;
  } finally { clearTimeout(timer); }
  if (!state.fleetFaultCatalog?.length) {
    // Optional fault labels must not hold the permissions screen open.
    fetch(new URL('../device/fault-catalog.json', import.meta.url), { cache: 'no-cache' })
      .then(res => res.ok ? res.json() : null)
      .then(data => {
        if (currentRequest(state,request) && Array.isArray(data?.faults)) {
          state.fleetFaultCatalog = data.faults;
          onCatalogReady?.();
        }
      }).catch(() => {});
  }
  // Independent ledger. A permissions error never blocks access to diagnostics or OTA.
  request.cases=[];
  request.opsDone=(async()=>{
    try {
      const creds=await resolvedCreds();
      if (!currentRequest(state,request)) return;
      const base={bucket:request.bucket,region:request.region};
      const ops=await readOps(opts=>getS3Object(creds,{...base,...opts}),opts=>listS3Objects(creds,{...base,...opts}));
      if (!currentRequest(state,request)) return;
      request.ops=ops;
      request.cases=ops.data.cases.filter(c=>c.status==='published');
    } catch { request.opsError=true; }
    if (currentRequest(state,request)) onCatalogReady?.();
  })();
  watchTests(state,onCatalogReady);
  request.scanDone=Promise.all([request.opsDone,request.otaDone]).then(()=>
    currentRequest(state,request) && scanTasks(state,onCatalogReady));
  return state.fleet;
}

// A single bounded intake on entry or explicit refresh. Never start a device session here.
async function scanTasks(state,render) {
  const request=state.fleetRequest, fleet=state.fleet, session=state.session;
  const live=()=>currentRequest(state,request) && state.session===session && state.fleet===fleet &&
    state.tab==='fleet' && (!state.fleetUI || state.fleetUI.tab==='tasks') &&
    !request.stale && !request.saving && !state.fleetModal && !state.fleetReportView &&
    fleet.mode!=='paused' && personCanAct(fleet,request.actor);
  if (!live() || request.scanning || !request.ops || request.opsBusy) return;
  const ids=new Set((state.devices||[]).map(d=>d.uuid||d.deviceUuid||d.id).filter(Boolean));
  if (!ids.size) { request.scanNote='未取得设备列表，暂未检查新诊断。'; return; }
  request.scanning=true;
  const zh=getLang().startsWith('zh');
  request.scanNote='';
  try {
    policy(fleet.taskPolicy);
    const creds=await resolvedCreds();
    const options={bucket:request.bucket,region:request.region};
    const now=Date.now(), tokens=new Set();
    let selected=[],more=false;
    let token;
    do {
      if (!live()) return;
      const page=await listS3Objects(creds,{...options,prefix,maxKeys:1000,continuationToken:token});
      // Keep only the oldest unread rows, not the inventory of the whole bucket.
      const candidates=selectRows([...selected,...page.items],ids,fleet.taskScan,now,21);
      if (candidates.length>20) more=true;
      selected=candidates.slice(0,20);
      token=page.nextToken;
      if ((page.truncated && !token) || tokens.has(token)) throw Error('list');
      tokens.add(token);
    } while(token);
    if (typeof DecompressionStream==='undefined') throw Error('gzip');
    const entries=[];
    let failed=false,invalid=0;
    for (const row of selected) {
      if (!live()) return;
      const id=deviceOf(row.key);
      let downloaded=false;
      try {
        const batch=await readLog(id,row,async key=>{
          const bytes=await getS3Object(creds,{...options,key});
          downloaded=true;
          return bytes;
        });
        // No raw event text is needed past validation.
        const dnsAt=batch.events.reduce((last,e)=>Number.isFinite(Date.parse(e.ts)) &&
          /AWS_IO_DNS_QUERY_FAILED|DNS.*(?:fail|timeout)/i.test(e.message) ? Math.max(last,Date.parse(e.ts)) : last,0);
        entries.push({row,batch:{deviceId:id,dnsAt,firmwareVersion:batch.firmwareVersion,diagnosis:batch.diagnosis,truncated:batch.truncated}});
      } catch {
        if (!downloaded && !(row.size>2097152)) { failed=true; break; }
        // Isolate corrupt or oversized objects so a single bad upload cannot block the fleet.
        invalid++;
        entries.push({row,batch:{deviceId:id}});
      }
    }
    if (!live()) return;
    const ops=request.ops.data;
    const result=intake(fleet,entries,now,r=>finished(ops,r,now),
      (id,code,seconds)=>ignored(ops,id,code,seconds*1000),(id,code)=>closedAt(ops,id,code));
    if (entries.length) {
      const next=result.fleet;
      if (result.created || result.merged)
        audit(next,request.actor,'device-intake','fleet','+'+result.created+' / '+result.merged);
      await saveFleetState(state,next);
      Object.assign(fleet,{reports:next.reports,jobs:next.jobs,taskScan:next.taskScan,audit:next.audit});
    }
    request.scanNote=(zh?'检查 '+entries.length+' 批 · 新建 '+result.created+' · 合并 '+result.merged:
      'Checked '+entries.length+' · New '+result.created+' · Merged '+result.merged)+
      (invalid?(zh?' · 无效批次 ':' · Invalid ')+invalid:'')+
      (result.unsupported>invalid?(zh?' · 无自诊断数据 ':' · Missing diagnosis ')+(result.unsupported-invalid):'')+
      (failed?(zh?' · 批次读取失败，刷新重试。':' · Read failed. Refresh to retry.'):
        more?(zh?' · 还有更多，点击刷新继续。':' · Refresh to continue.'):'');
  } catch {
    request.scanNote=zh?'检查未完成，请核对存储权限、建单规则或网络后刷新。':'Check storage, rules and connectivity, then refresh.';
  } finally {
    request.scanning=false;
    if (currentRequest(state,request) && state.tab==='fleet' && (!state.fleetUI || state.fleetUI.tab==='tasks')) {
      if (!request.scanNote)
        request.scanNote=zh?'检查中断，请刷新重试。':'Interrupted. Refresh to retry.';
      render?.();
    }
  }
}

function waitForCredentials(signal) {
  return Promise.race([resolvedCreds(),new Promise((_,reject)=>{
    signal.addEventListener('abort',()=>reject(Error('管理台凭证获取超时，请刷新后重试')),{once:true});
  })]);
}

async function saveFleetState(state, snapshot = state.fleet, signal) {
  const request = state.fleetRequest;
  const fleet = state.fleet;
  const etag=request?.etag;
  if (!fleet || !currentRequest(state,request)) throw new Error('Fleet state unavailable');
  const creds = await (signal ? waitForCredentials(signal) : resolvedCreds());
  if (fleet !== state.fleet || !currentRequest(state,request)) throw new Error('Fleet state changed');
  if (etag!==request.etag || request.saving || request.stale || (!request.create && !request.etag))
    throw Error('状态已变化或缺少版本信息，请刷新后重试');
  request.saving = true;
  try {
    const result = await putS3Object(creds, {
      bucket: request.bucket, region: request.region, key: INDEX_KEY, signal,
      body: new Blob([JSON.stringify(snapshot, null, 2)], {type:'application/json'}),
      contentType:'application/json',
      ...(request.create ? {ifNoneMatch:'*'} : {ifMatch:request.etag}),
    });
    request.create = false;
    request.etag = result.etag;
    if (!currentRequest(state,request) || fleet !== state.fleet) throw Error('页面已切换');
  } catch (err) {
    request.stale = true;
    if (/^S3 PUT (409|412):/.test(err.message)) throw Error('其他页面已更新，请刷新后重试');
    throw err;
  } finally { request.saving = false; }
}

// Poll only bound pending tests for the same login, even when viewing another section.
// On re-entry read the receipt before checking the deadline, even after a long absence.
export function watchTests(state,render) {
  const request = state.fleetRequest, fleet = state.fleet;
  const live = () => currentRequest(state,request) && state.fleet === fleet &&
    fleet && !request.stale && personCanAct(fleet,request.actor);
  const blocked=()=>state.fleetModal && (state.fleetModal.type!=='progress' || state.fleetModal.track?.busy);
  if (!live() || request.checking || !fleet.campaigns.some(pending)) return;
  // A persistent storage or format error must not keep a tab polling forever.
  const withinWindow = () => fleet.campaigns.some(c=>pending(c) &&
    Date.parse(c.verifyUntil)+90000 > Date.now());
  clearTimeout(request.otaTimer);
  const schedule = () => {
    if (live() && fleet.campaigns.some(pending) && (!request.warning || withinWindow()))
      request.otaTimer = setTimeout(()=>watchTests(state,render),30000);
  };
  if (request.opsBusy || request.scanning || request.saving || blocked() || state.fleetReportView) return schedule();
  request.checking = true;
  request.otaDone = (async()=>{
    let changed = false, warning = '';
    const results = [];
    try {
      const creds = await resolvedCreds();
      const bucket = request.bucket, region = request.region;
      for (const c of fleet.campaigns.filter(pending)) {
        if (!live()) return;
        try {
          let detail;
          const v = await checkReceipt(c,
            opts=>listS3Objects(creds,{bucket,region,...opts}),
            key=>getS3Object(creds,{bucket,region,key}),Date.now(),data=>{detail=data;});
          if (!live() || blocked() || request.saving) break;
          if (detail) (request.testDetails ??= new Map()).set(c.campaignId,{verdict:v,detail});
          if (v) results.push({campaign:{...c},verdict:v});
          else (request.otaChecks ??= new Map()).set(c.campaignId,Date.now());
        } catch (_) { warning = '回执读取或校验失败，请检查存储权限、网络和设备时间。'; }
      }
      if (results.length && live() && !request.saving && !blocked()) {
        if (request.scanning) return;
        request.saving=true;
        try {
          const saved=await reconcileReceipts({fleet,etag:request.etag},results,{
            actor:request.actor,
            allowed:f=>live() && !blocked() && personCanAct(f,request.actor),
            read:async()=>{
              let etag;
              const buf=await getS3Object(creds,{bucket,region,key:INDEX_KEY,onETag:v=>{etag=v;}});
              return {fleet:decodeIndex(buf),etag};
            },
            write:async(next,ifMatch)=>{
              const res=await putS3Object(creds,{bucket,region,key:INDEX_KEY,ifMatch,
                body:new Blob([JSON.stringify(next,null,2)],{type:'application/json'}),contentType:'application/json'});
              return res.etag;
            }
          });
          if (!live()) return;
          Object.assign(fleet,saved.fleet);
          request.etag=saved.etag;
          changed=true;
        } catch (err) {
          if (/^S3 PUT (409|412):/.test(err.message)) request.stale=true;
          throw err;
        } finally { request.saving=false; }
      }
    } catch (_) { warning = '无法同步验证结果，请刷新重试。'; }
    finally {
      request.checking = false;
      if (currentRequest(state,request) && (changed || (request.warning || '') !== warning)) {
        request.warning = warning;
        if (state.tab==='fleet' && !blocked()) render?.();
      }
      schedule();
    }
  })();
}

function audit(fleet, actor, action, target, detail) {
  fleet.audit = fleet.audit || [];
  fleet.audit.push({ actor, action, target, detail: detail || '', at: new Date().toISOString() });
}

function btn(text, onclick, extra) {
  return h('button', Object.assign({ class: 'gbtn btn-sm', type: 'button', onclick }, extra || {}), text);
}

function selectBox(value, options, onchange, placeholder, opts) {
  const sel = h('select', {
    value: value || '',
    style: Object.assign({ maxWidth: '320px' }, (opts && opts.style) || {}),
    onchange: (e) => onchange(e.target.value),
  },
  h('option', { value: '', selected: !value }, placeholder || '—'),
  ...(options || []).map((o) => h('option', { value: o.value, selected: value === o.value }, o.label)));
  return opts && opts.field ? h('div', { class: 'admin-field' }, sel) : sel;
}

function field(el) {
  return h('div', { class: 'admin-field' }, el);
}

function buildUserOptions(state, actor) {
  const map = new Map();
  const add = (id, text) => {
    const k = String(id || '').trim();
    if (!k || map.has(k)) return;
    map.set(k, text ? `${k} · ${text}` : k);
  };
  for (const u of state.users || []) {
    if (!u) continue;
    const id = u.awsUserName || u.phoneNumber || u.email || u.id;
    const extra = [u.nickName || u.name, u.email && u.email !== id ? u.email : ''].filter(Boolean).join(' / ');
    add(id, extra);
  }
  add(actor, label('fleetCurrentUser', '当前账号'));
  return [...map.entries()].map(([value, text]) => ({ value, label: text }));
}

function buildDeviceOptions(state, fleet) {
  const map = new Map();
  const add = (id, name) => {
    const k = String(id || '').trim();
    if (!k || map.has(k)) return;
    const short = k.length > 14 ? k.slice(0, 8) + '…' + k.slice(-4) : k;
    map.set(k, name && name !== k ? `${name} (${short})` : k);
  };
  for (const d of state.devices || []) {
    if (!d) continue;
    const id = d.uuid || d.deviceUuid || d.id;
    add(id, d.name || d.deviceName || '');
  }
  for (const r of (fleet && fleet.reports) || []) {
    for (const id of (r && r.devices) || []) add(id, '');
  }
  for (const x of (fleet && fleet.allowlists && fleet.allowlists.device) || []) {
    if (x && x.id) add(x.id, '');
  }
  return [...map.entries()].map(([value, text]) => ({ value, label: text }));
}

function buildCodeOptions(state, fleet) {
  const map = new Map();
  const add = (code, title) => {
    const k = String(code || '').trim();
    if (!k) return;
    if (!map.get(k)) map.set(k, String(title || ''));
  };
  for (const f of state.fleetFaultCatalog || []) {
    if (!f || !f.code) continue;
    add(f.code, f.title_i18n?.[getLang().startsWith('zh')?'zh':'en'] || f.title || '');
  }
  for (const c of (fleet && fleet.catalogOverlay) || []) {
    if (c && c.code) add(c.code, c.title || '');
  }
  for (const r of (fleet && fleet.reports) || []) {
    for (const f of (r && r.findings) || []) {
      if (f && f.code) add(f.code, '');
    }
    for (const p of (r && r.proposedCodes) || []) {
      if (p && p.code) add(p.code, p.title || '');
    }
  }
  return [...map.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([value, title]) => ({ value, title, label: title ? value+' · '+title : value }));
}

const SEV_COLOR = { critical: '#ef4444', error: '#f97316', warn: '#f59e0b', warning: '#f59e0b', info: '#38bdf8' };
const SEV_RANK = { critical: 0, fatal: 0, error: 1, warn: 2, warning: 2, info: 3 };
// 只有严重级别的问题需要人处理；仅警告的报告归为观察。
const MAJOR_SEV = new Set(['critical', 'fatal', 'error']);
const sevOf = (f) => String((f && f.severity) || '').toLowerCase();
function majorFindings(r) {
  // Console-created reports have already passed the policy in effect at intake.
  return ((r && r.findings) || []).filter(f=>MAJOR_SEV.has(sevOf(f)) ||
    (r.source==='device' && sevOf(f)==='warn'));
}
function primaryFinding(r, onlyMajor) {
  const list = (onlyMajor ? majorFindings(r) : ((r && r.findings) || [])).slice();
  list.sort((a, b) => ((SEV_RANK[sevOf(a)] ?? 9) - (SEV_RANK[sevOf(b)] ?? 9)) || ((b.count || 0) - (a.count || 0)));
  return list[0] || null;
}
const MONO = { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '12px' };

function chip(text, color) {
  const c = color || 'var(--accent, #38bdf8)';
  return h('span', {
    style: {
      display: 'inline-block', fontSize: '11px', fontWeight: 700, padding: '2px 9px', borderRadius: '999px',
      color: c, border: '1px solid ' + c, background: 'color-mix(in srgb, ' + c + ' 14%, transparent)',
      marginRight: '6px', whiteSpace: 'nowrap',
    },
  }, text);
}

function metaText(s, extra) {
  return h('span', { class: 'faint', style: Object.assign({ fontSize: '12px' }, extra || {}) }, s);
}

function fmtTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString();
}

function section(title, ...kids) {
  return h('div', { style: { marginTop: '14px' } },
    h('div', { style: { fontWeight: 700, fontSize: '13px', marginBottom: '6px', opacity: 0.85 } }, title),
    ...kids);
}

function cloudAnalysis(request,report,live,zh) {
  const t=(cn,en)=>zh?cn:en;
  if (!cloudEnabled(request.region)) return h('div',{class:'fw-muted'},
    t('云端 AI 尚未启用。查看报告不会调用模型。','Cloud AI is disabled. Viewing reports never calls a model.'));
  const output=h('div',{'aria-live':'polite',style:{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}});
  const run=btn(t('请求云端 AI 分析','Request cloud analysis'),async()=>{
    if (run.disabled || !live()) return;
    run.disabled=true;
    try {
      const result=await analyzeOnce({request,report,live,confirm:()=>window.confirm(t(
        '将使用东京区模型分析脱敏故障指标，可能产生费用。仅供人工参考，是否继续？',
        'Analyze redacted metrics in Tokyo? This may incur charges. Review the results manually.')),
        token:()=>{output.textContent=t('正在分析…','Analyzing…');return currentIdToken();}});
      if (!result || !live()) return;
      output.replaceChildren(h('p',{class:'fw-muted'},t('以下为模型建议，请人工核实。','Model suggestions require review.')),
        ...[['cause','可能原因'],['evidence','判断依据'],['steps','排查步骤'],['verification','验证办法']].map(([k,title])=>
          h('div',{},h('strong',{},t(title,k)+' · '),result[k])));
    } catch(e) {
      if (!live()) return;
      const msg={'401':'登录过期，请重新登录','403':'没有分析权限','404':'未找到匹配的报告',
        '409':'服务暂停或请求仍在处理中，请稍后核对','422':'诊断数据不符合分析要求','429':'分析已达限额',
        '502':'模型未返回有效结果','503':'分析服务尚不可用'};
      output.textContent=t(msg[e.message]||'未确认分析结果，请稍后重试','Analysis unavailable. Check access, quota or service status.');
    } finally {run.disabled=false;}
  });
  return h('div',{},run,output);
}

function reportModal(r, { state, panels, close, approve, requestAI, ai, cloud }) {
  const findings = r.findings || [];
  const actions = r.actions || [];
  const proposed = r.proposedCodes || [];
  const reasons = r.confirmReasons || [];
  const fw = Object.entries(r.firmwareVersions || {}).map(([v, n]) => v + ' ×' + n).join(', ');
  const decided = r.status === 'APPROVED' || r.status === 'REJECTED';

  const findingCard = (f) => h('div', {
    class: 'glass',
    style: { padding: '10px 12px', marginBottom: '8px', borderLeft: '3px solid ' + (SEV_COLOR[f.severity] || '#94a3b8') },
  },
    h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
      chip(f.severity || 'info', SEV_COLOR[f.severity]),
      h('b', { style: MONO }, f.code || '—'),
      h('span', { class: 'faint', style: { marginLeft: 'auto', fontSize: '12px' } },
        '×' + (f.count || 1) + ' · ' + fmtTime(f.firstSeen) + ' → ' + fmtTime(f.lastSeen)),
    ),
    f.deviceId ? h('div', { class: 'faint', style: Object.assign({ marginTop: '4px' }, MONO) },
      f.deviceId + (f.firmwareVersion ? ' · ' + f.firmwareVersion : '')) : null,
    guidePanel({catalog:state.fleetFaultCatalog,code:f.code,zh:getLang().startsWith('zh'),
      cases:state.fleetRequest.cases,version:f.firmwareVersion||Object.keys(r.firmwareVersions||{})[0],
      model:(state.devices||[]).find(d=>(d.uuid||d.deviceUuid||d.id)===(f.deviceId||r.devices?.[0]))?.modelName}),
    f.excerpt ? h('pre', {
      style: Object.assign({
        margin: '6px 0 0', padding: '8px', borderRadius: '8px', whiteSpace: 'pre-wrap', wordBreak: 'break-all',
        background: 'rgba(0,0,0,.25)',
      }, MONO),
    }, f.excerpt) : null,
  );

  return h('div', { class: 'modal-mask fw-drawer', onclick: (ev) => { if (ev.target === ev.currentTarget) close(); } },
    h('div', { class:'glass modal',role:'dialog','aria-modal':'true','aria-label':label('fleetReportDetail','诊断报告') },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
        h('h3', { style: { margin: 0 } }, label('fleetReportDetail', '诊断报告')),
        h('span', { class: 'faint', style: MONO }, r.reportId || ''),
        h('button', {
          class: 'gbtn icon btn-sm', style: { marginLeft: 'auto' }, title: label('close', '关闭'), onclick: close,
        }, '✕'),
      ),
      h('div', { style: { marginTop: '10px' } },
        chip(r.status || '—', decided ? (r.status === 'APPROVED' ? '#22c55e' : '#ef4444') : '#38bdf8'),
        chip(r.actionLevel || r.actionType || 'observe', '#a78bfa'),
        r.brainSession ? chip('brain: ' + r.brainSession, '#94a3b8') : null,
      ),
      h('div', { class: 'faint', style: { marginTop: '8px', fontSize: '12px' } },
        label('fleetRange', '日志时段'), ': ', fmtTime(r.range && r.range.from), ' → ', fmtTime(r.range && r.range.to),
        ' · ', label('fleetUpdated', '更新'), ': ', fmtTime(r.updatedAt),
      ),
      h('div', { class: 'faint', style: Object.assign({ marginTop: '4px' }, MONO) },
        label('fleetDevices', '设备'), ': ', (r.devices || []).join(', ') || '—',
        fw ? ' · ' + label('fleetFirmware', '固件') + ': ' + fw : '',
      ),
      decided ? h('div', { class: 'faint', style: { marginTop: '4px', fontSize: '12px' } },
        label('fleetDecidedBy', '审批'), ': ', r.approvedBy || '—', ' · ', fmtTime(r.approvedAt)) : null,

      ...panels,
      cloud,
      ai ? section('离线分析队列', h('div',{},ai.result || ({WAITING_BRAIN:'已请求，等待人工分析服务接单',ANALYZE:'分析中',AI_FAILED:'分析未完成，请重新请求'})[ai.state] || ai.state)) : null,
      requestAI ? h('details',{},h('summary',{},'离线分析队列'),
        h('p',{class:'fw-muted'},'仅登记请求，需要独立分析服务接单。未运行时将保持排队。'),
        btn('提交离线分析请求',requestAI)) : null,
      r.summary ? section(label('fleetSummary', '结论摘要'),
        h('div', { style: { lineHeight: 1.6, fontSize: '13.5px' } }, r.summary)) : null,

      reasons.length ? section(label('fleetConfirmReasons', '需要人工确认的原因'),
        h('ul', { style: { margin: 0, paddingLeft: '18px', lineHeight: 1.6 } },
          ...reasons.map((x) => h('li', {}, typeof x === 'string' ? x : JSON.stringify(x))))) : null,

      section(label('fleetFindings', '问题发现') + ' (' + findings.length + ')',
        findings.length ? h('div', {}, ...findings.map(findingCard))
          : h('div', { class: 'faint' }, label('fleetNoFindings', '无命中故障码'))),

      actions.length ? section(label('fleetActions', '处理建议'),
        h('ol', { style: { margin: 0, paddingLeft: '18px', lineHeight: 1.65, fontSize: '13px' } },
          ...actions.map((x) => h('li', { style: { marginBottom: '4px' } }, typeof x === 'string' ? x : JSON.stringify(x))))) : null,

      proposed.length ? section(label('fleetProposed', '待确认故障码') + ' (' + proposed.length + ')',
        h('div', {}, ...proposed.map((p) => h('div', { class: 'glass', style: { padding: '8px 12px', marginBottom: '6px' } },
          h('b', { style: MONO }, (p && p.code) || String(p)),
          p && p.title ? h('span', { class: 'faint' }, ' · ' + p.title) : null,
          p && p.logRegex ? h('div', { class: 'faint', style: Object.assign({ marginTop: '4px' }, MONO) }, p.logRegex) : null)))) : null,

      h('details', { style: { marginTop: '14px' } },
        h('summary', { style: { cursor: 'pointer', fontSize: '12px', opacity: 0.75 } }, label('fleetRawJson', '原始 JSON')),
        h('pre', {
          style: Object.assign({
            marginTop: '6px', padding: '10px', borderRadius: '8px', maxHeight: '260px', overflow: 'auto',
            whiteSpace: 'pre-wrap', wordBreak: 'break-all', background: 'rgba(0,0,0,.25)',
          }, MONO),
        }, JSON.stringify(r, null, 2)),
      ),

      decided || !approve ? null : h('div', { style: { display: 'flex', gap: '8px', justifyContent: 'flex-end', marginTop: '16px' } },
        h('button', { class: 'gbtn btn-sm danger', type: 'button', onclick: () => approve('reject') },
          label('fleetReject', '驳回')),
        h('button', { class: 'gbtn btn-sm primary', type: 'button', onclick: () => approve('approve') },
          label('fleetApprove', '批准')),
      ),
    ),
  );
}

function modalShell(title, body, footer, close, locked = false, progress = false) {
  const keys=ev=>{
    if (ev.key==='Escape' && !locked) { ev.stopPropagation(); close(); }
    if (ev.key!=='Tab') return;
    const buttons=ev.currentTarget.querySelectorAll('button:not(:disabled),summary');
    const first=buttons[0],last=buttons[buttons.length-1];
    if (!first) return ev.preventDefault();
    if (ev.shiftKey && ev.target===first || !ev.shiftKey && ev.target===last) {
      ev.preventDefault();
      (ev.shiftKey?last:first).focus();
    }
  };
  return h('div', { class: 'modal-mask', onclick: (ev) => { if (!locked && ev.target === ev.currentTarget) close(); } },
    h('div', { class: progress?'glass modal ft-dialog':'glass modal', onkeydown:progress?keys:null, role:'dialog', 'aria-modal':'true', 'aria-label':title, style: { maxWidth: '520px', textAlign: 'left' } },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
        h('h3', { style: { margin: 0 } }, title),
        h('button', {
          class: 'gbtn icon btn-sm', style: { marginLeft: 'auto' }, title: label('close', '关闭'), 'aria-label':label('close','关闭'), autofocus:progress && !locked, onclick: close, disabled:locked,
        }, '✕'),
      ),
      h('div', { style: { marginTop: '12px' } }, ...body),
      h('div', { style: { display: 'flex', gap: '8px', justifyContent: 'flex-end', marginTop: '16px' } }, ...footer),
    ),
  );
}

// Derive supersession from confirmed device evidence. Never discard the report,
// infer a manual reboot from a crash, or resolve a fault because a build installed.
function newerRelease(current, candidate) {
  const release=/^\d{1,8}\.\d{1,8}\.\d{1,8}$/;
  if (!release.test(current) || !release.test(candidate)) return false;
  const a=current.split('.').map(Number), b=candidate.split('.').map(Number);
  const i=a.findIndex((v,i)=>v!==b[i]);
  return i>=0 && a[i]>b[i];
}
function superseded(fleet,report,pkg) {
  if (!Array.isArray(report.devices) || !report.devices.length) return false;
  const after=Math.max(Date.parse(pkg.builtAt),Date.parse(report.updatedAt),
    pkg.restoredAt ? Date.parse(pkg.restoredAt) : 0);
  return report.devices.every(id=>{
    if (!id) return false;
    const last=fleet.campaigns.filter(c=>c.uuid===id)
      .sort((a,b)=>Date.parse(b.createdAt)-Date.parse(a.createdAt))[0];
    if (![1,2].includes(last?.verificationVersion) || last.state!=='SUMMARY') return false;
    const verdict=fleet.verdicts.find(v=>v.campaignId===last.campaignId);
    return verdict?.source==='ota-verification/v1' && verdict.outcome==='confirmed' &&
      verdict.resultAt*1000>after && verdict.firmwareVersion===last.packageVersion &&
      newerRelease(verdict.firmwareVersion,pkg.packageVersion);
  });
}

// 任务和历史记录共用同一阶段，只有新候选包可以下发。
function stageOf(fleet, r) {
  const candidates = fleet.candidates || [];
  const campaigns = fleet.campaigns || [];
  const verdicts = fleet.verdicts || [];
  const cand = candidates.filter((c) => c.reportId === r.reportId).pop();
  const rc = campaigns.filter((c) => c.reportId === r.reportId);
  const lastC = rc.slice().sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || ''))).pop();
  const running = rc.find((c) => c.state === 'OTA_TEST' || c.state === 'OBSERVE_POST');
  const verdict = lastC ? verdicts.find((v) => v.campaignId === lastC.campaignId) : null;
  const newCand = !!cand && (!lastC || String(cand.builtAt || '') > String(lastC.createdAt || ''));

  if (r.status === 'REJECTED') return {key:'rejected',label:'已驳回'};
  if (r.status !== 'APPROVED') return majorFindings(r).length
    ? {key:'review',label:'待审批'} : {key:'observe',label:'仅观察'};
  if (running) return {key:'testing',label:'验证中',test:running};
  if (newCand && cand.archivedAt) return {key:'archived',label:'手动移出'};
  if (newCand && superseded(fleet,r,cand)) return {key:'archived',label:'新版已转正'};
  if (newCand) return {key:'ready',label:'待下发'};
  if (verdict?.source === 'ota-verification/v1' && verdict.outcome !== 'confirmed')
    return {key:'issue',label:'升级待核查',test:lastC};
  if (lastC && verdict) return {key:'done',label:'已判定'};
  if (lastC) return {key:'waiting',label:'等待判定',test:lastC};
  return {key:'need_pkg',label:'待修复'};
}

const ACTIVE_KEYS = ['triage','recheck','review', 'ready', 'need_pkg', 'testing', 'waiting', 'issue'];

export function viewFleet(state, api) {
  const fleet = state.fleet;
  if (!fleet || !currentRequest(state,state.fleetRequest)) {
    const zh = getLang().startsWith('zh');
    const reason = state.fleetError || (state.fleetRequest && !currentRequest(state,state.fleetRequest) ? 'login' : '');
    const messages = {
      login: zh ? '登录凭证不可用，请重新登录后重试。' : 'Session unavailable. Sign in again.',
      storage: zh ? '存储服务拒绝读取运维状态（403），无法核对人员白名单。' : 'Storage denied the index request (403).',
      timeout: zh ? '读取运维状态超时，请重试。' : 'Loading the fleet index timed out.',
      invalid: zh ? '运维数据格式异常，暂时无法核对权限。' : 'Invalid fleet index. Access cannot be checked.',
      network: zh ? '运维状态读取失败，请检查网络后重试。' : 'Could not load the fleet index. Check your connection.',
    };
    return h('div',{class:'logs-page fleet-page'},
      h('div',{class:'glass logs-hero',role:reason?'alert':'status'},
        h('div',{},h('h1',{},zh?'智能运维':'Device operations'),
          h('div',{class:'logs-hero-sub'},reason ? messages[reason] :
            (zh?'正在读取运维状态并核对诊断权限…':'Loading fleet data and checking access…'))),
        reason ? btn(zh?'重新加载':'Retry',api.reload) : null));
  }
  const actor = actorOf(state);
  const canAct = !state.fleetRequest.stale && personCanAct(fleet, actor);
  const jobs = fleet.jobs || [];
  const waiting = jobs.filter(j=>j.source==='manual-ai' && j.state==='WAITING_BRAIN').length;
  const allReports = fleet.reports || [];
  const campaigns = fleet.campaigns || [];
  const candidates = fleet.candidates || [];
  const testDevices = ((fleet.allowlists && fleet.allowlists.device) || []).filter((d) => d && d.enabled !== false && (d.role || 'test') === 'test');
  const userOptions = buildUserOptions(state, actor);
  const deviceOptions = buildDeviceOptions(state, fleet);
  const codeOptions = buildCodeOptions(state, fleet);
  const devLabel = new Map(deviceOptions.map((o) => [o.value, o.label]));
  // 设备显示名：优先系统里的名称，没有就用短 ID，避免卡片上出现整串 UUID。
  const devName = (id) => {
    const d = (state.devices || []).find((x) => x && (x.uuid === id || x.deviceUuid === id || x.id === id));
    if (d && (d.name || d.deviceName)) return d.name || d.deviceName;
    const s = String(id || '');
    return s.length > 14 ? s.slice(0, 8) + '…' : s;
  };

  const stageMap = new Map(allReports.map((r) => [r.reportId, stageOf(fleet, r)]));
  const ops=state.fleetRequest.ops?.data||emptyOps();
  const rows=tickets(fleet,ops);
  for (const row of rows) {
    row.model=(state.devices||[]).find(d=>(d.uuid||d.deviceUuid||d.id)===row.device)?.modelName || '';
  }
  const byReport=new Map(rows.map(row=>[row.r,row]));
  const latestTicket=new Map(rows.map(row=>[row.id,row]));
  for (const r of allReports) {
    const stage=stageMap.get(r.reportId);
    // Bulk approvals and multi-device reports keep their existing review boundaries.
    if (r.devices?.length===1 && r.findings?.length===1) {
      const row=byReport.get(r);
      const latest=latestTicket.get(JSON.stringify([r.devices[0],r.findings[0].code]));
      // A later occurrence owns the ticket. Never hide an existing package or OTA test.
      if (!row && r.source==='device' && latest?.r.source==='device' &&
          ['review','need_pkg'].includes(stage.key) && latest.seen>Date.parse(r.findings[0].lastSeen))
        stageMap.set(r.reportId,{key:'inactive',label:getLang().startsWith('zh')?'已归并':'Merged'});
      else stageMap.set(r.reportId,taskStage(stage,row));
    }
    if (['review','need_pkg','ready'].includes(stage.key) && finished(ops,r)) {
      stageMap.set(r.reportId,{key:'inactive',label:getLang().startsWith('zh')?'工单已移出':'Inactive ticket'});
    }
  }
  const activeReports = allReports.filter(r=>ACTIVE_KEYS.includes(stageMap.get(r.reportId).key));
  const setMode = async (mode) => {
    if (!canAct) { api.toast(label('fleetNeedPerson', '不在人员白名单，不能改模式'), 'err'); return; }
    fleet.mode = mode;
    audit(fleet, actor, 'mode', mode, '');
    try {
      await saveFleetState(state);
      api.toast(label('fleetSaved', '已保存'));
    } catch (e) {
      api.toast((e && e.message) || String(e), 'err');
    }
    api.render();
  };

  // items: [{ r, decision: 'approve' | 'reject', note }]，一次性落库。
  const decideMany = async (items, okText) => {
    if (!canAct) { api.toast(label('fleetNeedPerson', '不在人员白名单，不能批准'), 'err'); return; }
    if (!items.length) return;
    const now = new Date().toISOString();
    const next={...fleet,reports:fleet.reports.map(r=>({...r})),jobs:fleet.jobs.map(j=>({...j})),audit:[...fleet.audit]};
    for (const {r:original,decision,note} of items) {
      const r=next.reports.find(item=>item.reportId===original.reportId);
      if (!r || !fleet.reports.includes(original)) {api.toast('报告已更新，请重新确认','err'); return;}
      r.status = decision === 'approve' ? 'APPROVED' : 'REJECTED';
      r.approvedBy = actor;
      r.approvedAt = now;
      if (note) r.approveNote = note;
      for (const job of next.jobs) {
        if (job.jobId === r.jobId) job.state = r.status === 'APPROVED' ? 'APPROVED' : 'OBSERVE';
      }
      audit(next, actor, r.status.toLowerCase(), r.reportId, note || '');
    }
    state.fleetReportView = null;
    try {
      await saveFleetState(state,next);
      Object.assign(fleet,{reports:next.reports,jobs:next.jobs,audit:next.audit});
      api.toast(okText || items[0].r.status);
    } catch (e) {
      api.toast((e && e.message) || String(e), 'err');
    }
    api.render();
  };
  const approve = (report, decision) => decideMany([{ r: report, decision }]);

  const addAllow = async (kind) => {
    if (!canAct) { api.toast(label('fleetNeedPerson', '不在人员白名单，不能改名单'), 'err'); return; }
    const id = String((state.fleetDraft && state.fleetDraft[kind]) || '').trim();
    if (!id) return;
    fleet.allowlists = fleet.allowlists || { person: [], device: [], code: [] };
    fleet.allowlists[kind] = (fleet.allowlists[kind] || []).filter((x) => x.id !== id);
    fleet.allowlists[kind].push({
      kind, id, enabled: true, role: kind === 'device' ? 'test' : '', note: '', updatedBy: actor,
    });
    if (state.fleetDraft) state.fleetDraft[kind] = '';
    audit(fleet, actor, 'allowlist-add', kind + ':' + id, '');
    try {
      await saveFleetState(state);
      api.toast(label('fleetSaved', '已保存'));
    } catch (e) {
      api.toast((e && e.message) || String(e), 'err');
    }
    api.render();
  };

  const removeAllow = async (kind, id) => {
    if (!canAct) { api.toast(label('fleetNeedPerson', '不在人员白名单，不能改名单'), 'err'); return; }
    fleet.allowlists = fleet.allowlists || { person: [], device: [], code: [] };
    fleet.allowlists[kind] = (fleet.allowlists[kind] || []).filter((x) => x.id !== id);
    audit(fleet, actor, 'allowlist-remove', kind + ':' + id, '');
    try {
      await saveFleetState(state);
      api.toast(label('fleetSaved', '已保存'));
    } catch (e) {
      api.toast((e && e.message) || String(e), 'err');
    }
    api.render();
  };

  // Only the dedicated independent upload entry may omit a report.
  const uploadCandidate = async ({reportId,standalone}, draft) => {
    const { file, controller } = draft;
    const version = draft.version.trim();
    const request = state.fleetRequest;
    const live = () => !controller.signal.aborted && state.fleetUploadDraft === draft &&
      currentRequest(state,request) && state.fleet === fleet && !request.stale;
    if (!canAct) { api.toast(label('fleetNeedPerson', '不在人员白名单，不能登记候选包'), 'err'); return false; }
    const report = allReports.find((r) => r.reportId === reportId);
    if (standalone && (reportId || !draft.verified)) throw Error('独立上传需要有效的固件清单');
    if (!standalone && (!reportId || !report || report.status !== 'APPROVED')) {
      api.toast(label('fleetNeedApprove', '报告批准后才能登记候选包'), 'err');
      return false;
    }
    if (!version || !file) {
      api.toast(label('fleetNeedPackage', '请填写候选版本并选择文件'), 'err');
      return false;
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,71}$/.test(version)) throw Error('候选版本格式错误');
    if (/^v[0-9]/i.test(version)) throw Error('请填写固件实际版本号，例如 1.3.2，无需文件名前缀 v');
    if (/_test\.tar\.gz$/i.test(file.name)) throw Error('所选文件是测试报告，请选择固件包');
    const creds = await resolvedCreds();
    if (!live()) throw Error('页面已切换，请刷新后重试');
    // A retry of the same version must not replace an in-flight download.
    const key = CAND_PREFIX + version + '/' + crypto.randomUUID() + '-' + file.name;
    await putS3Object(creds, {
      bucket: S3_BUCKET,
      region: COGNITO.region,
      key,
      body: file,
      contentType: 'application/octet-stream',
      signal: controller.signal,
      onProgress: pct => {
        if (!live()) return;
        draft.progress = Math.max(0,Math.min(100,pct));
        draft.paint?.();
      },
    });
    if (!live()) throw Error('页面已切换，请刷新后重试');
    draft.progress = 100;
    draft.saving = true;
    api.render();
    const field = standalone ? 'standaloneCandidates' : 'candidates';
    const next = {...fleet, audit:[...fleet.audit],
      [field]:fleet[field].filter(c=>c.packageVersion!==version ||
        (standalone ? (c.deviceBuildType || '') !== draft.deviceBuildType : c.reportId!==reportId))};
    next[field].push({
      ...(standalone ? {standalone:true} : {reportId}),
      packageVersion:version, deviceBuildType:draft.deviceBuildType, objectKey:key, channel:'candidate', latestPackage:false,
      builtAt:new Date().toISOString(),
    });
    if (!standalone) next.buildRequested = {reportId,version,at:new Date().toISOString(),by:actor};
    audit(next,actor,standalone?'standalone-candidate':'candidate',version,key);
    await saveFleetState(state,next);
    fleet[field]=next[field];
    fleet.audit=next.audit;
    if (!standalone) fleet.buildRequested=next.buildRequested;
    if (state.fleetUI) state.fleetUI.packages.page=0;
    api.toast(label('fleetCandidateSaved', '修复包已登记，只作为候选包保存'));
    return true;
  };

  // 已登记并尝试下发后，安装结果以回执为准。
  const dispatchCandidate = async (track,{ version, deviceId, reportId, standalone, objectKey, approval }) => {
    const request = state.fleetRequest;
    const live = () => currentRequest(state,request) && state.fleet === fleet &&
      state.tab === 'fleet' && !request.stale && fleet.mode !== 'paused' &&
      personCanAct(fleet,actor) && deviceIsTest(fleet,deviceId);
    if (!canAct) throw Error(label('fleetNeedPerson', '不在人员白名单，不能下发'));
    if (fleet.mode === 'paused') throw Error(label('fleetPaused', '已暂停，不再创建升级'));
    if (!deviceIsTest(fleet, deviceId)) {
      throw Error(label('fleetNeedDevice', '设备不在测试白名单'));
    }
    if (campaigns.some((c) => c.deviceId === deviceId && (c.state === 'OTA_TEST' || c.state === 'OBSERVE_POST'))) {
      throw Error(label('fleetBusy', '该设备已有升级任务'));
    }
    const source = standalone ? fleet.standaloneCandidates : candidates;
    const cand = source.find(c=>c.objectKey===objectKey && c.packageVersion===version);
    const authorized = standalone
      ? !reportId && cand?.standalone===true && !cand.reportId && cand.channel==='candidate' && cand.latestPackage===false
      : reportId && cand?.reportId===reportId && allReports.some(r=>r.reportId===reportId && r.status==='APPROVED');
    if (!authorized || cand?.archivedAt || (!standalone && stageMap.get(reportId)?.key!=='ready') ||
        !cand?.objectKey?.startsWith(CAND_PREFIX + version + '/') || cand.latestPackage)
      throw Error('请核对候选包来源和审批状态');
    const dev = (state.devices || []).find((d) => d.id === deviceId || d.uuid === deviceId || d.deviceUuid === deviceId);
    const uuid = (dev && (dev.uuid || dev.deviceUuid)) || deviceId;
    track.uuid=uuid;
    track.from=dev?.firmware;
    const creds = await waitForCredentials(AbortSignal.timeout(15000));
    const path = String(cand.objectKey).split('/').map(encodeURIComponent).join('/');
    const httpsUrl = `https://${S3_BUCKET}.s3.${COGNITO.region}.amazonaws.com/${path}`;
    const signed = presignS3Get(Object.assign({ region: COGNITO.region }, creds), httpsUrl, 7200);
    if (!new URL(signed).searchParams.has('X-Amz-Signature')) throw Error('无法生成候选包下载链接');
    if (!live() || campaigns.some(c => c.uuid === uuid && pending(c))) throw Error('请刷新并核对测试任务');
    const accepted = await dispatchTest({
      candidate:cand, deviceId, uuid, actor, signed, live, approval, send:iotSend,
      step:(phase,c)=>{
        advance(track,phase);
        if (phase==='arm') {
          track.id=c.campaignId;
          track.from=c.fromVersion;
          track.fromBuildType=c.fromBuildType;
          transfers(state).set(track.id,track);
        }
        if (phase==='send') track.sent=true;
        if (live()) api.render();
      },
      register:async c => {
        if (!live()) throw Error('页面已切换');
        if (request.saving || campaigns !== fleet.campaigns) throw Error('任务正在更新，请刷新重试');
        const next={...fleet,campaigns:[...campaigns,c],audit:[...fleet.audit]};
        audit(next,actor,c.buildSwitch?'switch-build':'dispatch',c.campaignId,
          [version,c.fromBuildType || '?','→',c.targetBuildType].join(' '));
        await saveFleetState(state,next,AbortSignal.timeout(20000));
        Object.assign(fleet,{campaigns:next.campaigns,audit:next.audit});
      },
      finish:async (c,v) => {
        if (live() && recordVerdict(fleet,c,v)) {
          audit(fleet,actor,'ota-verification',c.campaignId,v.outcome);
          await saveFleetState(state);
        }
      },
    });
    track.accepted=accepted;
    track.uncertain=!accepted;
    if (live()) api.toast(accepted ? '设备已受理，等待试运行回执' : '下发响应不确定，等待回执，请勿重复下发');
  };

  const saveRules = async taskPolicy => {
    if (!canAct || state.fleet!==fleet) return;
    const next={...fleet,taskPolicy,audit:[...fleet.audit]};
    if (fleet.taskScan) {
      next.taskScan=structuredClone(fleet.taskScan);
      for (const hit of Object.values(next.taskScan.hits)) hit.count=0;
    }
    audit(next,actor,'task-policy','fleet',JSON.stringify(taskPolicy));
    await saveFleetState(state,next);
    Object.assign(fleet,next);
    api.toast(zh?'建单规则已保存':'Rules saved');
    api.render();
  };

  const requestAnalysis = async r => {
    if (!canAct || state.fleet!==fleet || fleet.mode==='paused' || !r.objectKey ||
        jobs.some(j=>j.parentReportId===r.reportId && ['WAITING_BRAIN','ANALYZE'].includes(j.state))) return;
    const job={jobId:'ai-'+crypto.randomUUID(),source:'manual-ai',parentReportId:r.reportId,
      objectKey:r.objectKey,deviceId:r.devices[0],state:'WAITING_BRAIN',analysisRequested:true,
      requestedBy:actor,watermark:new Date().toISOString(),batchIds:[]};
    const next={...fleet,jobs:[...jobs,job],audit:[...fleet.audit]};
    audit(next,actor,'request-analysis',r.reportId,job.jobId);
    try {
      await saveFleetState(state,next);
      Object.assign(fleet,{jobs:next.jobs,audit:next.audit});
      api.toast('已提交本报告的深度分析请求，等待分析服务接单。');
    } catch(e) { api.toast(e.message,'err'); }
    api.render();
  };

  state.fleetDraft = state.fleetDraft || { person: '', device: '', code: '' };

  const openReport = (r,action) => { state.fleetTicketAction=action; state.fleetReportView = r.reportId; api.render(); };
  const viewing = state.fleetReportView ? allReports.find((r) => r.reportId === state.fleetReportView) : null;
  const closeModal = () => { state.fleetModal = null; state.fleetUploadDraft = null; state.fleetDispatchDraft = null; api.render(); };

  const changeReady = async (pkg, restore=false) => {
    const field=pkg.standalone ? 'standaloneCandidates' : 'candidates';
    const request=state.fleetRequest;
    const invalid=()=>{
      if (state.fleetModal?.pkg===pkg) closeModal();
      api.toast(zh?'任务已变化或正在保存，请刷新后重试':'Task changed or busy. Refresh and retry.','err');
    };
    if (!canAct || !currentRequest(state,request) || state.fleet!==fleet || request.saving ||
        !fleet[field].includes(pkg) || !pkg.objectKey) return invalid();
    if (pkg.standalone) {
      if (Boolean(pkg.archivedAt)!==restore || campaigns.some(c=>c.objectKey===pkg.objectKey)) return invalid();
    } else {
      const report=allReports.find(r=>r.reportId===pkg.reportId);
      if (!report || candidates.filter(c=>c.reportId===pkg.reportId).at(-1)!==pkg ||
          stageOf(fleet,report).key!==(restore?'archived':'ready')) return invalid();
    }
    const updated={...pkg}, at=new Date().toISOString();
    if (restore) {
      delete updated.archivedAt;
      updated.restoredAt=at;
    } else updated.archivedAt=at;
    const next={...fleet,[field]:fleet[field].map(c=>c===pkg ? updated : c),audit:[...fleet.audit]};
    audit(next,actor,restore?'restore-ready':'archive-ready',pkg.reportId||pkg.objectKey,pkg.packageVersion);
    try {
      await saveFleetState(state,next);
      fleet[field]=next[field];
      fleet.audit=next.audit;
      api.toast(restore ? (zh?'已恢复待下发':'Restored') : (zh?'已移出待下发':'Removed'));
    } catch(e) { api.toast(e.message,'err'); }
    if (state.fleetModal?.pkg===pkg) state.fleetModal=null;
    api.render();
  };
  const manageReady = (pkg,restore=false) => {
    if (restore) return changeReady(pkg,true);
    state.fleetModal={type:'archive',pkg};
    api.render();
  };
  const archiveModal = () => {
    const m=state.fleetModal;
    return modalShell(zh?'移出待下发':'Remove from ready queue',[
      h('strong',{},m.pkg.packageVersion),
      h('p',{},zh?'从任务中心移出，保留审批、报告和候选包。可在「升级管理」恢复，不会向设备下发命令。':
        'Keep approvals, reports and firmware. Restore in Upgrades. No command will be sent.')
    ],[btn(zh?'取消':'Cancel',closeModal,{disabled:m.busy}),
       btn(zh?'确认移出':'Remove',()=>{if (!m.busy) {m.busy=true; api.render(); return changeReady(m.pkg);}},
         {class:'gbtn btn-sm danger',disabled:m.busy})],closeModal,m.busy);
  };

  const openUpload = (r) => {
    state.fleetModal = { type: 'upload', reportId: r?.reportId, standalone:r===null };
    state.fleetUploadDraft = { version: '', file: null, busy: false };
    api.render();
  };
  const openDispatch = (r, cand) => {
    state.fleetModal = {type:'dispatch',reportId:r?.reportId,standalone:r===null,version:cand.packageVersion,deviceBuildType:cand.deviceBuildType,objectKey:cand.objectKey};
    state.fleetDispatchDraft = { deviceId: testDevices[0] ? testDevices[0].id : '', busy: false };
    api.render();
  };

  const choosePackage = async (d, file) => {
    if (!file || d.busy || state.fleetUploadDraft !== d) return;
    const zh = getLang().startsWith('zh');
    const reportError = zh ? '请选择固件包，当前文件是测试报告。' : 'Select firmware instead of the test report.';
    Object.assign(d,{file, version:filenameVersion(file.name), deviceBuildType:'', checking:true, verified:false, error:'', progress:0});
    if (/_test\.(?:tar\.gz|tgz)$/i.test(file.name)) {
      Object.assign(d,{checking:false, version:'', error:reportError});
      api.render();
      return;
    }
    api.render();
    try {
      const m = await packageManifest(file);
      if (d.file !== file || state.fleetUploadDraft !== d) return;
      if (m?.type === 'test_report') {
        d.error = reportError;
        d.version = '';
      } else if (!m && state.fleetModal?.standalone) {
        d.error = zh ? '未找到可验证的 MANIFEST.json，请选择完整固件包。' : 'A valid MANIFEST.json is required.';
      } else if (m) {
        const version = typeof m.version === 'string' ? m.version : '';
        d.version = version.replace(/^v(?=\d)/i,'');
        if (version !== d.version) {
          d.error = zh ? '旧包清单带 v 前缀，设备会拒绝安装。请用新版打包脚本重新打包。' :
            'Legacy manifest with a v prefix. Rebuild with the updated packaging script.';
        } else if (!['system','all'].includes(m.type) || m.reboot !== true ||
            !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,71}$/.test(version)) {
          d.error = zh ? '请选择含有效版本号、需要重启的 system 或 all 固件包。' :
            'Select a rebootable system or all package with a valid version.';
        } else Object.assign(d,{verified:true, deviceBuildType:packageBuildType(m)});
      }
    } catch (_) {
      if (d.file === file) d.error = zh ? '无法读取固件包，请检查文件是否完整。' : 'Unable to read the firmware archive.';
    } finally {
      if (state.fleetUploadDraft === d && d.file === file) {
        d.checking = false;
        api.render();
      }
    }
  };

  const confirmUpload = async () => {
    const d = state.fleetUploadDraft;
    const m = state.fleetModal;
    if (!d || !m || d.busy || d.checking || d.error || (m.standalone && !d.verified)) return;
    Object.assign(d,{busy:true,progress:0,saving:false,controller:new AbortController()});
    api.render();
    try {
      const ok = await uploadCandidate(m,d);
      if (ok && state.fleetUploadDraft === d) closeModal();
    } catch (e) {
      if (state.fleetUploadDraft === d) api.toast(e?.message || String(e), 'err');
    } finally {
      if (state.fleetUploadDraft === d) {
        Object.assign(d,{busy:false,saving:false,paint:null});
        api.render();
      }
    }
  };

  const confirmDispatch = async () => {
    const d = state.fleetDispatchDraft;
    const m = state.fleetModal;
    if (!d || !m || d.busy || m.type!=='dispatch') return;
    d.busy = true;
    const track={deviceId:d.deviceId,version:m.version,targetBuildType:m.deviceBuildType,start:Date.now(),busy:true};
    advance(track,'prepare');
    state.fleetModal={type:'progress',track};
    api.render();
    try {
      await dispatchCandidate(track,{...m,deviceId:d.deviceId});
    } catch (e) {
      if (e?.switchRequest && state.fleetModal?.track===track && state.fleet===fleet && currentRequest(state,request)) {
        state.fleetModal={...m,approval:e.switchRequest};
        d.busy=false;
        return;
      }
      const msg=String(e?.message || '');
      const reason=track.phase==='register' ? '任务登记未确认，请刷新后核查云端记录。'
        : track.phase==='check' && /超时|timeout/i.test(msg) ? '设备连接或应答超时，请检查管理台网络和设备 MQTT 在线状态。'
        : /https?:|Signature|Token|credential/i.test(msg) ? '连接或授权失败，请刷新后核对。' : msg.slice(0,160);
      track.error=reason+(track.sent?' 请核查任务和设备状态，勿重复下发。':' 未发送升级命令。');
      track.updated=Date.now();
    } finally {
      track.busy=false;
      if (state.fleet===fleet && currentRequest(state,request)) {
        watchTests(state,api.render);
        api.render();
      }
    }
  };

  const testDetail=(c,v)=>{
    if (!c || !v?.receipt || !canAct) return null;
    const saved=request.testDetails?.get(c.campaignId);
    return saved && ['outcome','resultAt','firmwareVersion','bootAttempts','receipt'].every(k=>saved.verdict[k]===v[k])
      ? saved.detail : null;
  };
  const progressModal=()=>{
    const track=state.fleetModal.track;
    const c=track.id && fleet.campaigns.find(x=>x.campaignId===track.id);
    const v=c && fleet.verdicts.find(x=>x.campaignId===track.id);
    const active=c && pending(c) && !v && !track.busy;
    const check=async ev=>{
      const button=ev?.currentTarget;
      if (button) {
        button.disabled=true;
        button.textContent=zh?'核查中…':'Checking…';
      }
      const previous=request.otaChecks?.get(track.id);
      try {
        watchTests(state,api.render);
        await request.otaDone;
      } finally {
        if (button?.isConnected) {
          const checked=request.otaChecks?.get(track.id)!==previous;
          button.textContent=checked?(zh?'暂无回执':'No receipt yet'):(zh?'稍后重试':'Try later');
          setTimeout(()=>{
            if (!button.isConnected) return;
            button.textContent=zh?'核查回执':'Check receipt';
            button.disabled=false;
          },1800);
        }
      }
    };
    return modalShell(v?(zh?'升级结果':'Upgrade result'):(zh?'测试升级':'Test upgrade'),[
      h('div',{class:'fw-between ft-device'},h('strong',{},devName(track.deviceId)),
        h('span',{},[track.from || c?.fromVersion,track.fromBuildType || c?.fromBuildType].filter(Boolean).join(' ') +
          ((track.from || c?.fromVersion)?' → ':'') + track.version + ' ' + (track.targetBuildType || c?.targetBuildType || ''))),
      transferView({track:track.restored?null:track,c,v,zh,warning:request.warning,request,
        detail:testDetail(c,v),detailState:state.fleetModal.detailState}),
    ],[
      active?btn(zh?'核查回执':'Check receipt',check,{'aria-live':'polite'}):null,
      btn(track.busy?(zh?'正在下发…':'Dispatching…'):active?(zh?'后台跟踪':'Track in background'):(zh?'关闭':'Close'),
        closeModal,{class:'gbtn btn-sm primary',disabled:track.busy}),
    ],closeModal,track.busy,true);
  };

  const transfer=(c,v)=>{
    const track=transfers(state).get(c.campaignId);
    const open=async()=>{
      const modal={type:'progress',track:track || {id:c.campaignId,deviceId:c.deviceId,version:c.packageVersion,restored:true}};
      state.fleetModal=modal;
      const live=()=>state.fleetModal===modal && currentRequest(state,request) && state.fleet===fleet &&
        !request.stale && personCanAct(fleet,actor);
      if (!live() || !v?.receipt || testDetail(c,v)) return api.render();
      modal.detailState='loading';
      api.render();
      try {
        const creds=await resolvedCreds();
        if (!live()) return;
        const detail=await readTestDetail(c,v,key=>getS3Object(creds,{bucket:request.bucket,region:request.region,key}));
        if (!live()) return;
        (request.testDetails ??= new Map()).set(c.campaignId,{verdict:v,detail});
        modal.detailState=null;
      } catch (_) { modal.detailState='error'; }
      if (live()) api.render();
    };
    return h('div',{class:'ft-row'},
      transferView({track,c,v,zh,compact:true,warning:request.warning,request,detail:testDetail(c,v)}),
      btn(v?(zh?'查看结果':'View result'):(zh?'查看进度':'View progress'),open));
  };

  // ---- 弹窗：上传修复包 ----
  const uploadModal = () => {
    const d = state.fleetUploadDraft;
    if (!d) return null;
    const zh = getLang().startsWith('zh');
    const text = (cn,en) => zh ? cn : en;
    const input = h('input', {
      type:'file', hidden:true, accept:'.tar.gz,.tgz,.gz', disabled:d.busy,
      onchange:e=>choosePackage(d,e.target.files?.[0]),
    });
    const cancel = () => {
      if (d.saving) return;
      d.controller?.abort();
      closeModal();
    };
    const status = () => d.saving ? text('正在登记候选包','Registering candidate')
      : d.progress >= 100 ? text('正在等待存储确认','Waiting for storage confirmation')
      : text('正在上传固件','Uploading firmware');
    let progress = null;
    if (d.busy) {
      const phase = h('span',{class:'ota-xfer-file',role:'status'},status());
      const pct = h('span',{class:'ota-xfer-pct'},d.progress+'%');
      const bar = h('i',{style:{width:d.progress+'%'}});
      const track = h('div',{class:'ota-xfer-track',role:'progressbar',
        'aria-label':text('固件上传进度','Firmware upload progress'),
        'aria-valuemin':'0','aria-valuemax':'100','aria-valuenow':String(d.progress)},bar);
      progress = h('div',{class:'ota-xfer is-busy is-compact',style:{marginTop:'14px'}},
        h('div',{class:'ota-xfer-head'},phase,pct),track);
      // Update only the current modal, keeping the log viewer and device sessions intact.
      d.paint = () => {
        phase.textContent = status();
        pct.textContent = bar.style.width = d.progress+'%';
        track.setAttribute('aria-valuenow',String(d.progress));
      };
    }
    const hint = d.checking ? text('正在读取包内版本…','Reading package version…')
      : d.verified ? text('已从包内清单读取版本号','Version from package manifest')
      : d.file ? text('未读取到清单，请核对版本号','Manifest unavailable. Check the version.')
      : text('选择固件包后自动填写版本号','Select firmware to fill in the version.');
    return modalShell(
      state.fleetModal.standalone ? text('独立上传升级包','Upload standalone package') : label('fleetUploadPkg', '上传修复包'),
      [
        h('div', { class:'faint', style:{marginBottom:'14px',lineHeight:1.6} },
          state.fleetModal.standalone
            ? text('无需关联报告。同版本、同构建类型会更新原候选包，上传后须手动下发到白名单测试机。','No report required. Replaces the same version and build type only. Dispatch manually to test devices.')
            : label('fleetUploadHint', '对应报告 ') + (state.fleetModal.reportId || '') + label('fleetUploadHint2', '。只保存为候选包，不会推送给正式设备。')),
        h('div',{style:{display:'flex',gap:'12px',alignItems:'center',marginBottom:'14px'}},
          input,
          btn(d.file ? text('重新选择','Change file') : text('选择固件包','Choose firmware'),
            ()=>input.click(),{disabled:d.busy,style:{flexShrink:'0'}}),
          d.file ? h('div',{style:{minWidth:0,overflowWrap:'anywhere',fontSize:'13px'}},
            d.file.name, h('div',{},metaText((d.file.size/1048576).toFixed(1)+' MiB'),
              !d.checking && !d.error ? buildBadge(h,d.deviceBuildType,getLang().startsWith('zh')) : null))
            : metaText('.tar.gz / .tgz')),
        h('label',{for:'fleet-package-version',style:{fontSize:'13px'}},text('固件版本','Firmware version')),
        field(h('input',{id:'fleet-package-version',value:d.version,placeholder:'1.3.2',
          readonly:d.verified || d.checking, disabled:d.busy || !!d.error,
          oninput:e=>{d.version=e.target.value;}})),
        d.error ? h('div',{role:'alert',style:{color:'#f59e0b'}},d.error) : metaText(hint),
        progress,
      ],
      [
        btn(label('cancel','取消'),cancel,{disabled:d.saving}),
        btn(d.busy ? label('fleetUploading','上传中…') : label('upload','上传'),confirmUpload,
          {class:'gbtn btn-sm primary',disabled:d.busy || d.checking || !!d.error || !d.file || (state.fleetModal.standalone && !d.verified)}),
      ],
      cancel, d.saving,
    );
  };

  // ---- 弹窗：下发到测试机 ----
  const dispatchModal = () => {
    const d = state.fleetDispatchDraft || { deviceId: '', busy: false };
    const m = state.fleetModal;
    const noDevices = !testDevices.length;
    const unknownBuild = !['Debug','Test','Release'].includes(m.deviceBuildType);
    if (m.approval) {
      const a=m.approval;
      return modalShell(zh?'确认切换构建类型':'Confirm build switch',[
        h('div',{class:'fw-between'},h('strong',{},devLabel.get(a.deviceId)||a.deviceId),h('strong',{},a.fromVersion)),
        h('div',{class:'fw-controls',style:{margin:'16px 0'}},buildBadge(h,a.fromBuildType,zh),' → ',buildBadge(h,a.targetBuildType,zh)),
        h('div',{class:'fw-muted'},zh?'版本号不变，设备将重启。请在 60 秒内确认。':'Same version. The device will restart. Confirm within 60 seconds.'),
      ],[
        btn(label('cancel','取消'),closeModal,{disabled:d.busy}),
        btn(zh?'确认切换':'Switch build',confirmDispatch,{class:'gbtn btn-sm primary',disabled:d.busy || !deviceIsTest(fleet,a.deviceId)}),
      ],closeModal,d.busy);
    }
    return modalShell(
      label('fleetDispatchTest', '下发到测试机'),
      [
        h('div', { class: 'faint', style: { marginBottom: '10px', lineHeight: 1.6 } },
          m.standalone ? (getLang().startsWith('zh') ? '独立测试升级 · ' : 'Standalone test · ')+m.version :
          label('fleetDispatchFor', '将修复包 ') + (m.version || '') + label('fleetDispatchFor2', ' 下发到测试机验证（报告 ') + (m.reportId || '') + '）。', buildBadge(h,m.deviceBuildType,zh)),
        h('div',{class:'fw-muted'},zh?'仅采集升级与崩溃日志，收到回执或 30 分钟后停止。':'Upgrade and crash logs only. Stops on receipt or after 30 min.'),
        unknownBuild ? h('div',{role:'alert',style:{color:'#fbbf24'}},zh?'构建类型未知，请重新打包并上传。':'Rebuild the firmware with a build type before dispatch.') : null,
        noDevices
          ? h('div', { style: { color: '#f59e0b', lineHeight: 1.6 } },
            label('fleetNoTestDevice', '请先在「系统设置」里加入测试设备。'))
          : field(h('select', {
            onchange: (e) => { d.deviceId = e.target.value; },
          },
          ...testDevices.map((x) => h('option', { value: x.id, selected: d.deviceId === x.id }, devLabel.get(x.id) || x.id)))),
      ],
      [
        btn(label('cancel', '取消'), closeModal,{disabled:d.busy}),
        btn(d.busy ? label('fleetSending', '下发中…') : label('fleetDispatch', '下发测试升级'), confirmDispatch,
          { class: 'gbtn btn-sm primary', disabled: !!d.busy || noDevices || unknownBuild }),
      ],
      closeModal, d.busy,
    );
  };

  const modalFor = { progress:progressModal, archive:archiveModal, upload: () => uploadModal(), dispatch: () => dispatchModal(), reject: () => rejectModal() };

  // ---- 页头 ----
  const zh = getLang().startsWith('zh');
  const modeNames = {manual:zh?'手动模式':'Manual',auto:zh?'自动模式':'Automatic',paused:zh?'已暂停下发':'Paused'};
  const hero = h('header',{class:'glass logs-hero fw-hero'},
    h('div',{class:'fw-controls'},h('h1',{},zh?'智能运维':'Device operations'),
      h('span',{class:'fw-badge '+(fleet.mode==='paused'?'fw-issue':'fw-testing')},modeNames[fleet.mode||'manual']),
      canAct ? null : metaText(zh?'只读':'Read-only')),
    btn(label('fleetRefresh','刷新'),api.reload));

  // ---- 待审批按故障码归类 ----
  const reviewReports = activeReports.filter((r) => stageMap.get(r.reportId).key === 'review');
  const otherActive = activeReports.filter((r) => stageMap.get(r.reportId).key !== 'review');
  const groupMap = new Map();
  for (const r of reviewReports) {
    const pf = primaryFinding(r, true);
    const code = (pf && pf.code) || '—';
    if (!groupMap.has(code)) groupMap.set(code, { code, sev: sevOf(pf), reports: [] });
    const group = groupMap.get(code);
    if (SEV_RANK[sevOf(pf)] < SEV_RANK[group.sev]) group.sev = sevOf(pf);
    group.reports.push(r);
  }
  const groups = [...groupMap.values()];
  for (const g of groups) {
    g.reports.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    g.devices = new Set(g.reports.flatMap((r) => r.devices || []));
    g.hits = g.reports.reduce((n, r) => n + majorFindings(r).filter((f) => f.code === g.code).reduce((m, f) => m + (f.count || 0), 0), 0);
  }
  groups.sort((a, b) => ((SEV_RANK[a.sev] ?? 9) - (SEV_RANK[b.sev] ?? 9)) || (b.reports.length - a.reports.length));
  const observeN = allReports.filter((r) => stageMap.get(r.reportId).key === 'observe').length;

  const approveGroup = (g) => {
    const [keep, ...rest] = g.reports;
    return decideMany([
      { r: keep, decision: 'approve' },
      ...rest.map((r) => ({ r, decision: 'reject', note: '合并到 ' + keep.reportId })),
    ], label('fleetGroupApproved', '已批准，同类报告已合并'));
  };
  const rejectReports = (list, what) => {
    if (!list.length) return;
    if (!canAct) { api.toast(label('fleetNeedPerson', '不在人员白名单，不能驳回'), 'err'); return; }
    state.fleetModal = { type: 'reject', what, ids: list.map((r) => r.reportId) };
    state.fleetRejectBusy = false;
    api.render();
  };
  const confirmReject = async () => {
    const m = state.fleetModal;
    if (!m || state.fleetRejectBusy) return;
    const ids = new Set(m.ids || []);
    const list = allReports.filter((r) => ids.has(r.reportId) && r.status !== 'APPROVED' && r.status !== 'REJECTED');
    state.fleetRejectBusy = true;
    api.render();
    state.fleetModal = null;
    await decideMany(list.map((r) => ({ r, decision: 'reject', note: 'bulk-reject' })), label('fleetRejected', '已驳回'));
    state.fleetRejectBusy = false;
  };
  const rejectModal = () => {
    const m = state.fleetModal;
    const ids = new Set(m.ids || []);
    const list = allReports.filter((r) => ids.has(r.reportId));
    const byCode = new Map();
    for (const r of list) {
      const pf = primaryFinding(r, true) || primaryFinding(r, false);
      const code = (pf && pf.code) || '—';
      byCode.set(code, (byCode.get(code) || 0) + 1);
    }
    const busy = !!state.fleetRejectBusy;
    return modalShell(
      label('fleetRejectTitle', '确认驳回'),
      [
        h('div', { class: 'faint', style: { marginBottom: '10px', lineHeight: 1.6 } },
          label('fleetRejectLead', '将驳回 ') + (m.what || '') + '，' + label('fleetRejectCount', '共 ') + list.length
          + ' ' + label('fleetReportsUnit', '份报告') + '。'),
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px', marginBottom: '10px' } },
          ...[...byCode.entries()].map(([code, n]) => chip(code + ' × ' + n, '#f97316'))),
        h('div', { class: 'faint', style: { lineHeight: 1.6 } },
          label('fleetRejectNote', '驳回后不再出现在待处理，不会生成修复任务；仍可在「历史记录 → 全部报告」中查看。')),
      ],
      [
        btn(label('cancel', '取消'), closeModal),
        btn(busy ? label('fleetRejecting', '驳回中…') : label('fleetRejectOk', '确认驳回') + ' (' + list.length + ')', confirmReject,
          { class: 'gbtn btn-sm danger', disabled: busy }),
      ],
      closeModal,
    );
  };

  const modeSeg = h('div', { class: 'seg' },
    ...[
      ['manual', label('fleetManual', '手动')],
      ['auto', label('fleetAuto', '自动')],
      ['paused', label('fleetPaused', '暂停')],
    ].map(([k, text]) => h('button', {
      type: 'button',
      class: (fleet.mode || 'manual') === k ? 'on' : '',
      disabled: !canAct, onclick: () => setMode(k),
    }, text)));

  const allowChip = (kind, x, labelMap) => {
    const c = x.enabled === false ? 'var(--text-md)' : 'var(--fw-green)';
    const text = (labelMap.get(x.id) || x.id || '') + (x.role ? ' · ' + x.role : '');
    return h('span', {
      style: {
        display: 'inline-flex', alignItems: 'center', gap: '6px',
        fontSize: '11.5px', fontWeight: 700, padding: '3px 10px', borderRadius: '999px',
        color: c, border: '1px solid ' + c, background: 'color-mix(in srgb, ' + c + ' 14%, transparent)',
      },
    },
    text,
    canAct ? h('button', {
      type: 'button',
      title: label('remove', '移除'),
      style: {
        border: 0, background: 'transparent', color: 'inherit', cursor: 'pointer',
        padding: 0, lineHeight: 1, fontSize: '12px', opacity: 0.75,
      },
      onclick: () => removeAllow(kind, x.id),
    }, '×') : null);
  };

  const allowPanel = (kind, title, icon, hint, options, placeholder) => {
    const items = (fleet.allowlists && fleet.allowlists[kind]) || [];
    const existing = new Set(items.map((x) => x.id));
    const avail = (options || []).filter((o) => !existing.has(o.value));
    const labelMap = new Map((options || []).map((o) => [o.value, o.label]));
    return h('div', { class: 'glass ota-panel fw-allow' },
      h('h3', {}, h('span', { class: 'logs-source-ico' }, h('i', { class: 'fa-solid ' + icon })), title),
      h('div', { class: 'faint', style: { marginBottom: '8px' } }, hint),
      h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px', marginBottom: '10px' } },
        items.length ? items.map((x) => allowChip(kind, x, labelMap)) : metaText('—')),
      canAct && h('div', { class:'fw-controls' },
        selectBox(state.fleetDraft[kind], avail, (v) => { state.fleetDraft[kind] = v; }, placeholder, { field: true }),
        btn(label('fleetAdd', '加入'), () => addAllow(kind))),
    );
  };

  const settings = () => h('div',{class:'fw-stack'},
    h('section',{class:'glass fw-panel'},
      h('div',{class:'fw-between'},h('h3',{},label('fleetModeTitle','运行模式与操作')),modeSeg),
      h('div',{class:'fw-muted'},zh?'任务中心直接读取设备自诊断。AI 仅在报告详情中手动请求，离线队列需要分析服务接单。':'Tasks use device results. AI requires an explicit request and an available worker.')),
    policyPanel(fleet.taskPolicy,zh,canAct?saveRules:null,codeOptions),
    h('div',{class:'fw-settings'},
      allowPanel('person', label('fleetPerson', '人员白名单'), 'fa-user',
        label('fleetPersonHint', '可批准、驳回、下发的账号；为空则所有管理员可操作'),
        userOptions, label('fleetPickUser', '选择用户…')),
      allowPanel('device', label('fleetDeviceWl', '测试设备白名单'), 'fa-robot',
        label('fleetDeviceHint', '仅这些设备可接收测试升级'),
        deviceOptions, label('fleetPickDevice', '选择设备…')),
      allowPanel('code', label('fleetCode', '自动处理故障码'), 'fa-tags',
        label('fleetCodeHint', '故障码白名单，按原有规则生效'),
        codeOptions, label('fleetPickCode', '选择故障码…'))));

  const request = state.fleetRequest;
  async function saveTicket(row,input) {
    const guard=()=>canAct && currentRequest(state,request) && state.fleet===fleet &&
      personCanAct(fleet,actor) && !request.stale && !request.opsError && request.ops?.data===ops;
    if (!guard() || request.opsBusy || request.scanning || request.saving || request.checking)
      throw Error(zh?'正在同步或工单已变化，请稍后刷新重试':'Busy or stale. Refresh and retry.');
    const next=change(ops,row,input,actor);
    request.opsBusy=true;
    try {
      const creds=await resolvedCreds();
      if (!guard()) return;
      const snapshot=await saveOps(request.ops,next,o=>putS3Object(creds,{bucket:request.bucket,region:request.region,...o}));
      if (!guard()) return;
      request.ops=snapshot;
      request.cases=next.cases.filter(c=>c.status==='published');
      if (state.fleetTicketAction) state.fleetReportView=null;
      state.fleetTicketAction=null;
      api.toast(zh?'处理记录已保存':'Action saved');
    } catch {
      request.opsError=true;
      throw Error(zh?'保存冲突或网络异常，未确认写入。请刷新后核对。':'Write not confirmed. Refresh and check.');
    } finally {request.opsBusy=false;}
    api.render();
  }
  const panels=viewing && request.ops ? rows.filter(row=>row.r===viewing).map(row=>
    ticketPanel({row,zh,initialAction:state.fleetTicketAction,canAct:canAct&&!request.opsError,save:saveTicket,policy:fleet.taskPolicy,busy:request.opsBusy})):[];
  const ai=viewing && jobs.filter(j=>j.source==='manual-ai' && j.parentReportId===viewing.reportId).at(-1);
  const modal = state.fleetModal && modalFor[state.fleetModal.type] ? modalFor[state.fleetModal.type]() : null;

  return h('div', { class: 'logs-page fleet-page' },
    viewing ? reportModal(viewing, { state, panels,
      close: () => { state.fleetReportView = null; api.render(); },
      cloud:canAct && viewing.source==='device' && viewing.objectKey && fleet.mode!=='paused'
        ? cloudAnalysis(request,viewing,()=>currentRequest(state,request) && state.fleet===fleet &&
          state.fleetReportView===viewing.reportId && !request.stale && fleet.mode!=='paused' &&
          personCanAct(fleet,actor),zh) : null,
      ai, requestAI:canAct && viewing.source==='device' && viewing.objectKey && fleet.mode!=='paused' &&
        (!ai || ai.state==='AI_FAILED') ? ()=>requestAnalysis(viewing) : null,
      approve: canAct && stageMap.get(viewing.reportId)?.key==='review' ? (d) => approve(viewing, d) : null,
    }) : null,
    modal,
    hero,
    request.opsError ? h('div',{class:'fw-alert',role:'alert'},zh?'工单记录读取失败或状态冲突，已暂停新建工单。请刷新重试。':'Ticket ledger unavailable. Intake paused. Refresh to retry.') : null,
    request.stale || request.warning ? h('div',{class:'fw-alert',role:'alert'},
      request.stale ? '保存失败或状态冲突，请刷新后核对，以云端为准。' : request.warning) : null,
    workspace({state,fleet,api,transfer,canAct,ticketActions:request.ops&&!request.opsError,groups,otherActive,stageMap,primaryFinding,devName,fmtTime,
      openReport,openUpload,openDispatch,manageReady,approveGroup,rejectReports,approve,settings,
      deviceOptions,codeOptions,waiting,observeN,
      scan:()=>{request.scanDone=scanTasks(state,api.render);},scanNote:request.scanning ? (zh?'正在检查新增诊断…':'Checking new diagnoses…') : request.scanNote,
      operations:overview=>request.ops ? opsPage({state,zh,rows,devName,openReport,render:api.render,overview})
        : metaText(request.opsError?(zh?'工单暂不可用':'Unavailable'):(zh?'正在读取工单…':'Loading tickets…')),
      guides:()=>knowledgeBase({state,catalog:state.fleetFaultCatalog,zh,cases:request.cases,render:api.render}),
      diagnostics:()=>diagnostics(state,deviceOptions,canAct,id=>deviceIsTest(fleet,id))}),
  );
}
