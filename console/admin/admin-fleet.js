// 管理后台「自升级」页：待处理卡片 + 高级设置。
// 由 admin.js 调用。状态文件：public/diagnostics/fleet-state/index.json
// 候选包：public/diagnostics/fleet-candidates/{version}/ ，不登记 DeviceUpgrade 最新包。
// 每件问题一张卡：一句话说明当前状态，只有一个主按钮。版本号和设备自动带到下一步。
// 用户指令：开干

import {
  COGNITO, S3_BUCKET,
} from '../config.js';
import { resolvedCreds } from '../lib/auth.js';
import { putS3Object, presignS3Get, getS3Object, listS3Objects } from '../lib/sigv4.js?v=20261221h';
import { filenameVersion, packageManifest } from './fleet-package.js?v=20261221h';
import { dispatchTest, checkReceipt, pending, recordVerdict } from './fleet-ota.js?v=20261221f';
import { sendCommand as iotSend } from '../lib/iot-rpc.js';
import { h } from '../lib/ui.js';
import { t, getLang } from './i18n.js';
import { diagnostics } from './admin-diagnostics.js?v=20261221f';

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
    request.actor === actorOf(state) && request.bucket === S3_BUCKET && request.region === COGNITO.region;
}

export async function loadFleetState(state, onCatalogReady) {
  const request = { actor: actorOf(state), bucket: S3_BUCKET, region: COGNITO.region };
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
    const data = JSON.parse(new TextDecoder().decode(buf));
    if (data?.schema !== 'fleet-state/v1' || !Array.isArray(data.allowlists?.person) ||
        !Array.isArray(data.reports) || !Array.isArray(data.jobs)) throw new Error('invalid-index');
    return Object.assign(emptyFleet(),data);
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
  watchTests(state,onCatalogReady);
  return state.fleet;
}

