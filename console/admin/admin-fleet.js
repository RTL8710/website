// 管理后台「自升级」页：监控采集、分析、报告、白名单、手动/自动、候选包与测试 OTA。
// 由 admin.js 调用。状态文件：public/diagnostics/fleet-state/index.json
// 候选包：public/diagnostics/fleet-candidates/{version}/ ，不登记 DeviceUpgrade 最新包。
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

function input(value, oninput, placeholder) {
  return h('input', {
    class: 'ginput',
    value: value || '',
    placeholder: placeholder || '',
    oninput: (e) => oninput(e.target.value),
  });
}

const SEV_COLOR = { critical: '#ef4444', error: '#f97316', warn: '#f59e0b', warning: '#f59e0b', info: '#38bdf8' };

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

function reportModal(r, { close, approve }) {
  const findings = r.findings || [];
  const actions = r.actions || [];
  const proposed = r.proposedCodes || [];
  const reasons = r.confirmReasons || [];
  const fw = Object.entries(r.firmwareVersions || {}).map(([v, n]) => v + ' ×' + n).join(', ');
  const decided = r.status === 'APPROVED' || r.status === 'REJECTED';
  const mono = { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '12px' };

  const findingCard = (f) => h('div', {
    class: 'glass',
    style: { padding: '10px 12px', marginBottom: '8px', borderLeft: '3px solid ' + (SEV_COLOR[f.severity] || '#94a3b8') },
  },
    h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
      chip(f.severity || 'info', SEV_COLOR[f.severity]),
      h('b', { style: mono }, f.code || '—'),
      h('span', { class: 'faint', style: { marginLeft: 'auto', fontSize: '12px' } },
        '×' + (f.count || 1) + ' · ' + fmtTime(f.firstSeen) + ' → ' + fmtTime(f.lastSeen)),
    ),
    f.deviceId ? h('div', { class: 'faint', style: Object.assign({ marginTop: '4px' }, mono) },
      f.deviceId + (f.firmwareVersion ? ' · ' + f.firmwareVersion : '')) : null,
    f.excerpt ? h('pre', {
      style: Object.assign({
        margin: '6px 0 0', padding: '8px', borderRadius: '8px', whiteSpace: 'pre-wrap', wordBreak: 'break-all',
        background: 'rgba(0,0,0,.25)',
      }, mono),
    }, f.excerpt) : null,
  );

  return h('div', { class: 'modal-mask', onclick: (ev) => { if (ev.target === ev.currentTarget) close(); } },
    h('div', { class: 'glass modal wide', style: { maxHeight: '86vh', overflow: 'auto', textAlign: 'left' } },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
        h('h3', { style: { margin: 0 } }, label('fleetReportDetail', '诊断报告')),
        h('span', { class: 'faint', style: mono }, r.reportId || ''),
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
      h('div', { class: 'faint', style: Object.assign({ marginTop: '4px' }, mono) },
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
          h('b', { style: mono }, (p && p.code) || String(p)),
          p && p.title ? h('span', { class: 'faint' }, ' · ' + p.title) : null,
          p && p.logRegex ? h('div', { class: 'faint', style: Object.assign({ marginTop: '4px' }, mono) }, p.logRegex) : null)))) : null,

      h('details', { style: { marginTop: '14px' } },
        h('summary', { style: { cursor: 'pointer', fontSize: '12px', opacity: 0.75 } }, label('fleetRawJson', '原始 JSON')),
        h('pre', {
          style: Object.assign({
            marginTop: '6px', padding: '10px', borderRadius: '8px', maxHeight: '260px', overflow: 'auto',
            whiteSpace: 'pre-wrap', wordBreak: 'break-all', background: 'rgba(0,0,0,.25)',
          }, mono),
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
  const reports = (fleet.reports || []).filter((r) => {
    const blob = JSON.stringify(r);
    if (filter.device && blob.indexOf(filter.device) < 0) return false;
    if (filter.code && blob.indexOf(filter.code) < 0) return false;
    if (filter.q && blob.toLowerCase().indexOf(String(filter.q).toLowerCase()) < 0) return false;
    return true;
  });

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
    audit(fleet, actor, 'allowlist-add', kind + ':' + id, '');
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

  const row = (cells) => h('tr', {}, ...cells.map((c) => h('td', {}, c)));

  const openReport = (r) => { state.fleetReportView = r.reportId; api.render(); };
  const viewing = state.fleetReportView
    ? (fleet.reports || []).find((r) => r.reportId === state.fleetReportView)
    : null;

  return h('div', { class: 'fleet-page' },
    viewing ? reportModal(viewing, {
      close: () => { state.fleetReportView = null; api.render(); },
      approve: (d) => approve(viewing, d),
    }) : null,
    h('div', { class: 'glass', style: { padding: '16px', marginBottom: '12px' } },
      h('div', { style: { fontWeight: 800, marginBottom: '8px' } }, label('tabFleet', '自升级')),
      h('div', { class: 'faint', style: { marginBottom: '8px' } },
        label('fleetBrain', '分析大脑'), ': ',
        fleet.brainPresent ? label('fleetBrainOn', '会话在线') : label('fleetBrainOff', '会话未运行，任务保持待分析'),
        ' · ', label('fleetWaiting', '待分析'), ' ', String(waiting),
        ' · ', label('fleetMode', '模式'), ' ', fleet.mode || 'manual',
      ),
      btn(label('fleetManual', '手动'), () => setMode('manual')),
      ' ',
      btn(label('fleetAuto', '自动'), () => setMode('auto')),
      ' ',
      btn(label('fleetPaused', '暂停'), () => setMode('paused')),
      ' ',
      btn(label('fleetRefresh', '刷新'), async () => {
        try { await loadFleetState(state); } catch (e) { api.toast((e && e.message) || String(e), 'err'); }
        api.render();
      }),
      ' ',
      btn(label('fleetAskAnalysis', '请求分析'), () => requestAnalysis().catch((e) => api.toast((e && e.message) || String(e), 'err'))),
      ' ',
      btn(label('fleetAskShip', '点名上报'), () => requestShip().catch((e) => api.toast((e && e.message) || String(e), 'err'))),
    ),
    h('div', { class: 'glass', style: { padding: '16px', marginBottom: '12px' } },
      h('div', { style: { fontWeight: 700, marginBottom: '8px' } }, label('fleetAllow', '白名单')),
      h('div', {}, label('fleetPerson', '人员'), ' ',
        input(state.fleetDraft.person, (v) => { state.fleetDraft.person = v; }, 'account'),
        btn(label('fleetAdd', '加入'), () => addAllow('person'))),
      h('div', {}, label('fleetDevice', '测试设备'), ' ',
        input(state.fleetDraft.device, (v) => { state.fleetDraft.device = v; }, 'deviceId'),
        btn(label('fleetAdd', '加入'), () => addAllow('device'))),
      h('div', {}, label('fleetCode', '自动处理故障码'), ' ',
        input(state.fleetDraft.code, (v) => { state.fleetDraft.code = v; }, 'CR_MKV_INVALID'),
        btn(label('fleetAdd', '加入'), () => addAllow('code'))),
      h('div', { class: 'faint' },
        ((fleet.allowlists && fleet.allowlists.person) || []).map((x) => x.id).join(', ') || '—',
        ' / ',
        ((fleet.allowlists && fleet.allowlists.device) || []).map((x) => x.id).join(', ') || '—',
        ' / ',
        ((fleet.allowlists && fleet.allowlists.code) || []).map((x) => x.id).join(', ') || '—',
      ),
    ),
    h('div', { class: 'glass', style: { padding: '16px', marginBottom: '12px' } },
      h('div', { style: { fontWeight: 700, marginBottom: '8px' } }, label('fleetHistory', '历史')),
      input(filter.device, (v) => { state.fleetFilter.device = v; api.render(); }, label('fleetDevice', '设备')),
      input(filter.code, (v) => { state.fleetFilter.code = v; api.render(); }, label('fleetCode', '故障码')),
      h('table', { class: 'admin-table' },
        h('thead', {}, h('tr', {},
          h('th', {}, 'report'), h('th', {}, 'status'), h('th', {}, 'action'), h('th', {}, ''))),
        h('tbody', {}, ...reports.map((r) => row([
          h('a', { href: '#', onclick: (e) => { e.preventDefault(); openReport(r); } }, r.reportId || ''),
          r.status || '',
          r.actionLevel || r.actionType || '',
          h('span', {},
            btn(label('fleetView', '查看'), () => openReport(r)),
            ' ',
            btn(label('fleetApprove', '批准'), () => approve(r, 'approve')),
            ' ',
            btn(label('fleetReject', '驳回'), () => approve(r, 'reject')),
          ),
        ]))),
      ),
    ),
    h('div', { class: 'glass', style: { padding: '16px', marginBottom: '12px' } },
      h('div', { style: { fontWeight: 700, marginBottom: '8px' } }, label('fleetJobs', '任务')),
      h('div', {}, ...(jobs.slice(-30).map((j) => h('div', {}, (j.jobId || '') + ' · ' + (j.deviceId || '') + ' · ' + (j.state || ''))))),
      h('div', { style: { fontWeight: 700, margin: '8px 0' } }, label('fleetVerdict', '判定')),
      h('div', {}, ...((fleet.verdicts || []).slice(-20).map((v) => h('div', {}, (v.campaignId || '') + ' · ' + (v.decision || '') + ' · ' + (v.summary || ''))))),
      h('div', { style: { fontWeight: 700, margin: '8px 0' } }, label('fleetCampaigns', '升级')),
      h('div', {}, ...((fleet.campaigns || []).slice(-20).map((c) => h('div', {}, (c.campaignId || '') + ' · ' + (c.deviceId || '') + ' · ' + (c.packageVersion || '') + ' · ' + (c.state || ''))))),
    ),
    h('div', { class: 'glass', style: { padding: '16px' } },
      h('div', { style: { fontWeight: 700, marginBottom: '8px' } }, label('fleetCandidate', '候选包与测试升级')),
      input(state.fleetDraft.reportId, (v) => { state.fleetDraft.reportId = v; }, 'reportId'),
      input(state.fleetDraft.version, (v) => { state.fleetDraft.version = v; }, 'candidate version'),
      input(state.fleetDraft.deviceId, (v) => { state.fleetDraft.deviceId = v; }, 'deviceId'),
      h('input', {
        type: 'file',
        onchange: (e) => {
          const file = e.target.files && e.target.files[0];
          uploadCandidate(file).catch((err) => api.toast((err && err.message) || String(err), 'err'));
        },
      }),
      btn(label('fleetDispatch', '下发测试升级'), () => dispatch().catch((e) => api.toast((e && e.message) || String(e), 'err'))),
      h('div', { class: 'faint' }, label('fleetCandidateHint', '候选包写入 fleet-candidates，不进入正式最新包。自动模式默认关闭，且只作用于测试白名单。')),
      h('div', {}, ...((fleet.candidates || []).map((c) => h('div', {}, (c.packageVersion || '') + ' · ' + (c.objectKey || '') + ' · latest=' + String(!!c.latestPackage))))),
      h('div', { style: { fontWeight: 700, margin: '8px 0' } }, label('fleetProposed', '待确认故障码')),
      h('div', {}, ...((fleet.catalogOverlay || []).map((c) => h('div', {}, (c.code || '') + ' · ' + (c.status || 'proposed'))))),
    ),
  );
}
