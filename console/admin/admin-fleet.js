// 管理后台「自升级」页：监控采集、分析、报告、白名单、手动/自动、候选包与测试 OTA。
// 由 admin.js 调用。状态文件：public/diagnostics/fleet-state/index.json
// 候选包：public/diagnostics/fleet-candidates/{version}/ ，不登记 DeviceUpgrade 最新包。
// 页面结构：页头(模式/分析) + 统计卡 + 子页签(诊断与审批 / 候选包与灰度 / 任务与流水 / 白名单)。
// 用户指令：开干

import {
  COGNITO, S3_BUCKET,
} from '../config.js';
import { resolvedCreds } from '../lib/auth.js';
import { putS3Object, presignS3Get, listS3Objects, getS3Object } from '../lib/sigv4.js';
import { sendCommand as iotSend } from '../lib/iot-rpc.js';
import { h } from '../lib/ui.js';
import { t } from './i18n.js';

const INDEX_KEY = 'public/diagnostics/fleet-state/index.json';
const LOG_PREFIX = 'public/diagnostics/fleet-logs/';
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

async function readJsonObject(creds, key) {
  const buf = await getS3Object(creds, { bucket: S3_BUCKET, region: COGNITO.region, key });
  const text = new TextDecoder().decode(buf);
  return JSON.parse(text);
}

async function listPrefix(creds, prefix) {
  const items = [];
  let token = '';
  for (let i = 0; i < 20; i++) {
    const res = await listS3Objects(creds, {
      bucket: S3_BUCKET,
      region: COGNITO.region,
      prefix,
      continuationToken: token || undefined,
      maxKeys: 200,
    });
    for (const it of res.items || []) {
      if (it.key && !it.key.endsWith('/')) items.push(it);
    }
    token = res.nextToken || '';
    if (!token) break;
  }
  return items;
}

export async function loadFleetState(state) {
  const creds = await resolvedCreds();
  if (!creds || !creds.accessKeyId) throw new Error('无临时凭证，请重新登录');
  let fleet = emptyFleet();
  try {
    fleet = Object.assign(emptyFleet(), await readJsonObject(creds, INDEX_KEY));
  } catch (_) {
    const logs = await listPrefix(creds, LOG_PREFIX);
    fleet.batches = logs.map((it) => {
      const parts = String(it.key).split('/');
      return {
        batchId: parts[parts.length - 1],
        deviceId: parts[parts.length - 2] || '',
        objectKey: it.key,
        receivedAt: it.lastModified || '',
        state: 'WAITING_BRAIN',
      };
    });
    fleet.jobs = fleet.batches.map((b) => ({
      jobId: 'j-' + b.batchId,
      deviceId: b.deviceId,
      state: 'WAITING_BRAIN',
      batchIds: [b.batchId],
    }));
  }
  state.fleet = fleet;
  state.fleetFilter = state.fleetFilter || { device: '', code: '', q: '' };
  if (!state.fleetFaultCatalog) {
    try {
      const res = await fetch('../device/fault-catalog.json', { cache: 'no-cache' });
      if (res.ok) {
        const data = await res.json();
        state.fleetFaultCatalog = Array.isArray(data && data.faults) ? data.faults : [];
      }
    } catch (_) {
      state.fleetFaultCatalog = [];
    }
  }
  return fleet;
}

async function saveFleetState(state) {
  const creds = await resolvedCreds();
  const body = new Blob([JSON.stringify(state.fleet, null, 2)], { type: 'application/json' });
  await putS3Object(creds, {
    bucket: S3_BUCKET,
    region: COGNITO.region,
    key: INDEX_KEY,
    body,
    contentType: 'application/json',
  });
}

function audit(fleet, actor, action, target, detail) {
  fleet.audit = fleet.audit || [];
  fleet.audit.push({ actor, action, target, detail: detail || '', at: new Date().toISOString() });
}

function btn(text, onclick, extra) {
  return h('button', Object.assign({ class: 'gbtn btn-sm', type: 'button', onclick }, extra || {}), text);
}

// 套 admin-field 以复用后台统一的输入框样式。
function input(value, oninput, placeholder) {
  return h('div', { class: 'admin-field' },
    h('input', {
      value: value || '',
      placeholder: placeholder || '',
      oninput: (e) => oninput(e.target.value),
    }));
}