async function saveFleetState(state, snapshot = state.fleet) {
  const request = state.fleetRequest;
  const fleet = state.fleet;
  if (!fleet || !currentRequest(state,request)) throw new Error('Fleet state unavailable');
  const creds = await resolvedCreds();
  if (fleet !== state.fleet || !currentRequest(state,request)) throw new Error('Fleet state changed');
  if (request.saving || request.stale || (!request.create && !request.etag))
    throw Error('状态已变化或缺少版本信息，请刷新后重试');
  request.saving = true;
  try {
    const result = await putS3Object(creds, {
      bucket: request.bucket, region: request.region, key: INDEX_KEY,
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

// Only poll while this page is active and there are bound, pending test campaigns.
// On re-entry read the receipt before checking the deadline, even after a long absence.
function watchTests(state,render) {
  const request = state.fleetRequest, fleet = state.fleet;
  const live = () => currentRequest(state,request) && state.fleet === fleet &&
    state.tab === 'fleet' && !request.stale && personCanAct(fleet,request.actor);
  if (!live() || request.checking || !fleet.campaigns.some(pending)) return;
  // A persistent storage or format error must not keep a tab polling forever.
  const withinWindow = () => fleet.campaigns.some(c=>pending(c) &&
    Date.parse(c.verifyUntil)+90000 > Date.now());
  clearTimeout(request.otaTimer);
  const schedule = () => {
    if (live() && fleet.campaigns.some(pending) && (!request.warning || withinWindow()))
      request.otaTimer = setTimeout(()=>watchTests(state,render),30000);
  };
  if (document.hidden || request.saving || state.fleetModal) return schedule();
  request.checking = true;
  (async()=>{
    let changed = false, warning = '';
    const results = [];
    try {
      const creds = await resolvedCreds();
      const bucket = request.bucket, region = request.region;
      for (const c of fleet.campaigns.filter(pending)) {
        if (!live()) return;
        try {
          const v = await checkReceipt(c,
            opts=>listS3Objects(creds,{bucket,region,...opts}),
            key=>getS3Object(creds,{bucket,region,key}));
          if (!live() || state.fleetModal || request.saving) break;
          if (v) results.push(v);
        } catch (_) { warning = '回执读取或校验失败，请检查存储权限、网络和设备时间。'; }
      }
      if (results.length && live() && !request.saving && !state.fleetModal) {
        // Keep provisional verdicts out of the live UI if an approval raced the read.
        const next = {...fleet, campaigns:fleet.campaigns.map(c=>({...c})),
          verdicts:[...fleet.verdicts], audit:[...fleet.audit]};
        for (const v of results) {
          const c = next.campaigns.find(x=>x.campaignId === v.campaignId);
          if (c && recordVerdict(next,c,v)) {
            audit(next,request.actor,'ota-verification',c.campaignId,v.outcome);
            changed = true;
          }
        }
        if (changed) {
          await saveFleetState(state,next);
          Object.assign(fleet,{campaigns:next.campaigns,verdicts:next.verdicts,audit:next.audit});
        }
      }
    } catch (_) { warning = '无法同步验证结果，请刷新重试。'; }
    finally {
      request.checking = false;
      if (currentRequest(state,request) && (changed || (request.warning || '') !== warning)) {
        request.warning = warning;
        render?.();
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

// 筛选搜索框：onchange 触发重绘（回车或失焦），避免逐字重绘丢失焦点。
function searchBox(value, onchange, placeholder) {
  return h('div', { class: 'logs-search' },
    h('i', { class: 'fa-solid fa-magnifying-glass' }),
    h('input', {
      type: 'search',
      value: value || '',
      placeholder: placeholder || '',
      onchange: (e) => onchange(e.target.value),
    }));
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
    if (!map.has(k) || (title && map.get(k) === k)) {
      map.set(k, title ? `${k} · ${title}` : k);
    }
  };
  for (const f of state.fleetFaultCatalog || []) {
    if (!f || !f.code) continue;
    const zh = (f.title_i18n && f.title_i18n.zh) || f.title || '';
    add(f.code, zh);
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
    .map(([value, text]) => ({ value, label: text }));
}

const SEV_COLOR = { critical: '#ef4444', error: '#f97316', warn: '#f59e0b', warning: '#f59e0b', info: '#38bdf8' };
const SEV_RANK = { critical: 0, fatal: 0, error: 1, warn: 2, warning: 2, info: 3 };
// 只有严重级别的问题需要人处理；仅警告的报告归为观察。
const MAJOR_SEV = new Set(['critical', 'fatal', 'error']);
const sevOf = (f) => String((f && f.severity) || '').toLowerCase();
function majorFindings(r) {
  return ((r && r.findings) || []).filter((f) => MAJOR_SEV.has(sevOf(f)));
}
function primaryFinding(r, onlyMajor) {
  const list = (onlyMajor ? majorFindings(r) : ((r && r.findings) || [])).slice();
  list.sort((a, b) => ((SEV_RANK[sevOf(a)] ?? 9) - (SEV_RANK[sevOf(b)] ?? 9)) || ((b.count || 0) - (a.count || 0)));
  return list[0] || null;
}
const STATUS_COLOR = { APPROVED: '#22c55e', REJECTED: '#ef4444' };
const CAMPAIGN_COLOR = { OTA_TEST: '#f59e0b', OBSERVE_POST: '#a78bfa', SUMMARY:'#22c55e', ROLLBACK_OR_HOLD:'#ef4444' };
const JOB_COLOR = { WAITING_BRAIN: '#f59e0b', APPROVED: '#22c55e', OBSERVE: '#a78bfa' };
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

function stack(kids) {
  return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } }, ...kids);
}

function groupTitle(text, n) {
  return h('div', { style: { fontWeight: 800, fontSize: '13px', margin: '14px 2px 6px' } },
    text + (n == null ? '' : ' · ' + n));
}

function emptyCard(icon, title, hint) {
  return h('div', { class: 'glass logs-empty' },
    h('i', { class: 'fa-solid ' + icon }), h('h2', {}, title), hint ? h('p', {}, hint) : null);
}

// 与 logs-card 同款的列表卡。onOpen 存在时，标题可点击打开详情。
function itemCard({ icon, code, metas, side, on, onOpen, hint }) {
  const codeProps = { class: 'logs-card-code', style: { cursor: onOpen ? 'pointer' : 'default' } };
  if (onOpen) codeProps.onclick = onOpen;
  return h('div', {
    class: 'glass logs-card static' + (on ? ' on' : ''),
    style: { gridTemplateColumns: 'auto minmax(0,1fr) auto' },
  },
    h('div', { class: 'logs-card-mark' }, h('i', { class: 'fa-solid ' + icon })),
    h('div', { class: 'logs-card-body' },
      h('div', codeProps, code || '—'),
      h('div', { class: 'logs-card-meta' }, ...(metas || []).filter(Boolean)),
      hint ? h('div', { style: { marginTop: '8px', fontSize: '13px', lineHeight: 1.5 } }, hint) : null,
    ),
    h('div', { class: 'logs-card-side' }, ...(side || []).filter(Boolean)),
  );
}

function reportModal(r, { close, approve }) {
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
    f.excerpt ? h('pre', {
      style: Object.assign({
        margin: '6px 0 0', padding: '8px', borderRadius: '8px', whiteSpace: 'pre-wrap', wordBreak: 'break-all',
        background: 'rgba(0,0,0,.25)',
      }, MONO),
    }, f.excerpt) : null,
  );

  return h('div', { class: 'modal-mask', onclick: (ev) => { if (ev.target === ev.currentTarget) close(); } },
    h('div', { class: 'glass modal wide', style: { maxHeight: '86vh', overflow: 'auto', textAlign: 'left' } },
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

      decided ? null : h('div', { style: { display: 'flex', gap: '8px', justifyContent: 'flex-end', marginTop: '16px' } },
        h('button', { class: 'gbtn btn-sm danger', type: 'button', onclick: () => approve('reject') },
          label('fleetReject', '驳回')),
        h('button', { class: 'gbtn btn-sm primary', type: 'button', onclick: () => approve('approve') },
          label('fleetApprove', '批准')),
      ),
    ),
  );
}

function modalShell(title, body, footer, close, locked = false) {
  return h('div', { class: 'modal-mask', onclick: (ev) => { if (!locked && ev.target === ev.currentTarget) close(); } },
    h('div', { class: 'glass modal', style: { maxWidth: '520px', textAlign: 'left' } },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
        h('h3', { style: { margin: 0 } }, title),
        h('button', {
          class: 'gbtn icon btn-sm', style: { marginLeft: 'auto' }, title: label('close', '关闭'), onclick: close, disabled:locked,
        }, '✕'),
      ),
      h('div', { style: { marginTop: '12px' } }, ...body),
      h('div', { style: { display: 'flex', gap: '8px', justifyContent: 'flex-end', marginTop: '16px' } }, ...footer),
    ),
  );
}

// 一份报告所处的阶段：决定卡片上的一句话和唯一的主按钮。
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

  if (r.status === 'REJECTED') return { key: 'rejected', label: '已驳回', tone: '#ef4444', icon: 'fa-circle-xmark', hint: '这份报告已驳回，无需处理。' };
  if (r.status !== 'APPROVED' && !majorFindings(r).length) return { key: 'observe', label: '仅观察', tone: '#94a3b8', icon: 'fa-eye', hint: '只有警告或没有故障，不需要处理。' };
  if (r.status !== 'APPROVED') return { key: 'review', label: '待你审批', tone: '#38bdf8', icon: 'fa-file-lines', hint: '确认问题真实存在就批准；误报或暂不处理就驳回。' };
  if (running?.verificationVersion === 1) return {key:'testing',label:'等待验证',tone:'#f59e0b',
    icon:'fa-rocket',hint:'等待测试机回执，收到后自动判定。若离开页面，重新打开即可补查。'};
  if (running) return { key: 'testing', label: '测试中', tone: '#f59e0b', icon: 'fa-rocket', hint: `测试机 ${running.deviceId || ''} 正在升级到 ${running.packageVersion || ''}，等待观察期结束，无需操作。` };
  if (newCand) return { key: 'ready', label: '可以测试', tone: '#22c55e', icon: 'fa-box-archive', hint: `修复包 ${cand.packageVersion} 已就绪，下发到测试机验证；验证通过后再考虑正式推送。` };
  if (verdict?.source === 'ota-verification/v1' && verdict.outcome !== 'confirmed')
    return {key:'need_pkg',label:'升级待核查',tone:'#ef4444',icon:'fa-triangle-exclamation',hint:verdict.summary};
  if (lastC && verdict) return { key: 'done', label: '已判定', tone: '#22c55e', icon: 'fa-circle-check', hint: `测试结论：${verdict.decision || '—'}${verdict.summary ? '，' + verdict.summary : ''}` };
  if (lastC) return { key: 'waiting', label: '等待判定', tone: '#a78bfa', icon: 'fa-hourglass-half', hint: '测试升级已下发，等待判定结果，无需操作。' };
  return { key: 'need_pkg', label: '等修复包', tone: '#f59e0b', icon: 'fa-upload', hint: '已批准，上传修复固件即可；只保存为候选包，不影响正式升级。' };
}

const TODO_KEYS = ['review', 'ready', 'need_pkg'];
const ACTIVE_KEYS = ['review', 'ready', 'need_pkg', 'testing', 'waiting'];
const ORDER = { review: 0, ready: 1, need_pkg: 2, testing: 3, waiting: 4 };

export function viewFleet(state, api) {
  const fleet = state.fleet;
  if (!fleet || !currentRequest(state,state.fleetRequest)) {
    const zh = getLang().startsWith('zh');
    const reason = state.fleetError || (state.fleetRequest && !currentRequest(state,state.fleetRequest) ? 'login' : '');
    const messages = {
      login: zh ? '登录凭证不可用，请重新登录后重试。' : 'Session unavailable. Sign in again.',
      storage: zh ? '存储服务拒绝读取自升级状态（403），无法核对人员白名单。' : 'Storage denied the index request (403).',
      timeout: zh ? '读取自升级状态超时，请重试。' : 'Loading the fleet index timed out.',
      invalid: zh ? '自升级数据格式异常，暂时无法核对权限。' : 'Invalid fleet index. Access cannot be checked.',
      network: zh ? '自升级状态读取失败，请检查网络后重试。' : 'Could not load the fleet index. Check your connection.',
    };
    return h('div',{class:'logs-page fleet-page'},
      h('div',{class:'glass logs-hero',role:reason?'alert':'status'},
        h('div',{},h('h1',{},label('fleetHeroTitle','设备自升级')),
          h('div',{class:'logs-hero-sub'},reason ? messages[reason] :
            (zh?'正在读取自升级状态并核对诊断权限…':'Loading fleet data and checking access…'))),
        reason ? btn(zh?'重新加载':'Retry',api.reload) : null));
  }
  const actor = actorOf(state);
  const canAct = personCanAct(fleet, actor);
  const filter = state.fleetFilter || { device: '', code: '', q: '' };
  const jobs = fleet.jobs || [];
  const waiting = jobs.filter((j) => j.state === 'WAITING_BRAIN').length;
  const allReports = fleet.reports || [];
  const campaigns = fleet.campaigns || [];
  const candidates = fleet.candidates || [];
  const overlay = fleet.catalogOverlay || [];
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

  const reports = allReports.filter((r) => {
    const blob = JSON.stringify(r);
    if (filter.device && blob.indexOf(filter.device) < 0) return false;
    if (filter.code && blob.indexOf(filter.code) < 0) return false;
    if (filter.q && blob.toLowerCase().indexOf(String(filter.q).toLowerCase()) < 0) return false;
    return true;
  });

  const stageMap = new Map(allReports.map((r) => [r.reportId, stageOf(fleet, r)]));
  const activeReports = allReports
    .filter((r) => ACTIVE_KEYS.includes(stageMap.get(r.reportId).key))
    .sort((a, b) => (ORDER[stageMap.get(a.reportId).key] - ORDER[stageMap.get(b.reportId).key]));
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
    for (const { r, decision, note } of items) {
      r.status = decision === 'approve' ? 'APPROVED' : 'REJECTED';
      r.approvedBy = actor;
      r.approvedAt = now;
      if (note) r.approveNote = note;
      for (const job of fleet.jobs || []) {
        if (job.jobId === r.jobId) job.state = r.status === 'APPROVED' ? 'APPROVED' : 'OBSERVE';
      }
      audit(fleet, actor, r.status.toLowerCase(), r.reportId, note || '');
    }
    state.fleetReportView = null;
    try {
      await saveFleetState(state);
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

  // 登记候选包：reportId 必须是已批准的报告。返回 true 表示成功。
  const uploadCandidate = async (reportId, draft) => {
    const { file, controller } = draft;
    const version = draft.version.trim();
    const request = state.fleetRequest;
    const live = () => !controller.signal.aborted && state.fleetUploadDraft === draft &&
      currentRequest(state,request) && state.fleet === fleet && !request.stale;
    if (!canAct) { api.toast(label('fleetNeedPerson', '不在人员白名单，不能登记候选包'), 'err'); return false; }
    const report = allReports.find((r) => r.reportId === reportId);
    if (!report || report.status !== 'APPROVED') {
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
    const next = {...fleet, audit:[...fleet.audit],
      candidates:fleet.candidates.filter(c => c.packageVersion !== version || c.reportId !== reportId)};
    next.candidates.push({
      reportId,
      packageVersion: version,
      objectKey: key,
      channel: 'candidate',
      latestPackage: false,
      builtAt: new Date().toISOString(),
    });
    next.buildRequested = { reportId, version, at: new Date().toISOString(), by: actor };
    audit(next, actor, 'candidate', version, key);
    await saveFleetState(state,next);
    Object.assign(fleet,{candidates:next.candidates, audit:next.audit, buildRequested:next.buildRequested});
    api.toast(label('fleetCandidateSaved', '修复包已登记，只作为候选包保存'));
    return true;
  };

  // true 表示已登记并尝试下发，安装结果以回执为准。
  const dispatchCandidate = async ({ version, deviceId, reportId }) => {
    const request = state.fleetRequest;
    const live = () => currentRequest(state,request) && state.fleet === fleet &&
      state.tab === 'fleet' && !request.stale && fleet.mode !== 'paused' &&
      personCanAct(fleet,actor) && deviceIsTest(fleet,deviceId);
    if (!canAct) { api.toast(label('fleetNeedPerson', '不在人员白名单，不能下发'), 'err'); return false; }
    if (fleet.mode === 'paused') { api.toast(label('fleetPaused', '已暂停，不再创建升级'), 'err'); return false; }
    if (!deviceIsTest(fleet, deviceId)) {
      api.toast(label('fleetNeedDevice', '设备不在测试白名单'), 'err');
      return false;
    }
    if (campaigns.some((c) => c.deviceId === deviceId && (c.state === 'OTA_TEST' || c.state === 'OBSERVE_POST'))) {
      api.toast(label('fleetBusy', '该设备已有升级任务'), 'err');
      return false;
    }
    const cand = candidates.find(c => c.packageVersion === version && c.reportId === reportId);
    if (!allReports.some(r => r.reportId === reportId && r.status === 'APPROVED') ||
        !cand?.objectKey?.startsWith(CAND_PREFIX + version + '/') || cand.latestPackage)
      throw Error('请确认已批准报告和候选包');
    const dev = (state.devices || []).find((d) => d.id === deviceId || d.uuid === deviceId || d.deviceUuid === deviceId);
    const uuid = (dev && (dev.uuid || dev.deviceUuid)) || deviceId;
    const creds = await resolvedCreds();
    const path = String(cand.objectKey).split('/').map(encodeURIComponent).join('/');
    const httpsUrl = `https://${S3_BUCKET}.s3.${COGNITO.region}.amazonaws.com/${path}`;
    const signed = presignS3Get(Object.assign({ region: COGNITO.region }, creds), httpsUrl, 7200);
    if (!new URL(signed).searchParams.has('X-Amz-Signature')) throw Error('无法生成候选包下载链接');
    if (!live() || campaigns.some(c => c.uuid === uuid && pending(c))) throw Error('请刷新并核对测试任务');
    const accepted = await dispatchTest({
      candidate:cand, deviceId, uuid, actor, signed, live, send:iotSend,
      register:async c => {
        if (!live()) throw Error('页面已切换');
        if (request.saving || campaigns !== fleet.campaigns) throw Error('任务正在更新，请刷新重试');
        campaigns.push(c);
        audit(fleet,actor,'dispatch',c.campaignId,version);
        await saveFleetState(state);
      },
      finish:async (c,v) => {
        if (live() && recordVerdict(fleet,c,v)) {
          audit(fleet,actor,'ota-verification',c.campaignId,v.outcome);
          await saveFleetState(state);
        }
      },
    });
    api.toast(accepted ? '设备已受理，等待试运行回执' : '下发响应不确定，等待回执，请勿重复下发');
    return true;
  };

  const requestAnalysis = async () => {
    if (!canAct) return;
    fleet.analysisRequestedAt = new Date().toISOString();
    fleet.analysisRequestedBy = actor;
    for (const job of fleet.jobs || []) {
      if (job.state === 'WAITING_BRAIN') job.analysisRequested = true;
    }
    audit(fleet, actor, 'request-analysis', 'fleet', '');
    await saveFleetState(state);
    api.toast(label('fleetAnalysisAsked', '已请求分析；会话未运行时保持待分析'));
    api.render();
  };

  state.fleetDraft = state.fleetDraft || { person: '', device: '', code: '' };

  const openReport = (r) => { state.fleetReportView = r.reportId; api.render(); };
  const viewing = state.fleetReportView ? allReports.find((r) => r.reportId === state.fleetReportView) : null;
  const closeModal = () => { state.fleetModal = null; state.fleetUploadDraft = null; state.fleetDispatchDraft = null; api.render(); };

  const openUpload = (r) => {
    state.fleetModal = { type: 'upload', reportId: r.reportId };
    state.fleetUploadDraft = { version: '', file: null, busy: false };
    api.render();
  };
  const openDispatch = (r, cand) => {
    state.fleetModal = { type: 'dispatch', reportId: r.reportId, version: cand.packageVersion };
    state.fleetDispatchDraft = { deviceId: testDevices[0] ? testDevices[0].id : '', busy: false };
    api.render();
  };

  const choosePackage = async (d, file) => {
    if (!file || d.busy || state.fleetUploadDraft !== d) return;
    const zh = getLang().startsWith('zh');
    const reportError = zh ? '请选择固件包，当前文件是测试报告。' : 'Select firmware instead of the test report.';
    Object.assign(d,{file, version:filenameVersion(file.name), checking:true, verified:false, error:'', progress:0});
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
        } else d.verified = true;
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
    if (!d || !m || d.busy || d.checking || d.error) return;
    Object.assign(d,{busy:true,progress:0,saving:false,controller:new AbortController()});
    api.render();
    try {
      const ok = await uploadCandidate(m.reportId,d);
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
    if (!d || !m || d.busy) return;
    d.busy = true;
    api.render();
    try {
      const ok = await dispatchCandidate({ version: m.version, deviceId: d.deviceId, reportId: m.reportId });
      if (ok) { state.fleetModal = null; state.fleetDispatchDraft = null; }
    } catch (e) {
      api.toast((e && e.message) || String(e), 'err');
    }
    if (state.fleetDispatchDraft) state.fleetDispatchDraft.busy = false;
    if (state.fleet === fleet) watchTests(state,api.render);
    api.render();
  };

  // ---- 待处理卡片 ----
  const todoCard = (r) => {
    const st = stageOf(fleet, r);
    const findings = r.findings || [];
    const devices = r.devices || [];
    const pf = primaryFinding(r, false);
    const who = devices[0] ? devName(devices[0]) : '';
    const title = pf && pf.code
      ? pf.code + (who ? ' · ' + who : '')
      : label('fleetNoFault', '无故障') + (who ? ' · ' + who : '');
    const side = [];
    if (st.key === 'review') {
      side.push(btn(label('fleetApprove', '批准'), () => approve(r, 'approve'), { class: 'gbtn btn-sm primary' }));
      side.push(btn(label('fleetReject', '驳回'), () => approve(r, 'reject'), { class: 'gbtn btn-sm danger' }));
    } else if (st.key === 'need_pkg') {
      side.push(btn(label('fleetUploadPkg', '上传修复包'), () => openUpload(r), { class: 'gbtn btn-sm primary' }));
    } else if (st.key === 'ready') {
      const cand = candidates.filter((c) => c.reportId === r.reportId).pop();
      side.push(btn(label('fleetDispatchTest', '下发到测试机'), () => openDispatch(r, cand), { class: 'gbtn btn-sm primary' }));
      if (canAct) side.push(btn(getLang().startsWith('zh') ? '更换候选包' : 'Replace candidate', () => openUpload(r)));
    }
    side.push(btn(label('fleetView', '查看详情'), () => openReport(r)));
    return itemCard({
      icon: st.icon,
      code: title,
      on: TODO_KEYS.includes(st.key),
      onOpen: () => openReport(r),
      metas: [
        chip(st.label, st.tone),
        metaText(devices.length + ' ' + label('fleetDevicesUnit', '台设备') + ' · ' + findings.length + ' ' + label('fleetFindingsUnit', '个问题')),
        metaText(r.reportId || ''),
        metaText(fmtTime(r.updatedAt)),
      ],
      hint: label('fleetNextStep', '下一步') + '：' + st.hint,
      side,
    });
  };

  const reportRow = (r) => {
    const st = stageMap.get(r.reportId) || stageOf(fleet, r);
    return itemCard({
      icon: st.icon,
      code: r.reportId || '—',
      onOpen: () => openReport(r),
      metas: [
        chip(st.label, st.tone),
        chip(r.status || '—', STATUS_COLOR[r.status] || '#38bdf8'),
        metaText((r.devices || []).length + ' ' + label('fleetDevicesUnit', '台设备') + ' · ' + (r.findings || []).length + ' ' + label('fleetFindingsUnit', '个问题')),
        metaText(fmtTime(r.updatedAt)),
      ],
      side: [btn(label('fleetView', '查看详情'), () => openReport(r))],
    });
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
      label('fleetUploadPkg', '上传修复包'),
      [
        h('div', { class:'faint', style:{marginBottom:'14px',lineHeight:1.6} },
          label('fleetUploadHint', '对应报告 ') + (state.fleetModal.reportId || '') + label('fleetUploadHint2', '。只保存为候选包，不会推送给正式设备。')),
        h('div',{style:{display:'flex',gap:'12px',alignItems:'center',marginBottom:'14px'}},
          input,
          btn(d.file ? text('重新选择','Change file') : text('选择固件包','Choose firmware'),
            ()=>input.click(),{disabled:d.busy,style:{flexShrink:'0'}}),
          d.file ? h('div',{style:{minWidth:0,overflowWrap:'anywhere',fontSize:'13px'}},
            d.file.name, h('div',{},metaText((d.file.size/1048576).toFixed(1)+' MiB')))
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
          {class:'gbtn btn-sm primary',disabled:d.busy || d.checking || !!d.error || !d.file}),
      ],
      cancel, d.saving,
    );
  };

  // ---- 弹窗：下发到测试机 ----
  const dispatchModal = () => {
    const d = state.fleetDispatchDraft || { deviceId: '', busy: false };
    const m = state.fleetModal;
    const noDevices = !testDevices.length;
    return modalShell(
      label('fleetDispatchTest', '下发到测试机'),
      [
        h('div', { class: 'faint', style: { marginBottom: '10px', lineHeight: 1.6 } },
          label('fleetDispatchFor', '将修复包 ') + (m.version || '') + label('fleetDispatchFor2', ' 下发到测试机验证（报告 ') + (m.reportId || '') + '）。'),
        h('div',{class:'faint'},'同时开启 30 分钟 OTA 验证，仅采集升级与崩溃相关日志，回执上传后自动停止。'),
        noDevices
          ? h('div', { style: { color: '#f59e0b', lineHeight: 1.6 } },
            label('fleetNoTestDevice', '测试设备白名单为空，请先到页面底部「高级设置」里加入测试设备。'))
          : field(h('select', {
            onchange: (e) => { d.deviceId = e.target.value; },
          },
          ...testDevices.map((x) => h('option', { value: x.id, selected: d.deviceId === x.id }, devLabel.get(x.id) || x.id)))),
      ],
      [
        btn(label('cancel', '取消'), closeModal),
        btn(d.busy ? label('fleetSending', '下发中…') : label('fleetDispatch', '下发测试升级'), confirmDispatch,
          { class: 'gbtn btn-sm primary', disabled: !!d.busy || noDevices }),
      ],
      closeModal,
    );
  };

  const modalFor = { upload: () => uploadModal(), dispatch: () => dispatchModal(), reject: () => rejectModal() };

  // ---- 页头 ----
  const brainText = fleet.brainPresent
    ? label('fleetBrainOn', '分析会话在线')
    : label('fleetBrainOff', '分析会话未运行，新问题会等待分析');
  const hero = h('div', { class: 'glass logs-hero' },
    h('div', {},
      h('div', { class: 'logs-kicker' }, label('tabFleet', '自升级')),
      h('h1', {}, label('fleetHeroTitle', '设备自升级')),
      h('div', { class: 'logs-hero-sub' }, label('fleetHeroSub', '设备出现问题时，这里告诉你下一步该点哪个按钮。每件事只有一个主按钮。')),
      h('div', { class: 'logs-hero-meta' },
        fleet.mode === 'paused' ? chip(label('fleetPausedNotice', '已暂停：不会下发新的测试升级'), '#ef4444') : null,
        canAct ? null : chip(label('fleetReadonly', '只读：你不在人员白名单内'), '#ef4444'),
      ),
    ),
    h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px', alignItems: 'flex-end' } },
      btn(label('fleetRefresh', '刷新'), api.reload),
    ),
  );

  // ---- 待审批按故障码归类 ----
  const reviewReports = activeReports.filter((r) => stageMap.get(r.reportId).key === 'review');
  const otherActive = activeReports.filter((r) => stageMap.get(r.reportId).key !== 'review');
  const groupMap = new Map();
  for (const r of reviewReports) {
    const pf = primaryFinding(r, true);
    const code = (pf && pf.code) || '—';
    if (!groupMap.has(code)) groupMap.set(code, { code, sev: sevOf(pf), reports: [] });
    groupMap.get(code).reports.push(r);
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
          label('fleetRejectNote', '驳回后不再出现在待处理，不会生成修复任务；仍可在「高级设置 → 全部报告」中查看。')),
      ],
      [
        btn(label('cancel', '取消'), closeModal),
        btn(busy ? label('fleetRejecting', '驳回中…') : label('fleetRejectOk', '确认驳回') + ' (' + list.length + ')', confirmReject,
          { class: 'gbtn btn-sm danger', disabled: busy }),
      ],
      closeModal,
    );
  };

  state.fleetGroupOpen = state.fleetGroupOpen || {};
  const groupCard = (g) => {
    const open = !!state.fleetGroupOpen[g.code];
    const latest = g.reports[0];
    const devs = [...g.devices];
    const card = itemCard({
      icon: 'fa-triangle-exclamation',
      code: g.code + (devs.length === 1 ? ' · ' + devName(devs[0]) : ''),
      on: true,
      onOpen: () => openReport(latest),
      metas: [
        chip(label('fleetReview', '待你审批'), '#38bdf8'),
        chip(g.sev || 'error', SEV_COLOR[g.sev] || '#f97316'),
        metaText(g.reports.length + ' ' + label('fleetReportsUnit', '份报告') + ' · ' + devs.length + ' ' + label('fleetDevicesUnit', '台设备')
          + ' · ' + label('fleetHits', '共') + ' ' + g.hits + ' ' + label('fleetHitsUnit', '次')),
        metaText(label('fleetLatest', '最近') + ' ' + fmtTime(latest.updatedAt)),
      ],
      hint: label('fleetNextStep', '下一步') + '：' + (g.reports.length > 1
        ? label('fleetGroupHint', '同一类问题。确认真实存在就批准（保留最新一份，其余自动合并）；误报就全部驳回。')
        : label('fleetSingleHint', '确认问题真实存在就批准；误报或暂不处理就驳回。')),
      side: [
        btn(label('fleetApprove', '批准'), () => approveGroup(g), { class: 'gbtn btn-sm primary' }),
        btn(g.reports.length > 1 ? label('fleetRejectGroup', '全部驳回') : label('fleetReject', '驳回'),
          () => (g.reports.length > 1 ? rejectReports(g.reports, g.code) : approve(latest, 'reject')), { class: 'gbtn btn-sm danger' }),
        g.reports.length > 1
          ? btn(open ? label('fleetCollapse', '收起') : label('fleetExpand', '展开 ') + g.reports.length, () => {
            state.fleetGroupOpen[g.code] = !open; api.render();
          })
          : btn(label('fleetView', '查看详情'), () => openReport(latest)),
      ],
    });
    if (!open) return card;
    return h('div', {},
      card,
      h('div', { style: { marginLeft: '28px', marginTop: '6px' } }, stack(g.reports.map(reportRow))));
  };

  const todoN = groups.length + otherActive.filter((r) => TODO_KEYS.includes(stageMap.get(r.reportId).key)).length;

  // ---- 待处理列表 ----
  const todoBar = h('div', { class: 'glass logs-dock' },
    h('b', { style: { fontSize: '15px' } }, todoN > 0
      ? label('fleetTodoCount', '待你处理 ') + todoN + label('fleetTodoUnit', ' 件')
        + (reviewReports.length > groups.length ? '（' + reviewReports.length + ' ' + label('fleetReportsUnit', '份报告') + '）' : '')
      : label('fleetTodoNone', '暂时没有需要你处理的问题')),
    metaText(label('fleetProcessing', '进行中 ') + otherActive.filter((r) => !TODO_KEYS.includes(stageMap.get(r.reportId).key)).length
      + ' · ' + label('fleetWaiting', '待分析') + ' ' + waiting
      + ' · ' + label('fleetObserveN', '仅警告已忽略') + ' ' + observeN, { marginLeft: 'auto' }),
    reviewReports.length && canAct
      ? btn(label('fleetRejectAll', '全部驳回') + ' (' + reviewReports.length + ')',
        () => rejectReports(reviewReports, label('fleetAllReview', '全部待审批报告')), { class: 'gbtn btn-sm danger' })
      : null,
  );
  const todoCards = [...groups.map(groupCard), ...otherActive.map(todoCard)];
  const request = state.fleetRequest;
  const recent = campaigns.filter(c=>c.verificationVersion === 1).slice().reverse();
  const notices = recent.filter((c,i)=>pending(c) || i < 3);
  const verification = h('div',{},
    request.stale || request.warning ? h('div',{role:'alert',style:{color:'#f59e0b'}},
      request.stale ? '保存失败或状态冲突，请刷新后核对，以云端为准。' : request.warning) : null,
    ...notices.map(c=>{
      const v = fleet.verdicts.find(x=>x.campaignId === c.campaignId);
      const alert = v && v.outcome !== 'confirmed';
      return h('div',{class:'glass logs-dock',role:alert?'alert':'status'},
        h('b',{},devName(c.deviceId)+' · OTA '+c.packageVersion),
        chip(v ? (alert?'需核查':'已转正') : '等待验证',v ? (alert?'#ef4444':'#22c55e') : '#f59e0b'),
        metaText(v ? v.summary + (v.crashDetected ? ' 检出崩溃信号。' : '') : '验证截至 '+fmtTime(c.verifyUntil)),
        metaText(v?.firmwareVersion ? '实际版本 '+v.firmwareVersion : ''),
        metaText(c.campaignId,MONO));
    }));
  const todoList = todoCards.length
    ? stack(todoCards)
    : notices.length || request.stale || request.warning ? null : emptyCard('fa-circle-check', label('fleetNoTodo', '一切正常'),
      label('fleetNoTodoHint', '只有严重故障（critical / error）需要你处理；仅警告的报告会自动归为观察，可在「全部报告」里查看。'));

  // ---- 高级设置（默认折叠） ----
  const modeSeg = h('div', { class: 'seg' },
    ...[
      ['manual', label('fleetManual', '手动')],
      ['auto', label('fleetAuto', '自动')],
      ['paused', label('fleetPaused', '暂停')],
    ].map(([k, text]) => h('button', {
      type: 'button',
      class: (fleet.mode || 'manual') === k ? 'on' : '',
      onclick: () => setMode(k),
    }, text)));

  const advFilter = h('div', { class: 'glass logs-dock' },
    selectBox(filter.device, deviceOptions, (v) => { state.fleetFilter.device = v; api.render(); },
      label('fleetAllDevices', '全部设备'), { field: false }),
    selectBox(filter.code, codeOptions, (v) => { state.fleetFilter.code = v; api.render(); },
      label('fleetAllCodes', '全部故障码'), { field: false }),
    searchBox(filter.q, (v) => { state.fleetFilter.q = v; api.render(); },
      label('fleetSearch', '搜索报告 ID / 摘要…')),
    (filter.device || filter.code || filter.q) ? btn(label('fleetClearFilter', '清空'), () => {
      state.fleetFilter = { device: '', code: '', q: '' };
      api.render();
    }) : null,
    metaText(reports.length + ' / ' + allReports.length, { marginLeft: 'auto', whiteSpace: 'nowrap' }),
  );

  const block = (title, items, limit, mapFn) => [
    groupTitle(title, items.length),
    items.length
      ? stack(items.slice(-limit).reverse().map(mapFn))
      : metaText(label('fleetNone', '暂无记录')),
  ];

  const allowChip = (kind, x, labelMap) => {
    const c = x.enabled === false ? '#94a3b8' : '#22c55e';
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
    return h('div', { class: 'glass ota-panel', style: { marginBottom: '12px' } },
      h('h3', {}, h('span', { class: 'logs-source-ico' }, h('i', { class: 'fa-solid ' + icon })), title),
      h('div', { class: 'faint', style: { marginBottom: '8px' } }, hint),
      h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px', marginBottom: '10px' } },
        items.length ? items.map((x) => allowChip(kind, x, labelMap)) : metaText('—')),
      h('div', { class: 'row-actions', style: { justifyContent: 'flex-start', alignItems: 'center' } },
        selectBox(state.fleetDraft[kind], avail, (v) => { state.fleetDraft[kind] = v; }, placeholder, { field: true, style: { minWidth: '260px' } }),
        btn(label('fleetAdd', '加入'), () => addAllow(kind))),
    );
  };

  const advTab = state.fleetAdvTab || 'settings';
  const setAdvTab = (t) => { state.fleetAdvTab = t; api.render(); };
  const advTabs = [
    ['settings', label('fleetAdvSettings', '设置与白名单')],
    ['reports', label('fleetAllReports', '全部报告') + ' (' + reports.length + ')'],
    ['packages', label('fleetAdvPackages', '修复包与升级') + ' (' + (candidates.length + campaigns.length) + ')'],
    ['history', label('fleetAdvHistory', '任务与流水') + ' (' + jobs.length + ')'],
  ];
  const advTabBar = h('div', {
    class: 'seg',
    role: 'tablist',
    style: { marginTop: '12px', marginBottom: '12px', flexWrap: 'wrap' },
  }, ...advTabs.map(([id, text]) => h('button', {
    type: 'button',
    role: 'tab',
    class: advTab === id ? 'on' : '',
    'aria-selected': advTab === id ? 'true' : 'false',
    onclick: () => setAdvTab(id),
  }, text)));

  let advBody = [];
  if (advTab === 'settings') {
    advBody = [
      chip(brainText, fleet.brainPresent ? '#22c55e' : '#f59e0b'),
      groupTitle(label('fleetModeTitle', '运行模式与操作'), null),
      h('div', { class: 'logs-dock', style: { padding: '0 0 6px' } },
        modeSeg,
        btn(label('fleetAskAnalysis', '请求分析'), () => requestAnalysis().catch((e) => api.toast((e && e.message) || String(e), 'err'))),

      ),
      groupTitle(label('fleetAllowTitle', '白名单'), null),
      allowPanel('person', label('fleetPerson', '人员白名单'), 'fa-user',
        label('fleetPersonHint', '可批准、驳回、下发的账号；为空则所有管理员可操作'),
        userOptions, label('fleetPickUser', '选择用户…')),
      allowPanel('device', label('fleetDeviceWl', '测试设备白名单'), 'fa-robot',
        label('fleetDeviceHint', '仅这些设备可接收测试升级'),
        deviceOptions, label('fleetPickDevice', '选择设备…')),
      allowPanel('code', label('fleetCode', '自动处理故障码'), 'fa-tags',
        label('fleetCodeHint', '故障码白名单，按原有规则生效'),
        codeOptions, label('fleetPickCode', '选择故障码…')),
    ];
  } else if (advTab === 'reports') {
    advBody = [
      advFilter,
      reports.length
        ? stack(reports.map(reportRow))
        : metaText(label('fleetNone', '暂无记录')),
    ];
  } else if (advTab === 'packages') {
    advBody = [
      groupTitle(label('fleetCandidates', '修复包（候选）'), candidates.length),
      candidates.length
        ? stack(candidates.slice().reverse().map((c) => itemCard({
          icon: 'fa-box-archive',
          code: c.packageVersion || '—',
          metas: [
            chip(c.latestPackage ? 'latest' : 'candidate', c.latestPackage ? '#22c55e' : '#f59e0b'),
            c.reportId ? metaText('report ' + c.reportId) : null,
            metaText(fmtTime(c.builtAt)),
            metaText(c.objectKey || '', MONO),
          ],
        })))
        : metaText(label('fleetNone', '暂无记录')),
      ...block(label('fleetCampaigns', '测试升级'), campaigns, 20, (c) => itemCard({
        icon: 'fa-rocket',
        code: c.campaignId || '—',
        metas: [
          chip(c.state || '—', CAMPAIGN_COLOR[c.state] || '#94a3b8'),
          metaText(c.deviceId || '—'),
          metaText(c.packageVersion || ''),
          metaText(fmtTime(c.createdAt)),
        ],
      })),
      ...block(label('fleetVerdict', '判定'), fleet.verdicts || [], 20, (v) => itemCard({
        icon: 'fa-gavel',
        code: v.campaignId || '—',
        metas: [chip(v.outcome || v.decision || '—', '#38bdf8'), metaText(v.summary || ''),
          v.firmwareVersion ? metaText('实际版本 '+v.firmwareVersion+' · 启动 '+v.bootAttempts+' 次') : null,
          v.receipt ? metaText(v.receipt,MONO) : null],
      })),
    ];
  } else {
    advBody = [
      groupTitle(label('fleetProposed', '待确认故障码'), overlay.length),
      overlay.length
        ? stack(overlay.map((c) => itemCard({ icon: 'fa-tags', code: c.code || '—', metas: [chip(c.status || 'proposed', '#f59e0b')] })))
        : metaText(label('fleetNone', '暂无记录')),
      ...block(label('fleetJobs', '分析任务'), jobs, 30, (j) => itemCard({
        icon: 'fa-list-check',
        code: j.jobId || '—',
        metas: [
          metaText(j.deviceId || '—'),
          chip(j.state || '—', JOB_COLOR[j.state] || '#94a3b8'),
          j.analysisRequested ? chip('analysis requested', '#38bdf8') : null,
        ],
      })),
      ...block(label('fleetAudit', '审计流水'), fleet.audit || [], 30, (a) => itemCard({
        icon: 'fa-clock-rotate-left',
        code: (a.action || '') + ' · ' + (a.target || ''),
        metas: [metaText(a.actor || ''), metaText(a.detail || ''), metaText(fmtTime(a.at))],
      })),
    ];
  }

  const advanced = h('details', {
    class: 'glass',
    style: { padding: '12px 16px', marginTop: '16px' },
    open: !!state.fleetAdvOpen,
    ontoggle: (e) => { state.fleetAdvOpen = e.target.open; },
  },
  h('summary', { style: { cursor: 'pointer', fontWeight: 700, fontSize: '14px' } },
    label('fleetAdvanced', '高级设置与历史记录（一般不用管）')),
  advTabBar,
  ...advBody,
  );

  const modal = state.fleetModal && modalFor[state.fleetModal.type] ? modalFor[state.fleetModal.type]() : null;

  return h('div', { class: 'logs-page fleet-page' },
    viewing ? reportModal(viewing, {
      close: () => { state.fleetReportView = null; api.render(); },
      approve: (d) => approve(viewing, d),
    }) : null,
    modal,
    hero,
    verification,
    diagnostics(state, deviceOptions, canAct, id => deviceIsTest(fleet, id)),
    todoBar,
    todoList,
    advanced,
  );
}