// 筛选输入：onchange 触发重绘（回车或失焦），避免逐字重绘丢失焦点。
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
  const wrap = opts && opts.field;
  const sel = h('select', {
    value: value || '',
    style: Object.assign({ maxWidth: '320px' }, (opts && opts.style) || {}),
    onchange: (e) => onchange(e.target.value),
  },
  h('option', { value: '', selected: !value }, placeholder || '—'),
  ...(options || []).map((o) => h('option', { value: o.value, selected: value === o.value }, o.label)));
  return wrap ? h('div', { class: 'admin-field' }, sel) : sel;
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

const MONO = { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '12px' };
const SEV_COLOR = { critical: '#ef4444', error: '#f97316', warn: '#f59e0b', warning: '#f59e0b', info: '#38bdf8' };
const STATUS_COLOR = { APPROVED: '#22c55e', REJECTED: '#ef4444' };
const CAMPAIGN_COLOR = { OTA_TEST: '#f59e0b', OBSERVE_POST: '#a78bfa' };
const JOB_COLOR = { WAITING_BRAIN: '#f59e0b', APPROVED: '#22c55e', OBSERVE: '#a78bfa' };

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
function itemCard({ icon, code, metas, side, on, onOpen }) {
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

      h('div', { style: { display: 'flex', gap: '8px', justifyContent: 'flex-end', marginTop: '16px' } },
        h('button', {
          class: 'gbtn btn-sm', type: 'button',
          onclick: () => navigator.clipboard && navigator.clipboard.writeText(JSON.stringify(r, null, 2)),
        }, label('copy', '复制')),
        h('button', { class: 'gbtn btn-sm danger', type: 'button', onclick: () => approve('reject') },
          label('fleetReject', '驳回')),
        h('button', { class: 'gbtn btn-sm primary', type: 'button', onclick: () => approve('approve') },
          label('fleetApprove', '批准')),
      ),
    ),
  );
}

export function viewFleet(state, api) {
  const fleet = state.fleet || emptyFleet();
  const actor = actorOf(state);
  const canAct = personCanAct(fleet, actor);
  const filter = state.fleetFilter || { device: '', code: '', q: '' };
  const jobs = fleet.jobs || [];
  const waiting = jobs.filter((j) => j.state === 'WAITING_BRAIN').length;
  const allReports = fleet.reports || [];
  const reports = allReports.filter((r) => {
    const blob = JSON.stringify(r);
    if (filter.device && blob.indexOf(filter.device) < 0) return false;
    if (filter.code && blob.indexOf(filter.code) < 0) return false;
    if (filter.q && blob.toLowerCase().indexOf(String(filter.q).toLowerCase()) < 0) return false;
    return true;
  });
  const isPending = (r) => r.status !== 'APPROVED' && r.status !== 'REJECTED';
  const pendingN = allReports.filter(isPending).length;
  const approvedN = allReports.filter((r) => r.status === 'APPROVED').length;
  const campaigns = fleet.campaigns || [];
  const runningN = campaigns.filter((c) => c.state === 'OTA_TEST' || c.state === 'OBSERVE_POST').length;
  const candidates = fleet.candidates || [];
  const overlay = fleet.catalogOverlay || [];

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

  const approve = async (report, decision) => {
    if (!canAct) { api.toast(label('fleetNeedPerson', '不在人员白名单，不能批准'), 'err'); return; }
    report.status = decision === 'approve' ? 'APPROVED' : 'REJECTED';
    report.approvedBy = actor;
    report.approvedAt = new Date().toISOString();
    for (const job of fleet.jobs || []) {
      if (job.jobId === report.jobId) job.state = report.status === 'APPROVED' ? 'APPROVED' : 'OBSERVE';
    }
    audit(fleet, actor, report.status.toLowerCase(), report.reportId, '');
    try {
      await saveFleetState(state);
      api.toast(report.status);
    } catch (e) {
      api.toast((e && e.message) || String(e), 'err');
    }
    api.render();
  };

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

  const uploadCandidate = async (file) => {
    if (!canAct) { api.toast(label('fleetNeedPerson', '不在人员白名单，不能登记候选包'), 'err'); return; }
    const version = String((state.fleetDraft && state.fleetDraft.version) || '').trim();
    const reportId = String((state.fleetDraft && state.fleetDraft.reportId) || '').trim();
    const report = (fleet.reports || []).find((r) => r.reportId === reportId);
    if (!report || report.status !== 'APPROVED') {
      api.toast(label('fleetNeedApprove', '报告批准后才能登记候选包'), 'err');
      return;
    }
    if (!version || !file) {
      api.toast(label('fleetNeedPackage', '请填写候选版本并选择文件'), 'err');
      return;
    }
    const creds = await resolvedCreds();
    const key = CAND_PREFIX + version + '/' + file.name;
    await putS3Object(creds, {
      bucket: S3_BUCKET,
      region: COGNITO.region,
      key,
      body: file,
      contentType: 'application/octet-stream',
    });
    fleet.candidates = (fleet.candidates || []).filter((c) => c.packageVersion !== version);
    fleet.candidates.push({
      reportId,
      packageVersion: version,
      objectKey: key,
      channel: 'candidate',
      latestPackage: false,
      builtAt: new Date().toISOString(),
      targetCode: (state.fleetDraft && state.fleetDraft.code) || '',
    });
    fleet.buildRequested = { reportId, version, at: new Date().toISOString(), by: actor };
    audit(fleet, actor, 'candidate', version, key);
    await saveFleetState(state);
    api.toast(label('fleetCandidateSaved', '候选包已登记，未进入正式包列表'));
    api.render();
  };

  const dispatch = async () => {
    if (!canAct) { api.toast(label('fleetNeedPerson', '不在人员白名单，不能下发'), 'err'); return; }
    if (fleet.mode === 'paused') { api.toast(label('fleetPaused', '已暂停，不再创建升级'), 'err'); return; }
    const deviceId = String((state.fleetDraft && state.fleetDraft.deviceId) || '').trim();
    const version = String((state.fleetDraft && state.fleetDraft.version) || '').trim();
    if (!deviceIsTest(fleet, deviceId)) {
      api.toast(label('fleetNeedDevice', '设备不在测试白名单'), 'err');
      return;
    }
    if ((fleet.campaigns || []).some((c) => c.deviceId === deviceId && (c.state === 'OTA_TEST' || c.state === 'OBSERVE_POST'))) {
      api.toast(label('fleetBusy', '该设备已有升级任务'), 'err');
      return;
    }
    const cand = (fleet.candidates || []).find((c) => c.packageVersion === version);
    if (!cand || !cand.objectKey) {
      api.toast(label('fleetNeedCandidate', '请先登记候选包'), 'err');
      return;
    }
    const dev = (state.devices || []).find((d) => d.id === deviceId || d.uuid === deviceId || d.deviceUuid === deviceId);
    const uuid = (dev && (dev.uuid || dev.deviceUuid)) || deviceId;
    const creds = await resolvedCreds();
    const path = String(cand.objectKey).split('/').map(encodeURIComponent).join('/');
    const httpsUrl = `https://${S3_BUCKET}.s3.${COGNITO.region}.amazonaws.com/${path}`;
    const signed = presignS3Get(Object.assign({ region: COGNITO.region }, creds), httpsUrl, 7200);
    const resp = await iotSend(uuid, 'setRemoteOtaServiceCommand', {
      remoteOtaService: {
        upgradeMode: 'normal',
        upgradeType: 'AHS',
        upgradeFileUrl: signed,
        upgradeDeviceType: 'smartRobot',
        upgradeDeviceVersion: version,
        upgradeDevicePartion: 'system',
        upgradeDescribe: 'fleet candidate ' + version,
      },
    });
    const stCode = resp && resp.status;
    if (stCode !== 1055 && stCode !== '1055') throw new Error('设备拒绝远程 OTA status=' + stCode);
    fleet.campaigns = fleet.campaigns || [];
    fleet.campaigns.push({
      campaignId: 'c-' + Date.now(),
      reportId: cand.reportId,
      packageVersion: version,
      mode: 'manual',
      deviceId,
      targets: [deviceId],
      state: 'OTA_TEST',
      command: 'setRemoteOtaServiceCommand',
      objectKey: cand.objectKey,
      createdAt: new Date().toISOString(),
      actor,
    });
    audit(fleet, actor, 'dispatch', deviceId, version);
    await saveFleetState(state);
    api.toast(label('fleetOtaSent', '测试设备升级已下发'));
    api.render();
  };

  const requestShip = async () => {
    const deviceId = String((state.fleetDraft && state.fleetDraft.deviceId) || '').trim();
    const dev = (state.devices || []).find((d) => d.id === deviceId || d.uuid === deviceId || d.deviceUuid === deviceId);
    const uuid = (dev && (dev.uuid || dev.deviceUuid)) || deviceId;
    if (!uuid) { api.toast(label('fleetNeedDevice', '请填写设备'), 'err'); return; }
    await iotSend(uuid, 'requestLogShipCommand', { logShipService: { reason: 'manual' } });
    api.toast(label('fleetShipAsked', '已要求设备立即上报'));
  };

  const requestAnalysis = async () => {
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

  state.fleetDraft = state.fleetDraft || { person: '', device: '', code: '', deviceId: '', version: '', reportId: '', codeFilter: '' };
  state.fleetSubTab = state.fleetSubTab || 'review';
  const tab = state.fleetSubTab;
  const setTab = (k) => { state.fleetSubTab = k; api.render(); };

  const openReport = (r) => { state.fleetReportView = r.reportId; api.render(); };
  const viewing = state.fleetReportView
    ? allReports.find((r) => r.reportId === state.fleetReportView)
    : null;

  // ---- 页头 ----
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

  const modeColor = fleet.mode === 'auto' ? '#f59e0b' : (fleet.mode === 'paused' ? '#ef4444' : '#38bdf8');
  const hero = h('div', { class: 'glass logs-hero' },
    h('div', {},
      h('div', { class: 'logs-kicker' }, label('tabFleet', '自升级')),
      h('h1', {}, label('fleetHeroTitle', '设备自升级')),
      h('div', { class: 'logs-hero-sub' }, label('fleetHeroSub', '分析大脑产出诊断报告 → 人工批准或驳回 → 登记候选包 → 测试白名单设备灰度 → 判定结果')),
      h('div', { class: 'logs-hero-meta' },
        chip(fleet.brainPresent
          ? label('fleetBrainOn', '分析会话在线')
          : label('fleetBrainOff', '分析会话未运行，任务保持待分析'),
        fleet.brainPresent ? '#22c55e' : '#f59e0b'),
        chip(label('fleetWaiting', '待分析') + ' ' + waiting, '#94a3b8'),
        chip(label('fleetMode', '模式') + ' ' + (fleet.mode || 'manual'), modeColor),
        canAct ? null : chip(label('fleetReadonly', '只读：不在人员白名单'), '#ef4444'),
      ),
    ),
    h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px', alignItems: 'flex-end' } },
      modeSeg,
      h('div', { class: 'row-actions' },
        btn(label('fleetRefresh', '刷新'), async () => {
          try { await loadFleetState(state); } catch (e) { api.toast((e && e.message) || String(e), 'err'); }
          api.render();
        }),
        btn(label('fleetAskAnalysis', '请求分析'), () => requestAnalysis().catch((e) => api.toast((e && e.message) || String(e), 'err'))),
        btn(label('fleetAskShip', '点名上报'), () => requestShip().catch((e) => api.toast((e && e.message) || String(e), 'err'))),
      ),
    ),
  );

  // ---- 统计卡：点击切换到对应子页签 ----
  const kpi = (icon, cls, k, v, s, onclick) => h('button', {
    type: 'button', class: 'logs-source' + (cls || ''), onclick,
  },
    h('span', { class: 'logs-source-ico' }, h('i', { class: 'fa-solid ' + icon })),
    h('span', { class: 'k' }, k),
    h('span', { class: 'v num' }, String(v)),
    h('span', { class: 's' }, s),
  );
  const kpis = h('div', { class: 'logs-source-grid trio' },
    kpi('fa-file-lines', pendingN ? ' on' : '', label('fleetKpiPending', '待审批报告'), pendingN,
      label('fleetKpiPendingSub', '点击进入诊断与审批'), () => setTab('review')),
    kpi('fa-rocket', runningN ? ' is-device on' : ' is-device', label('fleetKpiRunning', '进行中的升级'), runningN,
      label('fleetKpiRunningSub', '测试设备 OTA / 观察期'), () => setTab('tasks')),
    kpi('fa-box-archive', '', label('fleetKpiCandidates', '候选包'), candidates.length,
      label('fleetKpiApproved', '已批准报告') + ' ' + approvedN, () => setTab('candidate')),
  );

  const SUB_TABS = [
    ['review', label('fleetSubReview', '诊断与审批')],
    ['candidate', label('fleetSubCandidate', '候选包与灰度')],
    ['tasks', label('fleetSubTasks', '任务与流水')],
    ['allow', label('fleetSubAllow', '白名单')],
  ];
  const tabBar = h('div', { class: 'glass logs-dock' },
    h('div', { class: 'seg' },
      ...SUB_TABS.map(([k, text]) => h('button', {
        type: 'button', class: tab === k ? 'on' : '', onclick: () => setTab(k),
      }, text))));

  // ---- 子页签 1：诊断与审批 ----
  const reportCard = (r) => {
    const pend = isPending(r);
    const findings = r.findings || [];
    const devices = r.devices || [];
    const icon = pend ? 'fa-file-lines' : (r.status === 'APPROVED' ? 'fa-circle-check' : 'fa-circle-xmark');
    return itemCard({
      icon,
      code: r.reportId || '—',
      on: pend,
      onOpen: () => openReport(r),
      metas: [
        chip(r.status || '—', STATUS_COLOR[r.status] || '#38bdf8'),
        chip(r.actionLevel || r.actionType || 'observe', '#a78bfa'),
        metaText(devices.length + ' ' + label('fleetDevicesUnit', '台设备')),
        metaText(findings.length + ' ' + label('fleetFindingsUnit', '个问题')),
        metaText(fmtTime(r.range && r.range.from) + ' → ' + fmtTime(r.range && r.range.to)),
      ],
      side: [
        h('div', { class: 'logs-card-when' }, h('b', {}, fmtTime(r.updatedAt))),
        h('div', { class: 'row-actions' },
          btn(label('fleetView', '查看'), () => openReport(r)),
          btn(label('fleetApprove', '批准'), () => approve(r, 'approve')),
          btn(label('fleetReject', '驳回'), () => approve(r, 'reject'))),
      ],
    });
  };

  const userOptions = buildUserOptions(state, actor);
  const deviceOptions = buildDeviceOptions(state, fleet);
  const codeOptions = buildCodeOptions(state, fleet);
  const hasFilter = !!(filter.device || filter.code || filter.q);

  const reviewTab = () => [
    h('div', { class: 'glass logs-dock' },
      selectBox(filter.device, deviceOptions, (v) => { state.fleetFilter.device = v; api.render(); },
        label('fleetAllDevices', '全部设备')),
      selectBox(filter.code, codeOptions, (v) => { state.fleetFilter.code = v; api.render(); },
        label('fleetAllCodes', '全部故障码')),
      searchBox(filter.q, (v) => { state.fleetFilter.q = v; api.render(); },
        label('fleetSearch', '搜索报告 ID / 摘要…')),
      hasFilter ? btn(label('fleetClearFilter', '清空'), () => {
        state.fleetFilter = { device: '', code: '', q: '' };
        api.render();
      }) : null,
      metaText(reports.length + ' / ' + allReports.length, { marginLeft: 'auto', whiteSpace: 'nowrap' }),
    ),
    reports.length
      ? stack(reports.map(reportCard))
      : emptyCard('fa-file-lines', label('fleetNoReports', '暂无诊断报告'),
        label('fleetNoReportsHint', '设备日志上云后由分析大脑生成报告，在这里人工批准或驳回')),
  ];

  // ---- 子页签 2：候选包与灰度 ----
  const candidateTab = () => [
    h('div', { class: 'ota-studio' },
      h('div', { class: 'glass ota-panel' },
        h('h3', {}, h('span', { class: 'logs-source-ico' }, h('i', { class: 'fa-solid fa-box-archive' })),
          label('fleetRegister', '登记候选包')),
        h('div', { class: 'faint', style: { marginBottom: '10px' } },
          label('fleetCandidateHint', '候选包写入 fleet-candidates，不进入正式最新包。仅已批准的报告可登记。')),
        stack([
          input(state.fleetDraft.reportId, (v) => { state.fleetDraft.reportId = v; }, 'reportId'),
          input(state.fleetDraft.version, (v) => { state.fleetDraft.version = v; }, 'candidate version'),
          h('input', {
            type: 'file',
            onchange: (e) => {
              const file = e.target.files && e.target.files[0];
              uploadCandidate(file).catch((err) => api.toast((err && err.message) || String(err), 'err'));
            },
          }),
        ]),
      ),
      h('div', { class: 'glass ota-panel' },
        h('h3', {}, h('span', { class: 'logs-source-ico' }, h('i', { class: 'fa-solid fa-rocket' })),
          label('fleetDispatchTitle', '测试设备灰度下发')),
        h('div', { class: 'faint', style: { marginBottom: '10px' } },
          label('fleetDispatchHint', '自动模式默认关闭，且只作用于测试白名单设备；同一设备同时只能有一个升级任务。')),
        stack([
          input(state.fleetDraft.deviceId, (v) => { state.fleetDraft.deviceId = v; }, 'deviceId'),
          input(state.fleetDraft.version, (v) => { state.fleetDraft.version = v; }, 'candidate version'),
          h('div', { class: 'row-actions', style: { justifyContent: 'flex-start' } },
            btn(label('fleetDispatch', '下发测试升级'), () => dispatch().catch((e) => api.toast((e && e.message) || String(e), 'err')))),
        ]),
      ),
    ),
    groupTitle(label('fleetCandidates', '候选包'), candidates.length),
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
        side: [btn(label('fleetUseCandidate', '用于下发'), () => {
          state.fleetDraft.version = c.packageVersion || '';
          api.render();
        })],
      })))
      : emptyCard('fa-box-archive', label('fleetNoCandidates', '暂无候选包'), ''),
    groupTitle(label('fleetProposed', '待确认故障码'), overlay.length),
    overlay.length
      ? stack(overlay.map((c) => itemCard({
        icon: 'fa-tags',
        code: c.code || '—',
        metas: [chip(c.status || 'proposed', '#f59e0b')],
      })))
      : metaText(label('fleetNone', '暂无记录')),
  ];

  // ---- 子页签 3：任务与流水 ----
  const block = (title, items, limit, mapFn) => [
    groupTitle(title, items.length),
    items.length
      ? stack(items.slice(-limit).reverse().map(mapFn))
      : metaText(label('fleetNone', '暂无记录')),
  ];

  const tasksTab = () => [
    ...block(label('fleetJobs', '任务'), jobs, 30, (j) => itemCard({
      icon: 'fa-list-check',
      code: j.jobId || '—',
      metas: [
        metaText(j.deviceId || '—'),
        chip(j.state || '—', JOB_COLOR[j.state] || '#94a3b8'),
        j.analysisRequested ? chip('analysis requested', '#38bdf8') : null,
      ],
    })),
    ...block(label('fleetCampaigns', '升级'), campaigns, 20, (c) => itemCard({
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
      metas: [chip(v.decision || '—', '#38bdf8'), metaText(v.summary || '')],
    })),
    ...block(label('fleetAudit', '审计流水'), fleet.audit || [], 30, (a) => itemCard({
      icon: 'fa-clock-rotate-left',
      code: (a.action || '') + ' · ' + (a.target || ''),
      metas: [metaText(a.actor || ''), metaText(a.detail || ''), metaText(fmtTime(a.at))],
    })),
  ];

  // ---- 子页签 4：白名单 ----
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

  const allowTab = () => [
    allowPanel('person', label('fleetPerson', '人员白名单'), 'fa-user',
      label('fleetPersonHint', '可批准、驳回、下发的账号；为空则所有管理员可操作'),
      userOptions, label('fleetPickUser', '选择用户…')),
    allowPanel('device', label('fleetDevice', '测试设备白名单'), 'fa-robot',
      label('fleetDeviceHint', '仅这些设备可接收测试升级'),
      deviceOptions, label('fleetPickDevice', '选择设备…')),
    allowPanel('code', label('fleetCode', '自动处理故障码'), 'fa-tags',
      label('fleetCodeHint', '故障码白名单，按原有规则生效'),
      codeOptions, label('fleetPickCode', '选择故障码…')),
  ];

  const bodyKids = tab === 'candidate' ? candidateTab()
    : tab === 'tasks' ? tasksTab()
      : tab === 'allow' ? allowTab()
        : reviewTab();

  return h('div', { class: 'logs-page fleet-page' },
    viewing ? reportModal(viewing, {
      close: () => { state.fleetReportView = null; api.render(); },
      approve: (d) => approve(viewing, d),
    }) : null,
    hero,
    kpis,
    tabBar,
    ...bodyKids,
  );
}
