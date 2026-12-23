// 云端管理后台 — 顶级客户向：功能完整、路径最短
import {
  COGNITO, IOT_ENDPOINT, S3_BUCKET, APPSYNC, getRegion, setRegion, REGIONS, REGION_ORDER, isAdminAccount,
  ADMIN_PUBLIC_URL, CONSOLE_PUBLIC_URL,
} from '../config.js';
import { signIn, restoreSession, resolvedCreds, signOut, warmupAuth, currentIdToken } from '../lib/auth.js';
import {
  listAllUsers, resolveUserRow, listAllDevices, listAllDeviceUsers, listDeviceUpgrades,
  fetchMyDevices,
  listCloudRecordsAdmin, createDeviceUpgrade, updateDeviceUpgrade, deleteDeviceUpgrade,
  updateUserAdmin, deleteUserCompletely,
  updateDeviceAdmin, deleteDeviceCompletely,
  getAgoraProjects, getAgoraUsage, agoraStandardMinutesFromUsage, agoraMonthUtcRange,
  listAgoraProjectCredentials, upsertAgoraProjectCredential,
  getAwsCostSummary, summarizeAwsCost, awsCostMonthUtcRange, awsCostLastMonthsUtcRange,
  isAwsCostRateLimitedError, AWS_COST_S3_CACHE_KEY,
  listAllLicenseBatches, createLicenseBatch, updateLicenseBatch,
  listDeviceLicensesByBatch, activateDeviceLicense,
  getOpsLogShipAllowlist, saveOpsLogShipAllowlist,
} from '../lib/graphql.js?v=20261222d';
import { putS3Object, presignS3Get, listS3Objects, deleteS3Object, getS3Object } from '../lib/sigv4.js';
import { signS3MediaUrl, downloadS3Object, s3ObjectKeyFromRaw } from '../lib/s3-media.js';
import { sendCommand as iotSend, disconnect as iotDisconnect } from '../lib/iot-rpc.js?v=20261221q';
import { h, mount, loading, emptyState, firmwareLabel } from '../lib/ui.js?v=20261222d';
import { payAdmin } from '../lib/pay-admin.js?v=20261209b';
import { submitAlipayPay } from '../lib/alipay-form.js?v=20261209d';
import { playCloudClip, destroyDash } from '../lib/kvs-dash.js';
import { downloadCloudClip, clipErrorMessage } from '../lib/kvs-clip.js';
import {
  t, getLang, applyTheme, applyLang, setLangChangeHandler, switcherBar, regionSwitcher, tabDefs, regionLabel, getTheme,
} from './i18n.js';
import { loadFleetState, viewFleet, watchTests, applyFleetOtaPush } from './admin-fleet.js?v=20261223b';
import { inspectOta, buildBadge, uploadKey, storedBuildType, releaseUploadAllowed, officialPackage, verifyRelease } from './fleet-package.js?v=20261222f';

/** 支付调试包版本：Console 应出现本行；若没有说明浏览器仍在用旧缓存。 */
const AHS_PAY_DEBUG_VER = '20261209e';
console.log('[ahs-pay] admin.js loaded', AHS_PAY_DEBUG_VER, location.href);

/** 标题旁 tip：悬停显示说明，避免页面堆说明文案。 */
function payTip(text) {
  if (!text) return null;
  return h('span', {
    class: 'admin-tip',
    tabindex: '0',
    'aria-label': text,
    'data-tip': text,
  }, fa('fa-circle-info'));
}

function payPanelTitle(title, tip) {
  return h('div', { class: 'pay-trial-title' },
    h('span', {}, title),
    tip ? payTip(tip) : null,
  );
}


// 运维侧远程客户端（跳板分配；与设备远程分列展示）
const OPS_VPN_PEERS = [
  { name: 'ops-admin', host: '10.66.0.2', role: 'ops', note: '运维本机' },
];
const WG_RELAY = { host: '38.179.64.41', port: 51820 };
const WG_WEBSSH = 'http://10.66.0.1:7681'; // 仅 VPN 可达；ttyd 跑 ssh，URL ?arg=user@host

const app = document.getElementById('app');
const state = {
  session: null,
  tab: 'overview',
  users: null,
  devices: null,
  binds: null,
  packages: null,
  records: null,
  recordsMeta: null,
  diagLogs: null,
  diagLogsMeta: null,
  logsSource: 'device', // app | device
  q: '',
  enteringDevice: null,
  deviceFilter: 'all', // all | online | offline
  deviceSort: 'updated', // updated | online
  deviceSortDir: 'desc', // desc | asc
  recDeviceId: '',
  recDays: 7,
  recPlay: null, // { record, busy, err, videoEl }
  recDownloadingKey: null, // 列表项下载中的 key
  pkgFilterType: '',
  otaScope: 'device', // device | app
  cloudSubScope: 'agora', // agora | amazon
  agoraPickOpen: false,
  toast: null,
  confirm: null,
  upload: {
    file: null, deviceType: 'smartRobot', partition: 'system', version: '',
    describe: '', upgradeType: 'AHS', mode: 'normal', progress: 0, busy: false, msg: '', err: '',
  },
  upgrade: { deviceId: '', packageId: '', partition: '', busy: false, msg: '', err: '', tracking: false, progress: 0, status: '', statusText: '', detail: '' },
  loadingTab: false,
  overviewSyncing: false, // 有缓存时后台刷新总览
  recordsLite: false, // 总览轻量拉取，进云录像 Tab 再补全
  _costWarm: false,
  edit: null, // { type:'user'|'device', id, values, busy, err }
  vpnModal: null, // { kind:'http'|'ssh', name, host, port, user }
  logView: null, // { key, title, item, busy, err, files, fileName, q, wrap, showAll }
  dataRegion: null, // 当前内存数据所属区域，切区必清
  sideCollapsed: true,
  otaPickOpen: '',
  otaPickQ: '',
  otaSelected: {}, // pkg.id -> true，OTA 多选批量删除
  logsSelected: {}, // diagLog.key -> true，日志多选批量删除
  agora: null, // { projects, byProject, totals, range, refreshedAt, err }
  agoraProjectId: '', // '' = all
  agoraQuotaMinutes: 10000,
  agoraChartDays: 7,
  agoraChartType: 'line', // line | bar
  awsCost: null, // { month, months, monthRange, monthsRange, refreshedAt, err }
  awsCostChartDays: 30,
  awsCostDailyChart: 'line', // line | bar
  awsCostMonthsChart: 'bar', // bar | line
  licenseBatches: null,
  licenseSelectedId: '',
  licenseDevices: null,
  licenseDevicesBusy: false,
  licenseActivate: { deviceUid: '', code: '', busy: false },
  pay: {
    range: '30d', status: 'all', product: '', q: '', offset: 0, limit: 50, sub: 'orders',
    stats: null, orders: null, total: 0, fourG: null, selected: '', detail: null,
    detailBusy: false, refund: { amount: '', reason: '' }, busy: false, exporting: false, err: '',
    config: null, configBusy: false,
    trialDraft: { cloud_storage: '7', ai: '0', '4g_traffic': '0' },
    grant: { user: '', deviceID: '', productType: 'cloud_storage', days: '30', reason: '', busy: false },
    grantEnts: null,
    proxy: {
      user: '', deviceID: '', productType: 'cloud_storage', planId: '',
      plans: null, busy: false, lastOrderNo: '', pendingPay: null,
    },
  },
};
try {
  const v = localStorage.getItem('admin_side_collapsed');
  if (v === '0') state.sideCollapsed = false;
  else state.sideCollapsed = v !== '0';
} catch (_) {}
document.addEventListener('click', () => {
  let need = false;
  if (state.otaPickOpen) {
    state.otaPickOpen = '';
    state.otaPickQ = '';
    need = state.tab === 'ota';
  }
  if (state.agoraPickOpen) {
    state.agoraPickOpen = false;
    need = need || state.tab === 'cloudsub' || state.tab === 'agora';
  }
  if (need) render();
});

function tabs() {
  return tabDefs().map((x) => ({ id: x.id, icon: x.icon, label: t(x.labelKey) }));
}


function adminPersistKey(kind) { return 'admin_' + kind + '_' + getRegion(); }
function persistAdminSession(session) {
  if (!session || !session.userRow) return;
  try {
    localStorage.setItem(adminPersistKey('session'), JSON.stringify({
      sub: session.sub || '',
      account: session.account || '',
      email: session.email || '',
      userRow: session.userRow,
    }));
  } catch (_) {}
}
function peekAdminSession() {
  try {
    const s = JSON.parse(localStorage.getItem(adminPersistKey('session')) || 'null');
    if (s && s.userRow && (s.account || s.userRow.awsUserName)) return s;
  } catch (_) {}
  return null;
}
function peekCognitoLastUser() {
  try {
    return localStorage.getItem('CognitoIdentityServiceProvider.' + COGNITO.userPoolClientId + '.LastAuthUser') || '';
  } catch (_) { return ''; }
}
function persistAdminSnap() {
  try {
    localStorage.setItem(adminPersistKey('snap'), JSON.stringify({
      users: state.users, devices: state.devices, binds: state.binds,
      packages: state.packages, records: state.records, recordsMeta: state.recordsMeta,
      diagLogs: state.diagLogs, diagLogsMeta: state.diagLogsMeta, at: Date.now(),
    }));
  } catch (_) {}
}
function hydrateAdminSnap() {
  try {
    const s = JSON.parse(localStorage.getItem(adminPersistKey('snap')) || 'null');
    if (!s || !s.at) return false;
    if (s.users) state.users = s.users;
    if (s.devices) state.devices = s.devices;
    if (s.binds) state.binds = s.binds;
    if (s.packages) state.packages = s.packages;
    if (s.records) state.records = s.records;
    if (s.recordsMeta) state.recordsMeta = s.recordsMeta;
    if (Array.isArray(s.diagLogs)) state.diagLogs = s.diagLogs.filter(row=>isListedLog(row?.key));
    if (s.diagLogsMeta) state.diagLogsMeta = s.diagLogsMeta;
    state.dataRegion = getRegion();
    return true;
  } catch (_) { return false; }
}
function clearAdminPersist() {
  try {
    Object.keys(localStorage).forEach((k) => {
      if (k.indexOf('admin_session_') === 0 || k.indexOf('admin_snap_') === 0) localStorage.removeItem(k);
    });
  } catch (_) {}
}
function clearAdminDataCache() {
  state.fleet = state.fleetRequest = state.fleetError = null;
  state.fleetTransfers = null;
  state.fleetUI = state.fleetFilter = state.fleetModal = state.fleetReportView = null;
  state.fleetDraft = state.fleetUploadDraft = state.fleetDispatchDraft = null;
  state.users = state.devices = state.binds = state.packages = state.records = null;
  state.recordsMeta = null;
  state.recordsLite = false;
  state.overviewSyncing = false;
  state._costWarm = false;
  state.agora = null;
  state.awsCost = null;
  state.diagLogs = state.diagLogsMeta = null;
  // 授权批次按区隔离；切区不清理会把旧区缓存当成当前区空/错列表
  state.licenseBatches = null;
  state.licenseSelectedId = '';
  state.licenseDevices = null;
  state.licenseDevicesBusy = false;
  state.licenseActivate = { deviceUid: '', code: '', busy: false };
  if (state.pay) {
    Object.assign(state.pay, {
      stats: null, orders: null, total: 0, fourG: null, selected: '', detail: null, offset: 0, err: '',
    });
  }
  state.logsAppUser = '';
  // keep logsSource
  state.q = '';
  state.deviceFilter = 'all';
  state.deviceSort = 'updated';
  state.deviceSortDir = 'desc';
  state.recDeviceId = '';
  state.upgrade = {
    deviceId: '', packageId: '', partition: '', busy: false, msg: '', err: '',
    tracking: false, progress: 0, status: '', statusText: '', detail: '',
  };
  resetUploadFile(state.upload);
  state.edit = null; state.confirm = null; state.logView = null; state.recPlay = null; try { destroyDash(); } catch (_) {}
  state.dataRegion = null;
}
/** 切区域：先登出旧池，再换配置，清内存，回登录（各区域 Cognito/AppSync/S3 独立） */
async function changeRegion(rc) {
  if (!rc || rc === getRegion()) return;
  try { iotDisconnect(); } catch (_) {}
  try { await signOut(); } catch (_) {}
  state.session = null;
  clearAdminDataCache();
  clearAdminPersist();
  setRegion(rc);
  warmupAuth();
  viewLogin();
}
function ensureDataRegionFresh() {
  const r = getRegion();
  if (state.dataRegion != null && state.dataRegion !== r) clearAdminDataCache();
  state.dataRegion = r;
}
function fa(cls) { return h('i', { class: 'fa-solid ' + cls }); }
function chip(text, cls, attrs) {
  const props = Object.assign({ class: 'chip ' + (cls || 'count') }, attrs || {});
  return h('span', props, text);
}
function statusTag(online) {
  return h('span', { class: 'status-tag ' + (online ? 'is-online' : 'is-offline') },
    h('span', { class: 'dot' }),
    online ? t('online') : t('offline'));
}
function toggleDeviceSort(key) {
  if (state.deviceSort === key) {
    state.deviceSortDir = state.deviceSortDir === 'desc' ? 'asc' : 'desc';
  } else {
    state.deviceSort = key;
    state.deviceSortDir = key === 'online' ? 'desc' : 'desc'; // 默认：在线优先 / 最近更新
  }
  render();
}
function sortTh(key, label) {
  const on = state.deviceSort === key;
  const arrow = on ? (state.deviceSortDir === 'desc' ? ' ↓' : ' ↑') : '';
  return h('button', {
    type: 'button',
    class: 'th-sort' + (on ? ' on' : ''),
    title: t('sortByCol'),
    onclick: () => toggleDeviceSort(key),
  }, label + arrow);
}
function fmt(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 解析设备 CloudRecord.dateTime（墙钟数字+Z）：按字面年月日时分秒当作本地时间，不做 UTC→本地偏移。 */
function parseCloudRecordWallClock(iso) {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?/);
  if (!m) {
    const d = new Date(iso || '');
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const ms = m[7] ? Number(String(m[7]).padEnd(3, '0').slice(0, 3)) : 0;
  return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], ms);
}
function fmtCloudRecord(iso) {
  if (!iso) return '—';
  const d = parseCloudRecordWallClock(iso);
  if (!d) return String(iso);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function cloudRecordDayKey(iso) {
  const d = parseCloudRecordWallClock(iso);
  if (!d) return 'other';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function cloudRecordRelTime(iso) {
  const d = parseCloudRecordWallClock(iso);
  if (!d) return '—';
  const sec = Math.max(0, Math.round((Date.now() - d.getTime()) / 1000));
  if (sec < 45) return t('logsJustNow');
  if (sec < 3600) return t('logsMinsAgo').replace('{n}', String(Math.max(1, Math.floor(sec / 60))));
  if (sec < 86400) return t('logsHoursAgo').replace('{n}', String(Math.floor(sec / 3600)));
  if (sec < 86400 * 7) return t('logsDaysAgo').replace('{n}', String(Math.floor(sec / 86400)));
  return fmtCloudRecord(iso);
}
function cardWhenCloudRecord(iso) {
  const abs = fmtCloudRecord(iso);
  const rel = cloudRecordRelTime(iso);
  const line = (rel && rel !== abs) ? rel : abs;
  return h('div', { class: 'logs-card-when', title: abs }, h('b', {}, line));
}

function shortId(id) {
  if (!id) return '—';
  const s = String(id);
  return s.length > 14 ? s.slice(0, 8) + '…' + s.slice(-4) : s;
}
function matchQ(fields) {
  const q = (state.q || '').trim().toLowerCase();
  if (!q) return true;
  return fields.some((f) => String(f || '').toLowerCase().includes(q));
}
function toast(msg, type = 'ok') {
  state.toast = { msg, type, t: Date.now() };
  render();
  setTimeout(() => {
    if (state.toast && Date.now() - state.toast.t >= 2800) { state.toast = null; render(); }
  }, 3000);
}
function copyText(text) {
  const s = String(text || '');
  if (!s) { toast(t('copyFail'), 'err'); return; }
  const ok = () => toast(t('copied'));
  const fail = () => toast(t('copyFail'), 'err');
  const fallback = () => {
    try {
      const ta = document.createElement('textarea');
      ta.value = s;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      const done = document.execCommand('copy');
      document.body.removeChild(ta);
      done ? ok() : fail();
    } catch (_) { fail(); }
  };
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    navigator.clipboard.writeText(s).then(ok).catch(fallback);
  } else {
    fallback();
  }
}
function mediaThumb(raw, opts) {
  const o = opts || {};
  const box = h('div', {
    class: 'thumb',
    style: {
      width: o.w || '56px', height: o.h || '40px', borderRadius: '8px',
      background: 'var(--fill-md)', overflow: 'hidden', display: 'inline-flex',
      alignItems: 'center', justifyContent: 'center', border: '1px solid var(--border)',
    },
  }, h('span', { class: 'faint', style: { fontSize: '10px' } }, '…'));
  if (!raw) return h('span', { class: 'faint' }, '—');
  const paint = (url) => {
    if (!url) return;
    const img = h('img', {
      src: url, alt: '',
      style: { width: '100%', height: '100%', objectFit: 'cover', cursor: 'pointer' },
      onclick: (e) => { e.stopPropagation(); window.open(url, '_blank'); },
      onerror: function () {
        this.style.display = 'none';
        if (typeof o.onError === 'function') o.onError();
      },
    });
    box.replaceChildren(img);
  };
  const s = String(raw).trim();
  // 非 S3 的 http(s) 直出，不等凭证
  if (/^https?:\/\//i.test(s) && !/amazonaws\.com/i.test(s)) {
    paint(s);
    return box;
  }
  resolvedCreds().then((c) => {
    const url = signS3MediaUrl(c, s, 3600);
    if (url) paint(url);
  }).catch(() => {
    // 无私有桶凭证时不退回裸 amazonaws（会 403）
  });
  return box;
}
// 与 App avatar_presets.dart 对齐：User.picture = "icon:<index>" 为内置头像，非 S3
// 图标名须存在于 device/css/all.min.css（FA6 free）
const AVATAR_PRESET_ICONS = [
  'fa-user', 'fa-face-smile', 'fa-face-grin', 'fa-face-laugh', 'fa-face-meh',
  'fa-face-grin-wide', 'fa-face-grin-stars', 'fa-paw', 'fa-robot', 'fa-android',
  'fa-face-smile', 'fa-face-laugh-beam', 'fa-rocket', 'fa-feather', 'fa-gamepad',
  'fa-star', 'fa-heart', 'fa-bolt', 'fa-camera', 'fa-shield-alt',
];
function avatarPresetFa(picture) {
  const m = String(picture || '').trim().match(/^icon:(\d+)$/i);
  if (!m) return null;
  const i = Number(m[1]);
  if (!Number.isFinite(i) || i < 0 || i >= AVATAR_PRESET_ICONS.length) return null;
  return AVATAR_PRESET_ICONS[i];
}
function isPresetAvatar(picture) { return !!avatarPresetFa(picture); }
function stableAvatarFa(u) {
  const s = String((u && (u.id || u.awsUserID || u.awsUserName || u.phoneNumber)) || 'x');
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0;
  return AVATAR_PRESET_ICONS[h % AVATAR_PRESET_ICONS.length];
}
function userCardMark(u) {
  const raw = (u && String(u.picture || '').trim()) || '';
  const paintPreset = (iconCls, title) => {
    const mark = h('div', { class: 'logs-card-mark user-avatar-preset', title: title || '' });
    mark.appendChild(fa(iconCls));
    return mark;
  };
  // 1) App 明确写入的 icon:N
  const preset = avatarPresetFa(raw);
  if (preset) return paintPreset(preset, raw);
  // 2) S3 / http 头像
  if (raw && !/^icon:/i.test(raw)) {
    const mark = h('div', { class: 'logs-card-mark has-thumb user-avatar-photo' });
    const box = mediaThumb(raw, {
      w: '72px', h: '72px',
      onError: () => {
        const fb = paintPreset(stableAvatarFa(u), 'avatar fallback');
        mark.replaceWith(fb);
      },
    });
    mark.appendChild(box);
    return mark;
  }
  // 3) 未设置 picture：按用户稳定映射预设图标（勿用手机号末两位当「头像」）
  return paintPreset(stableAvatarFa(u), 'preset-fallback');
}
function cardWhen(iso) {
  // 单行：近期相对时间，否则绝对时间（避免双行重复感）
  const abs = fmt(iso);
  const rel = logsRelTime(iso);
  const line = (rel && rel !== abs) ? rel : abs;
  return h('div', { class: 'logs-card-when', title: abs }, h('b', {}, line));
}
function copyable(text, title) {
  return h('span', {
    class: 'mono copy', title: title || text,
    onclick: (e) => { e.stopPropagation(); copyText(text); },
  }, shortId(text));
}
function inferPart(name) {
  const n = String(name || '').toLowerCase();
  if (!n) return '';
  if (n.includes('robot_all') || n.includes('_all_') || /(^|[._-])all([._-]|$)/.test(n)) return 'all';
  if (n.includes('website')) return 'website';
  if (n.includes('model')) return 'model';
  if (n.includes('config')) return 'config';
  if (n.includes('system')) return 'system';
  return '';
}
function inferVer(name) {
  const m = String(name || '').match(/v?(\d+\.\d+(?:\.\d+)?)/i);
  return m ? m[1] : '';
}
function looksRobot(name) {
  const n = String(name || '').toLowerCase();
  return n.startsWith('robot_') || n.includes('smartrobot')
    || ((n.endsWith('.tar.gz') || n.endsWith('.tgz')) && n.includes('robot'));
}
function idsMatch(a, b) {
  const x = String(a || '').trim();
  const y = String(b || '').trim();
  if (!x || !y) return false;
  if (x === y) return true;
  if (x.toLowerCase() === y.toLowerCase()) return true;
  const nx = x.toLowerCase().replace(/-/g, '');
  const ny = y.toLowerCase().replace(/-/g, '');
  if (nx && ny && nx === ny) return true;
  const sx = x.split(':').pop();
  const sy = y.split(':').pop();
  if (sx && sy && (sx !== x || sy !== y) && sx.toLowerCase().replace(/-/g, '') === sy.toLowerCase().replace(/-/g, '')) return true;
  return false;
}
function digitsOnly(s) {
  return String(s == null ? '' : s).replace(/\D/g, '');
}
/** 兼容 +86 / 86 前缀与纯 11 位手机号 */
function phonesMatch(a, b) {
  const da = digitsOnly(a);
  const db = digitsOnly(b);
  if (!da || !db) return false;
  if (da === db) return true;
  const strip86 = (d) => (d.length === 13 && d.indexOf('86') === 0 ? d.slice(2) : d);
  const na = strip86(da);
  const nb = strip86(db);
  return na === nb || da.endsWith(db) || db.endsWith(da);
}
function findUserRow(id) {
  if (!id || !state.users) return null;
  const raw = String(id).trim();
  if (!raw) return null;
  const dig = digitsOnly(raw);
  const lower = raw.toLowerCase();
  return (state.users || []).find((x) => x && (
    idsMatch(x.awsUserID, raw) || idsMatch(x.id, raw)
    || String(x.awsUserName || '').toLowerCase() === lower
    || String(x.email || '').toLowerCase() === lower
    || (dig && phonesMatch(x.phoneNumber, raw))
    || (dig && phonesMatch(x.awsUserName, raw))
  )) || null;
}
function mergeUsers(rows) {
  if (!rows || !rows.length) return;
  const cur = state.users || [];
  rows.forEach((row) => {
    if (!row || !row.id) return;
    if (cur.some((u) => u && u.id === row.id)) return;
    cur.push(row);
  });
  state.users = cur;
}
function userLabel(id, fallbackName) {
  const u = findUserRow(id);
  return (u && (u.awsUserName || u.email)) || fallbackName || '';
}
function ownerName(ownerUserId) {
  return userLabel(ownerUserId) || shortId(ownerUserId);
}
function bindUsersForDevice(deviceId) {
  // 云端 list 偶发 items 含 null，读 b.deviceId 会把设备页整页打挂
  return (state.binds || []).filter((b) => b && (b.deviceId === deviceId || (b.device && b.device.id === deviceId)));
}
function latestPackageForType(deviceType, preferPart) {
  const t = deviceType || 'smartRobot';
  const part = preferPart == null ? 'system' : preferPart;
  // packages 已按 upgradeOtaTime 新→旧排序
  const list = (state.packages || []).filter((p) => (p.upgradeDeviceType || 'smartRobot') === t && (isAppOtaType(t) || officialPackage(p)));
  if (!list.length) return null;
  if (part) {
    const hit = list.find((p) => (p.upgradeDevicePartion || 'system') === part);
    if (hit) return hit;
    if (!isAppOtaType(t)) return list.find(p=>p.upgradeDevicePartion==='all') || null;
  }
  return list[0];
}
/** OTA 页：无包/包失效/机型不匹配时，默认选该机型最新包（优先 system） */
function ensureDefaultUpgradeSelection() {
  const packages = state.packages || [];
  if (!packages.length) return;
  const ug = state.upgrade;
  const dev = (state.devices || []).find((d) => d.id === ug.deviceId);
  const dtype = resolveDeviceType(dev);
  const latest = latestPackageForType(dtype);
  const cur = packages.find((p) => p.id === ug.packageId);
  const typeOk = officialPackage(cur) && (cur.upgradeDeviceType || 'smartRobot') === dtype;
  if (!cur || !typeOk) {
    ug.packageId = ''; ug.partition = '';
    if (latest) {
      ug.packageId = latest.id;
      ug.partition = latest.upgradeDevicePartion || 'system';
    }
  }
}
function otaPhaseText(status, progress) {
  const st = String(status == null ? '' : status);
  const pr = Math.max(0, Math.min(100, Number(progress) || 0));
  if (st === '1' || st === '4' || st === 'IN_PROGRESS' || st === 'QUEUED') return `下载/准备中 ${pr}%`;
  if (st === '2') return `写入中 ${pr}%`;
  if (st === '3') return `重启服务中 ${pr}%`;
  if (st === '5' || st === 'FAILED' || st === 'REJECTED' || st === 'TIMED_OUT') return '升级失败';
  if (st === '6' || st === 'SUCCEEDED') return '升级成功';
  if (!st) return pr ? `升级中 ${pr}%` : t('waitingDevice');
  return `状态 ${st} · ${pr}%`;
}
function applyOtaPush(detail) {
  const d = detail || {};
  if (d.method !== 'updateRemoteOtaStatusCommand') return;
  const ug = state.upgrade;
  if (!ug.tracking) return;
  const target=state.devices?.find(dev=>dev.id===ug.deviceId);
  if (d.deviceUuid && d.deviceUuid!==(target?.uuid || target?.deviceUuid || ug.deviceId)) return;
  let p = d.params || {};
  if (p.remoteOtaStatus && typeof p.remoteOtaStatus === 'object') p = p.remoteOtaStatus;
  const progress = Number(p.progress);
  if (!Number.isNaN(progress)) ug.progress = Math.max(0, Math.min(100, progress));
  if (p.status != null && p.status !== '') ug.status = p.status;
  if (p.detail) ug.detail = String(p.detail);
  if (p.installDir) ug.detail = String(p.installDir);
  ug.statusText = otaPhaseText(ug.status, ug.progress);
  const st = String(ug.status);
  if (st === '5' || st === 'FAILED' || st === 'REJECTED' || st === 'TIMED_OUT') {
    ug.tracking = false;
    ug.busy = false;
    ug.err = '升级失败' + (ug.detail ? ('：' + ug.detail) : '');
    ug.msg = '';
    toast(ug.err, 'err');
  } else if (st === '6' || st === 'SUCCEEDED') {
    ug.tracking = false;
    ug.busy = false;
    ug.progress = 100;
    ug.msg = '升级成功' + (ug.detail ? (' · ' + ug.detail) : '');
    ug.err = '';
    ug.statusText = '升级成功';
    toast(ug.msg);
  } else {
    ug.msg = ug.statusText;
    ug.err = '';
  }
  if (state.tab === 'ota' || state.tab === 'devices') render();
}
if (!window.__adminOtaPushBound) {
  window.__adminOtaPushBound = true;
  window.addEventListener('iot-push', (ev) => {
    try { if (!applyFleetOtaPush(state,ev.detail)) applyOtaPush(ev.detail); } catch (e) { console.warn('[admin] ota push', e); }
  });
}
function resolveDeviceType(dev) {
  if (!dev) return 'smartRobot';
  const m = String(dev.model || '').toLowerCase();
  if (m.includes('ipc') || m.includes('camera')) return 'smartIpcamera';
  if (dev.deviceType != null) {
    const dt = String(dev.deviceType);
    if (dt === '1' || dt.toLowerCase().includes('ipc')) return 'smartIpcamera';
  }
  return 'smartRobot';
}

function topbar() {
  const u = state.session;
  const collapsed = !!state.sideCollapsed;
  return h('div', { class: 'topbar' },
    h('div', { class: 'in', style: { maxWidth: 'none' } },
      h('a', { class: 'brand', href: '../index.html#/devices' }, h('span', { class: 'b' }), t('brand')),
      h('button', {
        type: 'button',
        class: 'admin-side-toggle',
        title: collapsed ? t('sideExpand') : t('sideCollapse'),
        'aria-label': collapsed ? t('sideExpand') : t('sideCollapse'),
        'aria-expanded': collapsed ? 'false' : 'true',
        onclick: toggleSide,
      }, fa('fa-grip-lines')),
      h('span', { class: 'spacer' }),
      h('span', { class: 'muted', style: { fontSize: '13px', display: 'flex', alignItems: 'center', gap: '6px' } },
        fa('fa-user-shield'),
        (u && (u.account || (u.userRow && u.userRow.awsUserName) || u.email)) || ''),
      regionSwitcher(true, getRegion(), changeRegion),
      ...switcherBar(true).reverse(),
      h('a', { class: 'gbtn btn-sm', href: '../index.html#/devices', style: { textDecoration: 'none' } }, fa('fa-arrow-left'), ' ' + t('consoleLink')),
      h('button', { class: 'gbtn icon', title: t('logout'), onclick: async () => { iotDisconnect(); await signOut(); clearAdminPersist(); state.session = null; viewLogin(); } },
        fa('fa-right-from-bracket')),
    ),
  );
}

function toggleSide() {
  state.sideCollapsed = !state.sideCollapsed;
  try { localStorage.setItem('admin_side_collapsed', state.sideCollapsed ? '1' : '0'); } catch (_) {}
  render();
}

function shell(body) {
  const collapsed = !!state.sideCollapsed;
  const nav = h('div', { class: 'admin-nav' }, ...tabs().map((tb) => h('button', {
    class: state.tab === tb.id ? 'active' : '',
    title: tb.label,
    'aria-label': tb.label,
    onclick: () => goTab(tb.id),
  }, fa(tb.icon), h('span', { class: 'nav-label' }, tb.label))));
  const side = h('aside', { class: 'admin-side' }, nav);
  const toastEl = state.toast
    ? h('div', { class: 'toast-host' }, h('div', { class: 'toast ' + state.toast.type }, state.toast.msg))
    : null;
  const modal = state.recPlay ? renderRecPlay() : (state.confirm ? renderConfirm() : (state.vpnModal ? renderVpnModal() : (state.edit ? renderEdit() : (state.logView ? renderLogView() : null))));
  return mount(app, topbar(), h('div', { class: 'admin-shell' + (collapsed ? ' is-collapsed' : '') }, side, h('main', { class: 'admin-main' }, body)), toastEl, modal);
}

function goTab(id) {
  if (id !== 'fleet') state.openLogDiagnostics = false;
  state.tab = id;
  state.q = '';
  state._searchKeep = null;
  loadTab(id);
}

function remoteSearchQ() {
  return String(state.q || '').trim().toLowerCase();
}

function remoteDeviceRows() {
  const all = (state.devices || []).filter(Boolean);
  const q = remoteSearchQ();
  let rows = all.filter((d) => d && d.remoteHost);
  if (q) {
    rows = rows.filter((d) => {
      const hay = [d.name, d.id, d.uuid, d.remoteHost, d.model, d.firmware]
        .map((x) => String(x || '').toLowerCase());
      return hay.some((s) => s.includes(q));
    });
  }
  return rows;
}

function remoteOpsRows() {
  const q = remoteSearchQ();
  let rows = OPS_VPN_PEERS.slice();
  if (q) {
    rows = rows.filter((p) => {
      const hay = [p.name, p.host, p.note, p.role]
        .map((x) => String(x || '').toLowerCase());
      return hay.some((s) => s.includes(q));
    });
  }
  return rows;
}

function remoteDeviceCard(d) {
  const ip = String(d.remoteHost || '').trim();
  return h('div', { class: 'glass logs-card remote-device-card', style: { marginBottom: '10px' } },
    deviceCardMark(d),
    h('div', { class: 'logs-card-body' },
      h('div', { class: 'logs-card-code' }, d.name || shortId(d.id)),
      h('div', { class: 'logs-card-meta' },
        statusTag(!!d.online),
        h('span', {
          class: 'logs-chip', title: t('remoteSshOpenHint'),
          style: { cursor: 'pointer' },
          onclick: (e) => { e.stopPropagation(); openVpnModal({ kind: 'ssh', name: d.name || d.id, host: d.remoteHost, port: d.remoteSshPort || 22, user: 'root' }); },
        }, t('remoteSsh'), h('span', { class: 'clip' }, d.remoteHost + ':' + (d.remoteSshPort || 22))),
        d.remoteHttpPort
          ? h('span', {
              class: 'logs-chip', title: t('remoteHttpOpenHint'),
              style: { cursor: 'pointer' },
              onclick: (e) => { e.stopPropagation(); openRemoteWeb(d.remoteHost, d.remoteHttpPort, false); },
            }, t('remoteHttp'), h('span', { class: 'clip' }, d.remoteHost + ':' + d.remoteHttpPort))
          : null,
        ...remoteHttpsPorts(d).map((hp) => h('span', {
          class: 'logs-chip', title: t('remoteHttpsOpenHint'),
          style: { cursor: 'pointer' },
          onclick: (e) => { e.stopPropagation(); openRemoteWeb(d.remoteHost, hp, true); },
        }, t('remoteHttps'), h('span', { class: 'clip' }, d.remoteHost + ':' + hp))),
        ip ? h('span', {
          class: 'logs-chip mute is-copy',
          title: t('copy') + ': ' + ip,
          onclick: (e) => { e.stopPropagation(); copyText(ip); },
        }, t('remoteVpnIp'), h('span', { class: 'clip' }, ip), fa('fa-copy')) : null,
      ),
    ),
  );
}

function remoteOpsCard(p) {
  const ip = String((p && p.host) || '').trim();
  const mark = h('div', {
    class: 'logs-card-mark remote-ops-mark',
    title: t('remoteOpsPeer'),
  }, fa('fa-robot'));
  return h('div', { class: 'glass logs-card remote-ops-card', style: { marginBottom: '10px' } },
    mark,
    h('div', { class: 'logs-card-body' },
      h('div', { class: 'logs-card-code' }, p.name),
      h('div', { class: 'logs-card-meta' },
        h('span', { class: 'logs-chip' }, t('remoteOpsPeer')),
        ip ? h('span', {
          class: 'logs-chip mute is-copy',
          title: t('copy') + ': ' + ip,
          onclick: (e) => { e.stopPropagation(); copyText(ip); },
        }, t('remoteVpnIp'), h('span', { class: 'clip' }, ip), fa('fa-copy')) : null,
        p.note ? h('span', { class: 'logs-chip mute' }, p.note) : null,
      ),
    ),
  );
}

/** 远程页筛选：只重绘设备+运维列表，不销毁输入框。 */
function paintRemoteDeviceList(deviceRows) {
  const list = document.getElementById('remote-device-list');
  const opsList = document.getElementById('remote-ops-list');
  if (!list || !opsList) return false;
  const rows = deviceRows || remoteDeviceRows();
  const ops = remoteOpsRows();

  while (list.firstChild) list.removeChild(list.firstChild);
  if (!rows.length) {
    list.appendChild(h('div', { class: 'muted', style: { padding: '8px 0' } }, t('remoteDevicesEmpty')));
  } else {
    rows.forEach((d) => list.appendChild(remoteDeviceCard(d)));
  }

  while (opsList.firstChild) opsList.removeChild(opsList.firstChild);
  if (!ops.length) {
    opsList.appendChild(h('div', { class: 'muted', style: { padding: '8px 0' } }, t('remoteOpsEmpty')));
  } else {
    ops.forEach((p) => opsList.appendChild(remoteOpsCard(p)));
  }

  const count = document.getElementById('remote-device-count');
  if (count) count.textContent = t('remoteDeviceCount') + ' ' + rows.length;
  const heroCount = document.getElementById('remote-hero-count');
  if (heroCount) heroCount.textContent = String(rows.length) + ' ' + t('remoteDeviceCount');
  const heroOnline = document.getElementById('remote-hero-online');
  if (heroOnline) {
    const onlineN = rows.filter((d) => d.online).length;
    heroOnline.textContent = onlineN + ' ' + t('online');
  }
  return true;
}

function searchBox(ph) {
  // 用原生 input + .value，避免 h() setAttribute('value') 与受控重建打架。
  // 远程页走 paintRemoteDeviceList，其它页仍 render 但恢复焦点。
  const inp = document.createElement('input');
  inp.type = 'search';
  inp.className = 'admin-search-q';
  inp.placeholder = ph || '搜索…';
  inp.value = state.q || '';
  inp.autocomplete = 'off';
  inp.spellcheck = false;
  inp.style.minWidth = '200px';
  inp.style.flex = '1';
  let composing = false;
  const apply = () => {
    state.q = inp.value;
    if (state.tab === 'remote' && paintRemoteDeviceList(remoteDeviceRows())) return;
    state._searchKeep = { pos: inp.selectionStart ?? inp.value.length };
    render();
  };
  inp.addEventListener('compositionstart', () => { composing = true; });
  inp.addEventListener('compositionend', () => { composing = false; apply(); });
  inp.addEventListener('input', () => {
    if (composing) { state.q = inp.value; return; }
    apply();
  });
  return inp;
}

function restoreSearchFocus() {
  if (!state._searchKeep) return;
  const el = document.querySelector('input.admin-search-q');
  if (!el) return;
  el.focus();
  const pos = Math.min(state._searchKeep.pos ?? el.value.length, el.value.length);
  try { el.setSelectionRange(pos, pos); } catch (_) {}
}


function dismissAdminBoot() {
  const el = document.getElementById('admin-boot-overlay');
  document.documentElement.classList.remove('admin-booting');
  if (!el || el.classList.contains('admin-boot-done')) return;
  el.classList.add('admin-boot-done');
  el.setAttribute('aria-busy', 'false');
  setTimeout(() => { try { el.remove(); } catch (_) {} }, 480);
}

function overviewBump() {
  if (state.tab === 'overview') render();
}

async function waitForIdToken(ms) {
  const budget = Math.max(0, Number(ms) || 8000);
  const t0 = Date.now();
  while (!currentIdToken() && (Date.now() - t0) < budget) {
    await new Promise((r) => setTimeout(r, 120));
  }
  return !!currentIdToken();
}

function warmOverviewCosts() {
  if (state._costWarm) return;
  state._costWarm = true;
  (async () => {
    // 等 Cognito 会话落盘后再暖费用；总览只读 S3 缓存，绝不自动打 CE（慢且易限流）
    const ready = await waitForIdToken(10000);
    if (!ready) {
      if (!state.awsCost) {
        state.awsCost = {
          month:null, months:null,
          refreshedAt: '', source: 'none', err: '',
        };
      }
      overviewBump();
      return;
    }
    const jobs = [];
    if (!state.agora) jobs.push(loadAgora().catch(() => {}));
    if (!state.awsCost) jobs.push(loadAwsCost({ cacheOnly: true }).catch(() => {}));
    await Promise.allSettled(jobs);
    if (state.tab === 'overview' || state.tab === 'cloudsub' || state.tab === 'agora' || state.tab === 'aws') render();
  })();
}

async function loadOverviewTab() {
  const hadSnap = !!(state.users || state.devices || state.packages);
  state.loadingTab = !hadSnap;
  state.overviewSyncing = true;
  render();
  if (hadSnap) dismissAdminBoot();

  const devicesP = listAllDevices().then((d) => { state.devices = d; overviewBump(); return d; });
  const packagesP = listDeviceUpgrades().then((p) => { state.packages = p; overviewBump(); return p; });
  const usersP = listAllUsers().then((u) => { state.users = u; overviewBump(); return u; });

  const core = await Promise.allSettled([devicesP, packagesP]);
  const coreFails = core.filter((r) => r.status === 'rejected');
  if (coreFails.length === core.length) {
    throw (coreFails[0].reason || new Error('overview load failed'));
  }
  for (const r of coreFails) console.warn('[admin] overview core', r.reason);

  // 首屏关键数据到位：关 boot / 骨架，用户与费用后台继续
  state.loadingTab = false;
  state.overviewSyncing = !!hadSnap; // 有缓存时短暂保留「同步中」直到 users 也回
  persistAdminSnap();
  overviewBump();
  dismissAdminBoot();

  try {
    await usersP;
  } catch (e) {
    console.warn('[admin] overview users', e);
    if (!state.users) state.users = [];
    overviewBump();
  }
  state.overviewSyncing = false;
  persistAdminSnap();
  overviewBump();

  // 授权批次：不挡首屏，后台补宫格
  listAllLicenseBatches().then((b) => {
    state.licenseBatches = b || [];
    overviewBump();
  }).catch((e) => {
    console.warn('[admin] overview license', e);
    if (!state.licenseBatches) state.licenseBatches = [];
    overviewBump();
  });
  refreshOverviewSecondary();
  warmOverviewCosts();
}

async function refreshAll() {
  clearAdminDataCache();
  state.dataRegion = getRegion();
  await loadTab(state.tab);
  toast(t('dataRefreshed'));
}

async function ensure(kind, opts) {
  if (kind === 'users') {
    if (!state.users) state.users = await listAllUsers();
    if (!state.logShipAllowlist) {
      try { state.logShipAllowlist = await getOpsLogShipAllowlist(); }
      catch (_) { state.logShipAllowlist = { row: null, people: [] }; }
    }
  }
  if (kind === 'devices') {
    if (!state.devices) {
      try {
        state.devices = await listAllDevices();
      } catch (e) {
        state.devices = [];
        throw e;
      }
    }
    if (!(opts && opts.lite)) {
      if (!state.binds) {
        try { state.binds = await listAllDeviceUsers(); } catch (_) { state.binds = []; }
      }
      if (!state.users) {
        try { state.users = await listAllUsers(); } catch (_) {}
      }
    }
  }
  if (kind === 'packages' && !state.packages) state.packages = await listDeviceUpgrades();
  if (kind === 'records' && (state.records == null || state.recordsLite)) await loadRecords();
  if (kind === 'diagLogs' && state.diagLogs == null) await loadDiagLogs();
  if (kind === 'licenseBatches' && !state.licenseBatches) {
    state.licenseBatches = await listAllLicenseBatches();
  }
}


/** 设备 CloudRecord.dateTime = 本地墙钟数字 + 后缀 Z（非真 UTC，见 MediaPipelineService）。
 * 管理台 between 若用 Date.toISOString()（真 UTC），东八区下午会把「今天」记录滤成未来。
 * 查询窗口改用「浏览器本地墙钟格式化为 …Z」，与设备约定对齐。 */
function cloudRecordWallClockIso(d = new Date()) {
  const p2 = (n) => String(n).padStart(2, '0');
  const p3 = (n) => String(n).padStart(3, '0');
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}T${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}.${p3(d.getMilliseconds())}Z`;
}

async function loadRecords(opts) {
  const o = opts || {};
  const append = !!o.append && Array.isArray(state.records);
  const days = Math.max(1, Number(state.recDays) || 7);
  const end = new Date();
  const start = new Date(Date.now() - days * 864e5);
  // end +1min 缓冲时钟偏差；起止均用墙钟+Z，对齐设备写入
  const endQ = new Date(end.getTime() + 60e3);
  const filter = { and: [{ dateTime: { between: [cloudRecordWallClockIso(start), cloudRecordWallClockIso(endQ)] } }] };
  if (state.recDeviceId.trim()) filter.and.push({ deviceID: { eq: state.recDeviceId.trim() } });
  const token = append && state.recordsMeta ? (state.recordsMeta.nextToken || null) : null;
  if (append && !token) return;
  const res = await listCloudRecordsAdmin({
    filter, limit: 50, maxPages: 1, nextToken: token,
  });
  // 续页时按 id 去重，避免 token 边界重复
  if (append) {
    const seen = new Set((state.records || []).map((r) => r && r.id).filter(Boolean));
    const extra = (res.items || []).filter((r) => r && r.id && !seen.has(r.id));
    state.records = (state.records || []).concat(extra);
  } else {
    state.records = res.items;
  }
  state.recordsMeta = res;
  state.recordsLite = false;
}

// 缓存只用于首屏展示。总览和自升级共用启动时的登录恢复，避免重复请求 Cognito。
let restoringSession = null;
let tabLoadId = 0;

async function refreshOverviewSecondary() {
  // 总览只要数量感：少页即可；完整列表进「云录像」Tab 再拉
  try {
    const days = Math.max(1, Number(state.recDays) || 7);
    const end = new Date();
    const start = new Date(Date.now() - days * 864e5);
    const endQ = new Date(end.getTime() + 60e3);
    const filter = { and: [{ dateTime: { between: [cloudRecordWallClockIso(start), cloudRecordWallClockIso(endQ)] } }] };
    if (state.recDeviceId.trim()) filter.and.push({ deviceID: { eq: state.recDeviceId.trim() } });
    const res = await listCloudRecordsAdmin({ filter, limit: 50, maxPages: 1 });
    state.records = res.items;
    state.recordsMeta = res;
    state.recordsLite = true;
  } catch (_) { if (!state.records) state.records = []; }
  if (state.tab === 'overview') render();
  if (restoringSession) await restoringSession;
  if (!state.session) return;
  try { await loadDiagLogs(); } catch (_) { if (!state.diagLogs) state.diagLogs = []; }
  persistAdminSnap();
  if (state.tab === 'overview' || state.tab === 'logs') render();
}

function resumeVerification() {
  if (!document.hidden && state.fleetRequest) watchTests(state,render);
}
window.addEventListener('online',resumeVerification);
window.addEventListener('pageshow',resumeVerification);
document.addEventListener('visibilitychange',resumeVerification);

async function loadTab(id) {
  ensureDataRegionFresh();
  state.loadingTab = true;
  state._err = '';
  const loadId = ++tabLoadId;
  if (id === 'fleet') {
    state.fleet = state.fleetRequest = state.fleetError = null;
  }
  render();
  try {
    if (id === 'overview') {
      await loadOverviewTab();
    } else if (id === 'users') await ensure('users');
    else if (id === 'devices') { await ensure('devices'); await ensure('packages'); }
    else if (id === 'remote') { await ensure('devices', { lite: true }); }
    else if (id === 'records') { await ensure('devices'); await ensure('records'); }
    else if (id === 'ota') { await ensure('devices'); await ensure('packages'); }
    else if (id === 'fleet') {
      if (restoringSession) await restoringSession;
      const session = state.session;
      const active = () => session && session === state.session && state.tab === 'fleet' && loadId === tabLoadId;
      if (!active()) return;
      try { await ensure('users'); } catch (_) { if (!state.users) state.users = []; }
      if (!active()) return;
      try { await ensure('devices'); } catch (_) { if (!state.devices) state.devices = []; }
      if (!active()) return;
      await loadFleetState(state, () => { if (active()) render(); });
    } else if (id === 'logs') {
      try { await ensure('users'); } catch (_) { if (!state.users) state.users = []; }
      await ensure('diagLogs');
      await hydrateLogUsers();
    } else if (id === 'license') {
      await ensure('licenseBatches');
      if (state.licenseSelectedId) await loadLicenseDevices(state.licenseSelectedId);
    } else if (id === 'pay') {
      await loadPay();
    } else if (id === 'cloudsub' || id === 'agora' || id === 'aws') {
      // 兼容旧 hash；统一走云订阅。进入即并行拉声网 + 亚马逊，页内显示 loading
      if (id === 'agora') state.cloudSubScope = 'agora';
      if (id === 'aws') state.cloudSubScope = 'amazon';
      if (state.tab !== 'cloudsub') state.tab = 'cloudsub';
      state.loadingTab = true;
      render();
      const settled = await Promise.allSettled([loadAgora(), loadAwsCost()]);
      const fails = settled.filter((r) => r.status === 'rejected');
      if (fails.length === settled.length) {
        const msg = (fails[0].reason && fails[0].reason.message) || String(fails[0].reason || 'load fail');
        throw new Error(msg);
      }
      for (const r of fails) console.warn('[cloudsub]', r.reason);
    }
  } catch (e) {
    console.error('[admin]', id, e);
    state._err = (e && e.message) || String(e);
    toast(state._err, 'err');
  } finally {
    if (id === 'overview') state.overviewSyncing = false;
    if (id !== 'fleet' || loadId === tabLoadId) {
      state.loadingTab = false;
      render();
    }
  }
}

function tableWrap(headers, rows) {
  if (!rows.length) return emptyState('无匹配数据');
  return h('div', { class: 'glass admin-table-wrap' },
    h('table', { class: 'admin-table' },
      h('thead', {}, h('tr', {}, ...headers.map((x) => h('th', {}, x)))),
      h('tbody', {}, ...rows.map((cells) => h('tr', {}, ...cells.map((c) => h('td', {}, c))))),
    ),
  );
}

function viewOverview() {
  const pendingCore = state.loadingTab && state.devices == null;
  const pendingUsers = state.users == null;
  const pendingPkgs = state.packages == null;
  const pendingRec = state.records == null;
  const pendingLogs = state.diagLogs == null;
  const pendingAws = !state.awsCost;
  const pendingAgora = !state.agora;
  const pendingLic = state.licenseBatches == null;
  const licBatches = state.licenseBatches || [];
  const licN = licBatches.length;
  const licUsed = licBatches.reduce((n, b) => n + Number((b && b.usedCount) || 0), 0);
  const licActive = licBatches.filter((b) => String((b && b.status) || 'active') === 'active').length;
  const skel = () => h('span', { class: 'admin-skel', 'aria-hidden': 'true' }, ' ');
  const num = (n, pending) => (pending ? skel() : String(n));
  const u = (state.users || []).length;
  const d = (state.devices || []).length;
  const online = (state.devices || []).filter((x) => x.online).length;
  const p = (state.packages || []).length;
  const r = (state.records || []).length;
  const trunc = state.recordsMeta && state.recordsMeta.truncated;
  const logsN = (state.diagLogs || []).length;
  const logsTrunc = state.diagLogsMeta && state.diagLogsMeta.truncated;
  const pkgs = state.packages || [];
  const latest = pkgs.find((x) => officialPackage(x)) || pkgs.find(x=>isAppOtaType(x.upgradeDeviceType));
  const appN = pkgs.filter((x) => isAppOtaType(x.upgradeDeviceType)).length;
  const rc = getRegion();
  const mod = (icon, extraCls, k, v, s, onClick) => h('button', {
    type: 'button',
    class: 'logs-source' + (extraCls || ''),
    onclick: onClick,
  },
    h('span', { class: 'logs-source-ico' }, fa(icon)),
    h('span', { class: 'k' }, k),
    h('span', { class: 'v num' }, typeof v === 'string' || typeof v === 'number' ? String(v) : v),
    h('span', { class: 's' }, s),
  );
  return h('div', { class: 'overview-page logs-page' },
    state._err ? h('div', { class: 'admin-msg err' }, state._err) : null,
    h('div', { class: 'glass logs-hero' },
      h('div', {},
        h('div', { class: 'logs-kicker' }, t('overviewEyebrow')),
        h('h1', {}, t('overview')),
        h('div', { class: 'logs-hero-sub' }, t('overviewSub')),
        h('div', { class: 'logs-hero-meta' },
          chip(regionLabel(rc)),
          pendingCore ? chip(t('loading')) : chip(online + ' ' + t('online'), 'stat-online'),
          (state.loadingTab || state.overviewSyncing)
            ? h('span', { class: 'overview-sync-chip' }, h('span', { class: 'spin' }), t('loading'))
            : null,
        ),
      ),
      h('div', { class: 'logs-source-grid' },
        h('button', {
          type: 'button',
          class: 'logs-source on',
          onclick: () => { state.deviceFilter = 'online'; goTab('devices'); },
        },
          h('span', { class: 'logs-source-ico' }, fa('fa-wifi')),
          h('span', { class: 'k' }, t('onlineCount')),
          h('span', { class: 'v num' }, num(online, pendingCore)),
          h('span', { class: 's' }, pendingCore ? t('loading') : (d ? (online + ' / ' + d + ' ' + t('devicesCount')) : t('devicesEmpty'))),
        ),
        h('button', {
          type: 'button',
          class: 'logs-source is-device' + (latest ? ' on' : ''),
          onclick: () => { if (state.upload && state.upload.busy) { toast(t('otaUploadLock'), 'err'); return; } state.otaScope = 'device'; goTab('ota'); },
        },
          h('span', { class: 'logs-source-ico' }, fa('fa-rocket')),
          h('span', { class: 'k' }, t('overviewLatestPkg')),
          h('span', { class: 'v num' }, pendingPkgs ? skel() : (latest ? ('v' + otaVersionLabel(latest)) : '—')),
          h('span', { class: 's' }, pendingPkgs ? t('loading') : (latest
            ? ((latest.upgradeDeviceType || '') + (latest.upgradeOtaTime ? ' · ' + logsRelTime(latest.upgradeOtaTime) : ''))
            : t('overviewNoPkg'))),
        ),
      ),
    ),
    h('div', { class: 'logs-source-grid ov-mosaic' },
      mod('fa-user', '', t('tabUsers'), pendingUsers ? skel() : u, pendingUsers ? t('loading') : t('usersCount'), () => goTab('users')),
      mod('fa-robot', '', t('tabDevices'), pendingCore ? skel() : d, pendingCore ? t('loading') : t('devicesCount'), () => { state.deviceFilter = 'all'; goTab('devices'); }),
      mod('fa-key', '', t('tabLicense'), pendingLic ? skel() : licN, pendingLic ? t('loading') : (String(licActive) + ' / ' + String(licN) + ' · ' + t('licenseUsedSum') + ' ' + String(licUsed)), () => goTab('license')),
      mod('fa-file-lines', '', t('tabLogs'), pendingLogs ? skel() : (logsN + (logsTrunc ? '+' : '')), pendingLogs ? t('loading') : t('logsCount'), () => goTab('logs')),
      mod('fa-cloud', ' is-device', t('tabRecords'), pendingRec ? skel() : (r + (trunc ? '+' : '')), pendingRec ? t('loading') : t('recordsCount'), () => goTab('records')),
      mod('fa-rocket', ' is-device', t('tabOta'), pendingPkgs ? skel() : p, pendingPkgs ? t('loading') : t('pkgsCount'), () => { if (state.upload && state.upload.busy) { toast(t('otaUploadLock'), 'err'); return; } state.otaScope = 'device'; goTab('ota'); }),
      mod('fa-mobile-alt', '', t('otaScopeApp'),
        pendingPkgs ? skel() : appN,
        pendingPkgs ? t('loading') : t('pkgsCount'), () => { if (state.upload && state.upload.busy) { toast(t('otaUploadLock'), 'err'); return; } state.otaScope = 'app'; goTab('ota'); }),
      mod('fa-dollar-sign', ' on', t('overviewAwsCost'),
        pendingAws ? skel() : ((state.awsCost && state.awsCost.month) ? fmtUsd(state.awsCost.month.totalUsd) : '—'),
        pendingAws ? t('loading') : t('tabAws'), () => { state.cloudSubScope = 'amazon'; goTab('cloudsub'); }),
      mod('fa-tower-broadcast', '', t('overviewAgoraCost'),
        pendingAgora ? skel() : ((state.agora && state.agora.accountSec)
          ? fmtUsd(((Math.max(0, (state.agora.accountMinutes || 0) - (state.agora.quota || AGORA_QUOTA_DEFAULT))) / 1000) * 0.99)
          : '—'),
        pendingAgora ? t('loading') : t('tabAgora'), () => { state.cloudSubScope = 'agora'; goTab('cloudsub'); }),
    ),
    h('div', { class: 'glass ota-panel' },
      h('h3', {}, h('span', { class: 'logs-source-ico' }, fa('fa-bolt')), t('commonOps')),
      latest
        ? h('div', { class: 'ota-latest' },
            h('div', { class: 'faint', style: { fontSize: '11px', fontWeight: '800', letterSpacing: '.08em', textTransform: 'uppercase' } }, t('overviewLatestPkg')),
            h('div', { class: 'v' }, 'v' + otaVersionLabel(latest)),
            h('div', { class: 's' },
              (latest.upgradeDeviceType || '') + ' · ' + (latest.upgradeDevicePartion || '') + ' · ' + (latest.upgradeDescribe || '')),
          )
        : h('div', { class: 'ota-latest' }, h('div', { class: 's' }, t('overviewNoPkg'))),
      h('div', { class: 'row-actions', style: { marginTop: '14px' } },
        h('button', { class: 'gbtn primary', onclick: () => goTab('devices') }, fa('fa-rocket'), ' ' + t('upgradeDevices')),
        h('button', { class: 'gbtn', onclick: () => goTab('ota') }, fa('fa-upload'), ' ' + t('uploadPkg')),
        h('button', { class: 'gbtn', onclick: () => refreshAll() }, fa('fa-rotate'), ' ' + t('refresh')),
      ),
    ),
  );
}

function studioSearch(ph) {
  const wrap = h('div', { class: 'logs-search' }, fa('fa-magnifying-glass'));
  wrap.appendChild(searchBox(ph));
  return wrap;
}
function studioGroups(items, timeFn, limit, dayKeyFn) {
  const keyOf = (typeof dayKeyFn === 'function') ? dayKeyFn : logsDayKey;
  const groups = [];
  (items || []).slice(0, limit || 500).forEach((it) => {
    const key = keyOf(timeFn(it));
    const last = groups[groups.length - 1];
    if (!last || last.key !== key) groups.push({ key, items: [it] });
    else last.items.push(it);
  });
  return groups;
}
function studioEmpty(icon, title, hint) {
  return h('div', { class: 'glass logs-empty' },
    fa(icon), h('h2', {}, title), hint ? h('p', {}, hint) : null);
}
function studioStream(groups, renderItem) {
  return h('div', { class: 'logs-stream' },
    ...groups.map((g) => h('section', { class: 'logs-day' },
      h('div', { class: 'logs-day-h' }, logsDayLabel(g.key) + ' · ' + g.items.length),
      ...g.items.map(renderItem),
    )));
}

function _normPhoneId(v) {
  const s = String(v || '').trim().toLowerCase();
  const d = s.replace(/[^0-9]/g, '');
  if (d.startsWith('86') && d.length === 13) return d.slice(2);
  return s;
}

function _isUserInLogShipAllowlist(u) {
  const people = (state.logShipAllowlist && state.logShipAllowlist.people) || [];
  const cands = [u.phoneNumber, u.email, u.awsUserID, u.awsUserName]
    .map(_normPhoneId)
    .filter(Boolean);
  return people.some((p) => p && p.enabled !== false && cands.includes(_normPhoneId(p.id)));
}

async function toggleUserLogShipAllowlist(u) {
  const cur = state.logShipAllowlist || { row: null, people: [] };
  const people = (cur.people || []).slice();
  const cands = [u.phoneNumber, u.email, u.awsUserID, u.awsUserName]
    .map(_normPhoneId)
    .filter(Boolean);
  const exists = people.some((p) => p && p.enabled !== false && cands.includes(_normPhoneId(p.id)));
  let next;
  if (exists) {
    next = people.filter((p) => !p || !cands.includes(_normPhoneId(p.id)));
  } else {
    const id = String(u.phoneNumber || u.email || u.awsUserID || u.awsUserName || '').trim();
    if (!id) return;
    next = people.filter((p) => p && _normPhoneId(p.id) !== _normPhoneId(id));
    next.push({ id, enabled: true, note: u.awsUserName || u.email || '' });
  }
  try {
    state.logShipAllowlist = await saveOpsLogShipAllowlist(cur.row, next);
    render();
  } catch (e) {
    state._err = 'LogShip 白名单保存失败: ' + (e.message || e);
    render();
  }
}

function viewUsers() {
  let rows = (state.users || []).filter((u) => u && matchQ([u.awsUserName, u.email, u.phoneNumber, u.id, u.awsUserID, u.region]));
  rows = rows.slice().sort((a, b) => {
    const ta = Date.parse(a.updatedAt || a.createdAt || '') || 0;
    const tb = Date.parse(b.updatedAt || b.createdAt || '') || 0;
    return tb - ta;
  });
  const latest = rows[0];
  const stream = state.loadingTab || !state.users
    ? loading('…')
    : (!rows.length
      ? studioEmpty('fa-user', t('usersEmpty'), t('usersEmptyHint'))
      : studioStream(studioGroups(rows, (u) => u.updatedAt || u.createdAt), (u) => {
          const name = u.awsUserName || u.email || shortId(u.id);
          const copyChip = (label, value, short) => {
            const v = String(value || '');
            if (!v) return null;
            return h('span', {
              class: 'logs-chip mute is-copy',
              title: t('copy') + ': ' + v,
              onclick: (e) => { e.stopPropagation(); copyText(v); },
            },
              label ? (label + ' ') : null,
              h('span', { class: 'clip' }, short ? shortId(v) : v),
              fa('fa-copy'),
            );
          };
          return h('article', {
            class: 'glass logs-card user-row',
            onclick: () => openEditUser(u),
          },
            userCardMark(u),
            h('div', { class: 'logs-card-body' },
              h('button', {
                type: 'button',
                class: 'logs-card-code is-copy',
                title: t('copy') + ': ' + name,
                onclick: (e) => { e.stopPropagation(); copyText(name); },
              }, name, fa('fa-copy')),
              h('div', { class: 'logs-card-meta' },
                copyChip('', u.email, false),
                copyChip('', u.phoneNumber, false),
                u.region ? h('span', { class: 'logs-chip' }, u.region) : null,
                _isUserInLogShipAllowlist(u)
                  ? h('span', { class: 'logs-chip ok' }, 'LogShip 白名单')
                  : null,
                copyChip('ID', u.id, true),
                copyChip('Cognito', u.awsUserID, true),
              ),
            ),
            h('div', { class: 'logs-card-side' },
              cardWhen(u.updatedAt || u.createdAt),
              h('div', { class: 'row-actions', onclick: (e) => e.stopPropagation() },
                h('button', {
                  class: 'gbtn icon btn-sm' + (_isUserInLogShipAllowlist(u) ? ' primary' : ''),
                  title: _isUserInLogShipAllowlist(u) ? '移出日志上传白名单' : '加入日志上传白名单',
                  'aria-label': 'LogShip',
                  onclick: () => toggleUserLogShipAllowlist(u),
                }, fa('fa-cloud-arrow-up')),
                h('button', { class: 'gbtn icon btn-sm', title: t('edit'), 'aria-label': t('edit'), onclick: () => openEditUser(u) }, fa('fa-pen')),
                h('button', { class: 'gbtn icon btn-sm danger', title: t('delete'), 'aria-label': t('delete'), onclick: () => askDeleteUser(u) }, fa('fa-trash')),
              ),
            ),
          );
        }));
  return h('div', { class: 'users-page logs-page' },
    h('div', { class: 'glass logs-hero' },
      h('div', {},
        h('div', { class: 'logs-kicker' }, t('usersEyebrow')),
        h('h1', {}, t('users')),
        h('div', { class: 'logs-hero-sub' }, t('usersSub')),
        h('div', { class: 'logs-hero-meta' }, chip(String(rows.length) + ' ' + t('usersCount'))),
      ),
      h('div', { class: 'logs-source-grid' },
        h('div', { class: 'logs-source on info' },
          h('span', { class: 'logs-source-ico' }, fa('fa-user')),
          h('span', { class: 'k' }, t('usersCount')),
          h('span', { class: 'v num' }, String((state.users || []).length)),
          h('span', { class: 's' }, getRegion().toUpperCase()),
        ),
        h('div', { class: 'logs-source info' },
          h('span', { class: 'logs-source-ico' }, fa('fa-clock')),
          h('span', { class: 'k' }, t('logsLatest')),
          h('span', { class: 'v num' }, latest ? shortId(latest.awsUserName || latest.email || latest.id) : '—'),
          h('span', { class: 's' }, latest ? logsRelTime(latest.updatedAt || latest.createdAt) : '—'),
        ),
      ),
    ),
    h('div', { class: 'glass logs-dock' },
      studioSearch(t('searchUsers')),
      h('button', { class: 'gbtn btn-sm', onclick: async () => {
        state.users = null; state.logShipAllowlist = null; state._err = '';
        await loadTab('users');
      } }, fa('fa-rotate'), ' ' + t('refresh')),
    ),
    state._err ? h('div', { class: 'admin-msg err' }, state._err) : null,
    stream,
  );
}

function deviceCardMark(d) {
  const raw = d._pictureRaw || d.picture || (d.raw && d.raw.devicePicture) || '';
  const mark = h('div', {
    class: 'logs-card-mark dev-thumb' + (raw ? ' has-thumb' : '') + (d.online ? ' is-on' : ' is-off'),
  });
  if (raw) mark.appendChild(mediaThumb(raw, { w: '112px', h: '72px' }));
  else mark.appendChild(fa(otaPkgIcon(resolveDeviceType(d))));
  return mark;
}



function openRemoteWeb(host, port, tls) {
  const hst = String(host || '').trim();
  const p = Number(port) || (tls ? 100 : 90);
  if (!hst) { toast(t('remoteNeedHost'), 'err'); return; }
  window.open((tls ? 'https' : 'http') + '://' + hst + ':' + p + '/', '_blank', 'noopener');
}

function remoteHttpsPorts(d) {
  const out = [];
  const primary = Number(d && d.remoteHttpsPort) || (d && d.remoteHost ? 100 : 0);
  const alt = Number(d && d.remoteHttpsAltPort) || (d && d.remoteHost ? 443 : 0);
  if (primary > 0) out.push(primary);
  if (alt > 0 && alt !== primary) out.push(alt);
  return out;
}

function buildWebSshUrl(user, host, port) {
  const u = String(user || 'root').trim() || 'root';
  const hst = String(host || '').trim();
  const p = String(Number(port) || 22);
  const target = u + '@' + hst;
  // ttyd 需 -a；每个 arg= 追加到 ssh argv（勿把整条命令塞进单个 arg）
  const args = [
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'UserKnownHostsFile=/dev/null',
    '-p', p,
    target,
  ];
  return WG_WEBSSH + '/?' + args.map((a) => 'arg=' + encodeURIComponent(a)).join('&');
}

function openVpnModal(opts) {
  const kind = opts.kind === 'http' ? 'http' : 'ssh';
  const host = String(opts.host || '');
  const port = Number(opts.port || (kind === 'ssh' ? 22 : 90)) || 0;
  const user = opts.user || 'root';
  state.vpnModal = {
    kind,
    name: opts.name || '',
    host,
    port,
    user,
    tls: !!opts.tls,
    session: 1,
    fullscreen: false,
    liveUrl: kind === 'ssh' ? buildWebSshUrl(user, host, port) : '',
    boot: kind === 'ssh' ? 'connecting' : 'ready',
    bootStep: 0,
    _frameLoaded: false,
    _bootArmed: 0,
  };
  render();
}


function paintSshBootSteps(step) {
  document.querySelectorAll('.ssh-boot-step').forEach((li, i) => {
    li.classList.toggle('is-done', step > i);
    li.classList.toggle('is-on', step === i);
    const mark = li.querySelector('.ssh-boot-step-mark');
    if (!mark) return;
    if (step > i) {
      mark.innerHTML = '<i class="fa-solid fa-check"></i>';
    } else if (!mark.querySelector('.ssh-boot-step-dot') && !mark.querySelector('.fa-check')) {
      mark.innerHTML = '<span class="ssh-boot-step-dot"></span>';
    } else if (step <= i && mark.querySelector('.fa-check')) {
      mark.innerHTML = '<span class="ssh-boot-step-dot"></span>';
    }
  });
  const live = document.querySelector('.ssh-chrome-live');
  if (live) {
    live.classList.add('is-boot');
    live.textContent = t('remoteSshBootTitle');
  }
}

function finishSshBoot(sess) {
  if (!state.vpnModal || state.vpnModal.session !== sess) return;
  if (state.vpnModal.boot === 'ready') return;
  state.vpnModal.boot = 'ready';
  const el = document.querySelector('.ssh-boot');
  const live = document.querySelector('.ssh-chrome-live');
  if (live) {
    live.classList.remove('is-boot');
    live.textContent = t('tabRemote');
  }
  if (el) {
    el.classList.add('is-out');
    setTimeout(() => {
      if (!state.vpnModal || state.vpnModal.session !== sess) return;
      // 只拆遮罩，避免 render() 重建 iframe 打断已连上的 SSH
      el.remove();
    }, 320);
  }
}

function armSshBoot(m) {
  // 步进只改遮罩 DOM，禁止 render()——否则 iframe 重挂载会反复重连。
  if (!m || m.boot === 'ready' || m._bootArmed === m.session) return;
  m._bootArmed = m.session;
  const sess = m.session;
  setTimeout(() => {
    if (!state.vpnModal || state.vpnModal.session !== sess || state.vpnModal.boot === 'ready') return;
    state.vpnModal.bootStep = 1;
    paintSshBootSteps(1);
  }, 650);
  setTimeout(() => {
    if (!state.vpnModal || state.vpnModal.session !== sess || state.vpnModal.boot === 'ready') return;
    state.vpnModal.bootStep = 2;
    paintSshBootSteps(2);
  }, 1600);
  setTimeout(() => {
    if (!state.vpnModal || state.vpnModal.session !== sess) return;
    if (state.vpnModal.boot === 'ready') return;
    if (state.vpnModal._frameLoaded) finishSshBoot(sess);
  }, 5200);
  setTimeout(() => finishSshBoot(sess), 14000);
}

function sshBootOverlay(m, target) {
  if (!m || m.boot === 'ready') return null;
  const step = Number(m.bootStep) || 0;
  const items = [
    t('remoteSshBootRelay'),
    t('remoteSshBootTunnel'),
    t('remoteSshBootAuth'),
  ];
  return h('div', {
    class: 'ssh-boot',
    role: 'status',
    'aria-live': 'polite',
    'aria-busy': 'true',
  },
    h('div', { class: 'ssh-boot-scan', 'aria-hidden': 'true' }),
    h('div', { class: 'ssh-boot-grid', 'aria-hidden': 'true' }),
    h('div', { class: 'ssh-boot-core' },
      h('div', { class: 'ssh-boot-orbit', 'aria-hidden': 'true' },
        h('span', { class: 'ssh-boot-orbit-ring' }),
        h('span', { class: 'ssh-boot-orbit-ring delay' }),
        h('span', { class: 'ssh-boot-orbit-dot' }),
        h('span', { class: 'ssh-boot-orbit-pulse' }),
      ),
      h('div', { class: 'ssh-boot-kicker' }, t('tabRemote')),
      h('div', { class: 'ssh-boot-title' }, t('remoteSshBootTitle')),
      h('div', { class: 'ssh-boot-target' },
        h('span', { class: 'ssh-boot-target-label' }, 'SSH'),
        h('code', {}, target || '—'),
      ),
      h('ul', { class: 'ssh-boot-steps' },
        ...items.map((label, i) => {
          const done = step > i;
          const on = step === i;
          return h('li', {
            class: 'ssh-boot-step' + (done ? ' is-done' : '') + (on ? ' is-on' : ''),
          },
            h('span', { class: 'ssh-boot-step-mark', 'aria-hidden': 'true' },
              done ? h('i', { class: 'fa-solid fa-check' }) : h('span', { class: 'ssh-boot-step-dot' })),
            h('span', { class: 'ssh-boot-step-txt' }, label),
          );
        }),
      ),
      h('div', { class: 'ssh-boot-meter', 'aria-hidden': 'true' }, h('i')),
      h('p', { class: 'ssh-boot-hint' }, t('remoteSshBootWait')),
      h('button', {
        type: 'button',
        class: 'ssh-boot-enter',
        onclick: () => finishSshBoot(m.session),
      }, t('remoteSshBootEnter')),
    ),
  );
}

function renderVpnModal() {
  const m = state.vpnModal;
  if (!m) return null;
  const close = () => { state.vpnModal = null; render(); };
  const hostInput = (extraClass) => h('input', {
    class: 'ginput' + (extraClass ? ' ' + extraClass : ''), value: m.host,
    spellcheck: false, autocomplete: 'off',
    oninput: (e) => { m.host = e.target.value; },
  });
  const portInput = (extraClass) => h('input', {
    class: 'ginput' + (extraClass ? ' ' + extraClass : ''), type: 'number', value: String(m.port || ''),
    oninput: (e) => { m.port = Number(e.target.value || 0); },
  });
  const userInput = (extraClass) => h('input', {
    class: 'ginput' + (extraClass ? ' ' + extraClass : ''), value: m.user || 'root',
    spellcheck: false, autocomplete: 'username',
    oninput: (e) => { m.user = e.target.value; },
  });

  if (m.kind === 'http') {
    const openHttp = () => {
      const host = String(m.host || '').trim();
      const port = Number(m.port) || 90;
      if (!host) { toast(t('remoteNeedHost'), 'err'); return; }
      const scheme = m.tls ? 'https' : 'http';
      window.open(scheme + '://' + host + ':' + port + '/', '_blank', 'noopener');
    };
    return h('div', { class: 'modal-mask', onclick: (ev) => { if (ev.target === ev.currentTarget) close(); } },
      h('div', { class: 'glass modal' },
        h('h3', {}, m.tls ? t('remoteHttpsOpenTitle') : t('remoteHttpOpenTitle')),
        h('p', { class: 'muted', style: { marginTop: 0 } }, (m.name || '') + ' · ' + (m.tls ? t('remoteHttpsOpenHint') : t('remoteHttpOpenHint'))),
        h('div', { class: 'admin-form' },
          h('label', {}, t('remoteVpnIp'), hostInput()),
          h('label', {}, m.tls ? t('remoteHttpsPort') : t('remoteHttpPort'), portInput()),
        ),
        h('div', { class: 'row-actions', style: { justifyContent: 'flex-end', marginTop: '14px' } },
          h('button', { class: 'gbtn', onclick: close }, t('cancel')),
          h('button', { class: 'gbtn', onclick: () => copyText((m.host || '') + ':' + (m.port || 90)) }, t('copy')),
          h('button', { class: 'gbtn primary', onclick: openHttp }, t('remoteOpenHttp')),
        ),
      ),
    );
  }

  const host = String(m.host || '').trim();
  const target = (m.user || 'root') + '@' + host;
  const cmd = 'ssh -p ' + (m.port || 22) + ' ' + target;
  const webssh = buildWebSshUrl(m.user, host, m.port);
  const connect = () => {
    if (!host) { toast(t('remoteNeedHost'), 'err'); return; }
    m.liveUrl = buildWebSshUrl(m.user, host, m.port);
    m.session = (m.session || 0) + 1;
    m.boot = 'connecting';
    m.bootStep = 0;
    m._frameLoaded = false;
    m._bootArmed = 0;
    render();
  };
  const frameSrc = m.liveUrl || webssh;

  const isFs = !!m.fullscreen;
  const toggleFs = () => {
    m.fullscreen = !m.fullscreen;
    render();
    // 等布局后再触发 iframe 内 fit（跨域时忽略）
    setTimeout(() => {
      try {
        const fr = document.querySelector('.ssh-frame');
        if (fr && fr.contentWindow) fr.contentWindow.dispatchEvent(new Event('resize'));
      } catch (_) {}
    }, 50);
  };

  armSshBoot(m);
  return h('div', {
    class: 'modal-mask ssh-mask' + (isFs ? ' is-fullscreen' : ''),
    onclick: (ev) => { if (ev.target === ev.currentTarget && !isFs) close(); },
  },
    h('div', {
      class: 'glass modal ssh-console' + (isFs ? ' is-fullscreen' : ''),
      onclick: (e) => e.stopPropagation(),
    },
      h('div', { class: 'ssh-console-top' },
        h('div', { class: 'ssh-console-brand' },
          h('span', { class: 'ssh-console-orb', 'aria-hidden': 'true' }),
          h('div', { class: 'ssh-console-headtxt' },
            h('div', { class: 'ssh-console-kicker' }, t('remoteRelay') + ' · ' + WG_RELAY.host),
            h('h3', { class: 'ssh-console-title' }, t('remoteSshOpenTitle')),
            h('p', { class: 'ssh-console-sub' },
              m.name || target || t('remoteSshWebHint')),
          ),
        ),
        h('div', { class: 'ssh-console-actions-top' },
          h('button', {
            class: 'ssh-console-fs', type: 'button',
            title: isFs ? t('remoteSshExitFullscreen') : t('remoteSshFullscreen'),
            onclick: toggleFs,
          }, h('i', { class: 'fa-solid ' + (isFs ? 'fa-compress' : 'fa-expand') })),
          h('button', { class: 'ssh-console-x', type: 'button', title: t('close'), onclick: close },
            h('i', { class: 'fa-solid fa-xmark' })),
        ),
      ),
      h('div', { class: 'ssh-stage' },
        h('div', { class: 'ssh-chrome' },
          h('span', { class: 'ssh-dot r' }), h('span', { class: 'ssh-dot y' }), h('span', { class: 'ssh-dot g' }),
          h('span', { class: 'ssh-chrome-path' }, target || '—'),
          h('button', {
            class: 'ssh-chrome-btn', type: 'button', title: t('copy'),
            onclick: () => copyText(cmd),
          }, h('i', { class: 'fa-solid fa-copy' })),
          h('button', {
            class: 'ssh-chrome-btn', type: 'button', title: t('remoteOpenSshTab'),
            onclick: () => window.open(webssh, '_blank', 'noopener'),
          }, h('i', { class: 'fa-solid fa-arrow-up-right-from-square' })),
          h('button', {
            class: 'ssh-chrome-btn', type: 'button', title: t('remoteSshReconnect'),
            onclick: connect,
          }, h('i', { class: 'fa-solid fa-rotate-right' })),
          h('span', { class: 'ssh-chrome-live' + (m.boot === 'ready' ? '' : ' is-boot') },
            m.boot === 'ready' ? t('tabRemote') : t('remoteSshBootTitle')),
        ),
        h('div', { class: 'ssh-frame-wrap' },
          h('iframe', {
            class: 'ssh-frame',
            src: host ? (frameSrc + (frameSrc.indexOf('?') >= 0 ? '&' : '?') + '_s=' + (m.session || 0)) : 'about:blank',
            title: 'webssh',
            allow: 'clipboard-read; clipboard-write',
            onload: () => {
              if (!state.vpnModal || state.vpnModal.session !== m.session) return;
              state.vpnModal._frameLoaded = true;
              if ((state.vpnModal.bootStep || 0) < 2) {
                state.vpnModal.bootStep = 2;
                paintSshBootSteps(2);
              }
              setTimeout(() => finishSshBoot(m.session), 1400);
            },
          }),
          sshBootOverlay(m, target),
        ),
      ),
    ),
  );
}

function viewVpnPanel(devices) {
  const rows = (devices || []).filter((d) => d && d.remoteHost);
  const deviceCards = rows.length
    ? rows.map((d) => remoteDeviceCard(d))
    : [h('div', { class: 'muted', style: { padding: '8px 0' } }, t('remoteDevicesEmpty'))];

  const ops = remoteOpsRows();
  const opsCards = ops.length
    ? ops.map((p) => remoteOpsCard(p))
    : [h('div', { class: 'muted', style: { padding: '8px 0' } }, t('remoteOpsEmpty'))];

  return h('div', { class: 'glass remote-panel', style: { padding: '16px', marginBottom: '16px' } },
    h('div', { class: 'remote-panel-head' },
      h('div', {},
        h('h2', { style: { margin: '0 0 4px', fontSize: '18px' } }, t('remoteAccessTitle')),
        h('p', { class: 'muted', style: { margin: 0 } }, t('remoteAccessSub') + ' · ' + t('remoteRelay') + ' ' + WG_RELAY.host + ':' + WG_RELAY.port),
      ),
      h('div', { class: 'remote-panel-head-actions' },
        h('span', { class: 'logs-chip', id: 'remote-device-count' }, t('remoteDeviceCount') + ' ' + rows.length),
        h('button', { class: 'gbtn', onclick: () => loadTab('remote') }, fa('fa-rotate'), ' ' + t('refresh')),
      ),
    ),
    h('div', { class: 'remote-panel-filter' }, studioSearch(t('searchRemote'))),
    h('h3', { style: { fontSize: '14px', margin: '14px 0 8px' } }, t('remoteDevicesTitle')),
    h('div', { id: 'remote-device-list' }, ...deviceCards),
    h('h3', { style: { fontSize: '14px', margin: '14px 0 8px' } }, t('remoteOpsTitle')),
    h('div', { id: 'remote-ops-list' }, ...opsCards),
  );
}


function viewRemote() {
  const rows = remoteDeviceRows();
  const onlineN = rows.filter((d) => d.online).length;

  return h('div', { class: 'remote-page logs-page' },
    state._err ? h('div', { class: 'admin-msg err' }, state._err) : null,
    h('div', { class: 'glass logs-hero' },
      h('div', {},
        h('div', { class: 'logs-kicker' }, t('remoteEyebrow')),
        h('h1', {}, t('tabRemote')),
        h('div', { class: 'logs-hero-sub' }, t('remotePageSub')),
        h('div', { class: 'logs-hero-meta' },
          chip(String(rows.length) + ' ' + t('remoteDeviceCount'), null, { id: 'remote-hero-count' }),
          chip(onlineN + ' ' + t('online'), 'stat-online', { id: 'remote-hero-online' }),
          chip(t('remoteRelay') + ' ' + WG_RELAY.host + ':' + WG_RELAY.port),
        ),
      ),
    ),
    viewVpnPanel(rows),
  );
}

function viewDevices() {
  const all = (state.devices || []).filter(Boolean);
  const onlineN = all.filter((d) => d.online).length;
  const offlineN = all.length - onlineN;
  let rows = all.slice();
  if (state.deviceFilter === 'online') rows = rows.filter((d) => d.online);
  if (state.deviceFilter === 'offline') rows = rows.filter((d) => !d.online);
  rows = rows.filter((d) => matchQ([d.name, d.model, d.uuid, d.id, d.firmware, d.deviceBuildType, d.ownerUserId, ownerName(d.ownerUserId)]));
  const dir = state.deviceSortDir === 'asc' ? 1 : -1;
  rows = rows.slice().sort((a, b) => {
    if (state.deviceSort === 'online') {
      const o = (a.online|0) - (b.online|0);
      if (o !== 0) return o * dir;
      const ta = Date.parse(a.updatedAt || a.createdAt || '') || 0;
      const tb = Date.parse(b.updatedAt || b.createdAt || '') || 0;
      return (tb - ta);
    }
    const ta = Date.parse(a.updatedAt || a.createdAt || '') || 0;
    const tb = Date.parse(b.updatedAt || b.createdAt || '') || 0;
    if (ta !== tb) return (ta - tb) * dir;
    if ((b.online|0) !== (a.online|0)) return (b.online|0) - (a.online|0);
    return String(a.name || '').localeCompare(String(b.name || ''));
  });

  const filterCard = (id, count, icon, extraCls) => h('button', {
    type: 'button',
    class: 'logs-source' + (extraCls || '') + ((state.deviceFilter || 'all') === id ? ' on' : ''),
    onclick: () => { state.deviceFilter = id; render(); },
  },
    h('span', { class: 'logs-source-ico' }, fa(icon)),
    h('span', { class: 'k' }, id === 'all' ? t('all') : (id === 'online' ? t('online') : t('offline'))),
    h('span', { class: 'v num' }, String(count)),
    h('span', { class: 's' }, t('devicesCount')),
  );

  let stream;
  if (state.loadingTab && !state.devices) stream = loading('…');
  else if (state._err && !(state.devices && state.devices.length)) {
    stream = h('div', {},
      h('div', { class: 'admin-msg err' }, state._err),
      h('button', { class: 'gbtn', style: { marginTop: '10px' },
        onclick: async () => { state.devices = null; state._err = ''; await loadTab('devices'); } }, t('refresh')));
  } else if (!state.devices) stream = loading('…');
  else {
    const list = rows.filter((d) => d && d.id);
    stream = !list.length
      ? studioEmpty('fa-robot', t('devicesEmpty'), t('devicesEmptyHint'))
      : studioStream(studioGroups(list, (d) => d.updatedAt || d.createdAt), (d) => {
          const binds = bindUsersForDevice(d.id);
          const latest = latestPackageForType(resolveDeviceType(d));
          return h('article', {
            class: 'glass logs-card' + (d.online ? '' : ' is-device'),
            onclick: () => openDevice(d),
          },
            deviceCardMark(d),
            h('div', { class: 'logs-card-body' },
              h('div', { class: 'logs-card-code', style: { cursor: 'default' } }, d.name || shortId(d.id)),
              h('div', { class: 'logs-card-meta' },
                statusTag(!!d.online),
                d.model ? h('span', { class: 'logs-chip' }, d.model) : null,
                d.firmware ? h('span', { class: 'logs-chip mute' }, 'v' + firmwareLabel(d).replace(/^v/i, '')) : null,
                h('span', { class: 'logs-chip mute' }, t('colOwner') + ' ' + ownerName(d.ownerUserId)),
                h('span', { class: 'logs-chip mute' }, t('colBinds') + ' ' + binds.length),
                d.uuid
                  ? h('span', {
                      class: 'logs-chip mute', title: d.uuid,
                      onclick: (e) => { e.stopPropagation(); copyText(d.uuid); },
                    }, 'UUID', h('span', { class: 'clip' }, shortId(d.uuid)))
                  : h('span', { class: 'logs-chip warn' }, 'UUID —'),
                (d.remoteHost
                  ? h('span', {
                      class: 'logs-chip',
                      title: t('tabRemote'),
                      onclick: (e) => { e.stopPropagation(); const q = d.name || d.id || ''; state.tab = 'remote'; state.q = q; render(); loadTab('remote'); },
                    }, t('tabRemote'), h('span', { class: 'clip' }, d.remoteHost))
                  : null),
              ),
            ),
            h('div', { class: 'logs-card-side' },
              cardWhen(d.updatedAt || d.createdAt),
              h('div', { class: 'row-actions', onclick: (e) => e.stopPropagation() },
                h('button', {
                  class: 'gbtn primary btn-sm',
                  disabled: !!(state.enteringDevice && state.enteringDevice === (d.uuid || d.id)),
                  onclick: (e) => { e.stopPropagation(); openDevice(d); },
                }, (state.enteringDevice && state.enteringDevice === (d.uuid || d.id)) ? '…' : t('enter')),
                h('button', {
                  class: 'gbtn btn-sm',
                  disabled: !d.uuid || !latest,
                  title: !d.uuid ? '缺少 deviceUuid' : (!latest ? '无可用升级包' : `升级到 ${latest.upgradeDeviceVersion}`),
                  onclick: () => askUpgradeLatest(d),
                }, t('upgradeLatest')),
                h('button', { class: 'gbtn icon btn-sm', title: t('edit'), 'aria-label': t('edit'), onclick: () => openEditDevice(d) }, fa('fa-pen')),
                h('button', { class: 'gbtn icon btn-sm danger', title: t('delete'), 'aria-label': t('delete'), onclick: () => askDeleteDevice(d) }, fa('fa-trash')),
              ),
            ),
          );
        });
  }

  return h('div', { class: 'devices-page logs-page' },
    h('div', { class: 'glass logs-hero' },
      h('div', {},
        h('div', { class: 'logs-kicker' }, t('devicesEyebrow')),
        h('h1', {}, t('devices')),
        h('div', { class: 'logs-hero-sub' }, t('devicesSub')),
        h('div', { class: 'logs-hero-meta' },
          chip(String(rows.length) + ' ' + t('devicesCount')),
          chip(onlineN + ' ' + t('online'), 'stat-online'),
        ),
      ),
      h('div', { class: 'logs-source-grid trio' },
        filterCard('all', all.length, 'fa-robot', ''),
        filterCard('online', onlineN, 'fa-wifi', ''),
        filterCard('offline', offlineN, 'fa-power-off', ' is-device'),
      ),
    ),
    h('div', { class: 'glass logs-dock' },
      studioSearch(t('searchDevices')),
      h('button', { class: 'gbtn btn-sm', onclick: async () => { state.devices = state.binds = null; await loadTab('devices'); } }, fa('fa-rotate'), ' ' + t('refresh')),
    ),
    stream,
  );
}



function waitVideoPlaying(video, timeoutMs) {
  return new Promise((resolve) => {
    if (!video) { resolve(false); return; }
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      video.removeEventListener('playing', onPlay);
      video.removeEventListener('error', onErr);
      clearTimeout(timer);
      resolve(ok);
    };
    const onPlay = () => finish(true);
    const onErr = () => finish(false);
    const timer = setTimeout(() => finish(false), Math.max(1000, timeoutMs || 12000));
    video.addEventListener('playing', onPlay, { once: true });
    video.addEventListener('error', onErr, { once: true });
  });
}

async function resolveRecThumbUrl(raw) {
  if (!raw) return '';
  const s = String(raw).trim();
  if (/^https?:\/\//i.test(s) && !s.includes('amazonaws.com')) return s;
  try {
    const c = await resolvedCreds();
    return signS3MediaUrl(c, s, 3600) || '';
  } catch (_) {
    return '';
  }
}


async function downloadRecThumb(raw, filename) {
  if (!raw) return;
  const creds = await resolvedCreds();
  let name = (filename || '').trim();
  if (!name) {
    const key = (typeof s3ObjectKeyFromRaw === 'function' && s3ObjectKeyFromRaw(raw)) || '';
    name = (key && key.split('/').pop()) || 'thumb.jpg';
  }
  await downloadS3Object({ creds, raw, filename: name, expiresSec: 3600 });
}


function closeRecPlay() {
  try { destroyDash(); } catch (_) {}
  state.recPlay = null;
  render();
}

function openRecPlay(record) {
  if (!record) return;
  state.recPlay = { record, busy: true, err: '', started: false, downloading: false };
  render();
  // 等 DOM 挂上 video 再播
  queueMicrotask(() => { startRecPlay(); });
}

async function startRecPlay() {
  const rp = state.recPlay;
  if (!rp || !rp.record) return;
  const r = rp.record;
  const video = document.getElementById('adminRecPlayVideo');
  if (!video) {
    rp.busy = false;
    rp.err = t('recordsPlayErr');
    render();
    return;
  }
  const startD = parseCloudRecordWallClock(r.dateTime);
  if (!startD) {
    rp.busy = false;
    rp.err = t('recordsPlayErr') + ': bad dateTime';
    render();
    return;
  }
  const durSec = Math.max(1, Number(r.duration) || 10);
  const startMs = startD.getTime();
  // 略加尾部缓冲，避免片段边界丢末帧
  const endMs = startMs + (durSec + 2) * 1000;
  rp.busy = true;
  rp.err = '';
  // 不整页 remount：避免播起来后 render 拆掉 <video>
  document.querySelectorAll('.rec-play-overlay').forEach((el) => el.remove());
  const stage = video.parentElement;
  const thumbUrl = await resolveRecThumbUrl(r.thumbnailUrl);
  if (stage) {
    const ov = document.createElement('div');
    ov.className = 'rec-play-overlay has-thumb';
    if (thumbUrl) {
      const img = document.createElement('img');
      img.className = 'rec-play-cover';
      img.alt = '';
      img.decoding = 'async';
      img.src = thumbUrl;
      ov.appendChild(img);
    }
    const spin = document.createElement('div');
    spin.className = 'rec-play-spin';
    spin.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin"></i>';
    const lab = document.createElement('div');
    lab.textContent = t('recordsPlayLoading');
    ov.appendChild(spin);
    ov.appendChild(lab);
    stage.appendChild(ov);
  }
  try {
    await playCloudClip(video, {
      deviceId: r.deviceID,
      channel: r.channel,
      startMs,
      endMs,
      region: COGNITO.region,
    });
    // 等首帧再撤遮罩，避免 DASH 缓冲期黑屏
    await waitVideoPlaying(video, 12000);
    if (state.recPlay === rp) {
      rp.busy = false;
      rp.started = true;
      document.querySelectorAll('.rec-play-overlay').forEach((el) => el.remove());
    }
  } catch (e) {
    console.error('[admin] rec play', e);
    if (state.recPlay === rp) {
      rp.busy = false;
      rp.err = (e && e.message) || String(e) || t('recordsPlayErr');
      render(); // 失败态可 remount
    }
  }
}

function renderRecPlay() {
  const rp = state.recPlay;
  if (!rp) return null;
  const r = rp.record || {};
  const dev = (state.devices || []).find((d) => d.id === r.deviceID || d.uuid === r.deviceID);
  const title = (dev && dev.name) || shortId(r.deviceID) || t('records');
  const meta = [
    fmtCloudRecord(r.dateTime),
    r.duration ? (r.duration + 's') : null,
    r.channel != null ? ('CH ' + r.channel) : null,
    r.resolution || null,
    r.type || null,
  ].filter(Boolean).join(' · ');
  const close = () => closeRecPlay();
  return h('div', {
    class: 'modal-mask rec-play-mask',
    onclick: (e) => { if (e.target === e.currentTarget) close(); },
  },
    h('div', { class: 'glass modal rec-play-modal', role: 'dialog', 'aria-modal': 'true' },
      h('div', { class: 'rec-play-head' },
        h('div', { class: 'rec-play-titles' },
          h('h3', {}, title),
          h('div', { class: 'rec-play-meta' }, meta),
        ),
        h('button', { class: 'gbtn icon', title: t('close'), onclick: close }, fa('fa-xmark')),
      ),
      h('div', { class: 'rec-play-stage' },
        h('video', {
          id: 'adminRecPlayVideo',
          class: 'rec-play-video',
          controls: true,
          playsinline: true,
          autoplay: true,
        }),
        rp.busy ? h('div', { class: 'rec-play-overlay has-thumb' },
          // 封面由 startRecPlay → resolveRecThumbUrl 预签名后注入；此处禁止裸 S3 src
          h('div', { class: 'rec-play-spin' }, fa('fa-circle-notch fa-spin')),
          h('div', {}, t('recordsPlayLoading')),
        ) : null,
        (!rp.busy && rp.err) ? h('div', { class: 'rec-play-overlay is-err' },
          h('div', {}, fa('fa-triangle-exclamation')),
          h('div', {}, rp.err),
          h('button', { class: 'gbtn primary btn-sm', onclick: () => startRecPlay() }, t('refresh')),
        ) : null,
      ),
      h('div', { class: 'row-actions rec-play-actions' },
        h('button', {
          class: 'gbtn primary',
          disabled: !!rp.downloading,
          onclick: () => downloadRecPlayClip(),
        }, fa(rp.downloading ? 'fa-circle-notch fa-spin' : 'fa-download'),
          ' ' + (rp.downloading ? t('clipDownloading') : t('clipDownload'))),
        h('button', { class: 'gbtn', onclick: close }, t('close')),
      ),
    ),
  );
}

async function downloadRecPlayClip() {
  const rp = state.recPlay;
  if (!rp || !rp.record || rp.downloading) return;
  rp.downloading = true;
  // 勿 render()：会拆掉 modal 里的 <video>，DASH 直接黑屏
  const btn = document.querySelector('.rec-play-actions button.gbtn.primary');
  const setBtn = (busy) => {
    if (!btn) return;
    btn.disabled = !!busy;
    btn.replaceChildren(
      fa(busy ? 'fa-circle-notch fa-spin' : 'fa-download'),
      document.createTextNode(' ' + (busy ? t('clipDownloading') : t('clipDownload'))),
    );
  };
  setBtn(true);
  const videoEl = document.getElementById('adminRecPlayVideo');
  const wasPaused = videoEl ? videoEl.paused : true;
  const t0 = videoEl ? videoEl.currentTime : 0;
  try {
    await downloadCloudClip({ record: rp.record });
    toast(t('clipDownloaded'));
  } catch (e) {
    const key = clipErrorMessage(e && e.code);
    toast(t(key) || ((e && e.message) || String(e)), 'err');
  } finally {
    if (state.recPlay === rp) rp.downloading = false;
    setBtn(false);
    try {
      const v = document.getElementById('adminRecPlayVideo');
      if (v && t0 > 0) { try { v.currentTime = t0; } catch (_) {} }
      if (v && !wasPaused && v.paused) v.play().catch(() => {});
    } catch (_) {}
  }
}


function cloudRecordKey(r) {
  if (!r) return '';
  if (r.id) return String(r.id);
  return [r.deviceID || r.deviceId || '', r.dateTime || '', r.channel != null ? r.channel : ''].join('|');
}

async function downloadCloudRecord(record) {
  const r = record || {};
  const key = cloudRecordKey(r);
  if (!key) { toast(t('clipSelectFirst'), 'err'); return; }
  if (state.recDownloadingKey) return;
  state.recDownloadingKey = key;
  render();
  try {
    await downloadCloudClip({ record: r });
    toast(t('clipDownloaded'));
  } catch (e) {
    const k = clipErrorMessage(e && e.code);
    toast(t(k) || ((e && e.message) || String(e)), 'err');
  } finally {
    if (state.recDownloadingKey === key) state.recDownloadingKey = null;
    render();
  }
}

function viewRecords() {
  const rows = (state.records || []).filter((r) => matchQ([r.deviceID, r.id, r.resolution, r.type, String(r.channel)])).slice()
    .sort((a, b) => {
      const da = parseCloudRecordWallClock(a.dateTime);
      const db = parseCloudRecordWallClock(b.dateTime);
      return ((db && db.getTime()) || 0) - ((da && da.getTime()) || 0);
    });
  const trunc = state.recordsMeta && state.recordsMeta.truncated;
  const deviceSel = h('select', {},
    h('option', { value: '' }, t('recordsAllDevices')),
    ...(state.devices || []).map((d) => h('option', { value: d.id, selected: state.recDeviceId === d.id },
      `${d.name || d.id}`)));
  deviceSel.addEventListener('change', () => { state.recDeviceId = deviceSel.value; });
  const daysSel = h('select', {},
    ...[1, 3, 7, 14, 30].map((n) => h('option', { value: String(n), selected: Number(state.recDays) === n }, t('recordsDays').replace('{n}', String(n)))));
  daysSel.addEventListener('change', () => { state.recDays = Number(daysSel.value); });

  const dayCard = (n) => h('button', {
    type: 'button',
    class: 'logs-source' + (Number(state.recDays) === n ? ' on' : ''),
    onclick: async () => {
      state.recDays = n;
      state.records = null; render();
      try { await loadRecords(); toast(t('dataRefreshed')); }
      catch (e) { toast((e && e.message) || String(e), 'err'); }
      render();
    },
  },
    h('span', { class: 'logs-source-ico' }, fa('fa-calendar-day')),
    h('span', { class: 'k' }, t('recordsDays').replace('{n}', String(n))),
    h('span', { class: 'v num' }, String(n)),
    h('span', { class: 's' }, Number(state.recDays) === n ? (String(rows.length) + ' ' + t('recordsCount')) : t('recordsDays').replace('{n}', String(n))),
  );

  const stream = state.records == null
    ? loading('…')
    : (!rows.length
      ? studioEmpty('fa-cloud', t('recordsEmpty'), t('recordsEmptyHint'))
      : studioStream(studioGroups(rows, (r) => r.dateTime, 500, cloudRecordDayKey), (r) => {
          const dur = r.duration ? (r.duration + 's') : '—';
          const dev = (state.devices || []).find((d) => d.id === r.deviceID || d.uuid === r.deviceID);
          return h('article', {
            class: 'glass logs-card static is-device is-playable',
            title: t('recordsPlayHint'),
            onclick: (ev) => {
              if (ev.target && ev.target.closest && ev.target.closest('.logs-chip, .row-actions, button')) return;
              openRecPlay(r);
            },
          },
            h('div', { class: 'logs-card-mark has-thumb rec-thumb' },
              mediaThumb(r.thumbnailUrl, { w: '72px', h: '44px' }),
              h('span', { class: 'rec-play-badge', 'aria-hidden': 'true' }, fa('fa-play'))),
            h('div', { class: 'logs-card-body' },
              h('div', { class: 'logs-card-code' }, fmtCloudRecord(r.dateTime)),
              h('div', { class: 'logs-card-meta' },
                h('span', {
                  class: 'logs-chip', title: r.deviceID,
                  onclick: (ev) => { ev.stopPropagation(); copyText(r.deviceID); },
                }, fa('fa-microchip'), h('span', { class: 'clip' }, (dev && dev.name) || shortId(r.deviceID))),
                h('span', { class: 'logs-chip mute' }, dur),
                r.channel != null ? h('span', { class: 'logs-chip mute' }, 'CH ' + r.channel) : null,
                r.resolution ? h('span', { class: 'logs-chip mute' }, r.resolution) : null,
                r.type ? h('span', { class: 'logs-chip' }, r.type) : null,
              ),
            ),
            h('div', { class: 'logs-card-side' },
              cardWhenCloudRecord(r.dateTime),
              h('div', { class: 'row-actions', onclick: (e) => e.stopPropagation() },
                h('button', {
                  class: 'gbtn icon btn-sm',
                  title: t('clipDownload'),
                  'aria-label': t('clipDownload'),
                  disabled: !!state.recDownloadingKey,
                  onclick: () => downloadCloudRecord(r),
                }, fa(state.recDownloadingKey === cloudRecordKey(r) ? 'fa-circle-notch fa-spin' : 'fa-download')),
              ),
            ),
          );
        }));

  const loadMore = trunc ? h('div', { class: 'row-actions', style: { justifyContent: 'center', marginTop: '12px' } },
    h('button', {
      class: 'gbtn primary btn-sm',
      disabled: !!state.recordsLoadingMore,
      onclick: async () => {
        state.recordsLoadingMore = true; render();
        try {
          await loadRecords({ append: true });
          toast(t('dataRefreshed'));
        } catch (e) {
          toast((e && e.message) || String(e), 'err');
        } finally {
          state.recordsLoadingMore = false; render();
        }
      },
    }, fa(state.recordsLoadingMore ? 'fa-circle-notch fa-spin' : 'fa-angles-down'),
      ' ' + (state.recordsLoadingMore ? t('loading') : t('recordsLoadMore'))),
  ) : null;

  return h('div', { class: 'records-page logs-page' },
    h('div', { class: 'glass logs-hero' },
      h('div', {},
        h('div', { class: 'logs-kicker' }, t('recordsEyebrow')),
        h('h1', {}, t('records')),
        h('div', { class: 'logs-hero-sub' }, t('recordsSub')),
        h('div', { class: 'logs-hero-meta' },
          chip(String(rows.length) + ' ' + t('recordsCount')),
          trunc ? chip(t('recordsTrunc'), 'stat-offline') : null,
        ),
      ),
      h('div', { class: 'logs-source-grid trio' },
        dayCard(1), dayCard(7), dayCard(30),
      ),
    ),
    h('div', { class: 'glass logs-dock' },
      studioSearch(t('recordsSearch')),
      deviceSel, daysSel,
      h('button', { class: 'gbtn primary btn-sm', onclick: async () => {
        state.records = null; state.recordsMeta = null; render();
        try { await loadRecords(); toast(t('dataRefreshed')); }
        catch (e) { toast((e && e.message) || String(e), 'err'); }
        render();
      } }, t('recordsQuery')),
      h('button', { class: 'gbtn btn-sm', onclick: async () => {
        state.records = null; state.recordsMeta = null; render();
        try { await loadRecords(); toast(t('dataRefreshed')); }
        catch (e) { toast((e && e.message) || String(e), 'err'); }
        render();
      } }, fa('fa-rotate'), ' ' + t('refresh')),
    ),
    stream,
    loadMore,
  );
}

function openEditUser(u) {
  state.edit = {
    type: 'user',
    id: u.id,
    busy: false,
    err: '',
    values: {
      awsUserName: u.awsUserName || '',
      email: u.email || '',
      phoneNumber: u.phoneNumber || '',
      region: u.region || '',
      picture: u.picture || '',
    },
  };
  render();
}
function askDeleteUser(u) {
  const name = u.awsUserName || u.email || u.id;
  state.confirm = {
    title: t('confirmDelUser'),
    body: `将删除 User 行与其全部设备绑定(DeviceUser)。\n用户：${name}\nUser.id：${u.id}\n\n不会删除 Cognito 账号，也不会删除 Device 行。`,
    okText: t('confirmDelOk'),
    onOk: async () => {
      state.confirm = null; render();
      try {
        const r = await deleteUserCompletely(u.id);
        toast(`用户已删除（清绑定 ${r.binds}）`);
        state.users = null; state.binds = null;
        await loadTab('users');
      } catch (e) {
        console.error('[admin] delete user', e);
        toast((e && e.message) || String(e), 'err');
      }
    },
  };
  render();
}
function openEditDevice(d) {
  state.edit = {
    type: 'device',
    id: d.id,
    busy: false,
    err: '',
    values: {
      name: d.name || '',
      model: d.model || '',
      firmware: d.firmware || '',
      uuid: d.uuid || '',
      ownerUserId: d.ownerUserId || '',
      connectStatus: d.connectStatus || (d.online ? 'online' : 'offline'),
      picture: d.picture || '',
    },
    _rawInfo: (() => {
      try {
        const raw = d.raw && d.raw.deviceGeneralInformation;
        if (typeof raw === 'string' && raw.trim()) return JSON.parse(raw);
        if (raw && typeof raw === 'object') return { ...raw };
      } catch (_) {}
      return {};
    })(),
  };
  render();
}
function askDeleteDevice(d) {
  const binds = bindUsersForDevice(d.id);
  state.confirm = {
    title: t('confirmDelDevice'),
    body: `将删除设备及其全部用户绑定。\n设备：${d.name || d.id}\nUUID：${d.uuid || '—'}\n绑定数：${binds.length}\n\n删除后设备可被重新配网/绑定。`,
    okText: t('confirmDelOk'),
    onOk: async () => {
      state.confirm = null; render();
      try {
        const r = await deleteDeviceCompletely(d.id);
        toast(`设备已删除（清绑定 ${r.binds}）`);
        state.devices = null; state.binds = null;
        await loadTab('devices');
      } catch (e) {
        console.error('[admin] delete device', e);
        toast((e && e.message) || String(e), 'err');
      }
    },
  };
  render();
}
function fieldInput(edit, key, label, opts) {
  const o = opts || {};
  // 原生 .value，避免 h() setAttribute('value') 与重建后读空（编辑批次误报「请填写批次码」）。
  let inp;
  if (o.textarea) {
    inp = document.createElement('textarea');
    inp.value = edit.values[key] || '';
    inp.placeholder = o.ph || '';
    inp.style.minHeight = '64px';
  } else {
    inp = document.createElement('input');
    inp.type = o.type || 'text';
    inp.value = edit.values[key] || '';
    inp.placeholder = o.ph || '';
  }
  if (o.readonly) {
    inp.readOnly = true;
    inp.classList.add('readonly');
  }
  inp.addEventListener('input', () => { edit.values[key] = inp.value; });
  return h('div', { class: 'admin-field' + (o.span2 ? ' span2' : '') }, h('label', {}, label), inp);
}
function renderEdit() {
  const e = state.edit;
  if (!e) return null;
  const isUser = e.type === 'user';
  const isPkg = e.type === 'upgrade';
  const isLic = e.type === 'licenseBatch';
  const isLicNew = isLic && e.id === 'new';
  const title = isLic
    ? (isLicNew ? t('licenseCreate') : t('licenseEdit'))
    : (isUser ? t('editUser') : (isPkg ? t('editPkg') : t('editDevice')));
  const fields = isLic
    ? [
        fieldInput(e, 'batchCode', t('licenseCode'), { ph: 'AHSDEMO001', readonly: !isLicNew }),
        fieldInput(e, 'customerName', t('licenseCustomer')),
        fieldInput(e, 'productSku', t('licenseSku'), { ph: 'robot / cardv' }),
        fieldInput(e, 'maxDevices', t('licenseMaxDevices'), { ph: '100' }),
        fieldInput(e, 'note', t('licenseNote'), { textarea: true, span2: true }),
        ...(isLicNew ? [] : [fieldInput(e, 'status', t('licenseStatus'), { ph: 'active / revoked / exhausted' })]),
      ]
    : isUser
    ? [
        fieldInput(e, 'awsUserName', '用户名'),
        fieldInput(e, 'email', '邮箱'),
        fieldInput(e, 'phoneNumber', '手机'),
        fieldInput(e, 'region', '区域', { ph: '如 ap-northeast-1 / 东南亚' }),
        fieldInput(e, 'picture', '头像（icon:0~19 预设 / S3 key）', { span2: true, ph: 'icon:0 或 public/…' }),
      ]
    : isPkg
    ? [
        fieldInput(e, 'upgradeDeviceType', t('appType'),{readonly:!isAppOtaType(e.values.upgradeDeviceType)}),
        fieldInput(e, 'upgradeDeviceVersion', t('version'),{readonly:!isAppOtaType(e.values.upgradeDeviceType)}),
        fieldInput(e, 'upgradeDevicePartion', t('partition'),{readonly:!isAppOtaType(e.values.upgradeDeviceType)}),
        fieldInput(e, 'upgradeMode', t('upgradeMode'), { ph: 'normal / force / night' }),
        fieldInput(e, 'upgradeDescribe', t('describe'), { textarea: true, span2: true }),
        fieldInput(e, 'upgradeFileUrl', 'S3', { span2: true,readonly:!isAppOtaType(e.values.upgradeDeviceType) }),
      ]
    : [
        fieldInput(e, 'name', '设备名称'),
        fieldInput(e, 'model', '型号'),
        fieldInput(e, 'firmware', '固件版本'),
        fieldInput(e, 'uuid', 'deviceUuid'),
        fieldInput(e, 'ownerUserId', '所有者(Cognito sub / User 标识)'),
        fieldInput(e, 'connectStatus', '连接状态', { ph: 'online / offline' }),
        fieldInput(e, 'picture', '图片 URL', { span2: true }),
      ];
  async function save() {
    e.err = ''; e.busy = true; render();
    try {
      if (isLic) {
        const code = (e.values.batchCode || '').trim();
        const sku = (e.values.productSku || '').trim();
        const max = parseInt(String(e.values.maxDevices || '').trim(), 10);
        if (isLicNew && !code) throw new Error(t('licenseNeedCode'));
        if (!sku) throw new Error(t('licenseNeedSku'));
        if (!Number.isFinite(max) || max <= 0) throw new Error(t('licenseNeedMax'));
        if (isLicNew) {
          await createLicenseBatch({
            id: code,
            batchCode: code,
            customerName: (e.values.customerName || '').trim() || null,
            productSku: sku,
            maxDevices: max,
            usedCount: 0,
            status: 'active',
            note: (e.values.note || '').trim() || null,
          });
          toast(t('licenseCreated'));
        } else {
          await updateLicenseBatch({
            id: e.id,
            customerName: (e.values.customerName || '').trim() || null,
            productSku: sku,
            maxDevices: max,
            note: (e.values.note || '').trim() || null,
            status: (e.values.status || '').trim() || 'active',
          });
          toast(t('licenseUpdated'));
        }
        state.edit = null;
        state.licenseBatches = null;
        await loadTab('license');
      } else if (isUser) {
        await updateUserAdmin({
          id: e.id,
          awsUserName: (e.values.awsUserName || '').trim() || null,
          email: (e.values.email || '').trim() || null,
          phoneNumber: (e.values.phoneNumber || '').trim() || null,
          region: (e.values.region || '').trim() || null,
          picture: (e.values.picture || '').trim() || null,
        });
        toast('用户已更新');
        state.edit = null;
        state.users = null;
        await loadTab('users');
      } else if (isPkg) {
        const ver = (e.values.upgradeDeviceVersion || '').trim();
        const desc = (e.values.upgradeDescribe || '').trim();
        if (!ver) throw new Error('请填写版本');
        if (!desc) throw new Error('请填写说明');
        const original = state.packages?.find(p=>p.id===e.id);
        if (!original || (original.upgradeDeviceType!==e.values.upgradeDeviceType &&
            !(isAppOtaType(original.upgradeDeviceType) && isAppOtaType(e.values.upgradeDeviceType)))) throw Error('请刷新升级包列表');
        if (!isAppOtaType(original.upgradeDeviceType) && (!officialPackage(original) ||
            ['upgradeFileUrl','upgradeDeviceVersion','upgradeDevicePartion'].some(k=>(original[k]||'')!==e.values[k])))
          throw Error(releaseOnlyMessage());
        await updateDeviceUpgrade({
          id: e.id,
          upgradeDeviceType: (e.values.upgradeDeviceType || '').trim() || null,
          upgradeDeviceVersion: ver,
          upgradeDevicePartion: (e.values.upgradeDevicePartion || '').trim() || null,
          upgradeMode: (e.values.upgradeMode || '').trim() || 'normal',
          upgradeDescribe: desc,
          upgradeFileUrl: (e.values.upgradeFileUrl || '').trim() || null,
        });
        toast('升级包已更新');
        state.edit = null;
        state.packages = null;
        await loadTab('ota');
      } else {
        const info = Object.assign({}, e._rawInfo || {});
        info.deviceName = (e.values.name || '').trim();
        info.deviceModelName = (e.values.model || '').trim();
        const firmware = (e.values.firmware || '').trim();
        if (firmware !== info.deviceVersion) delete info.deviceBuildType;
        info.deviceVersion = firmware;
        info.deviceUuid = (e.values.uuid || '').trim();
        await updateDeviceAdmin({
          id: e.id,
          ownerUserId: (e.values.ownerUserId || '').trim() || null,
          deviceConnectStatus: (e.values.connectStatus || '').trim() || null,
          devicePicture: (e.values.picture || '').trim() || null,
          deviceGeneralInformation: JSON.stringify(info),
        });
        toast('设备已更新');
        state.edit = null;
        state.devices = null;
        await loadTab('devices');
      }
    } catch (err) {
      console.error('[admin] save edit', err);
      e.err = (err && err.message) || String(err);
      toast(e.err, 'err');
    } finally {
      e.busy = false;
      render();
    }
  }
  return h('div', { class: 'modal-mask', onclick: (ev) => { if (ev.target === ev.currentTarget && !e.busy) { state.edit = null; render(); } } },
    h('div', { class: 'glass modal wide' },
      h('h3', {}, title),
      h('div', { class: 'faint', style: { fontSize: '12px', marginBottom: '8px' } }, 'ID: ' + e.id),
      h('div', { class: 'admin-form' }, ...fields),
      e.err ? h('div', { class: 'admin-msg err' }, e.err) : null,
      h('div', { class: 'row-actions', style: { justifyContent: 'flex-end', marginTop: '14px' } },
        h('button', { class: 'gbtn', disabled: e.busy, onclick: () => { state.edit = null; render(); } }, t('cancel')),
        h('button', { class: 'gbtn primary', disabled: e.busy, onclick: () => save() }, e.busy ? t('saving') : t('save')),
      ),
    ),
  );
}

function askUpgradeLatest(dev) {
  const pkg = latestPackageForType(resolveDeviceType(dev));
  if (!pkg) { toast('没有可用升级包', 'err'); return; }
  if (!dev.uuid) { toast('设备缺少 deviceUuid', 'err'); return; }
  state.confirm = {
    title: t('confirmUpgrade'),
    body: `设备：${dev.name || dev.id}\n当前版本：${firmwareLabel(dev) || '?'}\n目标：${pkg.upgradeDeviceType} v${otaVersionLabel(pkg)}（${pkg.upgradeDevicePartion || 'system'}）\n说明：${pkg.upgradeDescribe || '—'}\n\n设备需在线。确认后立即经 AWS IoT 下发。`,
    okText: t('confirmUpgradeOk'),
    onOk: async () => {
      state.confirm = null;
      state.upgrade.deviceId = dev.id;
      state.upgrade.packageId = pkg.id;
      state.upgrade.partition = pkg.upgradeDevicePartion || 'system';
      render();
      await doRemoteUpgrade();
    },
  };
  render();
}

function renderConfirm() {
  const c = state.confirm;
  const busy = !!c.busy;
  const close = () => {
    if (busy) return; // 删除进行中不可关
    state.confirm = null;
    render();
    if (typeof c.onClose === 'function') c.onClose();
  };
  const ok = () => {
    if (busy) return;
    if (typeof c.onOk === 'function') c.onOk();
    else close();
  };
  const isPartial = c.kind === 'partial';
  const isSuccess = c.kind === 'success' || (c.hideCancel && !busy && c.kind !== 'progress' && !isPartial);
  const isDone = isSuccess || isPartial;
  const isProgress = (c.kind === 'progress' || busy) && !isDone;
  const actions = [];
  if (!isDone && !isProgress) {
    actions.push(h('button', { class: 'gbtn', onclick: close }, t('cancel')));
  }
  if (!busy) {
    actions.push(h('button', {
      class: 'gbtn primary' + (isDone ? ' confirm-done-btn' : ''),
      onclick: ok,
    }, c.okText || (isDone ? t('gotIt') : t('confirmOk'))));
  }
  const pct = Math.max(0, Math.min(100, Number(c.progress) || 0));
  const stats = c.stats;
  const statsBlock = (isDone && stats)
    ? h('div', { class: 'confirm-stats', 'aria-label': c.body || '' },
        h('div', { class: 'confirm-stat is-ok' },
          h('span', { class: 'confirm-stat-n' }, String(stats.ok ?? 0)),
          h('span', { class: 'confirm-stat-l' }, t('batchStatOk')),
        ),
        h('div', { class: 'confirm-stat is-total' },
          h('span', { class: 'confirm-stat-n' }, String(stats.total ?? 0)),
          h('span', { class: 'confirm-stat-l' }, t('batchStatTotal')),
        ),
        h('div', { class: 'confirm-stat is-fail' + (!(stats.fail) ? ' is-zero' : '') },
          h('span', { class: 'confirm-stat-n' }, String(stats.fail ?? 0)),
          h('span', { class: 'confirm-stat-l' }, t('batchStatFail')),
        ),
      )
    : null;
  const progressBlock = isProgress
    ? h('div', { class: 'confirm-progress' },
        h('div', { class: 'progress confirm-bar' }, h('i', { style: { width: pct + '%' } })),
        h('div', { class: 'confirm-progress-meta' },
          h('span', { class: 'confirm-progress-label' }, c.progressText || ''),
          h('span', { class: 'confirm-progress-pct' }, pct + '%'),
        ),
      )
    : null;
  const ico = isSuccess
    ? h('div', { class: 'modal-ok-ico', 'aria-hidden': 'true' }, fa('fa-check'))
    : isPartial
      ? h('div', { class: 'modal-ok-ico is-warn', 'aria-hidden': 'true' }, fa('fa-triangle-exclamation'))
      : isProgress
        ? h('div', { class: 'modal-ok-ico is-busy', 'aria-hidden': 'true' }, fa('fa-circle-notch fa-spin'))
        : null;
  const bodyText = (isDone && stats) ? (c.sub || '') : (c.body || '');
  return h('div', { class: 'modal-mask', onclick: (e) => { if (e.target === e.currentTarget) close(); } },
    h('div', {
      class: 'glass modal confirm-modal'
        + (isSuccess ? ' is-success' : '')
        + (isPartial ? ' is-partial' : '')
        + (isProgress ? ' is-progress' : ''),
    },
      ico,
      h('h3', {}, c.title),
      bodyText ? h('div', { class: 'body' + (isDone ? ' is-done-sub' : ''), style: { whiteSpace: 'pre-wrap' } }, bodyText) : null,
      statsBlock,
      progressBlock,
      actions.length ? h('div', { class: 'row-actions confirm-actions' }, ...actions) : null,
    ),
  );
}

async function openDevice(dev) {
  const uuid = dev.uuid || dev.id;
  if (!/^[0-9a-fA-F-]{36}$/.test(uuid)) { toast('设备 UUID 无效', 'err'); return; }
  if (state.enteringDevice) return;
  state.enteringDevice = uuid;
  render();
  try {
    const c = await resolvedCreds();
    sessionStorage.setItem('iot_creds', JSON.stringify({
      accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey, sessionToken: c.sessionToken,
      region: COGNITO.region, endpoint: IOT_ENDPOINT, s3Bucket: S3_BUCKET,
      appsyncEndpoint: APPSYNC.endpoint, appsyncApiKey: APPSYNC.apiKey,
    }));
    sessionStorage.setItem('dv_auth', '1');
    sessionStorage.setItem('dv_user', (function () {
      const s = state.session || {};
      const cands = [s.account, s.userProp && s.userProp.awsUserName, s.email].filter((x) => x != null && String(x).trim()).map((x) => String(x).trim());
      const nonEmail = cands.find((x) => x.indexOf('@') < 0);
      if (nonEmail) return nonEmail;
      if (cands[0] && cands[0].indexOf('@') >= 0) return cands[0].split('@')[0];
      return cands[0] || 'admin';
    })());
    // 从管理后台进入：Logout 回到 admin，而不是用户控制台
    sessionStorage.setItem('dv_return', ADMIN_PUBLIC_URL || '../../admin/');
    state.enteringDevice = null;
    render();
    const url = new URL('device/index.html', CONSOLE_PUBLIC_URL);
    url.searchParams.set('deviceId', uuid);
    location.href = url.href;
  } catch (e) {
    state.enteringDevice = null;
    render();
    toast((t('enter') || '进入') + ' · ' + ((e && e.message) || e), 'err');
  }
}

const DEVICE_OTA_TYPES = ['smartRobot', 'smartIpcamera'];
const APP_OTA_TYPES = ['smartCameraApp', 'robotApp', 'cardvApp', 'smartScreenApp', 'iosApp'];
const DEFAULT_APP_OTA_TYPE = 'smartCameraApp';
const DEFAULT_APP_OTA_DESC = '细节优化，提升用户体验。';
function isAppOtaType(type) { return APP_OTA_TYPES.indexOf(String(type || '')) >= 0; }
function resetUploadFile(u) {
  Object.assign(u,{file:null, deviceBuildType:'', inspecting:false, inspectionError:'', firmware:false, manifestType:'', resourceType:'',
    verifiedVersion:false, msg:'', err:'', progress:0});
}
function otaVersionLabel(pkg) {
  return firmwareLabel({firmware:pkg.upgradeDeviceVersion, deviceBuildType:storedBuildType(pkg.upgradeFileUrl)}) || '?';
}
function ensureOtaScopeDefaults() {
  const u = state.upload;
  if (u.file && u.fileScope !== state.otaScope) resetUploadFile(u);
  if (state.otaScope === 'app') {
    if (!isAppOtaType(u.deviceType)) u.deviceType = DEFAULT_APP_OTA_TYPE;
    if (!String(u.describe || '').trim()) u.describe = DEFAULT_APP_OTA_DESC;
    if (DEVICE_OTA_TYPES.indexOf(u.partition) >= 0 || ['system', 'website', 'model', 'config', 'all'].indexOf(u.partition) >= 0) {
      // keep android/ios if already set; else default android
      if (['android', 'ios', 'all'].indexOf(u.partition) < 0) u.partition = 'android';
    }
    if (!u.mode) u.mode = 'normal';
  } else if (isAppOtaType(u.deviceType)) {
    u.deviceType = 'smartRobot';
    if (['android', 'ios'].indexOf(u.partition) >= 0) u.partition = 'system';
  }
}


function s3KeyFromUpgradeUrl(url) {
  const s = String(url || '').trim();
  if (!s) return '';
  if (s.startsWith('public/')) return s;
  try {
    const u = new URL(s);
    const path = decodeURIComponent(u.pathname || '').replace(/^\/+/, '');
    return path.split('?')[0];
  } catch (_) {
    return '';
  }
}
function openEditPackage(pkg) {
  state.edit = {
    type: 'upgrade',
    id: pkg.id,
    busy: false,
    err: '',
    values: {
      upgradeDeviceType: pkg.upgradeDeviceType || '',
      upgradeDeviceVersion: pkg.upgradeDeviceVersion || '',
      upgradeDevicePartion: pkg.upgradeDevicePartion || '',
      upgradeMode: pkg.upgradeMode || 'normal',
      upgradeDescribe: pkg.upgradeDescribe || '',
      upgradeFileUrl: pkg.upgradeFileUrl || '',
    },
  };
  render();
}
function askDeletePackage(pkg) {
  askDeletePackages([pkg]);
}
function otaSelectedIds() {
  return Object.keys(state.otaSelected || {}).filter((id) => state.otaSelected[id]);
}
function otaSelectedCount() { return otaSelectedIds().length; }
function toggleOtaSelected(id, on) {
  const next = Object.assign({}, state.otaSelected || {});
  if (on) next[id] = true;
  else delete next[id];
  state.otaSelected = next;
}
function setOtaSelectedMany(ids, on) {
  const next = Object.assign({}, state.otaSelected || {});
  (ids || []).forEach((id) => {
    if (!id) return;
    if (on) next[id] = true;
    else delete next[id];
  });
  state.otaSelected = next;
}
async function deleteOnePackage(pkg) {
  const key = s3KeyFromUpgradeUrl(pkg.upgradeFileUrl);
  if (key) {
    try {
      const creds = await resolvedCreds();
      await deleteS3Object(creds, { bucket: S3_BUCKET, region: COGNITO.region, key });
    } catch (e) {
      console.warn('[admin] delete pkg s3', e);
    }
  }
  await deleteDeviceUpgrade(pkg.id);
}
function askDeletePackages(pkgs) {
  const list = (pkgs || []).filter((p) => p && p.id);
  if (!list.length) { toast(t('otaBatchNone'), 'err'); return; }
  const preview = list.slice(0, 8).map((pkg) =>
    `${pkg.upgradeDeviceType || ''} v${pkg.upgradeDeviceVersion || '?'} · ${pkg.upgradeDevicePartion || ''} · ${pkg.upgradeMode || 'normal'}`
  ).join('\n');
  const more = list.length > 8 ? `\n… (+${list.length - 8})` : '';
  state.confirm = {
    title: list.length === 1 ? t('confirmDelPkg') : t('confirmDelPkgs'),
    body: `${preview}${more}\n\n${t('otaBatchDelHint')}`,
    okText: t('confirmDelOk'),
    onOk: async () => {
      const total = list.length;
      let ok = 0, fail = 0;
      const left = Object.assign({}, state.otaSelected || {});
      const paintProgress = (i, pkg, phase) => {
        const name = `v${(pkg && pkg.upgradeDeviceVersion) || '?'} · ${(pkg && pkg.upgradeDeviceType) || ''}`;
        const pct = total ? Math.round((i / total) * 100) : 0;
        state.confirm = {
          kind: 'progress',
          hideCancel: true,
          busy: true,
          title: t('otaBatchDelWorking'),
          body: t('otaBatchDelProgress')
            .replace('{i}', String(Math.min(i + 1, total)))
            .replace('{n}', String(total))
            .replace('{name}', name)
            + (phase ? `\n${phase}` : ''),
          progress: pct,
          progressText: `${Math.min(i, total)} / ${total}`,
        };
        render();
      };
      paintProgress(0, list[0], t('otaBatchDelStart'));
      for (let i = 0; i < list.length; i++) {
        const pkg = list[i];
        paintProgress(i, pkg, t('otaBatchDelItem'));
        try {
          await deleteOnePackage(pkg);
          ok++;
          delete left[pkg.id];
        } catch (e) {
          fail++;
          console.error('[admin] delete pkg', pkg && pkg.id, e);
        }
        paintProgress(i + 1, pkg, fail && i === list.length - 1 ? '' : '');
      }
      state.otaSelected = left;
      const summary = t('otaBatchDelSummary')
        .replace('{ok}', String(ok))
        .replace('{fail}', String(fail))
        .replace('{n}', String(total));
      state.packages = null;
      // 先出结果弹窗，再刷列表（刷完仍保留结果）
      state.confirm = {
        kind: fail ? 'partial' : 'success',
        hideCancel: true,
        busy: false,
        title: t('otaBatchDelDone'),
        body: summary,
        sub: fail ? t('batchPartialHint') : t('batchSuccessHint'),
        stats: { ok, fail, total },
        okText: t('gotIt'),
        onOk: () => { state.confirm = null; render(); },
      };
      render();
      try { await loadTab('ota'); } catch (e) { console.warn('[admin] reload after batch del', e); }
      // loadTab 可能 render 掉 confirm，再挂回结果
      if (!state.confirm) {
        state.confirm = {
          kind: fail ? 'partial' : 'success',
          hideCancel: true,
          busy: false,
          title: t('otaBatchDelDone'),
          body: summary,
          sub: fail ? t('batchPartialHint') : t('batchSuccessHint'),
          stats: { ok, fail, total },
          okText: t('gotIt'),
          onOk: () => { state.confirm = null; render(); },
        };
        render();
      }
      if (fail) toast(`${t('otaBatchDelDone')}: ${ok} OK / ${fail} fail`, 'err');
      else toast(`${t('otaBatchDelDone')}: ${ok}`);
    },
  };
  render();
}
function askDeleteSelectedPackages(visibleList) {
  const ids = new Set(otaSelectedIds());
  const pkgs = (visibleList || state.packages || []).filter((p) => ids.has(p.id));
  askDeletePackages(pkgs);
}
function pkgRowActions(pkg, ug, isApp) {
  const btns = [];
  if (!isApp && !officialPackage(pkg)) btns.push(h('span',{class:'logs-chip mute'},getLang().startsWith('zh')?'禁止发布':'Blocked'));
  if (!isApp && officialPackage(pkg)) {
    btns.push(h('button', { class: 'gbtn primary btn-sm', onclick: (e) => {
      e.stopPropagation();
      ug.packageId = pkg.id; ug.partition = pkg.upgradeDevicePartion || '';
      toast(t('otaPicked'));
      render();
    } }, t('otaUse')));
  }
  if (isApp || officialPackage(pkg)) btns.push(h('button', {
    class: 'gbtn icon btn-sm', title: t('edit'), 'aria-label': t('edit'),
    onclick: (e) => { e.stopPropagation(); openEditPackage(pkg); },
  }, fa('fa-pen')));
  btns.push(h('button', {
    class: 'gbtn icon btn-sm danger', title: t('delete'), 'aria-label': t('delete'),
    onclick: (e) => { e.stopPropagation(); askDeletePackage(pkg); },
  }, fa('fa-trash')));
  return h('div', { class: 'row-actions' }, ...btns);
}

function otaPkgTime(pkg) {
  return (pkg && (pkg.upgradeOtaTime || pkg.createdAt)) || '';
}

function otaPkgIcon(typ) {
  const s = String(typ || '').toLowerCase();
  if (s.includes('app') || s.includes('ios')) return 'fa-mobile-alt';
  if (s.includes('ipc') || s.includes('camera')) return 'fa-video';
  if (s.includes('robot')) return 'fa-robot';
  return 'fa-rocket';
}

function otaModeChip(mode) {
  const m = String(mode || 'normal');
  const cls = m === 'force' ? 'warn' : (m === 'night' ? 'night' : '');
  return h('span', { class: 'logs-chip' + (cls ? ' ' + cls : '') }, m);
}

function switchOtaScope(k) {
  const next = k === 'app' ? 'app' : 'device';
  if ((state.otaScope === 'app' ? 'app' : 'device') === next) return;
  if (state.upload && state.upload.busy) {
    toast(t('otaUploadLock'), 'err');
    return;
  }
  const u = state.upload;
  resetUploadFile(u);
  state.otaScope = next;
  state.pkgFilterType = '';
  state.q = '';
  state.otaSelected = {};
  if (k === 'app') {
    if (!isAppOtaType(u.deviceType)) u.deviceType = DEFAULT_APP_OTA_TYPE;
    if (!String(u.describe || '').trim()) u.describe = DEFAULT_APP_OTA_DESC;
    if (['android', 'ios', 'all'].indexOf(u.partition) < 0) u.partition = 'android';
  } else if (isAppOtaType(u.deviceType)) {
    u.deviceType = 'smartRobot';
    u.partition = 'system';
  }
  render();
}

function otaSourceCard(id, count, latestIso, latestVer) {
  const on = (state.otaScope === 'app' ? 'app' : 'device') === id;
  const isDev = id === 'device';
  const locked = !!(state.upload && state.upload.busy);
  const empty = isDev ? t('otaEmptyDevice') : t('otaAppListEmpty');
  const sub = latestVer
    ? ('v' + latestVer + (latestIso ? ' · ' + logsRelTime(latestIso) : ''))
    : empty;
  return h('button', {
    type: 'button',
    class: 'logs-source' + (isDev ? ' is-device' : '') + (on ? ' on' : '') + (locked ? ' is-locked' : ''),
    disabled: locked ? true : false,
    title: locked ? t('otaUploadLock') : '',
    onclick: () => switchOtaScope(id),
  },
    h('span', { class: 'logs-source-ico' }, fa(isDev ? 'fa-robot' : 'fa-mobile-alt')),
    h('span', { class: 'k' }, isDev ? t('otaScopeDevice') : t('otaScopeApp')),
    h('span', { class: 'v num' }, String(count)),
    h('span', { class: 's' }, sub),
  );
}

function otaPkgCard(pkg, ug, isApp, latestIds) {
  const when = otaPkgTime(pkg);
  const selected = !isApp && ug.packageId === pkg.id;
  const checked = !!(state.otaSelected && state.otaSelected[pkg.id]);
  const latest = latestIds.has(pkg.id);
  const ver = pkg.upgradeDeviceVersion || '—';
  const url = pkg.upgradeFileUrl || '';
  const check = h('label', {
    class: 'ota-check',
    title: t('otaSelect'),
    onclick: (e) => e.stopPropagation(),
  }, h('input', {
    type: 'checkbox',
    checked: checked ? true : false,
    onchange: (e) => {
      e.stopPropagation();
      toggleOtaSelected(pkg.id, !!e.target.checked);
      render();
    },
  }));
  return h('article', {
    class: 'glass logs-card' + (isApp ? ' static' : ' is-device') + (selected ? ' on' : '') + (checked ? ' is-checked' : ''),
    onclick: isApp || !officialPackage(pkg) ? undefined : () => {
      ug.packageId = pkg.id;
      ug.partition = pkg.upgradeDevicePartion || '';
      render();
    },
  },
    isSupportLog(r.key) ? check : null,
    h('div', { class: 'logs-card-mark' }, fa(otaPkgIcon(pkg.upgradeDeviceType))),
    h('div', { class: 'logs-card-body' },
      h('div', { class: 'logs-card-code', style: { cursor: 'default' } },
        'v' + ver,
        !isApp && ['system','all'].includes(pkg.upgradeDevicePartion || 'system')
          ? buildBadge(h,storedBuildType(url),getLang().startsWith('zh')) : null,
        latest ? h('span', { class: 'log-now' }, t('otaLatestBadge')) : null,
      ),
      h('div', { class: 'logs-card-meta' },
        pkg.upgradeDeviceType ? h('span', { class: 'logs-chip' }, pkg.upgradeDeviceType) : null,
        pkg.upgradeDevicePartion ? h('span', { class: 'logs-chip mute' }, pkg.upgradeDevicePartion) : null,
        otaModeChip(pkg.upgradeMode),
        pkg.upgradeDescribe ? h('span', { class: 'logs-chip mute' }, h('span', { class: 'clip' }, pkg.upgradeDescribe)) : null,
        url ? h('span', {
          class: 'logs-chip mute',
          title: url,
          onclick: (e) => { e.stopPropagation(); copyText(url); },
        }, fa('fa-link'), h('span', { class: 'clip' }, shortId(url))) : null,
      ),
    ),
    h('div', { class: 'logs-card-side' },
      cardWhen(when),
      pkgRowActions(pkg, ug, isApp),
    ),
  );
}


function otaXferView(opts) {
  const o = opts || {};
  const p = Math.max(0, Math.min(100, Number(o.progress) || 0));
  const failed = !!o.failed;
  const done = !!o.done || p >= 100;
  const phase = (o.phase == null) ? '' : String(o.phase);
  const showPhase = !!phase;
  const cls = 'ota-xfer' + (failed ? ' is-err' : (done && !o.busy ? ' is-done' : ' is-busy'))
    + (showPhase ? '' : ' is-compact');
  return h('div', { class: cls, 'data-ota-xfer': '1' },
    h('div', { class: 'ota-xfer-head' },
      showPhase
        ? h('span', { class: 'ota-xfer-pill' },
            h('span', { class: 'ota-xfer-dot', 'aria-hidden': 'true' }),
            h('span', { 'data-ota-phase': '1' }, phase),
          )
        : h('span', { class: 'ota-xfer-file', 'data-ota-meta-inline': '1' }, o.detail || ''),
      h('span', { class: 'ota-xfer-pct', 'data-ota-pct': '1' }, p + '%'),
    ),
    h('div', {
      class: 'ota-xfer-track',
      role: 'progressbar',
      'aria-valuemin': '0',
      'aria-valuemax': '100',
      'aria-valuenow': String(p),
      'aria-label': (o.phase || t('uploading')) + ' ' + p + '%',
    }, h('i', { 'data-ota-bar': '1', style: { width: p + '%' } })),
    (o.detail && showPhase) ? h('div', { class: 'ota-xfer-meta', 'data-ota-meta': '1' }, o.detail) : null,
  );
}

function paintUploadProgress(p) {
  const root = document.querySelector('.ota-panel.is-upload [data-ota-xfer]')
    || document.querySelector('.ota-studio > .ota-panel:first-child [data-ota-xfer]');
  const pct = Math.max(0, Math.min(100, Number(p) || 0));
  if (root) {
    const bar = root.querySelector('[data-ota-bar]');
    if (bar) bar.style.width = pct + '%';
    const el = root.querySelector('[data-ota-pct]');
    if (el) el.textContent = pct + '%';
    const track = root.querySelector('.ota-xfer-track');
    if (track) {
      track.setAttribute('aria-valuenow', String(pct));
      const phase = root.querySelector('[data-ota-phase]');
      const inline = root.querySelector('[data-ota-meta-inline]');
      const label = (phase && phase.textContent)
        || (inline && inline.textContent)
        || t('uploading');
      track.setAttribute('aria-label', label + ' ' + pct + '%');
    }
    root.classList.toggle('is-done', pct >= 100);
  }
  const btn = document.querySelector('.ota-panel.is-upload .row-actions .gbtn.primary');
  if (btn && state.upload.busy) btn.textContent = t('uploading') + '…';
}

function otaSelect(id, placeholder, selectedText, options, onPick, searchPh) {
  const open = state.otaPickOpen === id;
  const q = open ? String(state.otaPickQ || '').trim().toLowerCase() : '';
  const shown = !q ? options : options.filter((o) => String(o.search || o.title || '').toLowerCase().indexOf(q) >= 0);
  const box = h('div', { class: 'ota-pick' + (open ? ' is-open' : '') });
  box.appendChild(h('button', {
    type: 'button',
    class: 'ota-pick-btn',
    onclick: (e) => {
      e.stopPropagation();
      state.otaPickOpen = open ? '' : id;
      state.otaPickQ = '';
      render();
    },
  },
    h('span', { class: 'ota-pick-txt' }, selectedText || placeholder),
    fa(open ? 'fa-chevron-up' : 'fa-chevron-down'),
  ));
  if (!open) return box;
  const inp = h('input', { type: 'search', class: 'ota-pick-q', placeholder: searchPh || t('searchDevices') });
  inp.value = state.otaPickQ || '';
  inp.addEventListener('click', (e) => e.stopPropagation());
  inp.addEventListener('input', () => {
    state.otaPickQ = inp.value;
    render();
    requestAnimationFrame(() => {
      const n = document.querySelector('.ota-pick.is-open .ota-pick-q');
      if (!n) return;
      n.focus();
      const len = n.value.length;
      try { n.setSelectionRange(len, len); } catch (_) {}
    });
  });
  const items = shown.length
    ? shown.map((o) => h('button', {
        type: 'button',
        class: 'ota-pick-item' + (o.on ? ' on' : '') + (o.offline ? ' is-off' : ''),
        onclick: (e) => {
          e.stopPropagation();
          onPick(o.value);
          state.otaPickOpen = '';
          state.otaPickQ = '';
          render();
        },
      },
        h('span', { class: 'ota-pick-item-t' }, o.badge ? (o.badge + ' ' + o.title) : o.title),
        o.sub ? h('span', { class: 'ota-pick-item-s' }, o.sub) : null,
      ))
    : [h('div', { class: 'ota-pick-empty' }, '—')];
  const pop = h('div', { class: 'ota-pick-pop', onclick: (e) => e.stopPropagation() }, inp, h('div', { class: 'ota-pick-list' }, ...items));
  box.appendChild(pop);
  return box;
}

function viewOta() {
  const u = state.upload;
  const ug = state.upgrade;
  const devices = state.devices || [];
  const packages = state.packages || [];
  ensureOtaScopeDefaults();
  const isApp = state.otaScope === 'app';
  if (!isApp) ensureDefaultUpgradeSelection();

  const appPkgs = packages.filter((p) => isAppOtaType(p.upgradeDeviceType));
  const devPkgs = packages.filter((p) => !isAppOtaType(p.upgradeDeviceType));
  const sortPkg = (a, b) => (Date.parse(otaPkgTime(b)) || 0) - (Date.parse(otaPkgTime(a)) || 0);
  const appSorted = appPkgs.slice().sort(sortPkg);
  const devSorted = devPkgs.slice().sort(sortPkg);

  let list = (isApp ? appPkgs : devPkgs).slice();
  if (state.pkgFilterType) list = list.filter((p) => p.upgradeDeviceType === state.pkgFilterType);
  list = list.filter((p) => matchQ([p.upgradeDeviceVersion, p.upgradeDescribe, p.upgradeFileUrl, p.upgradeDeviceType, p.upgradeDevicePartion, p.upgradeMode]));
  list.sort(sortPkg);

  const fileInput = h('input', { type: 'file', accept: isApp ? '.apk,application/vnd.android.package-archive' : undefined, style: { display: 'none' } });
  fileInput.addEventListener('change', async () => {
    const f = fileInput.files && fileInput.files[0];
    if (u.busy || state.otaScope !== (isApp ? 'app' : 'device')) return;
    resetUploadFile(u);
    u.fileScope = state.otaScope;
    u.file = f || null;
    if (f) {
      const name = f.name || '';
      if (isApp) {
        if (/\.apk$/i.test(name)) {
          if (!isAppOtaType(u.deviceType)) u.deviceType = DEFAULT_APP_OTA_TYPE;
          u.partition = 'android';
        }
        if (/ios|ipa/i.test(name)) { u.deviceType = 'iosApp'; u.partition = 'ios'; }
        if (/robot/i.test(name) && isAppOtaType('robotApp')) u.deviceType = 'robotApp';
        if (/camera|ipc/i.test(name)) u.deviceType = 'smartCameraApp';
        if (/cardv/i.test(name)) u.deviceType = 'cardvApp';
      } else {
        if (looksRobot(name)) u.deviceType = 'smartRobot';
        const part = inferPart(name); if (part) u.partition = part;
      }
      const ver = inferVer(name);
      if (ver || !isApp) u.version = ver;
      if (!u.describe) u.describe = isApp ? DEFAULT_APP_OTA_DESC : name;
      if (!isApp && /\.(tar\.gz|tgz)$/i.test(name)) {
        u.inspecting = true;
        render();
        const result = await inspectOta(f,u.partition,getLang().startsWith('zh'));
        if (u.file !== f || state.upload !== u) return;
        Object.assign(u,result,{inspecting:false});
      }
    }
    render();
  });

  const typeOptions = isApp ? APP_OTA_TYPES : DEVICE_OTA_TYPES;
  const typeSel = h('select', {disabled:u.busy}, ...typeOptions.map((typ) => h('option', { value: typ, selected: u.deviceType === typ }, typ)));
  typeSel.addEventListener('change', () => { u.deviceType = typeSel.value; render(); });

  const partOptions = isApp ? ['android', 'ios', 'all'] : ['system', 'website', 'model', 'config', 'all'];
  const partSel = h('select', {disabled:u.busy || u.inspecting || !!u.manifestType || !!u.resourceType}, ...partOptions.map((part) => h('option', { value: part, selected: u.partition === part }, part)));
  partSel.addEventListener('change', () => { u.partition = partSel.value; render(); });

  const modeSel = h('select', {}, ...['normal', 'force', 'night'].map((m) => h('option', { value: m, selected: (u.mode || 'normal') === m }, m)));
  modeSel.addEventListener('change', () => { u.mode = modeSel.value; });

  const verIn = h('input', { value: u.version, readonly:u.verifiedVersion || u.inspecting, placeholder: isApp ? '1.0.0+1' : '1.0.27' });
  verIn.addEventListener('input', () => { u.version = verIn.value; });
  const descIn = h('input', { value: u.describe, placeholder: t('describe') });
  descIn.addEventListener('input', () => { u.describe = descIn.value; });

  const filterType = h('select', {},
    h('option', { value: '' }, isApp ? t('allAppTypes') : t('otaAllTypes')),
    ...typeOptions.map((typ) => h('option', { value: typ, selected: state.pkgFilterType === typ }, typ)));
  filterType.addEventListener('change', () => { state.pkgFilterType = filterType.value; render(); });

  const drop = h('button', {
    type: 'button',
    class: 'ota-drop', disabled:u.busy,
    onclick: () => fileInput.click(),
  },
    h('span', { class: 'logs-source-ico' }, fa('fa-cloud-arrow-up')),
    h('span', {},
      h('div', { class: 'nm' }, u.file ? u.file.name : t('otaDrop'),
        u.firmware ? buildBadge(h,u.deviceBuildType,getLang().startsWith('zh')) : null),
      u.inspecting ? h('span',{role:'status'},getLang().startsWith('zh') ? '正在识别…' : 'Reading package…') : null,
      h('div', { class: 'hint' },
        u.file
          ? (Math.round(u.file.size / 1024) + ' KB')
          : (isApp ? t('otaAppFileHint') : t('otaFileHintDevice'))),
    ),
  );

  const blockedUpload = !isApp && u.file && !u.inspecting && !u.inspectionError && !releaseUploadAllowed(u);
  const uploadPanel = h('div', { class: 'glass ota-panel is-upload' + (isApp ? ' is-app' : '') },
    h('h3', {}, h('span', { class: 'logs-source-ico' }, fa('fa-upload')), isApp ? t('btnUploadApp') : t('stepUpload')),
    fileInput,
    drop,
    blockedUpload ? h('div',{class:'admin-msg err',role:'alert'},releaseOnlyMessage()) : null,
    h('div', { class: 'admin-form', style: { marginTop: '14px' } },
      h('div', { class: 'admin-field' }, h('label', {}, isApp ? t('appType') : t('deviceType')), typeSel),
      h('div', { class: 'admin-field' }, h('label', {}, t('partition')), partSel),
      h('div', { class: 'admin-field' }, h('label', {}, t('upgradeMode')), modeSel),
      h('div', { class: 'admin-field' }, h('label', {}, t('version')), verIn),
      h('div', { class: 'admin-field span2' }, h('label', {}, t('describe')), descIn),
    ),
    h('div', { class: 'ota-panel-foot' },
      h('div', { class: 'row-actions' },
        h('button', { class: 'gbtn primary', disabled: u.busy || u.inspecting || !!u.inspectionError || !!blockedUpload, onclick: () => doUpload() },
          u.busy ? (t('uploading') + '…') : (isApp ? t('btnUploadApp') : t('btnUpload')))),
      u.busy ? otaXferView({
        progress: u.progress || 0,
        phase: '', // 按钮已有「上传中…」，进度卡只留百分比+文件名
        busy: true,
        detail: u.file
          ? (u.file.name + ' · ' + Math.round(u.file.size / 1024) + ' KB')
          : '',
      }) : null,
      u.inspectionError ? h('div',{role:'alert',class:'admin-msg err'},u.inspectionError) : null,
      u.msg ? h('div', { class: 'admin-msg ok' }, u.msg) : null,
      u.err ? h('div', { class: 'admin-msg err' }, u.err) : null,
    ),
  );

  let secondPanel = null;
  if (!isApp) {
    const onlineDevs = devices.filter((d) => d.online);
    const onlineReady = devices.filter((d) => d.online && d.uuid);
    const latestIdsSel = new Set();
    DEVICE_OTA_TYPES.forEach((typ) => { const L = latestPackageForType(typ); if (L) latestIdsSel.add(L.id); });
    const pickedDev = devices.find((d) => d.id === ug.deviceId);
    const devicePkgs = packages.filter(p => officialPackage(p) && (!pickedDev || p.upgradeDeviceType === resolveDeviceType(pickedDev)));
    const pickedPkg = devicePkgs.find((p) => p.id === ug.packageId);
    const devSel = otaSelect(
      'device',
      t('otaPickDevice').replace('{online}', String(onlineDevs.length)).replace('{ready}', String(onlineReady.length)),
      pickedDev ? ((pickedDev.online ? '● ' : '○ ') + (pickedDev.name || shortId(pickedDev.id)) + ' · v' + (firmwareLabel(pickedDev) || '?')) : '',
      devices.slice().sort((a, b) => (b.online | 0) - (a.online | 0)).map((d) => ({
        value: d.id,
        title: (d.name || shortId(d.id)) + (d.uuid ? '' : ' ·缺UUID'),
        sub: 'v' + (firmwareLabel(d) || '?') + (d.model ? ' · ' + d.model : '') + (d.online ? '' : ' · offline'),
        search: [d.name, d.id, d.uuid, d.firmware, d.model].join(' '),
        on: d.id === ug.deviceId,
        offline: !d.online,
        badge: d.online ? '●' : '○',
      })),
      (id) => {
        ug.deviceId = id;
        const d = devices.find((x) => x.id === id);
        if (d) {
          const latest = latestPackageForType(resolveDeviceType(d));
          if (latest) { ug.packageId = latest.id; ug.partition = latest.upgradeDevicePartion || ''; }
        }
      },
      t('searchDevices'),
    );
    const pkgSel = otaSelect(
      'pkg',
      t('pickPkg'),
      pickedPkg ? ((latestIdsSel.has(pickedPkg.id) ? t('latestMark') : '') + (pickedPkg.upgradeDeviceType || '') + ' v' + otaVersionLabel(pickedPkg)) : '',
      devicePkgs.slice().sort(sortPkg).slice(0, 80).map((p) => ({
        value: p.id,
        title: 'v' + otaVersionLabel(p) + ' · ' + (p.upgradeDeviceType || ''),
        sub: (p.upgradeDevicePartion || '?') + ' · ' + (p.upgradeDescribe || ''),
        search: [p.upgradeDeviceVersion, p.upgradeDeviceType, p.upgradeDevicePartion, p.upgradeDescribe, p.upgradeFileUrl].join(' '),
        on: p.id === ug.packageId,
        badge: latestIdsSel.has(p.id) ? t('latestMark') : '',
      })),
      (id) => {
        ug.packageId = id;
        const p = packages.find((x) => x.id === id);
        if (p) ug.partition = p.upgradeDevicePartion || '';
      },
      t('searchPkgs'),
    );
    const partOver = h('input',{readonly:true,value:pickedPkg?.upgradeDevicePartion || (pickedPkg ? 'system' : '—')});

    secondPanel = h('div', { class: 'glass ota-panel' },
      h('h3', {}, h('span', { class: 'logs-source-ico is-device' }, fa('fa-rocket')), t('stepPush')),
      h('div', { class: 'admin-form' },
        h('div', { class: 'admin-field span2' }, h('label', {}, t('device')), devSel),
        h('div', { class: 'admin-field span2' }, h('label', {}, t('package')), pkgSel),
        h('div', { class: 'admin-field' }, h('label', {}, t('partition')), partOver),
      ),
      h('div', { class: 'ota-panel-foot' },
        h('div', { class: 'row-actions' },
          h('button', {
            class: 'gbtn primary', disabled: ug.busy || ug.tracking || !pickedPkg,
            onclick: () => {
              const dev = devices.find((d) => d.id === ug.deviceId);
              const pkg = packages.find((p) => p.id === ug.packageId);
              if (!dev || !pkg) { toast(t('pickDevicePkg'), 'err'); return; }
              if (!officialPackage(pkg,ug.partition)) { toast(releaseOnlyMessage(),'err'); return; }
              state.confirm = {
                title: t('confirmUpgrade'),
                body: `设备：${dev.name}\n包：v${otaVersionLabel(pkg)} ${pkg.upgradeDevicePartion || ''}\n${pkg.upgradeDescribe || ''}`,
                okText: t('confirmUpgradeOk'),
                onOk: async () => { state.confirm = null; render(); await doRemoteUpgrade(); },
              };
              render();
            },
          }, ug.busy || ug.tracking ? (ug.tracking ? (t('upgrading') + '…') : t('dispatching')) : t('btnRemote'))),
        (ug.tracking || ug.progress > 0 || ug.statusText) ? otaXferView({
          progress: ug.progress || 0,
          phase: ug.err || ug.statusText || ug.msg || t('waitingDevice'),
          detail: ug.detail || '',
          busy: !!(ug.busy || ug.tracking),
          done: String(ug.status) === '6' || String(ug.status) === 'SUCCEEDED',
          failed: !!(ug.err || String(ug.status) === '5' || String(ug.status) === 'FAILED'
            || String(ug.status) === 'REJECTED' || String(ug.status) === 'TIMED_OUT'),
        }) : null,
        ug.msg && !ug.tracking ? h('div', { class: 'admin-msg ok' }, ug.msg) : null,
        ug.err && !ug.tracking ? h('div', { class: 'admin-msg err' }, ug.err) : null,
        h('div', { class: 'admin-msg info', style: { marginTop: '12px' } }, t('otaIotHint')),
      ),
    );
  }

  const latestIds = new Set();
  (isApp ? APP_OTA_TYPES : DEVICE_OTA_TYPES).forEach((typ) => {
    const L = latestPackageForType(typ);
    if (L) latestIds.add(L.id);
  });

  const groups = [];
  list.slice(0, 100).forEach((pkg) => {
    const key = logsDayKey(otaPkgTime(pkg));
    const last = groups[groups.length - 1];
    if (!last || last.key !== key) groups.push({ key, items: [pkg] });
    else last.items.push(pkg);
  });

  const stream = !state.packages
    ? loading('…')
    : (!list.length
      ? h('div', { class: 'glass logs-empty' },
          fa(isApp ? 'fa-mobile-alt' : 'fa-robot'),
          h('h2', {}, isApp ? t('otaAppListEmpty') : t('otaEmptyDevice')),
          h('p', {}, isApp ? t('otaEmptyHintApp') : t('otaEmptyHintDevice')),
        )
      : h('div', { class: 'logs-stream' },
          ...groups.map((g) => h('section', { class: 'logs-day' },
            h('div', { class: 'logs-day-h' }, logsDayLabel(g.key) + ' · ' + g.items.length),
            ...g.items.map((pkg) => otaPkgCard(pkg, ug, isApp, latestIds)),
          )),
        ));

  const searchWrap = h('div', { class: 'logs-search' }, fa('fa-magnifying-glass'));
  searchWrap.appendChild(searchBox(isApp ? t('searchAppPkgs') : t('searchPkgs')));

  const visibleIds = list.slice(0, 100).map((p) => p.id);
  const selN = otaSelectedCount();
  const allVisibleChecked = visibleIds.length > 0 && visibleIds.every((id) => state.otaSelected && state.otaSelected[id]);
  const batchBar = h('div', { class: 'ota-batch' },
    h('label', { class: 'ota-check dock' },
      h('input', {
        type: 'checkbox',
        checked: allVisibleChecked ? true : false,
        onchange: (e) => {
          setOtaSelectedMany(visibleIds, !!e.target.checked);
          render();
        },
      }),
      h('span', {}, allVisibleChecked ? t('otaClearSel') : t('otaSelectAll')),
    ),
    selN ? h('span', { class: 'logs-chip' }, t('otaSelectedN').replace('{n}', String(selN))) : null,
    h('button', {
      class: 'gbtn btn-sm danger',
      disabled: selN ? false : true,
      onclick: () => askDeleteSelectedPackages(list.slice(0, 100)),
    }, fa('fa-trash'), ' ' + t('otaBatchDel')),
  );

  return h('div', { class: 'ota-page logs-page' },
    h('div', { class: 'glass logs-hero' },
      h('div', {},
        h('div', { class: 'logs-kicker' }, t('otaEyebrow')),
        h('h1', {}, isApp ? t('otaAppTitle') : t('otaDeviceTitle')),
        h('div', { class: 'logs-hero-sub' }, isApp ? t('otaAppSub') : t('otaSub')),
        h('div', { class: 'logs-hero-meta' },
          chip(String(list.length) + ' ' + t('otaCount')),
        ),
      ),
      h('div', { class: 'logs-source-grid' },
        otaSourceCard('app', appPkgs.length, otaPkgTime(appSorted[0]), appSorted[0] && appSorted[0].upgradeDeviceVersion),
        otaSourceCard('device', devPkgs.length, otaPkgTime(devSorted[0]), devSorted[0] && devSorted[0].upgradeDeviceVersion),
      ),
    ),
    h('div', { class: 'ota-studio' + (secondPanel ? '' : ' is-solo') }, uploadPanel, secondPanel),
    h('div', { class: 'glass logs-dock' },
      searchWrap, filterType, batchBar,
      h('button', { class: 'gbtn btn-sm', onclick: async () => { state.packages = null; state.otaSelected = {}; await loadTab('ota'); } }, fa('fa-rotate'), ' ' + t('refresh')),
    ),
    stream,
  );
}

async function ensureAwsCredsForUpload() {
  if (currentIdToken()) return resolvedCreds();
  // 等 boot restoreSession / Cognito getSession；切 Gen2 后 admin_session 可先 paint 但尚无 token
  const ready = await waitForIdToken(8000);
  if (!ready) {
    try { await restoreSession(); } catch (_) {}
  }
  if (!currentIdToken()) {
    throw new Error('登录已失效（Cognito 会话丢失）。请重新登录后再上传 OTA。');
  }
  return resolvedCreds();
}

function releaseOnlyMessage() {
  return getLang().startsWith('zh') ? '正式固件仅限 Release。测试包请前往智能运维，未知类型请重新打包。'
    : 'Release firmware only. Use Device operations for testing. Rebuild unmarked packages.';
}
async function doUpload() {
  const u = state.upload;
  if (u.busy || u.inspecting || u.inspectionError || (u.file && u.fileScope !== state.otaScope)) return;
  u.err = ''; u.msg = '';
  if (!u.file) { u.err = '请选择文件'; render(); return; }
  if (state.otaScope !== 'app' && !releaseUploadAllowed(u)) { u.err=releaseOnlyMessage(); render(); return; }
  if (!u.version.trim()) { u.err = '请填写版本'; render(); return; }
  if (!u.describe.trim()) { u.err = '请填写说明'; render(); return; }
  if (state.otaScope === 'app' && !isAppOtaType(u.deviceType)) {
    u.err = '请选择 App 类型（如 robotApp）'; render(); return;
  }
  if (state.otaScope === 'app') {
    if (['android', 'ios', 'all'].indexOf(u.partition) < 0) u.partition = 'android';
    if (!String(u.describe || '').trim()) u.describe = DEFAULT_APP_OTA_DESC;
  }
  u.busy = true; u.progress = 0; render();
  try {
    const creds = await ensureAwsCredsForUpload();
    if (!creds.accessKeyId) throw new Error('无临时凭证，请重新登录');
    const key = uploadKey(u);
    const selectedFile = u.file;
    const selectedScope = state.otaScope;
    if (selectedScope==='device' && !officialPackage({upgradeDeviceType:u.deviceType,
      upgradeFileUrl:key,upgradeDevicePartion:u.partition})) throw Error(releaseOnlyMessage());
    const isApk = /\.apk$/i.test(u.file.name || '');
    await putS3Object(creds, {
      bucket: S3_BUCKET, region: COGNITO.region, key, body: u.file,
      contentType: isApk ? 'application/vnd.android.package-archive' : 'application/octet-stream',
      onProgress: (p) => { u.progress = p; paintUploadProgress(p); },
    });
    if (state.upload!==u || state.otaScope!==selectedScope || u.file!==selectedFile ||
        (selectedScope!=='app' && (!releaseUploadAllowed(u) || key!==uploadKey(u)))) throw Error('上传信息有变，请重新选包');
    const created = await createDeviceUpgrade({
      upgradeMode: u.mode || 'normal',
      upgradeType: u.upgradeType || 'AHS',
      upgradeDeviceType: u.deviceType,
      upgradeDevicePartion: u.partition,
      upgradeDeviceVersion: u.version.trim(),
      upgradeDescribe: u.describe.trim(),
      upgradeFileUrl: key,
      upgradeOtaTime: new Date().toISOString(),
    });
    const regId = created && created.id ? created.id : '';
    const ver = u.version.trim();
    const dtype = u.deviceType || '';
    const part = u.partition || '';
    const mode = u.mode || 'normal';
    const desc = u.describe.trim();
    const fileName = (u.file && u.file.name) || '';
    resetUploadFile(u);
    u.msg = `${t('uploadRegOkTitle')} ${regId ? shortId(regId) : ''}`;
    state.packages = null;
    if (regId && selectedScope==='device') Object.assign(state.upgrade,{packageId:regId,partition:part});
    await loadTab('ota');
    state.confirm = {
      kind: 'success',
      hideCancel: true,
      title: t('uploadRegOkTitle'),
      body: [
        t('uploadRegOkBody'),
        '',
        `${t('version')}: v${ver}`,
        `${state.otaScope === 'app' ? t('appType') : t('deviceType')}: ${dtype}`,
        `${t('partition')}: ${part}`,
        `${t('upgradeMode')}: ${mode}`,
        fileName ? `${t('file')}: ${fileName}` : '',
        desc ? `${t('describe')}: ${desc}` : '',
        regId ? `ID: ${regId}` : '',
      ].filter((line) => line != null).join('\n'),
      okText: t('gotIt'),
      onOk: () => { state.confirm = null; render(); },
    };
    render();
  } catch (e) {
    console.error('[admin] upload', e);
    u.err = (e && e.message) || String(e);
    toast(u.err, 'err');
    if (/未登录|登录已失效|无法获取 AWS 凭证/.test(u.err)) {
      try { await signOut(); } catch (_) {}
      state.session = null;
      clearAdminPersist();
      viewLogin();
      return;
    }
  } finally {
    u.busy = false; u.progress = 0; render();
  }
}

async function doRemoteUpgrade() {
  const ug = state.upgrade;
  if (ug.busy || ug.tracking) return;
  ug.err = ''; ug.msg = ''; ug.statusText = ''; ug.detail = ''; ug.progress = 0; ug.status = '';
  const dev = (state.devices || []).find((d) => d.id === ug.deviceId);
  if (!dev) { ug.err = '请选择设备'; toast(ug.err, 'err'); render(); return; }
  const pkg = (state.packages || []).find((p) => p.id === ug.packageId);
  if (!officialPackage(pkg,ug.partition) || pkg.upgradeDeviceType !== resolveDeviceType(dev)) {
    ug.err=releaseOnlyMessage(); toast(ug.err,'err'); render(); return;
  }
  if (!pkg || !pkg.upgradeFileUrl) { ug.err = '请选择升级包'; toast(ug.err, 'err'); render(); return; }
  const uuid = dev.uuid;
  if (!uuid || !/^[0-9a-fA-F-]{36}$/.test(uuid)) {
    ug.err = '设备缺少 deviceUuid，无法 IoT 升级';
    toast(ug.err, 'err'); render(); return;
  }
  if (!dev.online) toast('设备当前离线，仍尝试下发…', 'err');
  ug.busy = true; render();
  try {
    const creds = await resolvedCreds();
    const raw = String(pkg.upgradeFileUrl).trim();
    let httpsUrl = raw;
    if (!/^https?:\/\//i.test(raw)) {
      const key = raw.replace(/^\/+/, '');
      const path = (key.indexOf('public/') === 0 ? key : 'public/' + key).split('/').map(encodeURIComponent).join('/');
      httpsUrl = `https://${S3_BUCKET}.s3.${COGNITO.region}.amazonaws.com/${path}`;
    }
    const signed = presignS3Get(Object.assign({ region: COGNITO.region }, creds), httpsUrl, 7200);
    if (!signed || signed.indexOf('X-Amz-') < 0) throw new Error('预签名失败');
    const part = pkg.upgradeDevicePartion || 'system';
    if (['system','all'].includes(part)) {
      const info = await iotSend(uuid,'getDeviceGeneralInformationCommand',{});
      await verifyRelease(pkg,signed,info?.params?.deviceGeneralInformation?.deviceVersion);
      if (state.upgrade!==ug || ug.deviceId!==dev.id || ug.packageId!==pkg.id || !state.packages?.includes(pkg))
        throw Error('设备或升级包已变化，请重新确认');
    }
    const resp = await iotSend(uuid, 'setRemoteOtaServiceCommand', {
      remoteOtaService: {
        upgradeMode: pkg.upgradeMode || 'normal',
        upgradeType: pkg.upgradeType || 'AHS',
        upgradeFileUrl: signed,
        upgradeDeviceType: pkg.upgradeDeviceType || 'smartRobot',
        upgradeDeviceVersion: pkg.upgradeDeviceVersion || '',
        upgradeDevicePartion: part,
        upgradeDescribe: pkg.upgradeDescribe || '',
      },
    });
    const stCode = resp && resp.status;
    if (stCode !== 1055 && stCode !== '1055') {
      throw new Error('设备拒绝远程 OTA status=' + stCode);
    }
    ug.tracking = true;
    ug.progress = 0;
    ug.status = '';
    ug.detail = '';
    ug.statusText = '已下发，等待设备上报进度…';
    ug.msg = ug.statusText;
    ug.err = '';
    toast('远程升级已下发，正在跟踪进度');
    if (ug._trackTimer) clearTimeout(ug._trackTimer);
    ug._trackTimer = setTimeout(() => {
      if (!ug.tracking) return;
      ug.tracking = false;
      ug.busy = false;
      if (!ug.err && String(ug.status) !== '6' && String(ug.status) !== 'SUCCEEDED') {
        ug.statusText = (ug.statusText || '升级中') + '（长时间无终态，请到设备页核对）';
        ug.msg = ug.statusText;
      }
      render();
    }, 15 * 60 * 1000);
  } catch (e) {
    console.error('[admin] remote ota', e);
    ug.tracking = false;
    ug.err = (e && e.message) || String(e);
    toast(ug.err, 'err');
  } finally {
    if (!ug.tracking) ug.busy = false;
    render();
  }
}


const DIAG_PREFIX = 'public/diagnostics/';

function deviceCodePrefix(kind) {
  const k = String(kind || '').toLowerCase();
  if (k.includes('robot')) return 'ROBOT';
  if (k.includes('ipc') || k.includes('camera')) return 'CAM';
  return 'DEV';
}

function inferLegacyDiagSource(fileName) {
  const f = String(fileName || '').toLowerCase();
  if (f.includes('console_systemd') || f.endsWith('.out.gz') || f.endsWith('.out')) return 'device';
  return 'app';
}

function isDiagSupportCode(s) {
  return /^[A-HJ-NP-Z2-9]{8}$/.test(String(s || ''));
}

// The diagnostics root also holds firmware, OTA receipts and the fleet index.
// Apply the same allowlist at every I/O boundary, including restored selections.
function isSupportLog(key) {
  if (typeof key!=='string' || !key.startsWith(DIAG_PREFIX)) return false;
  const parts=key.slice(DIAG_PREFIX.length).split('/');
  if (parts.some(p=>!p || p==='.' || p==='..') || !isDiagSupportCode(parts.at(-2))) return false;
  if (parts[0]==='app') return parts.length===4;
  if (parts[0]==='device') return parts.length===5 || parts.length===6;
  return parts.length===3 && !parts[0].startsWith('fleet-');
}

function manualLogParts(key) {
  return /^public\/diagnostics\/fleet-logs\/([\w-]{1,128})\/(\d{4}-\d\d-\d\dT\d\d-\d\d-\d\dZ-manual-[\w-]+-([a-f0-9]{16})\.json\.gz)$/.exec(key);
}

function isListedLog(key) {
  return isSupportLog(key) || !!manualLogParts(key);
}

function parseDiagKey(key) {
  const manual = manualLogParts(key);
  if (manual) return {source:'device', deviceId:manual[1], fileName:manual[2], code:'MANUAL-' + manual[3]};
  // New:
  //   public/diagnostics/app/{userId}/{code}/{file}
  //   public/diagnostics/device/{kind}/{deviceId}/{userId}/{code}/{file}
  // Mid (no deviceId):
  //   public/diagnostics/device/{kind}/{userId}/{code}/{file}
  // Legacy:
  //   public/diagnostics/{userId}/{code}/{file}
  const parts = String(key || '').split('/').filter(Boolean);
  const i = parts.indexOf('diagnostics');
  if (i < 0 || parts.length < i + 3) {
    return {
      source: 'app', deviceKind: '', deviceId: '', userId: '', code: '',
      fileName: parts[parts.length - 1] || key, supportCode: '',
    };
  }
  const head = parts[i + 1] || '';
  let source = 'app';
  let deviceKind = '';
  let deviceId = '';
  let userId = '';
  let code = '';
  let fileName = '';
  if (head === 'app') {
    source = 'app';
    userId = parts[i + 2] || '';
    code = parts[i + 3] || '';
    fileName = parts.slice(i + 4).join('/') || '';
  } else if (head === 'device') {
    source = 'device';
    deviceKind = parts[i + 2] || '';
    // Prefer path with deviceId when the 8-char support code sits at i+5.
    if (isDiagSupportCode(parts[i + 5])) {
      deviceId = parts[i + 3] || '';
      userId = parts[i + 4] || '';
      code = parts[i + 5] || '';
      fileName = parts.slice(i + 6).join('/') || '';
    } else {
      userId = parts[i + 3] || '';
      code = parts[i + 4] || '';
      fileName = parts.slice(i + 5).join('/') || '';
    }
  } else {
    // legacy flat path
    userId = head;
    code = parts[i + 2] || '';
    fileName = parts.slice(i + 3).join('/') || '';
    source = inferLegacyDiagSource(fileName);
    if (source === 'device') deviceKind = 'legacy';
  }
  let supportCode = '';
  if (code) {
    if (source === 'app') supportCode = 'APP-' + code;
    else if (deviceKind === 'legacy') supportCode = 'DIAG-' + code;
    else supportCode = deviceCodePrefix(deviceKind) + '-' + code;
  }
  return { source, deviceKind, deviceId, userId, code, fileName, supportCode };
}

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return v + ' B';
  if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB';
  return (v / (1024 * 1024)).toFixed(2) + ' MB';
}

async function loadDiagLogs(opts) {
  const o = opts || {};
  const creds = await resolvedCreds();
  if (!creds || !creds.accessKeyId) throw new Error('无临时凭证，请重新登录');
  const append = !!o.append && Array.isArray(state.diagLogs);
  const token = append && state.diagLogsMeta ? state.diagLogsMeta.nextToken : '';
  const res = await listS3Objects(creds, {
    bucket: S3_BUCKET,
    region: COGNITO.region,
    prefix: DIAG_PREFIX,
    continuationToken: token || undefined,
    maxKeys: 1000,
  });
  const mapped = (res.items || [])
    .filter(it=>isSupportLog(it.key))
    .map((it) => {
      const meta = parseDiagKey(it.key);
      return Object.assign({}, it, meta);
    });
  if (!append) {
    let cursor;
    const seen = new Set();
    do {
      const page = await listS3Objects(creds, {bucket:S3_BUCKET, region:COGNITO.region,
        prefix:DIAG_PREFIX + 'fleet-logs/', continuationToken:cursor, maxKeys:1000});
      for (const item of page.items || []) {
        if (manualLogParts(item.key)) mapped.push({...item, ...parseDiagKey(item.key)});
      }
      cursor = page.nextToken;
      if (cursor && seen.has(cursor)) throw new Error('Repeated S3 continuation token');
      seen.add(cursor);
    } while (cursor);
  }
  state.diagLogs = append ? (state.diagLogs || []).concat(mapped) : mapped;
  state.diagLogsMeta = { nextToken: res.nextToken || '', truncated: !!res.truncated };
}


const DIAG_ZIP_CACHE = new Map(); // s3 key → { files:[{name,size,text,binary}] }
const LOG_TAIL_LINES = 4000;
const LOG_MAX_SHOW_LINES = 8000;
let _fflateUnzip = null;

async function loadFflateUnzip() {
  if (_fflateUnzip) return _fflateUnzip;
  const mod = await import('../vendor/fflate.esm.js');
  if (typeof mod.unzipSync !== 'function') throw new Error('unzip 库加载失败');
  _fflateUnzip = mod.unzipSync;
  return _fflateUnzip;
}

function decodeLogBytes(u8) {
  const nuls = u8.length > 256 ? 8 : Math.max(1, Math.floor(u8.length / 32));
  let hits = 0;
  const lim = Math.min(u8.length, 4096);
  for (let i = 0; i < lim; i++) {
    if (u8[i] === 0) hits++;
    if (hits >= nuls && u8.length > 8) return { binary: true, text: '' };
  }
  try {
    return { binary: false, text: new TextDecoder('utf-8', { fatal: false }).decode(u8) };
  } catch (_) {
    return { binary: true, text: '' };
  }
}

function pickDefaultLogFile(files) {
  if (!files || !files.length) return '';
  const names = files.map((f) => f.name);
  const prefer = names.find((n) => /^ahs_app\.log$/i.test(n))
    || names.find((n) => /console_systemd/i.test(n))
    || names.find((n) => /\.log$/i.test(n))
    || names.find((n) => /device-info/i.test(n))
    || names[0];
  return prefer || '';
}

const LOG_TS_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?)/;

function parseLogTs(line) {
  const m = LOG_TS_RE.exec(line);
  if (!m) return NaN;
  const t = Date.parse(m[1]);
  return Number.isNaN(t) ? NaN : t;
}

function shortLogTs(iso) {
  if (!iso) return '';
  const s = String(iso).replace('T', ' ');
  return s.length >= 16 ? s.slice(5, 16) : s;
}

function logFileRange(f) {
  if (!f || !f.t0) return '';
  const a = shortLogTs(f.t0);
  const b = shortLogTs(f.t1 || f.t0);
  if (!b || a === b) return a;
  const sameDay = String(f.t0).slice(0, 10) === String(f.t1 || '').slice(0, 10);
  return a + ' → ' + (sameDay ? b.slice(6) : b);
}

function logGenRank(name) {
  const s = String(name || '').toLowerCase();
  if (s === 'device-info.txt') return -1000;
  const m = /^ahs_app(?:\.(\d+))?\.log$/.exec(s);
  if (!m) return 500;
  return m[1] ? Number(m[1]) : 0; // .2 更旧=2，当前=0
}

function enrichLogFile(f) {
  if (!f || f.t0 != null) return f;
  if (f.binary || !f.text) {
    f.t0 = '';
    f.t1 = '';
    f.ts0 = 0;
    return f;
  }
  const lines = String(f.text).split(/\r?\n/);
  let t0 = '', t1 = '', ts0 = 0, ts1 = 0;
  for (let i = 0; i < lines.length; i++) {
    const ts = parseLogTs(lines[i]);
    if (!Number.isNaN(ts)) {
      t0 = LOG_TS_RE.exec(lines[i])[1];
      ts0 = ts;
      break;
    }
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    const ts = parseLogTs(lines[i]);
    if (!Number.isNaN(ts)) {
      t1 = LOG_TS_RE.exec(lines[i])[1];
      ts1 = ts;
      break;
    }
  }
  f.t0 = t0;
  f.t1 = t1;
  f.ts0 = ts0 || ts1 || 0;
  return f;
}

function sortLinesByTime(lines, newestFirst) {
  const groups = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const ts = parseLogTs(line);
    if (!Number.isNaN(ts) || !groups.length) {
      groups.push({ ts: Number.isNaN(ts) ? 0 : ts, idx: i, lines: [line] });
    } else {
      groups[groups.length - 1].lines.push(line);
    }
  }
  groups.sort((a, b) => {
    const d = newestFirst ? (b.ts - a.ts) : (a.ts - b.ts);
    return d !== 0 ? d : (newestFirst ? b.idx - a.idx : a.idx - b.idx);
  });
  const out = [];
  for (let g = 0; g < groups.length; g++) {
    const ls = groups[g].lines;
    for (let k = 0; k < ls.length; k++) out.push(ls[k]);
  }
  return out;
}

function sortLogFiles(files) {
  const list = (files || []).map(enrichLogFile);
  return list.sort((a, b) => {
    const ra = logGenRank(a.name);
    const rb = logGenRank(b.name);
    if (ra < 0 || rb < 0) return ra - rb; // device-info 置顶
    if (a.ts0 && b.ts0 && a.ts0 !== b.ts0) return a.ts0 - b.ts0; // 旧 → 新
    if (ra !== rb) return rb - ra; // 无时间戳时 .2/.1 在当前之前
    return String(a.name).localeCompare(String(b.name));
  });
}

function buildLogViewText(file, q, showAll, newestFirst) {
  if (!file) return { text: '', meta: '', truncated: false, total: 0, shown: 0 };
  if (file.binary) return { text: '', meta: t('logBinary'), truncated: false, total: 0, shown: 0 };
  const newest = newestFirst !== false;
  let lines = String(file.text || '').split(/\r?\n/);
  const total = lines.length;
  const needle = (q || '').trim().toLowerCase();
  let picked;
  let truncated = false;
  if (needle) {
    const hit = [];
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].toLowerCase().includes(needle)) hit.push(lines[i]);
    }
    picked = sortLinesByTime(hit, newest);
    if (picked.length > LOG_MAX_SHOW_LINES) {
      picked = newest ? picked.slice(0, LOG_MAX_SHOW_LINES) : picked.slice(picked.length - LOG_MAX_SHOW_LINES);
      truncated = true;
    }
  } else {
    lines = sortLinesByTime(lines, newest);
    if (!showAll && lines.length > LOG_TAIL_LINES) {
      picked = newest ? lines.slice(0, LOG_TAIL_LINES) : lines.slice(lines.length - LOG_TAIL_LINES);
      truncated = true;
    } else if (lines.length > LOG_MAX_SHOW_LINES) {
      picked = newest ? lines.slice(0, LOG_MAX_SHOW_LINES) : lines.slice(lines.length - LOG_MAX_SHOW_LINES);
      truncated = true;
    } else {
      picked = lines;
    }
  }
  const shown = picked.length;
  let meta;
  if (needle) meta = t('logMatchHint').replace('{n}', String(shown)).replace('{total}', String(total));
  else if (truncated) meta = t('logTailHint').replace('{n}', String(shown)).replace('{total}', String(total));
  else meta = t('logLinesHint').replace('{n}', String(total));
  if (file.t0) meta += ' · ' + logFileRange(file);
  return { text: picked.join('\n'), meta, truncated, total, shown };
}

async function unzipDiagPack(buf) {
  const unzipSync = await loadFflateUnzip();
  const entries = unzipSync(new Uint8Array(buf));
  const files = [];
  Object.keys(entries || {}).forEach((name) => {
    if (!name || /\/$/.test(name)) return;
    const u8 = entries[name];
    const decoded = decodeLogBytes(u8);
    files.push({
      name: name.replace(/^.*\//, '') || name,
      path: name,
      size: u8.length,
      text: decoded.text,
      binary: decoded.binary,
    });
  });
  return sortLogFiles(files);
}

async function openDiagLogView(item) {
  if (!isListedLog(item?.key)) throw Error('Invalid support log path');
  const key = item && item.key;
  if (!key) return;
  const cached = DIAG_ZIP_CACHE.get(key);
  const title = item.supportCode || item.code || item.fileName || key;
  if (cached && cached.files && cached.files.length) {
    const unpackedName = parseDeviceInfoUserName(cached.files);
    if (unpackedName && item) {
      item.userName = unpackedName;
      const hit = (state.diagLogs || []).find((x) => x && x.key === key);
      if (hit) hit.userName = unpackedName;
    }
    state.logView = {
      key, title, item, busy: false, err: '',
      files: cached.files,
      fileName: pickDefaultLogFile(cached.files),
      q: '', wrap: false, showAll: false, newestFirst: true,
    };
    render();
    return;
  }
  state.logView = {
    key, title, item, busy: true, err: '', files: [], fileName: '', q: '', wrap: false, showAll: false, newestFirst: true,
  };
  render();
  try {
    const creds = await resolvedCreds();
    if (!creds || !creds.accessKeyId) throw new Error('无临时凭证，请重新登录');
    const buf = await getS3Object(creds, { bucket: S3_BUCKET, region: COGNITO.region, key });
    let files;
    if (/\.gz$/i.test(key) && !/\.tar\.gz$/i.test(key)) {
      const gunzipSync = (await import('../vendor/fflate.esm.js')).gunzipSync;
      const u8 = gunzipSync(new Uint8Array(buf));
      const decoded = decodeLogBytes(u8);
      const name = (item.fileName || key).replace(/\.gz$/i, '') || 'console_systemd.out';
      files = [{ name, path: name, size: u8.length, text: decoded.text, binary: decoded.binary }];
    } else if (/\.zip$/i.test(key)) {
      files = await unzipDiagPack(buf);
    } else {
      const u8 = new Uint8Array(buf);
      const decoded = decodeLogBytes(u8);
      const name = item.fileName || key.split('/').pop() || 'log.txt';
      files = [{ name, path: name, size: u8.length, text: decoded.text, binary: decoded.binary }];
    }
    if (!files.length) throw new Error(t('logEmptyZip'));
    DIAG_ZIP_CACHE.set(key, { files });
    const unpackedName = parseDeviceInfoUserName(files);
    if (unpackedName && item) {
      item.userName = unpackedName;
      const hit = (state.diagLogs || []).find((x) => x && x.key === key);
      if (hit) hit.userName = unpackedName;
    }
    if (!state.logView || state.logView.key !== key) return;
    state.logView.files = files;
    state.logView.fileName = pickDefaultLogFile(files);
    state.logView.busy = false;
    state.logView.err = '';
  } catch (e) {
    console.error('[admin] open diag log', e);
    if (state.logView && state.logView.key === key) {
      state.logView.busy = false;
      state.logView.err = (e && e.message) || String(e);
    }
    toast((e && e.message) || String(e), 'err');
  }
  render();
}

function renderLogView() {
  const v = state.logView;
  if (!v) return null;
  const files = sortLogFiles(v.files || []);
  const newest = v.newestFirst !== false;
  const cur = files.find((f) => f.name === v.fileName) || files[0] || null;
  const view = v.busy ? null : buildLogViewText(cur, v.q, v.showAll, newest);
  const fileBtns = files.map((f) => {
    const range = logFileRange(f);
    const isCurLog = /^ahs_app\.log$/i.test(f.name);
    return h('button', {
      class: 'log-file' + (cur && cur.name === f.name ? ' on' : ''),
      onclick: () => { v.fileName = f.name; v.q = ''; v.showAll = false; render(); },
    },
      h('span', { class: 'name' }, f.name, isCurLog ? h('em', { class: 'log-now' }, t('logNow')) : null),
      h('span', { class: 'sz' }, fmtBytes(f.size) + (range ? ' · ' + range : '')),
    );
  });

  const pre = h('pre', { class: 'log-pre' + (v.wrap ? ' wrap' : '') }, (view && view.text) || '');
  if (!v.busy && !v.q) {
    requestAnimationFrame(() => { pre.scrollTop = newest ? 0 : pre.scrollHeight; });
  }
  const metaEl = h('div', { class: 'log-meta faint' },
    v.busy ? t('logLoading') : (v.err || (view && view.meta) || ''));

  const qInp = h('input', {
    type: 'search',
    placeholder: t('searchInLog'),
    value: v.q || '',
    style: { flex: '1', minWidth: '160px' },
  });
  qInp.addEventListener('input', () => {
    v.q = qInp.value;
    const next = buildLogViewText(cur, v.q, v.showAll, newest);
    pre.textContent = next.text || (v.q.trim() ? t('logNoMatch') : '');
    metaEl.textContent = next.meta || '';
  });

  return h('div', { class: 'modal-mask log-mask', onclick: (ev) => { if (ev.target === ev.currentTarget && !v.busy) { state.logView = null; render(); } } },
    h('div', { class: 'glass modal log-view' },
      h('div', { class: 'log-head' },
        h('div', { class: 'log-head-id' },
          h('h3', {}, v.title || t('viewLog')),
          h('div', { class: 'log-path' },
            (v.item && userLabel(v.item.userId, v.item.userName))
              ? (userLabel(v.item.userId, v.item.userName) + '  ·  ') : '',
            v.item && v.item.fileName ? v.item.fileName : '',
            v.item && v.item.key ? '  ·  ' + v.item.key : ''),
        ),
        h('div', { class: 'row-actions' },
          h('button', { class: 'gbtn btn-sm', onclick: () => downloadDiagLog(v.item) }, fa('fa-download'), ' ' + t('download')),
          h('button', { class: 'gbtn icon btn-sm', title: t('cancel'), 'aria-label': t('cancel'), onclick: () => { state.logView = null; render(); } }, fa('fa-xmark')),
        ),
      ),
      v.err && !v.busy ? h('div', { class: 'admin-msg err' }, v.err) : null,
      v.busy
        ? h('div', { class: 'log-loading' }, loading(t('logLoading')))
        : h('div', { class: 'log-body' },
            h('div', { class: 'log-files' },
              h('div', { class: 'log-files-title' }, t('logFiles')),
              ...fileBtns,
            ),
            h('div', { class: 'log-main' },
              h('div', { class: 'log-toolbar' },
                qInp,
                h('button', {
                  class: 'gbtn btn-sm' + (newest ? ' primary' : ''),
                  onclick: () => { v.newestFirst = !newest; render(); },
                }, newest ? t('logNewestFirst') : t('logOldestFirst')),
                h('button', {
                  class: 'gbtn btn-sm' + (v.wrap ? ' primary' : ''),
                  onclick: () => { v.wrap = !v.wrap; render(); },
                }, t('logWrap')),
                (!v.q && view && view.truncated)
                  ? h('button', { class: 'gbtn btn-sm', onclick: () => { v.showAll = true; render(); } }, t('showAllLog'))
                  : null,
                h('button', {
                  class: 'gbtn btn-sm primary',
                  title: t('copyView'),
                  disabled: v.busy || !(view && view.text),
                  onclick: () => copyText((view && view.text) || pre.textContent || ''),
                }, fa('fa-copy'), ' ' + t('copyView')),
              ),
              metaEl,
              pre,
            ),
          ),
    ),
  );
}

function sanitizeFilePart(s) {
  return String(s || '')
    .replace(/[<>:"/\\|?*\s]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 72);
}

function diagStamp(iso) {
  const d = new Date(iso || Date.now());
  const t = Number.isNaN(d.getTime()) ? new Date() : d;
  const p = (n) => String(n).padStart(2, '0');
  return `${t.getFullYear()}${p(t.getMonth() + 1)}${p(t.getDate())}-${p(t.getHours())}${p(t.getMinutes())}${p(t.getSeconds())}`;
}

function origDiagExt(fileName, key) {
  const orig = String(fileName || (key && String(key).split('/').pop()) || 'log.bin');
  if (/\.tar\.gz$/i.test(orig)) return '.tar.gz';
  if (/\.out\.gz$/i.test(orig)) return '.out.gz';
  const i = orig.lastIndexOf('.');
  return i >= 0 ? orig.slice(i) : '';
}

function diagDownloadName(item) {
  const it = item || {};
  const code = sanitizeFilePart(it.supportCode || it.code) || 'log';
  const isDev = (it.source || 'app') === 'device';
  const rawId = isDev ? (it.deviceId || it.userId) : it.userId;
  const id = sanitizeFilePart(rawId);
  const idSeg = id ? ((isDev ? 'dev-' : 'app-') + id) : (isDev ? 'device' : 'app');
  return `${code}_${idSeg}_${diagStamp(it.lastModified)}${origDiagExt(it.fileName, it.key)}`;
}

function saveBlobAs(buf, name) {
  const blob = new Blob([buf], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

async function downloadDiagLog(item) {
  if (!isListedLog(item?.key)) throw Error('Invalid support log path');
  try {
    const creds = await resolvedCreds();
    const buf = await getS3Object(creds, { bucket: S3_BUCKET, region: COGNITO.region, key: item.key });
    const name = diagDownloadName(item);
    saveBlobAs(buf, name);
    toast(name);
  } catch (e) {
    toast((e && e.message) || String(e), 'err');
  }
}

function askDeleteDiagLog(item) {
  askDeleteDiagLogs([item]);
}
function logsSelectedKeys() {
  return Object.keys(state.logsSelected || {}).filter((k) => state.logsSelected[k]);
}
function logsSelectedCount() { return logsSelectedKeys().length; }
function toggleLogsSelected(key, on) {
  const next = Object.assign({}, state.logsSelected || {});
  if (on) next[key] = true;
  else delete next[key];
  state.logsSelected = next;
}
function setLogsSelectedMany(keys, on) {
  const next = Object.assign({}, state.logsSelected || {});
  (keys || []).forEach((k) => {
    if (!k) return;
    if (on) next[k] = true;
    else delete next[k];
  });
  state.logsSelected = next;
}
async function deleteOneDiagLog(item, creds) {
  if (!isSupportLog(item?.key)) throw Error('Invalid support log path');
  await deleteS3Object(creds, { bucket: S3_BUCKET, region: COGNITO.region, key: item.key });
  DIAG_ZIP_CACHE.delete(item.key);
  if (state.logView && state.logView.key === item.key) state.logView = null;
}
function askDeleteDiagLogs(items) {
  const list = (items || []).filter(x=>isSupportLog(x?.key));
  if (!list.length) { toast(t('logsBatchNone'), 'err'); return; }
  const preview = list.slice(0, 8).map((item) =>
    `${item.supportCode || item.code || shortId(item.key)} · ${item.fileName || item.key}`
  ).join('\n');
  const more = list.length > 8 ? `\n… (+${list.length - 8})` : '';
  state.confirm = {
    title: list.length === 1 ? t('confirmDelLog') : t('confirmDelLogs'),
    body: `${preview}${more}\n\n${t('logsBatchDelHint')}`,
    okText: t('confirmDelOk'),
    onOk: async () => {
      const total = list.length;
      let ok = 0, fail = 0;
      const left = Object.assign({}, state.logsSelected || {});
      let creds = null;
      const paintProgress = (i, item) => {
        const name = (item && (item.supportCode || item.code || item.fileName)) || shortId(item && item.key);
        const pct = total ? Math.round((i / total) * 100) : 0;
        state.confirm = {
          kind: 'progress',
          hideCancel: true,
          busy: true,
          title: t('logsBatchDelWorking'),
          body: t('logsBatchDelProgress')
            .replace('{i}', String(Math.min(i + 1, total)))
            .replace('{n}', String(total))
            .replace('{name}', name),
          progress: pct,
          progressText: `${Math.min(i, total)} / ${total}`,
        };
        render();
      };
      paintProgress(0, list[0]);
      try { creds = await resolvedCreds(); }
      catch (e) {
        state.confirm = null;
        toast((e && e.message) || String(e), 'err');
        render();
        return;
      }
      for (let i = 0; i < list.length; i++) {
        const item = list[i];
        paintProgress(i, item);
        try {
          await deleteOneDiagLog(item, creds);
          ok++;
          delete left[item.key];
          state.diagLogs = (state.diagLogs || []).filter((x) => x.key !== item.key);
        } catch (e) {
          fail++;
          console.error('[admin] delete diag log', item && item.key, e);
        }
        paintProgress(i + 1, item);
      }
      state.logsSelected = left;
      const summary = t('logsBatchDelSummary')
        .replace('{ok}', String(ok))
        .replace('{fail}', String(fail))
        .replace('{n}', String(total));
      state.confirm = {
        kind: fail ? 'partial' : 'success',
        hideCancel: true,
        busy: false,
        title: t('logsBatchDelDone'),
        body: summary,
        sub: fail ? t('batchPartialHint') : t('batchSuccessHint'),
        stats: { ok, fail, total },
        okText: t('gotIt'),
        onOk: () => { state.confirm = null; render(); },
      };
      render();
      if (fail) toast(`${t('logsBatchDelDone')}: ${ok} OK / ${fail} fail`, 'err');
      else toast(`${t('logsBatchDelDone')}: ${ok}`);
    },
  };
  render();
}
function askDeleteSelectedDiagLogs(visibleList) {
  const keys = new Set(logsSelectedKeys());
  const items = (visibleList || state.diagLogs || []).filter((x) => keys.has(x.key));
  askDeleteDiagLogs(items);
}

function logsRelTime(iso) {
  const ts = Date.parse(iso || '');
  if (!ts) return '—';
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (sec < 45) return t('logsJustNow');
  if (sec < 3600) return t('logsMinsAgo').replace('{n}', String(Math.max(1, Math.floor(sec / 60))));
  if (sec < 86400) return t('logsHoursAgo').replace('{n}', String(Math.floor(sec / 3600)));
  if (sec < 86400 * 7) return t('logsDaysAgo').replace('{n}', String(Math.floor(sec / 86400)));
  return fmt(iso);
}

function logsDayKey(iso) {
  const d = new Date(iso || '');
  if (Number.isNaN(d.getTime())) return 'other';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function logsDayLabel(key) {
  if (key === 'other') return t('colUpdated');
  const now = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const today = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
  const y = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const yesterday = `${y.getFullYear()}-${p(y.getMonth() + 1)}-${p(y.getDate())}`;
  if (key === today) return t('logsToday');
  if (key === yesterday) return t('logsYesterday');
  return key;
}

function logsKindIcon(row) {
  if ((row.source || 'app') === 'app') return 'fa-mobile-alt';
  const k = String(row.deviceKind || '').toLowerCase();
  if (k.includes('cam') || k.includes('ipc')) return 'fa-video';
  if (k.includes('robot')) return 'fa-robot';
  return 'fa-microchip';
}

function logsSearchBox() {
  const wrap = h('div', { class: 'logs-search' }, fa('fa-magnifying-glass'));
  wrap.appendChild(searchBox(t('searchLogs')));
  return wrap;
}

function logsSourceCard(id, count, latestIso) {
  const on = (state.logsSource === 'device' ? 'device' : 'app') === id;
  const isDev = id === 'device';
  return h('button', {
    type: 'button',
    class: 'logs-source' + (isDev ? ' is-device' : '') + (on ? ' on' : ''),
    onclick: () => { state.logsSource = id; state.q = ''; state.logsSelected = {}; render(); },
  },
    h('span', { class: 'logs-source-ico' }, fa(isDev ? 'fa-robot' : 'fa-mobile-alt')),
    h('span', { class: 'k' }, isDev ? t('logsTabDevice') : t('logsTabApp')),
    h('span', { class: 'v num' }, String(count)),
    h('span', { class: 's' }, latestIso ? (t('logsLatest') + ' · ' + logsRelTime(latestIso)) : t(isDev ? 'logsDeviceEmpty' : 'logsAppEmpty')),
  );
}

function parseDeviceInfoUserName(files) {
  const f = (files || []).find((x) => /device-info/i.test(x.name || x.path || ''));
  if (!f || !f.text) return '';
  const m = String(f.text).match(/^userName=(.*)$/m);
  return (m && m[1].trim()) || '';
}
async function hydrateLogUsers() {
  const rows = state.diagLogs || [];
  const ids = [...new Set(rows.map((r) => r && r.userId).filter(Boolean))];
  const missing = ids.filter((id) => !userLabel(id));
  if (!missing.length) return;
  await Promise.all(missing.slice(0, 40).map(async (id) => {
    try {
      let row = await resolveUserRow(id);
      if (!row) {
        const byPk = await listAllUsers({ id: { eq: id } });
        row = byPk && byPk[0];
      }
      if (!row) {
        const byName = await listAllUsers({ awsUserName: { eq: id } });
        row = byName && byName[0];
      }
      if (row) mergeUsers([row]);
    } catch (_) {}
  }));
}
function logsUserChips(r) {
  const userId = (r && r.userId) || '';
  const name = userLabel(userId, r && r.userName);
  const out = [];
  if (name) {
    out.push(h('span', {
      class: 'logs-chip',
      title: userId ? (name + ' · ' + userId) : name,
      onclick: (e) => { e.stopPropagation(); copyText(name); },
    }, fa('fa-user'), h('span', { class: 'clip' }, name)));
  }
  if (userId) {
    out.push(h('span', {
      class: 'logs-chip mute',
      title: userId,
      onclick: (e) => { e.stopPropagation(); copyText(userId); },
    }, h('span', { class: 'clip' }, shortId(userId))));
  }
  return out;
}

function logsPackCard(r) {
  const isDev = (r.source || 'app') === 'device';
  const code = r.supportCode || r.code || '—';
  const checked = !!(state.logsSelected && state.logsSelected[r.key]);
  const check = h('label', {
    class: 'ota-check',
    title: t('logsSelect'),
    onclick: (e) => e.stopPropagation(),
  }, h('input', {
    type: 'checkbox',
    checked: checked ? true : false,
    onchange: (e) => {
      e.stopPropagation();
      toggleLogsSelected(r.key, !!e.target.checked);
      render();
    },
  }));
  return h('article', {
    class: 'glass logs-card' + (isDev ? ' is-device' : '') + (checked ? ' is-checked' : ''),
    onclick: () => openDiagLogView(r),
  },
    isSupportLog(r.key) ? check : null,
    h('div', { class: 'logs-card-mark' }, fa(logsKindIcon(r))),
    h('div', { class: 'logs-card-body' },
      h('button', {
        type: 'button',
        class: 'logs-card-code',
        title: t('copyCode'),
        onclick: (e) => { e.stopPropagation(); copyText(code); },
      }, code, fa('fa-copy')),
      h('div', { class: 'logs-card-meta' },
        r.fileName ? h('span', { class: 'logs-chip mute' }, h('span', { class: 'clip' }, r.fileName)) : null,
        isDev && r.deviceKind ? h('span', { class: 'logs-chip' }, r.deviceKind) : null,
        isDev && r.deviceId
          ? h('span', {
              class: 'logs-chip',
              title: r.deviceId,
              onclick: (e) => { e.stopPropagation(); copyText(r.deviceId); },
            }, fa('fa-microchip'), h('span', { class: 'clip' }, shortId(r.deviceId)))
          : null,
        ...logsUserChips(r),
        h('span', { class: 'logs-chip mute' }, fmtBytes(r.size)),
      ),
    ),
    h('div', { class: 'logs-card-side' },
      cardWhen(r.lastModified),
      h('div', { class: 'row-actions', onclick: (e) => e.stopPropagation() },
        h('button', { class: 'gbtn primary btn-sm', onclick: () => openDiagLogView(r) }, t('viewLog')),
        h('button', { class: 'gbtn icon btn-sm', title: t('download'), 'aria-label': t('download'), onclick: () => downloadDiagLog(r) }, fa('fa-download')),
        isSupportLog(r.key) ? h('button', { class: 'gbtn icon btn-sm danger', title: t('delete'), 'aria-label': t('delete'), onclick: () => askDeleteDiagLog(r) }, fa('fa-trash')) : null,
      ),
    ),
  );
}

function viewLogs() {
  const src = state.logsSource === 'device' ? 'device' : 'app';
  const all = state.diagLogs || [];
  const appRows = all.filter((r) => (r.source || 'app') === 'app');
  const devRows = all.filter((r) => (r.source || 'app') === 'device');
  let rows = (src === 'device' ? devRows : appRows).slice();
  if (src === 'app' && state.logsAppUser) rows = rows.filter(r => r.userId === state.logsAppUser);
  rows = rows.filter((r) => matchQ([r.supportCode, r.code, r.userId, userLabel(r.userId, r.userName), r.deviceId, r.fileName, r.deviceKind, r.key]));
  rows.sort((a, b) => (Date.parse(b.lastModified || '') || 0) - (Date.parse(a.lastModified || '') || 0));
  const meta = state.diagLogsMeta || {};
  const latestOf = (list) => (list[0] && list[0].lastModified) || '';
  const appSorted = appRows.slice().sort((a, b) => (Date.parse(b.lastModified || '') || 0) - (Date.parse(a.lastModified || '') || 0));
  const devSorted = devRows.slice().sort((a, b) => (Date.parse(b.lastModified || '') || 0) - (Date.parse(a.lastModified || '') || 0));

  const groups = [];
  rows.slice(0, 500).forEach((r) => {
    const key = logsDayKey(r.lastModified);
    const last = groups[groups.length - 1];
    if (!last || last.key !== key) groups.push({ key, items: [r] });
    else last.items.push(r);
  });

  const stream = state.loadingTab || state.diagLogs == null
    ? loading('…')
    : (!rows.length
      ? h('div', { class: 'glass logs-empty' },
          fa(src === 'device' ? 'fa-robot' : 'fa-mobile-alt'),
          h('h2', {}, src === 'device' ? t('logsDeviceEmpty') : t('logsAppEmpty')),
          h('p', {}, src === 'device' ? t('logsDeviceHint') : t('logsAppHint')),
        )
      : h('div', { class: 'logs-stream' },
          ...groups.map((g) => h('section', { class: 'logs-day' },
            h('div', { class: 'logs-day-h' }, logsDayLabel(g.key) + ' · ' + g.items.length),
            ...g.items.map(logsPackCard),
          )),
        ));

  const visibleKeys = rows.slice(0, 500).map((r) => r.key).filter(isSupportLog);
  const selN = logsSelectedCount();
  const allVisibleChecked = visibleKeys.length > 0 && visibleKeys.every((k) => state.logsSelected && state.logsSelected[k]);
  const batchBar = h('div', { class: 'ota-batch' },
    h('label', { class: 'ota-check dock' },
      h('input', {
        type: 'checkbox',
        checked: allVisibleChecked ? true : false,
        onchange: (e) => {
          setLogsSelectedMany(visibleKeys, !!e.target.checked);
          render();
        },
      }),
      h('span', {}, allVisibleChecked ? t('logsClearSel') : t('logsSelectAll')),
    ),
    selN ? h('span', { class: 'logs-chip' }, t('logsSelectedN').replace('{n}', String(selN))) : null,
    h('button', {
      class: 'gbtn btn-sm danger',
      disabled: selN ? false : true,
      onclick: () => askDeleteSelectedDiagLogs(rows.slice(0, 500)),
    }, fa('fa-trash'), ' ' + t('logsBatchDel')),
  );

  return h('div', { class: 'logs-page' },
    h('div', { class: 'glass logs-hero' },
      h('div', {},
        h('div', { class: 'logs-kicker' }, t('logsEyebrow')),
        h('h1', {}, src === 'device' ? t('logsDevice') : t('logsApp')),
        h('div', { class: 'logs-hero-sub' }, src === 'device' ? t('logsDeviceSub') : t('logsAppSub')),
        h('div', { class: 'logs-hero-meta' },
          chip(String(rows.length) + ' ' + t('logsCount')),
          meta.truncated ? chip(t('logsTrunc'), 'stat-offline') : null,
        ),
      ),
      h('div', { class: 'logs-source-grid' },
        logsSourceCard('app', appRows.length, latestOf(appSorted)),
        logsSourceCard('device', devRows.length, latestOf(devSorted)),
      ),
    ),
    h('div', { class: 'glass logs-dock' },
      src === 'device' ? h('button', {class:'gbtn btn-sm', onclick:() => {
        state.openLogDiagnostics = true;
        goTab('fleet');
      }}, fa('fa-stethoscope'), ' ' + (getLang().startsWith('zh') ? '选择设备并点名上报' : 'Request device logs')) :
      h('select', {'aria-label':t('logsTabApp'), onchange:e => {
        state.logsAppUser = e.target.value; state.logsSelected = {}; render();
      }}, h('option',{value:'',selected:!state.logsAppUser}, getLang().startsWith('zh') ? '全部 App 用户' : 'All app users'),
        ...Array.from(new Map(appRows.filter(r=>r.userId).map(r=>[r.userId,userLabel(r.userId,r.userName)||r.userId])))
          .sort((a,b)=>a[1].localeCompare(b[1])).map(([id,name])=>h('option',{value:id,selected:id===state.logsAppUser},name))),
      logsSearchBox(), batchBar,
      h('button', { class: 'gbtn btn-sm', onclick: async () => {
        state.diagLogs = null; state.diagLogsMeta = null; state.logsSelected = {}; render();
        try { await loadDiagLogs(); await hydrateLogUsers(); toast(t('dataRefreshed')); }
        catch (e) { toast((e && e.message) || String(e), 'err'); }
        render();
      } }, fa('fa-rotate'), ' ' + t('refresh')),
      meta.nextToken ? h('button', { class: 'gbtn primary btn-sm', onclick: async () => {
        try { await loadDiagLogs({ append: true }); await hydrateLogUsers(); toast(t('dataRefreshed')); }
        catch (e) { toast((e && e.message) || String(e), 'err'); }
        render();
      } }, t('logsLoadMore')) : null,
    ),
    stream,
  );
}



/** 用量区间：同日 MM-DD，跨日 MM-DD – MM-DD（不用箭头，避免像坏掉的区间） */
function formatMdRangeLabel(fromIso, toIso) {
  if (!fromIso || !toIso) return '—';
  const a = String(fromIso).slice(5, 10);
  const b = String(toIso).slice(5, 10);
  if (!a || !b) return '—';
  return a === b ? a : (a + ' – ' + b);
}

/** 声网套餐 pill：本月累计截至今日（不展示起止区间，避免与图表 7d 混淆） */
function formatAgoraMonthLabel(range) {
  if (!range || !range.toDate) return t('agoraMonthToDate');
  const md = String(range.toDate).slice(5, 10);
  if (!md) return t('agoraMonthToDate');
  return t('agoraMonthToDate') + ' · ' + t('agoraAsOf').replace('{d}', md);
}

/** 按日历补齐近 N 天（含 toDate），无用量日填 0，让 7d 轴真有 7 格 */
function padDailySeries(daily, days, endIso) {
  const n = Math.max(1, Number(days) || 7);
  const end = String(endIso || '').slice(0, 10);
  const endMs = end ? Date.parse(end + 'T00:00:00Z') : Date.now();
  if (!Number.isFinite(endMs)) return (daily || []).slice(-n);
  const byDate = {};
  for (const d of (daily || [])) {
    const k = String(d.date || '').slice(0, 10);
    if (k) byDate[k] = d;
  }
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const ms = endMs - i * 86400000;
    const dt = new Date(ms);
    const key = dt.toISOString().slice(0, 10);
    out.push(byDate[key] || {
      date: key,
      standardMinutes: 0,
      seconds: { audio: 0, hd: 0, hdp: 0, fullHd: 0, video2k: 0, video2kPlus: 0 },
    });
  }
  return out;
}

const AGORA_QUOTA_DEFAULT = 10000;

function agoraRisk(pct) {
  if (pct >= 100) return { level: 'exhausted', key: 'agoraRiskExhausted', cls: 'err' };
  if (pct >= 90) return { level: 'critical', key: 'agoraRiskCritical', cls: 'err' };
  if (pct >= 70) return { level: 'warn', key: 'agoraRiskWarn', cls: 'warn' };
  return { level: 'ok', key: 'agoraRiskOk', cls: 'ok' };
}

function sumUsageDays(usages) {
  const totals = { audio: 0, hd: 0, hdp: 0, fullHd: 0, video2k: 0, video2kPlus: 0 };
  let minutes = 0;
  const daily = [];
  for (const row of (usages || [])) {
    const u = row.usage || {};
    const got = agoraStandardMinutesFromUsage(u);
    minutes += got.standardMinutes;
    for (const k of Object.keys(totals)) totals[k] += got.seconds[k] || 0;
    const date = typeof row.date === 'string' ? row.date.slice(0, 10)
      : (row.date ? new Date(row.date).toISOString().slice(0, 10) : '');
    daily.push({ date, standardMinutes: got.standardMinutes, seconds: got.seconds });
  }
  return { totals, minutes, daily };
}

async function loadAgora() {
  const range = agoraMonthUtcRange();
  const quota = Number(state.agoraQuotaMinutes) || AGORA_QUOTA_DEFAULT;
  try {
    const projects = await getAgoraProjects();
    let creds = [];
    try { creds = await listAgoraProjectCredentials(); } catch (e) { console.warn('[agora] creds', e); }
    const credByApp = {};
    for (const c of (creds || [])) {
      const k = String((c && c.appId) || '').trim().toLowerCase();
      if (k) credByApp[k] = c;
    }
    for (const p of projects) {
      const hit = credByApp[String(p.appId || '').trim().toLowerCase()];
      p.appCertificate = hit ? (hit.appCertificate || '') : '';
      p.credUpdatedAt = hit ? (hit.updatedAt || '') : '';
    }
    const byProject = {};
    let accountMinutes = 0;
    const accountSec = { audio: 0, hd: 0, hdp: 0, fullHd: 0, video2k: 0, video2kPlus: 0 };
    for (const p of projects) {
      try {
        const raw = await getAgoraUsage({
          projectId: p.id, fromDate: range.fromDate, toDate: range.toDate, business: 'default',
        });
        const summed = sumUsageDays(raw.usages || []);
        byProject[p.id] = summed;
        accountMinutes += summed.minutes;
        for (const k of Object.keys(accountSec)) accountSec[k] += summed.totals[k] || 0;
      } catch (e) {
        console.warn('[agora] usage', p.id, e);
        byProject[p.id] = { totals: {}, minutes: 0, daily: [], err: (e && e.message) || String(e) };
      }
    }
    if (!state.agoraProjectId && projects.length) {
      const robot = projects.find((x) => /robot/i.test(x.name || ''));
      state.agoraProjectId = robot ? robot.id : '';
    }
    state.agora = {
      projects, byProject, range, quota,
      credByApp,
      accountMinutes, accountSec,
      refreshedAt: new Date().toISOString(),
      err: '',
    };
  } catch (e) {
    console.error('[agora]', e);
    state.agora = {
      projects: [], byProject: {}, range, quota,
      accountMinutes: 0, accountSec: {},
      refreshedAt: new Date().toISOString(),
      err: (e && e.message) || String(e),
    };
    throw e;
  }
}

/** SVG via createElementNS — plain h() breaks polyline/circle rendering. */
function svgEl(tag, props = {}, ...kids) {
  const e = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (k === 'class') e.setAttribute('class', v);
    else if (v !== null && v !== undefined && v !== false) e.setAttribute(k, v === true ? '' : String(v));
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    e.appendChild(typeof kid === 'string' ? document.createTextNode(kid) : kid);
  }
  return e;
}

function agoraRing(pct) {
  const p = Math.max(0, Math.min(100, pct));
  const r = 52;
  const c = 2 * Math.PI * r;
  const dash = (p / 100) * c;
  const risk = agoraRisk(p);
  return h('div', { class: 'agora-ring', 'data-risk': risk.level },
    svgEl('svg', { viewBox: '0 0 120 120', class: 'agora-ring-svg' },
      svgEl('circle', { class: 'agora-ring-track', cx: '60', cy: '60', r: String(r), fill: 'none' }),
      svgEl('circle', {
        class: 'agora-ring-bar', cx: '60', cy: '60', r: String(r), fill: 'none',
        'stroke-dasharray': `${dash} ${c}`,
        transform: 'rotate(-90 60 60)',
      }),
    ),
    h('div', { class: 'agora-ring-label' },
      h('div', { class: 'agora-ring-pct' }, p.toFixed(p >= 10 ? 0 : 1) + '%'),
      h('div', { class: 'agora-ring-cap' }, t('agoraPercent')),
    ),
  );
}

/** Agora list price USD / 1000 minutes of that media type (Console pricing). */
const AGORA_PRICE_PER_1K = {
  audio: 0.99,
  hd: 3.99,
  fullHd: 8.99,
  video2k: 15.99,
  video2kPlus: 35.99,
};
const AGORA_SERIES = [
  { key: 'audio', labelKey: 'agoraAudio', color: '#F59E0B', priceKey: 'audio' },
  { key: 'hd', labelKey: 'agoraHd', color: '#3B82F6', priceKey: 'hd', merge: ['hd', 'hdp'] },
  { key: 'fullHd', labelKey: 'agoraFullHd', color: '#22C55E', priceKey: 'fullHd' },
  { key: 'video2k', labelKey: 'agoraVideo2k', color: '#EC4899', priceKey: 'video2k' },
  { key: 'video2kPlus', labelKey: 'agoraVideo2kPlus', color: '#A855F7', priceKey: 'video2kPlus' },
];

function secOf(sec, keys) {
  const s = sec || {};
  return keys.reduce((n, k) => n + (Number(s[k]) || 0), 0);
}
function minOfSec(sec) { return (Number(sec) || 0) / 60; }

function agoraCostFromSeconds(sec) {
  const audioMin = minOfSec(secOf(sec, ['audio']));
  const hdMin = minOfSec(secOf(sec, ['hd', 'hdp']));
  const fhdMin = minOfSec(secOf(sec, ['fullHd']));
  const k2Min = minOfSec(secOf(sec, ['video2k']));
  const k2pMin = minOfSec(secOf(sec, ['video2kPlus']));
  const lines = [
    { key: 'agoraAudio', min: audioMin, rate: AGORA_PRICE_PER_1K.audio, color: '#F59E0B' },
    { key: 'agoraHd', min: hdMin, rate: AGORA_PRICE_PER_1K.hd, color: '#3B82F6' },
    { key: 'agoraFullHd', min: fhdMin, rate: AGORA_PRICE_PER_1K.fullHd, color: '#22C55E' },
    { key: 'agoraVideo2k', min: k2Min, rate: AGORA_PRICE_PER_1K.video2k, color: '#EC4899' },
    { key: 'agoraVideo2kPlus', min: k2pMin, rate: AGORA_PRICE_PER_1K.video2kPlus, color: '#A855F7' },
  ].map((x) => ({ ...x, usd: (x.min / 1000) * x.rate }));
  const listUsd = lines.reduce((n, x) => n + x.usd, 0);
  return { lines, listUsd };
}

function fmtUsd(n) {
  const x = Number(n) || 0;
  if (x > 0 && x < 0.01) return '<$0.01';
  return '$' + x.toFixed(2);
}
function fmtMin1(n) {
  const x = Number(n) || 0;
  if (x >= 100) return String(Math.round(x));
  if (x >= 10) return x.toFixed(1);
  return x.toFixed(2);
}

/** Multi-series SVG line chart (Agora Console Usage style). */
function agoraUsageChart(daily, days = 7, type = 'line', endIso = '') {
  const rows = padDailySeries(daily, days, endIso || (daily && daily.length && daily[daily.length - 1].date));
  if (!rows.length) return h('div', { class: 'faint', style: { fontSize: '12px' } }, '—');

  const series = AGORA_SERIES.map((s) => ({
    ...s,
    values: rows.map((d) => {
      const sec = d.seconds || {};
      const keys = s.merge || [s.key];
      return minOfSec(secOf(sec, keys));
    }),
  }));
  const isBar = type === 'bar';
  const dayTotals = rows.map((_, i) => series.reduce((sum, s) => sum + (s.values[i] || 0), 0));
  const ymax = Math.max(1, ...(isBar ? dayTotals : series.flatMap((s) => s.values)));
  const W = 720, H = 220, padL = 40, padR = 16, padT = 18, padB = 30;
  const iw = W - padL - padR, ih = H - padT - padB;
  const n = rows.length;
  const xAt = (i) => padL + (n <= 1 ? iw / 2 : (i / (n - 1)) * iw);
  const yAt = (v) => padT + ih - (v / ymax) * ih;

  const kids = [];
  for (let g = 0; g <= 4; g++) {
    const y = padT + (ih * g) / 4;
    const val = ymax * (1 - g / 4);
    kids.push(svgEl('line', { x1: padL, x2: W - padR, y1: y, y2: y, class: 'agora-chart-grid' }));
    kids.push(svgEl('text', { x: padL - 8, y: y + 4, class: 'agora-chart-axis', 'text-anchor': 'end' },
      fmtMin1(val)));
  }
  if (isBar) {
    const slot = iw / Math.max(n, 1);
    const bw = Math.max(5, Math.min(28, slot * 0.58));
    rows.forEach((_, i) => {
      const cx = n <= 1 ? padL + iw / 2 : xAt(i);
      let yBase = padT + ih;
      // 自下而上堆叠，顺序与图例一致
      for (let si = series.length - 1; si >= 0; si--) {
        const s = series[si];
        const v = s.values[i] || 0;
        if (v <= 0) continue;
        const bh = Math.max(1, (v / ymax) * ih);
        const y = yBase - bh;
        kids.push(svgEl('rect', {
          x: cx - bw / 2, y, width: bw, height: bh, rx: 2,
          fill: s.color, opacity: '0.92', class: 'agora-chart-bar',
        }));
        yBase = y;
      }
    });
  } else {
    for (const s of series) {
      const pts = s.values.map((v, i) => `${xAt(i)},${yAt(v)}`).join(' ');
      kids.push(svgEl('polyline', {
        points: pts, fill: 'none', stroke: s.color, 'stroke-width': '2.25',
        'stroke-linecap': 'round', 'stroke-linejoin': 'round', class: 'agora-chart-line',
      }));
      s.values.forEach((v, i) => {
        if (v <= 0) return;
        kids.push(svgEl('circle', { cx: xAt(i), cy: yAt(v), r: '3.2', fill: s.color, class: 'agora-chart-dot' }));
      });
    }
  }
  rows.forEach((d, i) => {
    if (n > 12 && i !== 0 && i !== n - 1 && i % 2) return;
    kids.push(svgEl('text', { x: xAt(i), y: H - 8, class: 'agora-chart-axis', 'text-anchor': 'middle' },
      (d.date || '').slice(5)));
  });

  return h('div', { class: 'agora-chart-wrap' },
    svgEl('svg', { class: 'agora-chart-svg', viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'xMidYMid meet' },
      ...kids),
  );
}
function agoraLineChart(daily, days = 7) {
  return agoraUsageChart(daily, days, 'line');
}

function agoraDailyTable(daily, days = 7, endIso = '') {
  const rows = padDailySeries(daily, days, endIso).slice().reverse();
  if (!rows.length) return null;
  return h('div', { class: 'agora-daily-table' },
    h('table', { class: 'admin-table' },
      h('thead', {}, h('tr', {},
        h('th', {}, t('agoraColDate')),
        h('th', {}, t('agoraAudio')),
        h('th', {}, t('agoraHd')),
        h('th', {}, t('agoraFullHd')),
        h('th', {}, t('agoraVideo2k')),
        h('th', {}, t('agoraVideo2kPlus')),
        h('th', {}, t('agoraStdMin')),
      )),
      h('tbody', {}, ...rows.map((d) => {
        const s = d.seconds || {};
        return h('tr', {},
          h('td', { class: 'mono' }, d.date || '—'),
          h('td', {}, fmtMin1(minOfSec(s.audio)) + ' ' + t('agoraMinUnit')),
          h('td', {}, fmtMin1(minOfSec(secOf(s, ['hd', 'hdp']))) + ' ' + t('agoraMinUnit')),
          h('td', {}, fmtMin1(minOfSec(s.fullHd)) + ' ' + t('agoraMinUnit')),
          h('td', {}, fmtMin1(minOfSec(s.video2k)) + ' ' + t('agoraMinUnit')),
          h('td', {}, fmtMin1(minOfSec(s.video2kPlus)) + ' ' + t('agoraMinUnit')),
          h('td', {}, fmtMin1(d.standardMinutes)),
        );
      })),
    ),
  );
}



function switchCloudSubScope(k) {
  const next = k === 'amazon' ? 'amazon' : 'agora';
  if ((state.cloudSubScope === 'amazon' ? 'amazon' : 'agora') === next) return;
  state.cloudSubScope = next;
  state._err = '';
  render();
  // 两侧数据在进入云订阅时已并行拉取；仅缺一侧时补拉
  if (next === 'amazon' && (!state.awsCost || state.awsCost.source==='none' && !state.awsCost.err)) {
    state.loadingTab = true; render();
    loadAwsCost().catch((e) => toast((e && e.message) || t('awsLoadFail'), 'err'))
      .finally(() => { state.loadingTab = false; render(); });
  } else if (next === 'agora' && !state.agora) {
    state.loadingTab = true; render();
    loadAgora().catch((e) => toast((e && e.message) || t('agoraLoadFail'), 'err'))
      .finally(() => { state.loadingTab = false; render(); });
  }
}

function cloudSubSourceCard(id) {
  const on = (state.cloudSubScope === 'amazon' ? 'amazon' : 'agora') === id;
  const isAmz = id === 'amazon';
  const pending = !!state.loadingTab && (isAmz ? !state.awsCost : !state.agora);
  let count = pending ? '…' : '—';
  let sub = pending ? '…' : '—';
  if (!pending) {
    if (isAmz) {
      const m = state.awsCost && state.awsCost.month;
      count = m ? fmtUsd(m.totalUsd || 0) : '—';
      sub = m ? t('awsMonthTotal') : t('awsEmpty');
    } else {
      const a = state.agora;
      if (a && a.accountMinutes != null) {
        count = String(Math.round(a.accountMinutes));
        sub = t('agoraMinutes');
      } else {
        sub = t('agoraEmpty');
      }
    }
  }
  return h('button', {
    type: 'button',
    class: 'logs-source' + (isAmz ? ' is-device' : '') + (on ? ' on' : '') + (pending ? ' is-loading' : ''),
    onclick: () => switchCloudSubScope(id),
  },
    h('span', { class: 'logs-source-ico' }, fa(isAmz ? 'fa-dollar-sign' : 'fa-tower-broadcast')),
    h('span', { class: 'k' }, isAmz ? t('cloudSubAmazon') : t('cloudSubAgora')),
    h('span', { class: 'v num' }, count),
    h('span', { class: 's' }, sub),
  );
}

function viewCloudSub() {
  const isAmz = state.cloudSubScope === 'amazon';
  const bodyLoading = !!state.loadingTab && (isAmz ? !state.awsCost : !state.agora);
  return h('div', { class: 'cloudsub-page logs-page' },
    h('div', { class: 'glass logs-hero' },
      h('div', {},
        h('div', { class: 'logs-kicker' }, t('cloudSubEyebrow')),
        h('h1', {}, isAmz ? t('aws') : t('agora')),
        h('div', { class: 'logs-hero-sub' }, t('cloudSubSub')),
        h('div', { class: 'logs-hero-meta' },
          chip(t('tabCloudSub')),
          chip(isAmz ? t('cloudSubAmazon') : t('cloudSubAgora')),
          state.loadingTab ? chip('…') : null,
        ),
      ),
      h('div', { class: 'logs-source-grid' },
        cloudSubSourceCard('agora'),
        cloudSubSourceCard('amazon'),
      ),
    ),
    bodyLoading
      ? loading('…')
      : (isAmz ? viewAws({ embedded: true }) : viewAgora({ embedded: true })),
  );
}


function agoraProjectPicker(projects, pid) {
  const open = !!state.agoraPickOpen;
  const cur = !pid ? null : (projects || []).find((p) => p.id === pid);
  const label = cur ? (cur.name || cur.id) : t('agoraAllProjects');
  const opt = (id, text, sub) => h('button', {
    type: 'button',
    class: 'apick-opt' + ((pid || '') === (id || '') ? ' on' : ''),
    onclick: (e) => {
      e.stopPropagation();
      state.agoraProjectId = id || '';
      state.agoraPickOpen = false;
      render();
    },
  },
    h('span', { class: 'apick-opt-main' },
      h('span', { class: 'apick-opt-title' }, text),
      sub ? h('span', { class: 'apick-opt-sub' }, sub) : null,
    ),
    ((pid || '') === (id || '')) ? h('i', { class: 'fa-solid fa-check apick-check' }) : null,
  );
  return h('div', {
    class: 'apick' + (open ? ' open' : ''),
    onclick: (e) => e.stopPropagation(),
  },
    h('button', {
      type: 'button', class: 'apick-btn', 'aria-expanded': open ? 'true' : 'false',
      onclick: (e) => {
        e.stopPropagation();
        state.agoraPickOpen = !state.agoraPickOpen;
        render();
      },
    },
      h('span', { class: 'apick-ico' }, fa('fa-layer-group')),
      h('span', { class: 'apick-text' },
        h('span', { class: 'apick-k' }, t('agoraSelectProject')),
        h('span', { class: 'apick-v' }, label),
      ),
      h('i', { class: 'fa-solid fa-chevron-down apick-chev' }),
    ),
    open ? h('div', { class: 'apick-menu', role: 'listbox' },
      h('div', { class: 'apick-menu-cap' }, t('agoraProjects')),
      opt('', t('agoraAllProjects'), t('agoraAllProjects')),
      ...(projects || []).map((p) => opt(p.id, p.name || p.id, p.id)),
    ) : null,
  );
}

function viewAgora(opts) {
  const embedded = !!(opts && opts.embedded);

  const a = state.agora;
  const quota = (a && a.quota) || AGORA_QUOTA_DEFAULT;
  const pid = state.agoraProjectId || '';
  let used = a ? a.accountMinutes : 0;
  let sec = a ? a.accountSec : {};
  let daily = [];
  if (a && pid && a.byProject[pid]) {
    used = a.byProject[pid].minutes;
    sec = a.byProject[pid].totals;
    daily = a.byProject[pid].daily || [];
  } else if (a && !pid) {
    const map = {};
    for (const p of (a.projects || [])) {
      for (const d of ((a.byProject[p.id] && a.byProject[p.id].daily) || [])) {
        if (!map[d.date]) {
          map[d.date] = {
            date: d.date, standardMinutes: 0,
            seconds: { audio: 0, hd: 0, hdp: 0, fullHd: 0, video2k: 0, video2kPlus: 0 },
          };
        }
        map[d.date].standardMinutes += d.standardMinutes || 0;
        const s = d.seconds || {};
        for (const k of Object.keys(map[d.date].seconds)) {
          map[d.date].seconds[k] += Number(s[k]) || 0;
        }
      }
    }
    daily = Object.keys(map).sort().map((k) => map[k]);
  }
  const remaining = Math.max(0, quota - used);
  const pct = quota > 0 ? Math.min(100, (used / quota) * 100) : 0;
  const risk = agoraRisk(pct);
  const projects = (a && a.projects) || [];
  const fmtMin = (n) => (Math.round((n || 0) * 100) / 100).toLocaleString();
  const chartDays = Number(state.agoraChartDays) || 7;
  const cost = agoraCostFromSeconds(sec);
  const billableStd = Math.max(0, used - quota);
  const dueUsd = (billableStd / 1000) * 0.99;
  const coveredUsd = Math.max(0, cost.listUsd - dueUsd);
  const seriesMins = [
    ['agoraAudio', minOfSec(secOf(sec, ['audio'])), '#F59E0B'],
    ['agoraHd', minOfSec(secOf(sec, ['hd', 'hdp'])), '#3B82F6'],
    ['agoraFullHd', minOfSec(secOf(sec, ['fullHd'])), '#22C55E'],
    ['agoraVideo2k', minOfSec(secOf(sec, ['video2k'])), '#EC4899'],
    ['agoraVideo2kPlus', minOfSec(secOf(sec, ['video2kPlus'])), '#A855F7'],
  ];
  const rangeLabel = (a && a.range) ? formatAgoraMonthLabel(a.range) : '—';
  const showDaily = !!state.agoraShowDaily;
  const showCostDetail = !!state.agoraShowCostDetail;

  const refreshBtn = h('button', {
    class: 'gbtn btn-sm agora-icon-btn', type: 'button', title: t('refresh'),
    onclick: async () => {
      state.loadingTab = true; render();
      try { await loadAgora(); toast(t('dataRefreshed')); }
      catch (e) { toast((e && e.message) || t('agoraLoadFail'), 'err'); }
      finally { state.loadingTab = false; render(); }
    },
  }, fa('fa-rotate'));

  const agoraTools = h('div', { class: 'agora-quota-tools' },
    agoraProjectPicker(projects, pid),
    h('span', { class: 'agora-pill muted' }, rangeLabel),
    h('span', { class: 'agora-pill agora-pill-' + risk.cls }, t(risk.key)),
    h('span', { class: 'spacer' }),
    a && a.refreshedAt
      ? h('span', { class: 'agora-fresh' }, new Date(a.refreshedAt).toLocaleTimeString())
      : null,
    refreshBtn,
  );
  return h('div', { class: 'agora-page' + (embedded ? ' is-embedded' : '') },
    state._err || (a && a.err) ? h('div', { class: 'admin-msg err' }, state._err || a.err) : null,

    embedded ? null : h('header', { class: 'agora-head' },
      h('div', { class: 'agora-head-left' },
        h('div', { class: 'agora-kicker' }, t('agoraEyebrow')),
        h('div', { class: 'agora-title-row' },
          h('h1', {}, t('agora')),
          h('span', { class: 'agora-pill muted' }, t('agoraPackage')),
        ),
      ),
    ),

    h('section', { class: 'agora-quota' },
      agoraTools,
      h('div', { class: 'agora-quota-nums' },
        h('div', { class: 'agora-q' },
          h('span', { class: 'k' }, t('agoraUsed')),
          h('span', { class: 'v' }, fmtMin(used)),
          h('span', { class: 'u' }, '/ ' + fmtMin(quota) + ' ' + t('agoraMinutes')),
        ),
        h('div', { class: 'agora-q accent' },
          h('span', { class: 'k' }, t('agoraRemaining')),
          h('span', { class: 'v' }, fmtMin(remaining)),
          h('span', { class: 'u' }, t('agoraMinutes')),
        ),
        h('div', { class: 'agora-q' },
          h('span', { class: 'k' }, t('agoraPercent')),
          h('span', { class: 'v' }, (pct < 1 ? pct.toFixed(2) : pct.toFixed(1)) + '%'),
          h('span', { class: 'u' }, t(risk.key)),
        ),
      ),
      h('div', { class: 'agora-bar-track', 'data-risk': risk.level },
        h('i', { style: { width: Math.max(pct, pct > 0 ? 0.8 : 0) + '%' } }),
      ),
      h('p', { class: 'agora-footnote' }, t('agoraHintFree') + ' · ' + t('agoraRefreshHint')),
    ),

    h('div', { class: 'agora-grid' },
      h('section', { class: 'glass agora-card' },
        h('div', { class: 'agora-card-head' },
          h('h2', {}, t('agoraBreakdown')),
          h('div', { class: 'agora-card-tools' },
            h('div', { class: 'seg' },
              ...[['bar', 'awsChartBar'], ['line', 'awsChartLine']].map(([k, ik]) => h('button', {
                type: 'button', class: (state.agoraChartType || 'line') === k ? 'on' : '',
                onclick: () => { state.agoraChartType = k; render(); },
              }, t(ik))),
            ),
            h('div', { class: 'seg' },
              ...[7, 14, 30].map((n) => h('button', {
                type: 'button', class: chartDays === n ? 'on' : '',
                onclick: () => { state.agoraChartDays = n; render(); },
              }, String(n) + 'd')),
            ),
          ),
        ),
        h('div', { class: 'agora-series' },
          ...seriesMins.map(([k, m, c]) => h('div', { class: 'agora-series-item' },
            h('i', { style: { background: c } }),
            h('span', { class: 'n' }, t(k)),
            h('b', {}, fmtMin1(m)),
            h('em', {}, t('agoraMinUnit')),
          )),
        ),
        agoraUsageChart(daily, chartDays, state.agoraChartType || 'line', a && a.range && a.range.toDate),
        h('div', { class: 'agora-card-foot' },
          h('button', {
            type: 'button', class: 'agora-link',
            onclick: () => { state.agoraShowDaily = !state.agoraShowDaily; render(); },
          }, showDaily ? t('agoraHideDaily') : t('agoraShowDaily')),
        ),
        showDaily ? agoraDailyTable(daily, chartDays, a && a.range && a.range.toDate) : null,
      ),

      h('section', { class: 'glass agora-card agora-cost-card' },
        h('div', { class: 'agora-card-head' },
          h('h2', {}, t('agoraCost')),
        ),
        h('div', { class: 'agora-due' },
          h('span', { class: 'k' }, t('agoraDueCost')),
          h('span', { class: 'v' }, fmtUsd(dueUsd)),
          h('span', { class: 'u' }, billableStd > 0
            ? t('agoraOverageMin').replace('{n}', fmtMin1(billableStd))
            : t('agoraWithinFree')),
        ),
        h('div', { class: 'agora-cost-split' },
          h('div', {},
            h('span', { class: 'k' }, t('agoraListCost')),
            h('span', { class: 'v' }, fmtUsd(cost.listUsd)),
          ),
          h('div', {},
            h('span', { class: 'k' }, t('agoraFreeCovered')),
            h('span', { class: 'v' }, fmtUsd(coveredUsd)),
          ),
        ),
        h('ul', { class: 'agora-rate-list' },
          ...cost.lines.map((line) => h('li', {},
            h('span', { class: 'agora-leg' },
              h('i', { style: { background: line.color } }), t(line.key)),
            h('span', { class: 'm' }, fmtMin1(line.min)),
            h('span', { class: 'c' }, fmtUsd(line.usd)),
          )),
        ),
        h('button', {
          type: 'button', class: 'agora-link',
          onclick: () => { state.agoraShowCostDetail = !state.agoraShowCostDetail; render(); },
        }, showCostDetail ? t('agoraHideRates') : t('agoraShowRates')),
        showCostDetail ? h('div', { class: 'agora-rate-detail' },
          h('table', { class: 'admin-table' },
            h('thead', {}, h('tr', {},
              h('th', {}, t('agoraCostType')),
              h('th', {}, t('agoraMinUnit')),
              h('th', {}, t('agoraRate')),
              h('th', {}, t('agoraListCost')),
            )),
            h('tbody', {}, ...cost.lines.map((line) => h('tr', {},
              h('td', {}, t(line.key)),
              h('td', {}, fmtMin1(line.min)),
              h('td', { class: 'mono' }, '$' + line.rate.toFixed(2)),
              h('td', {}, fmtUsd(line.usd)),
            )),
              h('tr', {},
                h('td', {}, h('strong', {}, t('agoraTotal'))),
                h('td', {}, fmtMin1(used)),
                h('td', {}, '—'),
                h('td', {}, h('strong', {}, fmtUsd(cost.listUsd))),
              ),
            ),
          ),
        ) : null,
        h('p', { class: 'agora-footnote' }, t('agoraCostDisclaimer')),
      ),
    ),

    h('section', { class: 'glass agora-card' },
      h('div', { class: 'agora-card-head' },
        h('h2', {}, t('agoraProjects')),
        h('span', { class: 'agora-count' }, String(projects.length)),
      ),
      !projects.length
        ? emptyState(t('agoraEmpty'))
        : h('div', { class: 'agora-table-wrap' },
          h('table', { class: 'admin-table agora-proj-table' },
            h('thead', {}, h('tr', {},
              h('th', {}, t('colName')),
              h('th', {}, t('agoraProjectId')),
              h('th', {}, t('agoraAppId')),
              h('th', {}, t('agoraAppCert')),
              h('th', {}, t('agoraStatus')),
              h('th', {}, t('agoraUsed')),
              h('th', {}, t('colActions')),
            )),
            h('tbody', {}, ...projects.map((p) => {
              const m = (a.byProject[p.id] && a.byProject[p.id].minutes) || 0;
              const draftKey = 'agoraCertDraft:' + (p.appId || p.id);
              const showKey = 'agoraCertShow:' + (p.appId || p.id);
              if (state[draftKey] == null) state[draftKey] = p.appCertificate || '';
              const certVal = String(state[draftKey] || '');
              const hasCert = !!certVal.trim();
              const showCert = !!state[showKey];
              const appId = p.appId || '';
              return h('tr', {
                class: 'agora-proj-row' + (pid === p.id ? ' is-active-row' : ''),
              },
                h('td', { onclick: () => { state.agoraProjectId = p.id; render(); } },
                  h('div', { class: 'agora-proj-name' }, p.name || '—')),
                h('td', {},
                  h('button', {
                    type: 'button', class: 'agora-id-chip', title: p.id,
                    onclick: (e) => { e.stopPropagation(); copyText(p.id); },
                  }, h('span', { class: 'mono' }, p.id || '—'), fa('fa-copy')),
                ),
                h('td', {},
                  appId
                    ? h('button', {
                        type: 'button', class: 'agora-id-chip agora-id-chip-wide', title: appId,
                        onclick: (e) => { e.stopPropagation(); copyText(appId); },
                      },
                        h('span', { class: 'mono agora-id-chip-val' }, appId),
                        fa('fa-copy'),
                      )
                    : h('span', { class: 'muted' }, '—'),
                ),
                h('td', {},
                  h('div', { class: 'agora-cert-field', onclick: (e) => e.stopPropagation() },
                    h('div', { class: 'agora-cert-shell' },
                      h('input', {
                        class: 'agora-cert-input mono',
                        type: showCert ? 'text' : 'password',
                        autocomplete: 'off',
                        spellcheck: 'false',
                        placeholder: t('agoraAppCertPh'),
                        value: certVal,
                        oninput: (e) => { state[draftKey] = e.target.value; },
                      }),
                      h('div', { class: 'agora-cert-actions' },
                        h('button', {
                          type: 'button', class: 'agora-ico-btn',
                          title: showCert ? t('hide') : t('show'),
                          onclick: (e) => {
                            e.stopPropagation();
                            state[showKey] = !state[showKey];
                            render();
                          },
                        }, fa(showCert ? 'fa-eye-slash' : 'fa-eye')),
                        h('button', {
                          type: 'button', class: 'agora-ico-btn',
                          title: t('copy'),
                          disabled: !hasCert,
                          onclick: (e) => {
                            e.stopPropagation();
                            copyText(certVal.trim());
                          },
                        }, fa('fa-copy')),
                      ),
                    ),
                    h('div', {
                      class: 'agora-cert-badge' + (hasCert ? ' is-ok' : ' is-miss'),
                    }, hasCert ? t('agoraCertCached') : t('agoraCertMissing')),
                  ),
                ),
                h('td', {}, p.status === 1
                  ? h('span', { class: 'agora-dot-on' }, t('agoraEnabled'))
                  : h('span', { class: 'agora-dot-off' }, t('agoraDisabled'))),
                h('td', { onclick: () => { state.agoraProjectId = p.id; render(); } },
                  h('b', { class: 'agora-used' }, fmtMin(m))),
                h('td', {},
                  h('button', {
                    type: 'button',
                    class: 'agora-save-btn' + (hasCert ? '' : ' is-disabled'),
                    disabled: !hasCert || !appId,
                    onclick: async (e) => {
                      e.stopPropagation();
                      const cert = String(state[draftKey] || '').trim();
                      if (!p.appId) { toast(t('agoraNeedAppId'), 'err'); return; }
                      if (!cert) { toast(t('agoraNeedCert'), 'err'); return; }
                      try {
                        await upsertAgoraProjectCredential({
                          appId: p.appId,
                          appCertificate: cert,
                          projectId: p.id,
                          projectName: p.name || '',
                        });
                        p.appCertificate = cert;
                        toast(t('agoraCertSaved'));
                        render();
                      } catch (err) {
                        toast((err && err.message) || t('agoraCertSaveFail'), 'err');
                      }
                    },
                  }, fa('fa-cloud-arrow-up'), h('span', {}, t('save'))),
                ),
              );
            })),
          ),
        ),
    ),
  );
}




/** 产品相关服务名（Cost Explorer SERVICE 维度，子串匹配） */
const AWS_FOCUS_SERVICES = [
  { match: /Kinesis Video/i, label: 'Kinesis Video Streams', color: '#38BDF8' },
  { match: /Simple Storage|Amazon S3/i, label: 'Amazon S3', color: '#F97316' },
  { match: /IoT/i, label: 'AWS IoT', color: '#A78BFA' },
  { match: /AppSync/i, label: 'AWS AppSync', color: '#F472B6' },
  { match: /DynamoDB/i, label: 'Amazon DynamoDB', color: '#34D399' },
  { match: /Cognito/i, label: 'Amazon Cognito', color: '#FBBF24' },
  { match: /Lambda/i, label: 'AWS Lambda', color: '#FB7185' },
  { match: /CloudWatch/i, label: 'Amazon CloudWatch', color: '#94A3B8' },
];

function awsFocusOf(name) {
  for (const f of AWS_FOCUS_SERVICES) {
    if (f.match.test(name || '')) return f;
  }
  return null;
}

async function readAwsCostS3Cache() {
  if (!currentIdToken()) return null;
  let creds;
  try {
    creds = await resolvedCreds();
  } catch (_) {
    return null;
  }
  if (!creds || !creds.accessKeyId) return null;
  const buf = await getS3Object(creds, {
    bucket: S3_BUCKET, region: COGNITO.region, key: AWS_COST_S3_CACHE_KEY,
  });
  const text = new TextDecoder('utf-8').decode(new Uint8Array(buf));
  const o = JSON.parse(text);
  if (!o || !o.monthRaw) return null;
  return o;
}

async function writeAwsCostS3Cache(payload,live) {
  try {
    const creds = await resolvedCreds();
    if (!live() || !creds || !creds.accessKeyId) return;
    const body = new Blob([JSON.stringify(payload)], { type: 'application/json' });
    await putS3Object(creds, {
      bucket: S3_BUCKET, region: COGNITO.region, key: AWS_COST_S3_CACHE_KEY,
      body, contentType: 'application/json',
    });
  } catch (e) {
    console.warn('[aws-cost] write S3 cache', e);
  }
}

function applyAwsCostCache(cache, note, source='s3') {
  const monthRange=awsCostMonthUtcRange();
  const usable=raw=>Array.isArray(raw?.ResultsByTime) && !raw.NextPageToken &&
    raw.ResultsByTime.some(row=>[row.Total,...(row.Groups||[]).map(g=>g.Metrics)].some(m=>{
      const amt=m?.UnblendedCost?.Amount;
      return amt!=null && amt!=='' && Number.isFinite(Number(amt));
    }));
  const slice=(raw,start,end)=>({ResultsByTime:(raw?.ResultsByTime||[]).filter(r=>
    r.TimePeriod?.Start>=start && r.TimePeriod.Start<end)});
  const days=cache?.dailyRaw || cache?.monthRaw;
  const month=usable(days) ? slice(days,monthRange.start,monthRange.end) : null;
  if (!usable(month)) return false;
  state.awsCost={
    monthRange:cache.monthRange || monthRange,monthsRange:cache.monthsRange,
    month:summarizeAwsCost(month),daily:summarizeAwsCost(days).daily,
    months:usable(cache.monthsRaw)?summarizeAwsCost(cache.monthsRaw):null,
    refreshedAt:cache.refreshedAt || '',source,err:note || '',errMonths:cache.errMonths || '',
  };
  return true;
}

async function loadAwsCost({force=false,cacheOnly=false}={}) {
  const bucket=S3_BUCKET,session=state.session;
  const live=()=>session===state.session && bucket===S3_BUCKET;
  const month=awsCostMonthUtcRange(),months=awsCostLastMonthsUtcRange(12);
  const missing={month:null,months:null,refreshedAt:'',source:'none',err:''};
  if (state._costRequest?.session===session && state._costRequest.bucket===bucket) {
    const prev=state._costRequest;
    if (cacheOnly || !prev.cacheOnly) return prev.promise;
    await prev.promise;
    if (!live()) return;
    if (state._costRequest) return state._costRequest.promise;
  }
  const job={session,bucket,cacheOnly};
  state._costRequest=job;
  job.promise=(async()=>{
    let cache;
    try {cache=await readAwsCostS3Cache();} catch { /* A new region may have no cache yet. */ }
    if (!live()) return;
    const fresh=cache?.monthRange?.end===month.end && Date.now()-Date.parse(cache.refreshedAt)<6*3600000;
    if (!force && (cacheOnly || fresh) && applyAwsCostCache(cache,'')) return;
    if (cacheOnly) {state.awsCost ||= missing;return;}
    try {
      if (!currentIdToken()) throw Error(t('awsLoadFail'));
      // One daily query covers all chart windows. Keep the month cards on UTC month-to-date.
      const start=new Date(Date.parse(month.end)-90*86400000).toISOString().slice(0,10);
      const dailyRaw=await getAwsCostSummary({start,end:month.end,granularity:'DAILY',bypassCache:force});
      if (!live()) return;
      const data={version:2,refreshedAt:new Date().toISOString(),monthRange:month,monthsRange:months,dailyRaw,
        monthRaw:{ResultsByTime:dailyRaw.ResultsByTime?.filter(r=>r.TimePeriod?.Start>=month.start && r.TimePeriod.Start<month.end)}};
      if (!applyAwsCostCache(data,'','ce')) throw Error(t('awsEmpty'));
      if (state.tab==='cloudsub') render();
      await new Promise(r=>setTimeout(r,2500));
      if (!live()) return;
      try {
        data.monthsRaw=await getAwsCostSummary({...months,granularity:'MONTHLY',bypassCache:force});
      } catch (e) {
        data.monthsRaw=cache?.monthsRaw;
        data.errMonths=isAwsCostRateLimitedError(e)?t('awsRateLimited'):t('awsLoadFail');
      }
      if (!live()) return;
      applyAwsCostCache(data,'','ce');
      await writeAwsCostS3Cache(data,live);
    } catch(e) {
      if (!live()) return;
      const msg=isAwsCostRateLimitedError(e)?t('awsRateLimited'):e.message===t('awsEmpty')?t('awsEmpty'):t('awsLoadFail');
      if (!applyAwsCostCache(cache,msg)) {
        const prev=state.awsCost;
        state.awsCost={...(prev?.monthRange?.start===month.start?prev:missing),err:msg};
      }
      throw Error(msg);
    }
  })();
  try {await job.promise;} finally {
    if (state._costRequest===job) state._costRequest=null;
    if (live() && ['overview','cloudsub'].includes(state.tab)) render();
  }
}

function awsCostLineChart(daily, days) {
  const rows = (daily || []).slice(-Math.max(1, days || 30));
  return awsCostSeriesChart(rows, {
    type: 'line',
    xLabel: (r) => String(r.date || '').slice(5),
  });
}

/** 近月 / 日花费通用：type = line | bar */
function awsCostSeriesChart(rows, opts = {}) {
  const list = rows || [];
  if (!list.length) return h('div', { class: 'agora-empty-chart' }, t('awsEmpty'));
  const type = opts.type === 'bar' ? 'bar' : 'line';
  const xLabel = opts.xLabel || ((r) => String(r.date || '').slice(0, 7));
  const W = 720, H = 200, padL = 48, padR = 14, padT = 14, padB = 32;
  const maxV = Math.max(...list.map((d) => d.total || 0), 0.01);
  const n = list.length;
  const plotW = W - padL - padR;
  const xAt = (i) => padL + (n <= 1 ? plotW / 2 : (i / (n - 1)) * plotW);
  const yAt = (v) => padT + (1 - (v / maxV)) * (H - padT - padB);
  const kids = [];
  for (let g = 0; g <= 4; g++) {
    const y = padT + (g / 4) * (H - padT - padB);
    kids.push(svgEl('line', { x1: padL, x2: W - padR, y1: y, y2: y, class: 'agora-chart-grid' }));
    const val = maxV * (1 - g / 4);
    kids.push(svgEl('text', { x: padL - 8, y: y + 4, class: 'agora-chart-axis', 'text-anchor': 'end' },
      '$' + (val >= 10 ? val.toFixed(0) : val.toFixed(2))));
  }
  if (type === 'bar') {
    const gap = Math.min(10, plotW / Math.max(n, 1) * 0.28);
    const bw = Math.max(6, (plotW / Math.max(n, 1)) - gap);
    list.forEach((r, i) => {
      const cx = n <= 1 ? padL + plotW / 2 : xAt(i);
      const x = cx - bw / 2;
      const y = yAt(r.total || 0);
      const hBar = Math.max(1, (H - padB) - y);
      kids.push(svgEl('rect', {
        x, y, width: bw, height: hBar, rx: 3,
        fill: '#38BDF8', opacity: '0.85', class: 'agora-chart-bar',
      }));
    });
  } else {
    let d = '';
    list.forEach((r, i) => {
      const x = xAt(i), y = yAt(r.total || 0);
      d += (i === 0 ? 'M' : 'L') + x + ' ' + y + ' ';
    });
    kids.push(svgEl('path', { d: d.trim(), fill: 'none', stroke: '#38BDF8', 'stroke-width': '2.2', class: 'agora-chart-line' }));
    list.forEach((r, i) => {
      kids.push(svgEl('circle', { cx: xAt(i), cy: yAt(r.total || 0), r: 3, fill: '#38BDF8' }));
    });
  }
  const labelStep = Math.max(1, Math.ceil(n / 8));
  list.forEach((r, i) => {
    if (i % labelStep !== 0 && i !== n - 1) return;
    kids.push(svgEl('text', { x: xAt(i), y: H - 8, class: 'agora-chart-axis', 'text-anchor': 'middle' },
      xLabel(r)));
  });
  return h('div', { class: 'agora-chart-wrap' },
    svgEl('svg', { viewBox: '0 0 ' + W + ' ' + H, class: 'agora-chart' }, ...kids));
}

function viewAws(opts) {
  const embedded = !!(opts && opts.embedded);

  if (state.loadingTab && !state.awsCost) {
    return h('div', { class: 'agora-page aws-page' + (embedded ? ' is-embedded' : '') },
      embedded ? null : h('header', { class: 'agora-head' },
        h('div', { class: 'agora-head-left' },
          h('div', { class: 'agora-kicker' }, t('awsEyebrow')),
          h('h1', {}, t('aws')),
        ),
      ),
      loading('…'),
    );
  }
  const a = state.awsCost;
  const hasData=!!a?.month;
  const month = a?.month || {byService:[],daily:[]};
  const months = (a && a.months) || { totalUsd: 0, byService: [], daily: [] };
  const chartDays = Number(state.awsCostChartDays) || 30;
  const rangeLabel = (a && a.monthRange)
    ? formatMdRangeLabel(a.monthRange.start, a.monthRange.end)
    : '—';
  const focus = [];
  const other = [];
  for (const s of (month.byService || [])) {
    const f = awsFocusOf(s.name);
    if (f) focus.push({ ...s, label: f.label, color: f.color });
    else other.push(s);
  }
  const topOther = other.slice(0, 8);
  const refreshBtn = h('button', {
    class: 'gbtn btn-sm agora-icon-btn', type: 'button', title: t('refresh'), disabled:!!state.loadingTab,
    onclick: async () => {
      state.loadingTab = true; render();
      try { await loadAwsCost({ force: true }); toast(t('dataRefreshed')); }
      catch (e) { toast((e && e.message) || t('awsLoadFail'), 'err'); }
      finally { state.loadingTab = false; render(); }
    },
  }, fa('fa-rotate'));

  const awsTools = h('div', { class: 'agora-quota-tools' },
    h('span', { class: 'agora-pill muted' }, rangeLabel),
    h('span', { class: 'agora-pill muted' }, 'Unblended'),
    h('span', { class: 'spacer' }),
    a && a.refreshedAt
      ? h('span', { class: 'agora-fresh' }, (a.source==='s3'?(getLang().startsWith('zh')?'缓存 · ':'Cached · '):'')+new Date(a.refreshedAt).toLocaleString())
      : null,
    refreshBtn,
  );
  return h('div', { class: 'agora-page aws-page' + (embedded ? ' is-embedded' : '') },
    state._err || (a && a.err) ? h('div', { class: 'admin-msg warn', role:'alert' }, a?.err || state._err) : null,
    embedded ? null : h('header', { class: 'agora-head' },
      h('div', { class: 'agora-head-left' },
        h('div', { class: 'agora-kicker' }, t('awsEyebrow')),
        h('div', { class: 'agora-title-row' },
          h('h1', {}, t('aws')),
        ),
        h('p', { class: 'agora-footnote', style: { marginTop: '6px' } }, t('awsSub')),
      ),
    ),

    h('section', { class: 'agora-quota' },
      awsTools,
      h('div', { class: 'agora-quota-nums' },
        h('div', { class: 'agora-q accent' },
          h('span', { class: 'k' }, t('awsMonthTotal')),
          h('span', { class: 'v' }, hasData?fmtUsd(month.totalUsd):'—'),
          h('span', { class: 'u' }, 'USD'),
        ),
        h('div', { class: 'agora-q' },
          h('span', { class: 'k' }, t('awsFocus')),
          h('span', { class: 'v' }, hasData?fmtUsd(focus.reduce((s, x) => s + x.usd, 0)):'—'),
          h('span', { class: 'u' }, hasData?focus.length + ' svc':''),
        ),
        h('div', { class: 'agora-q' },
          h('span', { class: 'k' }, t('awsOther')),
          h('span', { class: 'v' }, hasData?fmtUsd(other.reduce((s, x) => s + x.usd, 0)):'—'),
          h('span', { class: 'u' }, hasData?other.length + ' svc':''),
        ),
      ),
      h('p', { class: 'agora-footnote' }, t('awsDisclaimer') + ' · ' + t('awsRefreshHint')),
    ),

    h('div', { class: 'agora-grid' },
      h('section', { class: 'glass agora-card' },
        h('div', { class: 'agora-card-head' },
          h('h2', {}, t('awsDaily')),
          h('div', { class: 'agora-card-tools' },
            h('div', { class: 'seg' },
              ...[['bar', 'awsChartBar'], ['line', 'awsChartLine']].map(([k, ik]) => h('button', {
                type: 'button', class: (state.awsCostDailyChart || 'line') === k ? 'on' : '',
                onclick: () => { state.awsCostDailyChart = k; render(); },
              }, t(ik))),
            ),
            h('div', { class: 'seg' },
              ...[14, 30, 90].map((n) => h('button', {
                type: 'button', class: chartDays === n ? 'on' : '',
                onclick: () => { state.awsCostChartDays = n; render(); },
              }, String(n) + 'd')),
            ),
          ),
        ),
        awsCostSeriesChart((a?.daily || month.daily || []).slice(-Math.max(1, chartDays)), {
          type: state.awsCostDailyChart || 'line',
          xLabel: (r) => String(r.date || '').slice(5),
        }),
      ),

      h('section', { class: 'glass agora-card agora-cost-card' },
        h('div', { class: 'agora-card-head' },
          h('h2', {}, t('awsTopServices')),
        ),
        !(focus.length || topOther.length)
          ? h('div', { class: 'agora-empty-chart' }, t('awsEmpty'))
          : h('ul', { class: 'agora-rate-list' },
            ...focus.map((s) => h('li', {},
              h('span', { class: 'agora-leg' },
                h('i', { style: { background: s.color } }), s.label),
              h('span', { class: 'c' }, fmtUsd(s.usd)),
            )),
            ...topOther.map((s) => h('li', {},
              h('span', { class: 'agora-leg' },
                h('i', { style: { background: '#64748B' } }), s.name),
              h('span', { class: 'c' }, fmtUsd(s.usd)),
            )),
          ),
      ),
    ),

    h('section', { class: 'glass agora-card' },
      h('div', { class: 'agora-card-head' },
        h('h2', {}, t('awsMonths')),
        h('div', { class: 'seg' },
          ...[['bar', 'awsChartBar'], ['line', 'awsChartLine']].map(([k, ik]) => h('button', {
            type: 'button', class: (state.awsCostMonthsChart || 'bar') === k ? 'on' : '',
            onclick: () => { state.awsCostMonthsChart = k; render(); },
          }, t(ik))),
        ),
      ),
      (a && a.errMonths) ? h('div', { class: 'admin-msg warn', role:'alert' }, a.errMonths) : null,
      !(months.daily || []).length
        ? h('div', { class: 'agora-empty-chart' }, (a && a.errMonths) ? a.errMonths : t('awsEmpty'))
        : h('div', {},
          awsCostSeriesChart(months.daily, {
            type: state.awsCostMonthsChart || 'bar',
            xLabel: (r) => String(r.date || '').slice(0, 7),
          }),
          h('div', { class: 'agora-table-wrap', style: { marginTop: '12px' } },
            h('table', { class: 'admin-table' },
              h('thead', {}, h('tr', {},
                h('th', {}, t('awsMonthCol')),
                h('th', {}, 'USD'),
              )),
              h('tbody', {}, ...(months.daily || []).map((d) => h('tr', {},
                h('td', { class: 'mono' }, String(d.date || '').slice(0, 7)),
                h('td', {}, h('b', {}, fmtUsd(d.total || 0))),
              ))),
            ),
          ),
        ),
    ),
  );
}



async function loadLicenseDevices(batchId) {
  if (!batchId) { state.licenseDevices = []; return; }
  state.licenseDevicesBusy = true;
  render();
  try {
    state.licenseDevices = await listDeviceLicensesByBatch(batchId);
  } catch (e) {
    console.error('[admin] license devices', e);
    state.licenseDevices = [];
    toast((e && e.message) || String(e), 'err');
  } finally {
    state.licenseDevicesBusy = false;
    render();
  }
}

function openCreateLicenseBatch() {
  state.edit = {
    type: 'licenseBatch',
    id: 'new',
    busy: false,
    err: '',
    values: {
      batchCode: '',
      customerName: '',
      productSku: 'robot',
      maxDevices: '100',
      note: '',
    },
  };
  render();
}

function openEditLicenseBatch(b) {
  state.edit = {
    type: 'licenseBatch',
    id: b.id,
    busy: false,
    err: '',
    values: {
      batchCode: b.batchCode || b.id || '',
      customerName: b.customerName || '',
      productSku: b.productSku || '',
      maxDevices: String(b.maxDevices != null ? b.maxDevices : ''),
      note: b.note || '',
      status: b.status || 'active',
    },
  };
  render();
}

async function selectLicenseBatch(b) {
  // 再点同一授权码 → 收起设备列表
  if (state.licenseSelectedId === b.id) {
    state.licenseSelectedId = '';
    state.licenseDevices = null;
    state.licenseDevicesBusy = false;
    render();
    return;
  }
  state.licenseSelectedId = b.id;
  state.licenseActivate.code = b.batchCode || b.id || '';
  await loadLicenseDevices(b.id);
}

function closeLicenseDevices() {
  state.licenseSelectedId = '';
  state.licenseDevices = null;
  state.licenseDevicesBusy = false;
  render();
}

function askRevokeLicenseBatch(b) {
  state.confirm = {
    title: t('licenseRevokeTitle'),
    body: t('licenseRevokeBody') + '\n' + (b.batchCode || b.id),
    okText: t('licenseRevokeOk'),
    onOk: async () => {
      state.confirm = null;
      render();
      try {
        await updateLicenseBatch({ id: b.id, status: 'revoked' });
        toast(t('licenseRevoked'));
        state.licenseBatches = null;
        await loadTab('license');
      } catch (e) {
        toast((e && e.message) || String(e), 'err');
      }
    },
  };
  render();
}

async function runLicenseActivate() {
  const a = state.licenseActivate;
  const uid = (a.deviceUid || '').trim();
  const code = (a.code || '').trim();
  if (!uid || !code) { toast(t('licenseActivateNeed'), 'err'); return; }
  a.busy = true; render();
  try {
    const r = await activateDeviceLicense(uid, code);
    if (r && r.ok) toast(t('licenseActivateOk') + (r.message ? (' · ' + r.message) : ''));
    else toast((r && r.message) || t('licenseActivateFail'), 'err');
    if (state.licenseSelectedId) await loadLicenseDevices(state.licenseSelectedId);
    state.licenseBatches = await listAllLicenseBatches();
  } catch (e) {
    toast((e && e.message) || String(e), 'err');
  } finally {
    a.busy = false;
    render();
  }
}

function viewLicense() {
  const batches = state.licenseBatches || [];
  let rows = batches.filter((b) => b && matchQ([b.batchCode, b.id, b.customerName, b.productSku, b.status, b.note]));
  // 设备面板仅跟「当前筛选可见」的批次；筛选掉主卡片时一并收起，不清 selected 以便清筛选后可恢复
  const selected = rows.find((b) => b.id === state.licenseSelectedId) || null;
  const devices = state.licenseDevices || [];
  const stream = state.loadingTab || !state.licenseBatches
    ? loading('…')
    : (!rows.length
      ? studioEmpty('fa-key', t('licenseEmpty'), t('licenseEmptyHint'))
      : studioStream(studioGroups(rows, (b) => b.updatedAt || b.createdAt), (b) => {
          const used = Number(b.usedCount || 0);
          const max = Number(b.maxDevices || 0);
          const st = String(b.status || 'active');
          const on = state.licenseSelectedId === b.id;
          return h('article', {
            class: 'glass logs-card' + (on ? ' on' : ''),
            onclick: () => selectLicenseBatch(b),
          },
            h('div', { class: 'logs-card-mark' }, fa('fa-key')),
            h('div', { class: 'logs-card-body' },
              h('div', { class: 'logs-card-code', style: { cursor: 'pointer' }, title: on ? t('close') : t('licenseDevicesTitle') }, b.batchCode || b.id),
              h('div', { class: 'logs-card-meta' },
                b.customerName ? h('span', { class: 'logs-chip mute' }, b.customerName) : null,
                b.productSku ? h('span', { class: 'logs-chip' }, b.productSku) : null,
                h('span', { class: 'logs-chip' }, st),
                h('span', { class: 'logs-chip mute' }, used + ' / ' + max),
                h('span', {
                  class: 'logs-chip mute', title: b.id,
                  onclick: (e) => { e.stopPropagation(); copyText(b.batchCode || b.id); },
                }, t('licenseCode'), h('span', { class: 'clip' }, shortId(b.batchCode || b.id))),
              ),
            ),
            h('div', { class: 'logs-card-side' },
              cardWhen(b.updatedAt || b.createdAt),
              h('div', { class: 'row-actions', onclick: (e) => e.stopPropagation() },
                h('button', { class: 'gbtn icon btn-sm', title: t('edit'), onclick: () => openEditLicenseBatch(b) }, fa('fa-pen')),
                h('button', { class: 'gbtn icon btn-sm danger', title: t('licenseRevokeOk'), onclick: () => askRevokeLicenseBatch(b) }, fa('fa-ban')),
              ),
            ),
          );
        }));

  const devicePanel = !selected ? null : h('div', { class: 'glass logs-dock', style: { flexDirection: 'column', alignItems: 'stretch', gap: '12px' } },
    h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' } },
      h('div', {},
        h('div', { style: { fontWeight: 700 } }, t('licenseDevicesTitle') + ' · ' + (selected.batchCode || selected.id)),
        h('div', { class: 'faint', style: { fontSize: '12px' } }, t('licenseDevicesSub')),
      ),
      h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
        h('button', { class: 'gbtn btn-sm', disabled: state.licenseDevicesBusy, onclick: () => loadLicenseDevices(selected.id) }, fa('fa-rotate'), ' ' + t('refresh')),
        h('button', { class: 'gbtn btn-sm', title: t('close'), onclick: () => closeLicenseDevices() }, fa('fa-xmark'), ' ' + t('close')),
      ),
    ),
    state.licenseDevicesBusy ? loading('…') : (!devices.length
      ? h('div', { class: 'faint' }, t('licenseDevicesEmpty'))
      : h('div', { class: 'agora-table-wrap' },
          h('table', { class: 'admin-table' },
            h('thead', {}, h('tr', {},
              h('th', {}, t('licenseDeviceUid')),
              h('th', {}, t('licenseStatus')),
              h('th', {}, t('licenseActivatedAt')),
            )),
            h('tbody', {}, ...devices.map((d) => h('tr', {},
              h('td', { class: 'mono', title: d.deviceUid || d.id, onclick: () => copyText(d.deviceUid || d.id) }, shortId(d.deviceUid || d.id)),
              h('td', {}, d.status || '—'),
              h('td', {}, fmt(d.activatedAt || d.createdAt)),
            ))),
          ),
        )),
    h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'flex-end' } },
      h('div', { class: 'admin-field', style: { minWidth: '180px', flex: '1' } },
        h('label', {}, t('licenseDeviceUid')),
        h('input', {
          value: state.licenseActivate.deviceUid || '',
          placeholder: 'deviceUid',
          oninput: (ev) => { state.licenseActivate.deviceUid = ev.target.value; },
        }),
      ),
      h('div', { class: 'admin-field', style: { minWidth: '140px', flex: '1' } },
        h('label', {}, t('licenseCode')),
        h('input', {
          value: state.licenseActivate.code || '',
          placeholder: 'batchCode',
          oninput: (ev) => { state.licenseActivate.code = ev.target.value; },
        }),
      ),
      h('button', {
        class: 'gbtn primary btn-sm',
        disabled: state.licenseActivate.busy,
        onclick: () => runLicenseActivate(),
      }, state.licenseActivate.busy ? t('saving') : t('licenseActivate')),
    ),
  );

  return h('div', { class: 'users-page logs-page' },
    h('div', { class: 'glass logs-hero' },
      h('div', {},
        h('div', { class: 'logs-kicker' }, t('licenseEyebrow')),
        h('h1', {}, t('licenseTitle')),
        h('div', { class: 'logs-hero-sub' }, t('licenseSub')),
        h('div', { class: 'logs-hero-meta' }, chip(String(rows.length) + ' ' + t('licenseBatchesCount'))),
      ),
      h('div', { class: 'logs-source-grid' },
        h('div', { class: 'logs-source on info' },
          h('span', { class: 'logs-source-ico' }, fa('fa-key')),
          h('span', { class: 'k' }, t('licenseBatchesCount')),
          h('span', { class: 'v num' }, String(batches.length)),
          h('span', { class: 's' }, getRegion().toUpperCase()),
        ),
        h('div', { class: 'logs-source info' },
          h('span', { class: 'logs-source-ico' }, fa('fa-microchip')),
          h('span', { class: 'k' }, t('licenseUsedSum')),
          h('span', { class: 'v num' }, String(batches.reduce((n, b) => n + Number(b.usedCount || 0), 0))),
          h('span', { class: 's' }, t('licenseDevicesTitle')),
        ),
      ),
    ),
    h('div', { class: 'glass logs-dock' },
      studioSearch(t('licenseSearch')),
      h('button', { class: 'gbtn btn-sm primary', onclick: () => openCreateLicenseBatch() }, fa('fa-plus'), ' ' + t('licenseCreate')),
      h('button', { class: 'gbtn btn-sm', onclick: async () => { state.licenseBatches = null; await loadTab('license'); } }, fa('fa-rotate'), ' ' + t('refresh')),
    ),
    stream,
    devicePanel,
  );
}


// ───────── 支付管理（alipayPay /admin；鉴权=本区 Cognito admin 组，服务端校验） ─────────
const PAY_PRODUCTS = { cloud_storage: '云回放', ai: 'AI 高级功能', '4g_traffic': '4G 流量' };
const PAY_STATUS = { paid: '已付款', refunded: '已退款', pending: '待支付', closed: '已关闭' };
const PAY_CLIENTS = {
  app: 'App', android: '安卓', ios: 'iOS',
  mobile_web: '手机网页', desktop_web: '电脑网页', pc: 'PC客户端',
};
const PAY_CHANNELS = { app: 'App支付', wap: '手机网站', page: '电脑网站' };
function payClientLabel(o) {
  const c = String((o && o.client) || '').toLowerCase();
  if (PAY_CLIENTS[c]) return PAY_CLIENTS[c];
  const ch = String((o && o.channel) || '').toLowerCase();
  if (ch === 'wap') return '手机网页';
  if (ch === 'page') return '电脑网页';
  if (ch === 'app') return 'App';
  return c || '—';
}
const PAY_RANGES = [['today', '今天'], ['7d', '近 7 天'], ['30d', '近 30 天'], ['month', '本月'], ['all', '全部']];

/** 北京时间（UTC+8）口径的时间窗，返回 ISO from / to（含边界；all 为空串）。 */
function payRangeIso(range) {
  const BJ = 8 * 3600_000;
  const DAY = 86400_000;
  const now = Date.now();
  const bjMidnight = Math.floor((now + BJ) / DAY) * DAY - BJ;
  let from = 0;
  if (range === 'today') from = bjMidnight;
  else if (range === '7d') from = bjMidnight - 6 * DAY;
  else if (range === '30d') from = bjMidnight - 29 * DAY;
  else if (range === 'month') {
    const d = new Date(now + BJ);
    from = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) - BJ;
  }
  return { from: from ? new Date(from).toISOString() : '', to: '' };
}
function payMoney(v) { return '¥' + (Number(v) || 0).toFixed(2); }
function payProductLabel(o) { return PAY_PRODUCTS[o.productType] || o.productType || '—'; }
function payErr(e) { return (e && e.message) || String(e); }

function payQuery(extra) {
  const p = state.pay;
  return Object.assign({ status: p.status, productType: p.product, q: p.q.trim() }, payRangeIso(p.range), extra || {});
}

/** 试用时长预设：0=关闭，-1=永久。 */
const TRIAL_DAY_OPTIONS = [
  [0, '关闭'],
  [3, '3 天'],
  [7, '7 天'],
  [15, '15 天'],
  [30, '30 天'],
  [60, '60 天'],
  [90, '90 天'],
  [180, '180 天'],
  [365, '365 天'],
  [-1, '永久'],
];

function trialDaysLabel(days) {
  const n = Number(days);
  if (n === -1) return '永久';
  if (!(n > 0)) return '已关闭';
  const hit = TRIAL_DAY_OPTIONS.find(([v]) => v === n);
  return hit ? hit[1] : `${n} 天`;
}

function normalizeTrialDaysValue(raw, fallback) {
  const n = Number(raw);
  if (Number.isInteger(n) && TRIAL_DAY_OPTIONS.some(([v]) => v === n)) return String(n);
  return String(fallback);
}

function applyTrialDraft(trialDays) {
  const p = state.pay;
  const t = trialDays || {};
  p.trialDraft = {
    cloud_storage: normalizeTrialDaysValue(t.cloud_storage, 7),
    ai: normalizeTrialDaysValue(t.ai, 0),
    '4g_traffic': normalizeTrialDaysValue(t['4g_traffic'], 0),
  };
}

async function loadPay() {
  const p = state.pay;
  p.err = '';
  const range = payRangeIso(p.range);
  try {
    if (p.sub === 'trial') {
      const cfg = await payAdmin('getConfig');
      p.config = cfg;
      applyTrialDraft(cfg.trialDays);
      return;
    }
    if (p.sub === 'grant') {
      // 表单页不强制拉订单；可选权益预览由按钮触发
      return;
    }
    if (p.sub === 'proxy') {
      console.log('[ahs-pay][proxy] loadPlans', p.proxy.productType);
      const data = await payAdmin('listPlans', { productType: p.proxy.productType });
      p.proxy.plans = data.plans || [];
      if (!p.proxy.planId && p.proxy.plans.length) p.proxy.planId = p.proxy.plans[0].id;
      console.log('[ahs-pay][proxy] plans loaded', {
        count: p.proxy.plans.length,
        planId: p.proxy.planId,
        ids: p.proxy.plans.map((x) => x.id),
      });
      return;
    }
    const tasks = [
      payAdmin('stats', range),
      payAdmin('listOrders', payQuery({ limit: p.limit, offset: p.offset })),
      payAdmin('getConfig').catch(() => null),
    ];
    if (p.sub === '4g') tasks.push(payAdmin('4gPending'));
    const [stats, list, cfg, fourG] = await Promise.all(tasks);
    p.stats = stats;
    p.orders = list.orders || [];
    p.total = Number(list.total) || 0;
    if (cfg && cfg.trialDays) {
      p.config = cfg;
      applyTrialDraft(cfg.trialDays);
    }
    if (fourG) p.fourG = fourG.orders || [];
  } catch (e) {
    p.err = payErr(e);
    if (p.orders == null) p.orders = [];
    throw e;
  }
}

async function saveTrialDays(productType) {
  const p = state.pay;
  const raw = String((p.trialDraft && p.trialDraft[productType]) || '').trim();
  const days = Number(raw);
  if (!Number.isInteger(days) || !TRIAL_DAY_OPTIONS.some(([v]) => v === days)) {
    toast('请选择预设试用时长', 'err');
    return;
  }
  p.configBusy = true;
  render();
  try {
    const r = await payAdmin('setTrialDays', { productType, days });
    p.config = { ok: true, trialDays: r.trialDays };
    applyTrialDraft(r.trialDays);
    toast(`${PAY_PRODUCTS[productType] || productType} 试用已设为 ${trialDaysLabel(days)}`);
  } catch (e) {
    toast(payErr(e), 'err');
  } finally {
    p.configBusy = false;
    render();
  }
}

async function reloadPay(opts) {
  const p = state.pay;
  if (opts && opts.resetPage) p.offset = 0;
  p.busy = true;
  render();
  try { await loadPay(); }
  catch (e) { toast(payErr(e), 'err'); }
  finally { p.busy = false; render(); }
}

async function openPayDetail(orderNo) {
  const p = state.pay;
  if (p.selected === orderNo) { p.selected = ''; p.detail = null; render(); return; }
  p.selected = orderNo;
  p.detail = null;
  p.detailBusy = true;
  p.refund = { amount: '', reason: '' };
  render();
  try { p.detail = await payAdmin('orderDetail', { orderNo }); }
  catch (e) { toast(payErr(e), 'err'); p.selected = ''; }
  finally { p.detailBusy = false; render(); }
}

function askPayRefund(order) {
  const p = state.pay;
  const already = Number(order.refundAmount || 0);
  const remain = Number((Number(order.totalAmount) - already).toFixed(2));
  const amt = p.refund.amount.trim() ? Number(p.refund.amount) : remain;
  if (!(amt > 0) || amt > remain + 1e-9) { toast('退款金额需在 0.01 ~ ' + remain.toFixed(2) + ' 之间', 'err'); return; }
  const full = Math.abs(amt - remain) < 0.001;
  const reason = p.refund.reason.trim() || '客服退款';
  state.confirm = {
    title: '确认退款',
    body: `订单：${order.orderNo}\n商品：${order.subject || payProductLabel(order)}\n实付：${payMoney(order.totalAmount)}，已退：${payMoney(already)}\n本次退款：${payMoney(amt)}（${full ? '全额，权益将收回' : '部分退款，权益保留'}）\n原因：${reason}\n\n确认后原路退回支付宝，不可撤销。`,
    okText: '确认退款',
    onOk: async () => {
      state.confirm.busy = true;
      render();
      try {
        const r = await payAdmin('refund', { orderNo: order.orderNo, amount: amt.toFixed(2), reason });
        state.confirm = null;
        toast(`已退款 ${payMoney(r.refundAmount)}${r.full ? '，权益已收回' : ''}`);
        p.selected = '';
        await reloadPay();
        await openPayDetail(order.orderNo);
      } catch (e) {
        state.confirm = null;
        toast('退款失败：' + payErr(e), 'err');
        render();
      }
    },
  };
  render();
}

function askPay4gDone(o) {
  state.confirm = {
    title: '标记 4G 流量已到账',
    body: `订单：${o.orderNo}\n设备：${o.deviceID || '—'}\n流量：${o.quotaMB ? o.quotaMB + ' MB' : '—'}\n\n请确认已在运营商 / SIM 平台完成充值。`,
    okText: '已充值，标记到账',
    onOk: async () => {
      state.confirm.busy = true;
      render();
      try {
        await payAdmin('4gDone', { orderNo: o.orderNo, note: 'console' });
        state.confirm = null;
        toast('已标记到账');
        await reloadPay();
      } catch (e) {
        state.confirm = null;
        toast('标记失败：' + payErr(e), 'err');
        render();
      }
    },
  };
  render();
}

async function exportPayCsv() {
  const p = state.pay;
  p.exporting = true;
  render();
  try {
    const rows = [];
    for (let offset = 0; offset < 20000; offset += 1000) {
      const r = await payAdmin('listOrders', payQuery({ limit: 1000, offset }));
      rows.push(...(r.orders || []));
      if (rows.length >= Number(r.total || 0) || !(r.orders || []).length) break;
    }
    const cols = [
      ['orderNo', '订单号'], ['createdAt', '下单时间'], ['paidAt', '付款时间'], ['status', '状态'],
      ['productType', '商品类型'], ['subject', '商品'], ['totalAmount', '金额'], ['refundAmount', '已退款'],
      ['client', '支付方式'], ['channel', '支付宝通道'],
      ['userLabel', '用户'], ['userID', 'userID'], ['deviceID', '设备'], ['tradeNo', '支付宝交易号'],
      ['provisionStatus', '4G 到账'],
    ];
    const esc = (v) => {
      const s = v == null ? '' : String(v);
      return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const csv = '\ufeff' + [cols.map((c) => c[1]).join(','), ...rows.map((o) => cols.map((c) => esc(o[c[0]])).join(','))].join('\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    a.download = `orders-${getRegion()}-${p.range}-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    toast(`已导出 ${rows.length} 条`);
  } catch (e) {
    toast('导出失败：' + payErr(e), 'err');
  } finally {
    p.exporting = false;
    render();
  }
}

function payStatusChip(o) {
  const partial = o.status === 'paid' && Number(o.refundAmount || 0) > 0;
  const text = partial ? '部分退款' : (PAY_STATUS[o.status] || o.status || '—');
  return h('span', { class: 'logs-chip' + (o.status === 'paid' ? '' : ' mute') }, text);
}

function viewPayDetail() {
  const p = state.pay;
  if (!p.selected) return null;
  const d = p.detail;
  const head = h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' } },
    h('div', {},
      h('div', { style: { fontWeight: 700 } }, '订单详情 · ' + p.selected),
      h('div', { class: 'faint', style: { fontSize: '12px' } }, '支付宝状态为实时查单结果'),
    ),
    h('button', { class: 'gbtn btn-sm', onclick: () => { p.selected = ''; p.detail = null; render(); } }, fa('fa-xmark'), ' ' + t('close')),
  );
  if (p.detailBusy || !d) {
    return h('div', { class: 'glass logs-dock', style: { flexDirection: 'column', alignItems: 'stretch', gap: '12px' } }, head, loading('…'));
  }
  const o = d.order || {};
  const ali = d.alipay || {};
  const ent = d.entitlement;
  const kv = (k, v, copy) => h('tr', {},
    h('th', { style: { width: '120px', textAlign: 'left' } }, k),
    h('td', copy && v ? { class: 'mono', title: '点击复制', style: { cursor: 'pointer' }, onclick: () => copyText(String(v)) } : {}, v == null || v === '' ? '—' : String(v)));
  const remain = Number((Number(o.totalAmount) - Number(o.refundAmount || 0)).toFixed(2));
  const canRefund = o.status === 'paid' && remain > 0;
  const refunds = o.refunds || [];

  return h('div', { class: 'glass logs-dock', style: { flexDirection: 'column', alignItems: 'stretch', gap: '12px' } },
    head,
    h('div', { class: 'agora-table-wrap' }, h('table', { class: 'admin-table' }, h('tbody', {},
      kv('商品', o.subject || payProductLabel(o)),
      kv('状态', (PAY_STATUS[o.status] || o.status) + (Number(o.refundAmount || 0) > 0 ? `（已退 ${payMoney(o.refundAmount)}）` : '')),
      kv('金额', payMoney(o.totalAmount)),
      kv('支付方式', payClientLabel(o)),
      kv('支付宝通道', PAY_CHANNELS[String(o.channel || '').toLowerCase()] || o.channel || '—'),
      kv('用户', d.userLabel || ''),
      kv('userID', o.userID, true),
      kv('设备', o.deviceID, true),
      kv('下单时间', fmt(o.createdAt)),
      kv('付款时间', o.paidAt ? fmt(o.paidAt) : ''),
      kv('支付宝交易号', o.tradeNo, true),
      kv('支付宝实时', ali.error ? '查询失败：' + ali.error
        : [ali.tradeStatus || ali.code, ali.totalAmount ? payMoney(ali.totalAmount) : '', ali.buyerLogonId || '', ali.verified === false ? '验签失败' : ''].filter(Boolean).join(' · ')),
      kv('权益', ent ? [PAY_PRODUCTS[ent.productType] || ent.productType, ent.status, ent.expireAt ? '到期 ' + fmt(ent.expireAt) : ''].filter(Boolean).join(' · ') : (o.entitlementId ? '已收回 / 不存在' : '未发放')),
      o.productType === '4g_traffic' ? kv('4G 到账', o.provisionStatus === 'done'
        ? `已到账 ${fmt(o.provisionedAt)}（${o.provisionOperator || '—'}）${o.provisionNote ? ' ' + o.provisionNote : ''}`
        : (o.provisionStatus === 'pending' ? '待到账' : (o.provisionStatus || '—'))) : null,
    ))),
    refunds.length ? h('div', { class: 'agora-table-wrap' }, h('table', { class: 'admin-table' },
      h('thead', {}, h('tr', {}, h('th', {}, '退款时间'), h('th', {}, '金额'), h('th', {}, '原因'), h('th', {}, '操作人'))),
      h('tbody', {}, ...refunds.map((r) => h('tr', {},
        h('td', {}, fmt(r.at)), h('td', {}, payMoney(r.amount)), h('td', {}, r.reason || '—'), h('td', {}, r.operator || '—')))),
    )) : null,
    canRefund ? h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'flex-end' } },
      h('div', { class: 'admin-field', style: { minWidth: '140px', flex: '1' } },
        h('label', {}, `退款金额（留空=剩余 ${remain.toFixed(2)}）`),
        h('input', {
          value: p.refund.amount, placeholder: remain.toFixed(2), inputmode: 'decimal',
          oninput: (ev) => { p.refund.amount = ev.target.value; },
        }),
      ),
      h('div', { class: 'admin-field', style: { minWidth: '180px', flex: '2' } },
        h('label', {}, '退款原因'),
        h('input', { value: p.refund.reason, placeholder: '客服退款', oninput: (ev) => { p.refund.reason = ev.target.value; } }),
      ),
      h('button', { class: 'gbtn btn-sm danger', onclick: () => askPayRefund(o) }, fa('fa-rotate-left'), ' 退款'),
    ) : null,
  );
}

function viewPayTrial() {
  const p = state.pay;
  const rows = [
    ['cloud_storage', '云回放', '用户绑定设备时自动发放，每台设备终身一次'],
    ['ai', 'AI 高级功能', '默认关闭；设为有限期或永久后，绑机申领才会发放'],
    ['4g_traffic', '4G 流量', '默认关闭（流量一般走付费套餐）'],
  ];
  return h('div', { class: 'glass pay-trial-panel' },
    payPanelTitle(
      '新用户免费订阅时长',
      '写入 SSM /ahs/pay/config，约 1 分钟生效。可选天数或永久；关闭则不发放。已发试用不会被缩短或收回。',
    ),
    p.configBusy || !p.config
      ? h('div', { class: 'faint' }, p.configBusy ? '保存中…' : (p.busy ? '加载中…' : '暂无配置'))
      : h('div', { class: 'pay-trial-list' },
        ...rows.map(([key, title, hint]) => {
          const cur = String(p.trialDraft[key] ?? '0');
          const n = Number(cur);
          const chipClass = n === -1 ? 'pay-trial-chip is-forever'
            : (n > 0 ? 'pay-trial-chip' : 'pay-trial-chip is-off');
          const sel = h('select', {
            class: 'pay-trial-select',
            disabled: p.configBusy,
            onchange: (ev) => {
              p.trialDraft[key] = ev.target.value;
              saveTrialDays(key);
            },
          }, ...TRIAL_DAY_OPTIONS.map(([v, l]) => h('option', {
            value: String(v),
            selected: cur === String(v),
          }, l)));
          return h('div', { class: 'pay-trial-row' },
            h('div', { class: 'pay-trial-row-meta' },
              h('div', { class: 't' }, title),
              h('div', { class: 'h' }, hint),
            ),
            h('div', { class: 'pay-trial-row-ctrl' },
              h('div', { class: 'pay-trial-select-wrap' }, sel),
              h('span', { class: chipClass }, trialDaysLabel(cur)),
            ),
          );
        }),
      ),
  );
}

function viewPay4g() {
  const p = state.pay;
  const rows = p.fourG;
  if (rows == null) return loading('…');
  if (!rows.length) return studioEmpty('fa-sim-card', '没有待到账的 4G 订单', '用户购买 4G 流量包后会出现在这里，充值完成后标记到账');
  return h('div', { class: 'glass agora-table-wrap' }, h('table', { class: 'admin-table' },
    h('thead', {}, h('tr', {}, h('th', {}, '付款时间'), h('th', {}, '订单号'), h('th', {}, '设备'), h('th', {}, '流量'), h('th', {}, '金额'), h('th', {}, ''))),
    h('tbody', {}, ...rows.map((o) => h('tr', {},
      h('td', {}, fmt(o.paidAt)),
      h('td', { class: 'mono', title: o.orderNo, style: { cursor: 'pointer' }, onclick: () => copyText(o.orderNo) }, shortId(o.orderNo)),
      h('td', { class: 'mono', title: o.deviceID, style: { cursor: 'pointer' }, onclick: () => copyText(o.deviceID || '') }, shortId(o.deviceID || '—')),
      h('td', {}, o.quotaMB ? o.quotaMB + ' MB' : '—'),
      h('td', {}, payMoney(o.totalAmount)),
      h('td', {}, h('button', { class: 'gbtn btn-sm primary', onclick: () => askPay4gDone(o) }, fa('fa-check'), ' 标记到账')),
    ))),
  ));
}

async function refreshGrantEntitlements() {
  ensurePayExtras();
  const g = state.pay.grant;
  const user = String(g.user || '').trim();
  const deviceID = String(g.deviceID || '').trim();
  if (!user && !deviceID) {
    toast('请先填写用户或设备 ID', 'err');
    return;
  }
  g.busy = true;
  render();
  try {
    const r = await payAdmin('listEntitlements', { user, deviceID });
    state.pay.grantEnts = r.entitlements || [];
    toast(`已加载 ${state.pay.grantEnts.length} 条权益`);
  } catch (e) {
    toast(payErr(e), 'err');
  } finally {
    g.busy = false;
    render();
  }
}

async function askPayGrant() {
  ensurePayExtras();
  const g = state.pay.grant;
  const user = String(g.user || '').trim();
  let deviceID = String(g.deviceID || '').trim();
  const productType = g.productType || 'cloud_storage';
  const days = Number(g.days);
  const reason = String(g.reason || '').trim() || '客服赠送';
  if (!user) { toast('请填写手机号或用户名', 'err'); return; }
  if (!(days > 0)) { toast('天数须大于 0', 'err'); return; }
  if (productType !== 'ai' && !deviceID) {
    const list = await loadBoundDevicesForPay('grant', { silentToast: true });
    deviceID = String(g.deviceID || '').trim();
    if (!deviceID) {
      if (list && list.length) toast('请从下拉列表选择设备', 'err');
      return;
    }
  }
  state.confirm = {
    title: '确认赠送权益',
    body: `用户：${g.resolvedUserLabel || user}\n设备：${deviceID || '—（账号级 AI）'}\n商品：${PAY_PRODUCTS[productType] || productType}\n天数：${days}\n原因：${reason}\n\n将立即写入 AppEntitlement，并留下 ADMIN# 审计记录。`,
    okText: '确认赠送',
    onOk: async () => {
      state.confirm.busy = true;
      render();
      try {
        const r = await payAdmin('grant', {
          user, deviceID, productType, days, reason,
        });
        state.confirm = null;
        toast(`已赠送 ${days} 天` + (r.entitlementId ? ` · ${shortId(r.entitlementId)}` : ''));
        await refreshGrantEntitlements().catch(() => {});
      } catch (e) {
        state.confirm = null;
        toast('赠送失败：' + payErr(e), 'err');
        render();
      }
    },
  };
  render();
}

function ensurePayBagDeviceFields(bag, defaults) {
  if (!bag || typeof bag !== 'object') return;
  Object.keys(defaults).forEach((k) => {
    if (bag[k] === undefined) bag[k] = defaults[k];
  });
  if (bag.user == null) bag.user = '';
  if (bag.deviceID == null) bag.deviceID = '';
  if (!Array.isArray(bag.deviceOptions) && bag.deviceOptions !== null) bag.deviceOptions = null;
  if (typeof bag.deviceBusy !== 'boolean') bag.deviceBusy = false;
  if (bag.resolvedUserLabel == null) bag.resolvedUserLabel = '';
}

function ensurePayExtras() {
  const p = state.pay;
  if (!p.grant || typeof p.grant !== 'object') {
    p.grant = {
      user: '', deviceID: '', productType: 'cloud_storage', days: '30', reason: '', busy: false,
      deviceOptions: null, deviceBusy: false, resolvedUserLabel: '',
    };
  } else {
    ensurePayBagDeviceFields(p.grant, {
      productType: 'cloud_storage', days: '30', reason: '', busy: false,
      deviceOptions: null, deviceBusy: false, resolvedUserLabel: '',
    });
    if (p.grant.days == null || p.grant.days === '') p.grant.days = '30';
    if (typeof p.grant.busy !== 'boolean') p.grant.busy = false;
  }
  if (!p.proxy || typeof p.proxy !== 'object') {
    p.proxy = {
      user: '', deviceID: '', productType: 'cloud_storage', planId: '',
      plans: null, busy: false, lastOrderNo: '', pendingPay: null,
      deviceOptions: null, deviceBusy: false, resolvedUserLabel: '',
    };
  } else {
    ensurePayBagDeviceFields(p.proxy, {
      productType: 'cloud_storage', planId: '', plans: null, busy: false,
      lastOrderNo: '', pendingPay: null,
      deviceOptions: null, deviceBusy: false, resolvedUserLabel: '',
    });
    if (!('pendingPay' in p.proxy)) p.proxy.pendingPay = null;
  }
}

function payDevicePayId(dev) {
  if (!dev) return '';
  return String(dev.uuid || dev.id || '').trim();
}

function payDeviceOptionLabel(dev) {
  if (!dev) return '—';
  const name = dev.name || '未命名设备';
  const id = payDevicePayId(dev);
  const online = dev.online ? '在线' : '离线';
  return `${name} · ${shortId(id) || '—'} · ${online}`;
}

function alertPayInfo(title, body) {
  state.confirm = {
    kind: 'partial',
    title: title || '提示',
    body: body || '',
    okText: '知道了',
    onOk: () => { state.confirm = null; render(); },
  };
  render();
}

/** 按手机号 / 用户名 / Cognito sub / User.id 解析用户行 */
async function resolvePayUserRow(query) {
  const q = String(query || '').trim();
  if (!q) return null;
  const dig = digitsOnly(q);
  let row = findUserRow(q);
  if (row) return row;

  const filters = [];
  if (dig && dig.length >= 7) {
    const local11 = dig.length === 13 && dig.indexOf('86') === 0 ? dig.slice(2) : dig;
    filters.push({ phoneNumber: { eq: dig } });
    filters.push({ phoneNumber: { eq: local11 } });
    filters.push({ phoneNumber: { eq: '+86' + local11 } });
    filters.push({ awsUserName: { eq: dig } });
    filters.push({ awsUserName: { eq: local11 } });
  }
  filters.push({ awsUserName: { eq: q } });
  filters.push({ id: { eq: q } });
  filters.push({ awsUserID: { eq: q } });
  if (q.includes('@')) filters.push({ email: { eq: q } });

  for (let i = 0; i < filters.length; i++) {
    try {
      const rows = await listAllUsers(filters[i]);
      const hit = (rows || []).find((x) => x && (
        phonesMatch(x.phoneNumber, q) || phonesMatch(x.awsUserName, q)
        || idsMatch(x.id, q) || idsMatch(x.awsUserID, q)
        || String(x.awsUserName || '').toLowerCase() === q.toLowerCase()
        || String(x.email || '').toLowerCase() === q.toLowerCase()
      )) || (rows && rows[0]);
      if (hit) {
        mergeUsers([hit]);
        return hit;
      }
    } catch (e) {
      console.warn('[ahs-pay] resolvePayUserRow filter fail', filters[i], e && e.message);
    }
  }
  try {
    row = await resolveUserRow(q);
    if (row) {
      mergeUsers([row]);
      return row;
    }
  } catch (e) {
    console.warn('[ahs-pay] resolvePayUserRow resolveUserRow fail', e && e.message);
  }
  return null;
}

/**
 * 按用户查绑定设备，写入 state.pay[kind].deviceOptions。
 * @param {'proxy'|'grant'} kind
 * @param {{ alertIfEmpty?: boolean, silentToast?: boolean }} opts
 */
async function loadBoundDevicesForPay(kind, opts) {
  ensurePayExtras();
  const o = opts || {};
  const alertIfEmpty = o.alertIfEmpty !== false;
  const bag = state.pay[kind];
  if (!bag) return [];
  const q = String(bag.user || '').trim();
  if (!q) {
    toast('请先填写用户手机号或名称', 'err');
    return [];
  }
  if (bag.deviceBusy) return bag.deviceOptions || [];
  bag.deviceBusy = true;
  bag.deviceOptions = null;
  bag.resolvedUserLabel = '';
  render();
  try {
    const user = await resolvePayUserRow(q);
    if (!user) {
      bag.deviceOptions = [];
      bag.deviceID = '';
      alertPayInfo(
        '未找到用户',
        `没有匹配「${q}」的用户。\n请确认手机号 / 用户名 / Cognito sub，以及右上角区域是否选对。`,
      );
      return [];
    }
    bag.resolvedUserLabel = user.awsUserName || user.phoneNumber || user.email || shortId(user.id);
    let devices = await fetchMyDevices(user.id);
    if ((!devices || !devices.length) && Array.isArray(state.binds) && Array.isArray(state.devices)) {
      const idSet = new Set(
        (state.binds || [])
          .filter((b) => b && (b.userId === user.id || idsMatch(b.userId, user.id)))
          .map((b) => b.deviceId)
          .filter(Boolean),
      );
      devices = (state.devices || []).filter((d) => d && idSet.has(d.id));
    }
    bag.deviceOptions = devices || [];
    const validIds = bag.deviceOptions.map(payDevicePayId).filter(Boolean);
    if (bag.deviceID && validIds.indexOf(bag.deviceID) < 0) bag.deviceID = '';
    if (bag.deviceOptions.length === 1) {
      bag.deviceID = payDevicePayId(bag.deviceOptions[0]);
    }
    console.log('[ahs-pay] bound devices', kind, {
      user: bag.resolvedUserLabel,
      userId: user.id,
      count: bag.deviceOptions.length,
      deviceID: bag.deviceID,
    });
    if (!bag.deviceOptions.length) {
      if (alertIfEmpty) {
        const needDev = (bag.productType || 'cloud_storage') !== 'ai';
        alertPayInfo(
          '用户未绑定设备',
          `用户 ${bag.resolvedUserLabel}`
            + (user.phoneNumber ? `（${user.phoneNumber}）` : '')
            + ' 当前没有绑定任何设备。'
            + (needDev
              ? '\n云回放 / 4G 需要选择设备，请先让用户在 App 中绑定设备后再试。'
              : '\n账号级 AI 权益可不选设备，可直接继续。'),
        );
      }
    } else if (!o.silentToast) {
      toast(`已加载 ${bag.deviceOptions.length} 台绑定设备`);
    }
    return bag.deviceOptions;
  } catch (e) {
    console.error('[ahs-pay] loadBoundDevicesForPay', e);
    bag.deviceOptions = [];
    toast('查询绑定设备失败：' + ((e && e.message) || e), 'err');
    return [];
  } finally {
    bag.deviceBusy = false;
    render();
  }
}

function resetPayUserDevices(bag) {
  if (!bag) return;
  bag.deviceOptions = null;
  bag.deviceID = '';
  bag.resolvedUserLabel = '';
  if ('pendingPay' in bag) bag.pendingPay = null;
}

function payUserDeviceFields(bag, kind) {
  const opts = Array.isArray(bag.deviceOptions) ? bag.deviceOptions : null;
  const needDev = (bag.productType || 'cloud_storage') !== 'ai';
  const deviceSelectOpts = [];
  if (opts == null) {
    deviceSelectOpts.push(h('option', { value: '' }, bag.deviceBusy ? '查询中…' : '请先查询'));
  } else if (!opts.length) {
    deviceSelectOpts.push(h('option', { value: '' }, needDev ? '无绑定设备' : '无设备（AI 可不选）'));
  } else {
    deviceSelectOpts.push(h('option', { value: '' }, needDev ? '请选择设备' : '可不选（AI）'));
    opts.forEach((dev) => {
      const id = payDevicePayId(dev);
      if (!id) return;
      deviceSelectOpts.push(h('option', {
        value: id, selected: bag.deviceID === id,
      }, payDeviceOptionLabel(dev)));
    });
  }
  return [
    h('div', { class: 'admin-field' },
      h('label', {},
        '用户',
        payTip('支持手机号 / 用户名 / Cognito sub；回车或点查询加载绑定设备')),
      h('input', {
        value: bag.user || '',
        placeholder: '手机号或用户名',
        oninput: (ev) => {
          const next = ev.target.value;
          if (next !== bag.user) {
            bag.user = next;
            resetPayUserDevices(bag);
          } else {
            bag.user = next;
          }
        },
        onkeydown: (ev) => {
          if (ev.key === 'Enter') {
            ev.preventDefault();
            loadBoundDevicesForPay(kind);
          }
        },
      }),
    ),
    h('div', { class: 'admin-field' },
      h('label', {},
        '绑定设备',
        payTip('先填用户再点「查询」；云回放 / 4G 必选，AI 可空')),
      h('div', { style: { display: 'flex', gap: '8px', alignItems: 'stretch' } },
        h('select', {
          style: { flex: '1' },
          disabled: !!bag.deviceBusy || opts == null || (needDev && opts && !opts.length),
          onchange: (ev) => { bag.deviceID = ev.target.value; render(); },
        }, ...deviceSelectOpts),
        h('button', {
          class: 'gbtn', type: 'button',
          disabled: !!bag.deviceBusy || !String(bag.user || '').trim(),
          title: '查询绑定设备',
          onclick: () => loadBoundDevicesForPay(kind),
        }, fa(bag.deviceBusy ? 'fa-circle-notch fa-spin' : 'fa-magnifying-glass'), bag.deviceBusy ? '' : ' 查询'),
      ),
      bag.resolvedUserLabel
        ? h('div', { class: 'faint', style: { marginTop: '6px', fontSize: '12px' } },
          `${bag.resolvedUserLabel}${opts ? ' · ' + opts.length + ' 台' : ''}`)
        : null,
    ),
  ];
}

function viewPayGrant() {
  ensurePayExtras();
  const p = state.pay;
  const g = p.grant;
  const ents = Array.isArray(p.grantEnts) ? p.grantEnts : null;
  const productOpts = Object.entries(PAY_PRODUCTS).map(([v, l]) => h('option', {
    value: v, selected: g.productType === v,
  }, l));
  const entRows = ents && ents.length
    ? ents.map((e) => h('tr', {},
      h('td', {}, PAY_PRODUCTS[e.productType] || e.productType || '—'),
      h('td', {}, e.status || '—'),
      h('td', { class: 'mono', title: e.deviceID || '' }, shortId(e.deviceID || '—')),
      h('td', {}, e.expireAt ? fmt(e.expireAt) : '—'),
      h('td', {
        class: 'mono', title: e.id || '', style: { cursor: 'pointer' },
        onclick: () => copyText(e.id || ''),
      }, shortId(e.id || '—')),
    ))
    : null;
  return h('div', { class: 'glass admin-panel pay-trial-panel' },
    payPanelTitle(
      '手动赠送权益',
      '不走支付宝，立即写入 AppEntitlement，并留下 ADMIN# 审计记录。',
    ),
    h('div', { class: 'admin-form' },
      ...payUserDeviceFields(g, 'grant'),
      h('div', { class: 'admin-field' },
        h('label', {}, '商品'),
        h('select', {
          onchange: (ev) => { g.productType = ev.target.value; render(); },
        }, ...productOpts),
      ),
      h('div', { class: 'admin-field' },
        h('label', {}, '天数'),
        h('input', {
          type: 'number', min: '1', value: String(g.days),
          oninput: (ev) => { g.days = ev.target.value; },
        }),
      ),
      h('div', { class: 'admin-field span2' },
        h('label', {}, '原因'),
        h('input', {
          value: g.reason, placeholder: '客服赠送 / 补偿…',
          oninput: (ev) => { g.reason = ev.target.value; },
        }),
      ),
    ),
    h('div', { class: 'admin-toolbar', style: { marginTop: '14px' } },
      h('button', {
        class: 'gbtn primary', disabled: !!g.busy,
        type: 'button',
        onclick: () => askPayGrant(),
      }, fa('fa-gift'), ' 确认赠送'),
      h('button', {
        class: 'gbtn', disabled: !!g.busy,
        type: 'button',
        onclick: () => refreshGrantEntitlements(),
      }, fa('fa-magnifying-glass'), ' 查当前权益'),
    ),
    ents == null
      ? h('div', { class: 'faint', style: { marginTop: '12px' } }, '填写用户或设备后可点「查当前权益」核对到期时间')
      : (!ents.length
        ? h('div', { class: 'faint', style: { marginTop: '12px' } }, '暂无匹配权益')
        : h('div', { class: 'admin-table-wrap', style: { marginTop: '12px' } },
          h('table', { class: 'admin-table' },
            h('thead', {}, h('tr', {},
              h('th', {}, '商品'), h('th', {}, '状态'), h('th', {}, '设备'),
              h('th', {}, '到期'), h('th', {}, 'ID'))),
            h('tbody', {}, ...entRows),
          ),
        )),
  );
}

/** 一键代付：同步开空白页保住手势，再下单并 POST 到支付宝。 */
async function payProxyNow() {
  ensurePayExtras();
  const px = state.pay.proxy;
  const user = String(px.user || '').trim();
  let deviceID = String(px.deviceID || '').trim();
  const productType = px.productType || 'cloud_storage';
  const planId = px.planId;
  console.log('[ahs-pay][proxy] payProxyNow click', {
    user, deviceID, productType, planId,
    plansLoaded: Array.isArray(px.plans) ? px.plans.length : px.plans,
    busy: px.busy,
    region: getRegion(),
  });
  if (!user) { toast('请填写手机号或用户名', 'err'); return; }
  if (!planId) { toast('请先选择套餐（若列表为空请点刷新套餐）', 'err'); return; }
  if (px.busy) return;

  // 必须在任何 await 之前开窗，否则浏览器会拦截弹窗
  let payWin = null;
  try {
    payWin = window.open('about:blank', '_blank');
  } catch (e) {
    console.warn('[ahs-pay][proxy] window.open threw', e);
  }
  if (payWin && !payWin.closed) {
    try {
      const doc = payWin.document;
      doc.open();
      doc.write('<!DOCTYPE html><html><head><meta charset="utf-8"><title>正在下单…</title></head><body style="font-family:system-ui;padding:24px;color:#333"><p>正在创建订单并跳转支付宝…</p></body></html>');
      doc.close();
    } catch (_) {}
  } else {
    toast('请允许本站弹窗，以便打开支付宝收银台', 'err');
    return;
  }

  const closePayWin = () => {
    if (payWin && !payWin.closed) {
      try { payWin.close(); } catch (_) {}
    }
    payWin = null;
  };

  px.busy = true;
  px.pendingPay = null;
  render();
  try {
    if (productType !== 'ai' && !deviceID) {
      const list = await loadBoundDevicesForPay('proxy', { silentToast: true });
      deviceID = String(px.deviceID || '').trim();
      if (!deviceID) {
        closePayWin();
        if (list && list.length) toast('请从下拉列表选择设备', 'err');
        return;
      }
    }
    const returnUrl = new URL(location.href.split('#')[0]);
    returnUrl.searchParams.set('payDone', '1');
    const payload = {
      user,
      deviceID,
      productType,
      planId,
      channel: 'page',
      client: 'desktop_web',
      returnUrl: returnUrl.toString(),
    };
    console.log('[ahs-pay][proxy] createOrder request', payload);
    const r = await payAdmin('createOrder', payload);
    console.log('[ahs-pay][proxy] createOrder response', {
      ok: r.ok,
      orderNo: r.orderNo,
      gateway: r.gateway,
      hasPayParams: !!r.payParams,
      payParamKeys: r.payParams ? Object.keys(r.payParams) : [],
    });
    if (!r.payParams) throw new Error('未返回支付参数');
    px.lastOrderNo = r.orderNo || '';
    px.pendingPay = null;
    const ok = submitAlipayPay({
      gateway: r.gateway,
      payParams: r.payParams,
      targetWin: payWin,
    });
    console.log('[ahs-pay][proxy] submitAlipayPay', ok, r.orderNo);
    if (!ok) {
      closePayWin();
      toast('无法跳转支付宝，请检查弹窗权限后重试', 'err');
      return;
    }
    toast(`已打开支付宝收银台${r.orderNo ? ' · ' + r.orderNo : ''}`);
  } catch (e) {
    console.error('[ahs-pay][proxy] payProxyNow failed', e && e.code, e && e.message, e);
    closePayWin();
    toast('下单失败：' + payErr(e), 'err');
  } finally {
    px.busy = false;
    render();
  }
}

function viewPayProxy() {
  ensurePayExtras();
  const p = state.pay;
  const px = p.proxy;
  const plans = px.plans;
  const productOpts = Object.entries(PAY_PRODUCTS).map(([v, l]) => h('option', {
    value: v, selected: px.productType === v,
  }, l));
  const planOpts = !(plans && plans.length)
    ? [h('option', { value: '' }, plans == null ? '加载套餐…' : '暂无套餐')]
    : plans.map((pl) => h('option', {
      value: pl.id, selected: px.planId === pl.id,
    }, `${pl.title || pl.id} · ¥${pl.priceYuan}${pl.testOnly ? '（测试）' : ''}`));
  const selected = (plans || []).find((pl) => pl.id === px.planId);
  console.log('[ahs-pay][proxy] viewPayProxy render', AHS_PAY_DEBUG_VER, {
    planId: px.planId,
    plans: Array.isArray(plans) ? plans.length : plans,
    pending: !!(px.pendingPay && px.pendingPay.orderNo),
  });
  return h('div', { class: 'glass admin-panel pay-trial-panel' },
    payPanelTitle(
      '手动支付 · 代用户下单',
      '一键创建订单并打开支付宝；付完后权益发到该用户账号 / 设备。请允许本站弹窗。',
    ),
    h('div', { class: 'admin-form' },
      ...payUserDeviceFields(px, 'proxy'),
      h('div', { class: 'admin-field' },
        h('label', {}, '商品'),
        h('select', {
          onchange: async (ev) => {
            px.productType = ev.target.value;
            px.planId = '';
            px.plans = null;
            render();
            await reloadPay();
          },
        }, ...productOpts),
      ),
      h('div', { class: 'admin-field' },
        h('label', {}, '套餐'),
        h('select', {
          disabled: !plans || !plans.length,
          onchange: (ev) => { px.planId = ev.target.value; render(); },
        }, ...planOpts),
      ),
    ),
    selected
      ? h('div', { class: 'faint', style: { marginTop: '10px' } },
        `已选：${selected.title || selected.id} · ${payMoney(selected.priceYuan)}`
          + (selected.months ? ` · ${selected.months} 月` : '')
          + (selected.quotaMB ? ` · ${selected.quotaMB} MB` : ''))
      : h('div', { class: 'faint', style: { marginTop: '10px' } },
        plans == null ? '正在加载套餐…' : (!plans.length ? '暂无套餐，请点刷新或换商品类型' : '请选择套餐')),
    h('div', { class: 'admin-toolbar', style: { marginTop: '14px' } },
      h('button', {
        class: 'gbtn primary', type: 'button',
        disabled: !!px.busy || !px.planId,
        onclick: () => payProxyNow(),
      }, fa('fa-yen-sign'), px.busy ? ' 正在打开支付宝…' : ' 打开支付宝支付'),
      h('button', {
        class: 'gbtn', type: 'button', disabled: !!px.busy,
        onclick: () => reloadPay(),
      }, fa('fa-rotate'), ' 刷新套餐'),
    ),
    px.lastOrderNo
      ? h('div', { class: 'faint', style: { marginTop: '10px' } },
        '最近订单：',
        h('span', {
          class: 'mono', style: { cursor: 'pointer' },
          onclick: async () => {
            p.sub = 'orders';
            render();
            await reloadPay();
            await openPayDetail(px.lastOrderNo);
          },
        }, px.lastOrderNo),
        '（点击查看详情）')
      : null,
  );
}

function viewPay() {
  ensurePayExtras();
  const p = state.pay;
  const s = (p.stats && p.stats.summary) || null;
  const num = (v) => (s ? String(v) : '…');
  const statCard = (icon, k, v, sub, opts) => h(opts && opts.onclick ? 'button' : 'div', Object.assign({
    class: 'logs-source info' + (opts && opts.on ? ' on' : ''),
  }, opts && opts.onclick ? { type: 'button', onclick: opts.onclick } : {}),
  h('span', { class: 'logs-source-ico' }, fa(icon)),
  h('span', { class: 'k' }, k),
  h('span', { class: 'v num' }, v),
  h('span', { class: 's' }, sub));

  const byProduct = Object.entries((p.stats && p.stats.byProduct) || {});
  // 按「付款日（北京时间）」汇总的柱状图：每根柱 = 当天已付金额；无付款日高度接近 0。
  const byDayMap = (p.stats && p.stats.byDay) || {};
  const dayKeysRaw = Object.keys(byDayMap).sort();
  const fillDays = (() => {
    const span = p.range === 'today' ? 1 : (p.range === '7d' ? 7 : (p.range === '30d' ? 30 : 0));
    if (!span) return dayKeysRaw.slice(-31);
    const out = [];
    const now = new Date(Date.now() + 8 * 3600_000);
    for (let i = span - 1; i >= 0; i--) {
      const d = new Date(now.getTime() - i * 86400_000);
      out.push(d.toISOString().slice(0, 10));
    }
    return out;
  })();
  const byDay = fillDays.map((day) => [day, byDayMap[day] || { amount: 0, count: 0, refund: 0 }]);
  const maxDay = Math.max(1, ...byDay.map(([, v]) => Number(v.amount) || 0));
  const peak = byDay.reduce((best, cur) => ((Number(cur[1].amount) || 0) > (Number(best[1].amount) || 0) ? cur : best), ['', { amount: 0, count: 0 }]);
  const trend = byDay.length ? h('div', { class: 'glass logs-dock', style: { flexDirection: 'column', alignItems: 'stretch', gap: '10px' } },
    h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap', alignItems: 'baseline' } },
      h('div', {},
        h('div', { style: { fontSize: '13px', fontWeight: '700' } }, '每日收入柱状图（北京时间）'),
        h('div', { class: 'faint', style: { fontSize: '11.5px', marginTop: '2px' } },
          '每根柱 = 当天「已付款」金额；矮柱≈当天无收入，高柱=当天有付款。鼠标悬停可看明细。'),
      ),
      Number(peak[1].amount) > 0
        ? h('div', { class: 'faint', style: { fontSize: '12px' } },
            `最高日 ${peak[0].slice(5)} · ${payMoney(peak[1].amount)} / ${peak[1].count || 0} 笔`)
        : h('div', { class: 'faint', style: { fontSize: '12px' } }, '所选范围内暂无付款'),
    ),
    h('div', {
      style: {
        display: 'flex', alignItems: 'flex-end', gap: byDay.length > 14 ? '2px' : '6px',
        height: '96px', padding: '0 2px', borderBottom: '1px solid color-mix(in srgb, var(--line) 70%, transparent)',
      },
    },
      ...byDay.map(([day, v]) => {
        const amt = Number(v.amount) || 0;
        const hPx = amt > 0 ? Math.max(8, Math.round((amt / maxDay) * 88)) : 2;
        const md = day.slice(5);
        return h('div', {
          title: `${day}\n收入 ${payMoney(amt)} / ${v.count || 0} 笔${v.refund ? `\n退款 ${payMoney(v.refund)}` : ''}`,
          style: {
            flex: '1', minWidth: '6px', maxWidth: '36px', display: 'flex', flexDirection: 'column',
            alignItems: 'center', justifyContent: 'flex-end', gap: '4px', height: '100%',
          },
        },
          amt > 0 && byDay.length <= 14
            ? h('div', { style: { fontSize: '9px', color: 'var(--accent)', fontWeight: '700', lineHeight: '1' } }, payMoney(amt))
            : null,
          h('div', {
            style: {
              width: '100%', borderRadius: '4px 4px 0 0',
              background: amt > 0 ? 'var(--accent)' : 'color-mix(in srgb, var(--muted) 35%, transparent)',
              opacity: amt > 0 ? '0.88' : '0.45',
              height: hPx + 'px',
            },
          }),
          h('div', {
            class: 'faint',
            style: { fontSize: byDay.length > 14 ? '9px' : '10px', lineHeight: '1', whiteSpace: 'nowrap' },
          }, md));
      })),
  ) : null;

  const rangeSel = h('select', {}, ...PAY_RANGES.map(([v, l]) => h('option', { value: v, selected: p.range === v }, l)));
  rangeSel.addEventListener('change', () => { p.range = rangeSel.value; reloadPay({ resetPage: true }); });
  const statusSel = h('select', {},
    h('option', { value: 'all', selected: p.status === 'all' }, '全部状态'),
    ...Object.entries(PAY_STATUS).map(([v, l]) => h('option', { value: v, selected: p.status === v }, l)));
  statusSel.addEventListener('change', () => { p.status = statusSel.value; reloadPay({ resetPage: true }); });
  const productSel = h('select', {},
    h('option', { value: '', selected: !p.product }, '全部商品'),
    ...Object.entries(PAY_PRODUCTS).map(([v, l]) => h('option', { value: v, selected: p.product === v }, l)));
  productSel.addEventListener('change', () => { p.product = productSel.value; reloadPay({ resetPage: true }); });
  const search = h('input', {
    type: 'search',
    value: p.q,
    placeholder: '订单号 / 手机号 / userID / 设备 ID',
    autocomplete: 'off',
    oninput: (ev) => { p.q = ev.target.value; },
    onkeydown: (ev) => { if (ev.key === 'Enter') reloadPay({ resetPage: true }); },
  });

  const orders = p.orders;
  const stream = orders == null
    ? loading('…')
    : (!orders.length
      ? studioEmpty('fa-receipt', p.err ? '加载失败' : '没有符合条件的订单', p.err || '调整时间范围或筛选条件试试')
      : studioStream(studioGroups(orders, (o) => o.createdAt, 1000), (o) => h('article', {
          class: 'glass logs-card' + (p.selected === o.orderNo ? ' on' : ''),
          onclick: (ev) => {
            if (ev.target && ev.target.closest && ev.target.closest('.logs-chip.copy')) return;
            openPayDetail(o.orderNo);
          },
        },
        h('div', { class: 'logs-card-mark' }, fa(o.productType === '4g_traffic' ? 'fa-sim-card' : (o.productType === 'ai' ? 'fa-wand-magic-sparkles' : 'fa-cloud'))),
        h('div', { class: 'logs-card-body' },
          h('div', { class: 'logs-card-code' }, `${payMoney(o.totalAmount)} · ${o.subject || payProductLabel(o)}`),
          h('div', { class: 'logs-card-meta' },
            payStatusChip(o),
            h('span', { class: 'logs-chip mute' }, fa('fa-mobile-screen'), ' ' + payClientLabel(o)),
            o.userLabel ? h('span', { class: 'logs-chip mute' }, fa('fa-user'), ' ' + o.userLabel) : null,
            o.deviceID ? h('span', { class: 'logs-chip mute copy', title: o.deviceID, onclick: (e) => { e.stopPropagation(); copyText(o.deviceID); } },
              fa('fa-microchip'), h('span', { class: 'clip' }, shortId(o.deviceID))) : null,
            h('span', { class: 'logs-chip mute copy', title: o.orderNo, onclick: (e) => { e.stopPropagation(); copyText(o.orderNo); } },
              fa('fa-hashtag'), h('span', { class: 'clip' }, shortId(o.orderNo))),
            o.productType === '4g_traffic' && o.provisionStatus
              ? h('span', { class: 'logs-chip' + (o.provisionStatus === 'pending' ? '' : ' mute') }, o.provisionStatus === 'pending' ? '流量待到账' : '流量已到账')
              : null,
          ),
        ),
        h('div', { class: 'logs-card-side' }, cardWhen(o.paidAt || o.createdAt)))));

  const pageFrom = p.total ? p.offset + 1 : 0;
  const pageTo = Math.min(p.offset + p.limit, p.total);
  const pager = p.total > p.limit ? h('div', { class: 'glass logs-dock', style: { justifyContent: 'center' } },
    h('button', { class: 'gbtn btn-sm', disabled: p.busy || p.offset === 0, onclick: () => { p.offset = Math.max(0, p.offset - p.limit); reloadPay(); } }, fa('fa-chevron-left'), ' 上一页'),
    h('span', { class: 'faint' }, `${pageFrom}-${pageTo} / ${p.total}`),
    h('button', { class: 'gbtn btn-sm', disabled: p.busy || pageTo >= p.total, onclick: () => { p.offset += p.limit; reloadPay(); } }, '下一页 ', fa('fa-chevron-right')),
  ) : null;

  const rangeLabel = (PAY_RANGES.find(([v]) => v === p.range) || ['', ''])[1];
  const goPaySub = async (sub) => {
    try {
      ensurePayExtras();
      p.sub = sub;
      if (sub === 'trial') p.config = null;
      if (sub === '4g') p.fourG = null;
      if (sub === 'proxy') p.proxy.plans = null;
      render();
      await reloadPay();
    } catch (e) {
      console.error('[pay] goPaySub', sub, e);
      toast('打开失败：' + payErr(e), 'err');
    }
  };
  let subPanel = null;
  try {
    if (p.sub === 'trial') subPanel = viewPayTrial();
    else if (p.sub === '4g') subPanel = viewPay4g();
    else if (p.sub === 'grant') subPanel = viewPayGrant();
    else if (p.sub === 'proxy') subPanel = viewPayProxy();
    else subPanel = trend;
  } catch (e) {
    console.error('[pay] subPanel', p.sub, e);
    subPanel = h('div', { class: 'glass admin-panel' },
      h('div', { class: 'pay-trial-title' }, '页面渲染失败'),
      h('div', { class: 'pay-trial-sub' }, String((e && e.message) || e)),
      h('button', { class: 'gbtn', type: 'button', onclick: () => goPaySub('orders') }, '返回订单'),
    );
  }
  const showOrders = p.sub === 'orders';
  return h('div', { class: 'users-page logs-page' },
    // 操作条置顶：点「手动赠送」后表单紧跟下方，避免误以为无反应
    h('div', { class: 'glass logs-dock' },
      h('button', {
        class: 'gbtn btn-sm' + (p.sub === 'grant' ? ' primary' : ''),
        type: 'button',
        onclick: () => goPaySub('grant'),
      }, fa('fa-gift'), ' 手动赠送'),
      h('button', {
        class: 'gbtn btn-sm' + (p.sub === 'proxy' ? ' primary' : ''),
        type: 'button',
        onclick: () => goPaySub('proxy'),
      }, fa('fa-credit-card'), ' 手动支付'),
      h('button', {
        class: 'gbtn btn-sm' + (showOrders ? ' primary' : ''),
        type: 'button',
        onclick: () => goPaySub('orders'),
      }, fa('fa-receipt'), ' 订单列表'),
      h('button', {
        class: 'gbtn btn-sm' + (p.sub === 'trial' ? ' primary' : ''),
        type: 'button',
        onclick: () => goPaySub('trial'),
      }, fa('fa-gift'), ' 免费试用'),
      h('button', {
        class: 'gbtn btn-sm' + (p.sub === '4g' ? ' primary' : ''),
        type: 'button',
        onclick: () => goPaySub('4g'),
      }, fa('fa-sim-card'), ' 4G 到账'),
    ),
    !showOrders ? subPanel : null,
    showOrders ? h('div', { class: 'glass logs-hero' },
      h('div', {},
        h('div', { class: 'logs-kicker' }, 'PAYMENTS · ' + getRegion().toUpperCase()),
        h('h1', {}, '支付订单'),
        h('div', { class: 'logs-hero-sub', style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
          '订单与收入统计',
          payTip('筛选 / 导出在下方；手动赠送、代下单、试用配置见上方工具栏')),
        h('div', { class: 'logs-hero-meta' },
          chip(rangeLabel),
          ...byProduct.map(([k, v]) => chip(`${PAY_PRODUCTS[k] || k} ${payMoney(v.amount)} / ${v.count} 笔`))),
      ),
      h('div', { class: 'logs-source-grid' },
        statCard('fa-yen-sign', '收入', s ? payMoney(s.paidAmount) : '…', num(s && s.paidCount) + ' 笔', { on: true }),
        statCard('fa-rotate-left', '退款', s ? payMoney(s.refundAmount) : '…', num(s && s.refundCount) + ' 笔'),
        statCard('fa-sack-dollar', '净收入', s ? payMoney(s.netAmount) : '…', '收入 − 退款'),
        statCard('fa-sim-card', '4G 待到账', num(s && s.fourGPending), '待处理笔数', { onclick: () => goPaySub('4g') }),
      ),
    ) : null,
    showOrders ? h('div', { class: 'glass logs-dock' },
      h('div', { class: 'logs-search' }, fa('fa-magnifying-glass'), search),
      rangeSel, statusSel, productSel,
      h('button', { class: 'gbtn btn-sm', disabled: p.busy, onclick: () => reloadPay() }, fa('fa-rotate'), ' ' + t('refresh')),
      h('button', { class: 'gbtn btn-sm', disabled: p.exporting, onclick: () => exportPayCsv() }, fa('fa-file-csv'), p.exporting ? ' 导出中…' : ' 导出 CSV'),
    ) : null,
    p.err && p.err.indexOf('权限') >= 0 ? h('div', { class: 'glass logs-dock' }, fa('fa-lock'), ' ' + p.err) : null,
    showOrders ? subPanel : null,
    showOrders ? viewPayDetail() : null,
    showOrders ? stream : null,
    showOrders ? pager : null,
  );
}

function render() {
  if (!state.session) return;
  let body;
  if (state.tab === 'overview') body = viewOverview();
  else if (state.tab === 'users') body = viewUsers();
  else if (state.tab === 'devices') body = viewDevices();
  else if (state.tab === 'remote') body = viewRemote();
  else if (state.tab === 'license') body = viewLicense();
  else if (state.tab === 'pay') body = viewPay();
  else if (state.tab === 'records') body = viewRecords();
  else if (state.tab === 'logs') body = viewLogs();
  else if (state.tab === 'fleet') body = viewFleet(state, { toast, render, reload: () => loadTab('fleet') });
  else if (state.tab === 'cloudsub' || state.tab === 'agora' || state.tab === 'aws') body = viewCloudSub();
  else body = viewOta();
  shell(body);
  restoreSearchFocus();
}

function mapAuthError(e) {
  const m = (e && e.message) || '';
  if (/UserNotFound|does not exist|Incorrect username or password|NotAuthorized/i.test(m)) return t('authBad');
  if (/UserNotConfirmed/i.test(m)) return t('authUnconfirmed');
  if (/Network|Failed to fetch/i.test(m)) return t('authNet');
  return m || t('authFail');
}

async function enterAdmin(session, fresh) {
  if (!session || !session.userRow) {
    viewLogin();
    return;
  }
  if (!isAdminAccount(session)) {
    viewDenied(session);
    return;
  }
  state.session = session;
  state.tab = 'overview';
  persistAdminSession(session);
  if (fresh) clearAdminDataCache();
  else hydrateAdminSnap();
  state.dataRegion = getRegion();
  render();
  await loadTab('overview');
}

function viewDenied(session) {
  dismissAdminBoot();
  const account = (session && (session.account || (session.userRow && session.userRow.awsUserName) || session.email)) || '';
  mount(app, h('div', { class: 'center', style: { padding: '80px', textAlign: 'center' } },
    h('div', { class: 'glass', style: { padding: '28px 32px', maxWidth: '440px', margin: '0 auto' } },
      h('div', { style: { fontWeight: 800, fontSize: '18px', marginBottom: '8px' } }, t('noPermTitle')),
      h('div', { class: 'faint', style: { fontSize: '13px', lineHeight: '1.6', marginBottom: '16px' } },
        '当前账号 ', h('strong', {}, account || '—'),
        ' 不是运维白名单。管理后台须用独立运维账号登录,与 App 个人账号无关。入口：',
        h('code', {}, ADMIN_PUBLIC_URL || location.href),
      ),
      h('div', { style: { display: 'flex', gap: '10px', justifyContent: 'center', flexWrap: 'wrap' } },
        h('button', { class: 'gbtn primary', onclick: async () => { iotDisconnect(); await signOut(); clearAdminPersist(); state.session = null; viewLogin(); } },
          t('reLogin')),
        h('a', { class: 'gbtn btn-sm', href: (CONSOLE_PUBLIC_URL || '../') + '#/devices', style: { textDecoration: 'none', opacity: '0.75' } },
          t('backConsole')),
      ),
    )));
}

function viewLogin(preErr) {
  dismissAdminBoot();
  const username = h('input', {
    class: 'form-input', type: 'text', id: 'admin-username', placeholder: t('phUser'),
    autocomplete: 'username', autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false', required: true,
  });
  const pass = h('input', {
    class: 'form-input', type: 'password', id: 'admin-password', placeholder: t('phPass'),
    autocomplete: 'current-password', required: true,
  });
  const pwIcon = fa('fa-eye');
  const togglePw = h('button', {
    type: 'button', class: 'toggle-pw', title: '显示/隐藏密码',
    onclick: () => {
      const show = pass.type === 'password';
      pass.type = show ? 'text' : 'password';
      pwIcon.className = show ? 'fa-solid fa-eye-slash' : 'fa-solid fa-eye';
    },
  }, pwIcon);
  const errMsg = h('span', {}, preErr || '');
  const err = h('div', { class: 'login-error' + (preErr ? ' show' : '') }, fa('fa-circle-exclamation'), errMsg);
  const btn = h('button', { type: 'submit', class: 'btn-login' }, t('loginBtn'));
  async function submit(ev) {
    ev && ev.preventDefault();
    err.classList.remove('show');
    if (!username.value || !pass.value) {
      errMsg.textContent = t('errEmpty');
      err.classList.add('show');
      return;
    }
    btn.disabled = true;
    btn.textContent = t('loginLoading');
    try {
      const session = await signIn(username.value.trim(), pass.value);
      await enterAdmin(session, true);
    } catch (e) {
      errMsg.textContent = mapAuthError(e);
      err.classList.add('show');
      btn.disabled = false;
      btn.textContent = t('loginBtn');
    }
  }
  const badge = () => h('div', { class: 'brand-badge' }, fa('fa-shield-alt'));
  const feat = (ic, tx) => h('div', { class: 'feature-item' },
    h('div', { class: 'feature-ic' }, fa(ic)),
    h('div', { class: 'feature-tx' }, tx),
  );
  const field = (labelText, forId, iconCls, input, extra) => h('div', { class: 'form-group' },
    h('label', { class: 'form-label', for: forId }, labelText),
    h('div', { class: 'input-wrap' }, fa(iconCls + ' input-icon'), input, extra || null),
  );
  const brandBlock = (small) => h('div', {},
    h('div', { class: 'brand-name', style: small ? { fontSize: '17px' } : {} }, t('brand')),
    h('div', { class: 'brand-sub' }, t('brandSub')),
  );
  const shellEl = h('div', { class: 'login-shell' },
    h('aside', { class: 'login-hero' },
      h('div', { class: 'hero-top brand-row' }, badge(), brandBlock(false)),
      h('div', { class: 'hero-mid' },
        h('h1', { class: 'hero-title' }, t('heroTitle')),
        h('p', { class: 'hero-tagline' }, t('heroTagline')),
        h('div', { class: 'feature-list' },
          feat('fa-users', t('featUsers')),
          feat('fa-cloud-arrow-up', t('featOta')),
          feat('fa-film', t('featRecords')),
          feat('fa-file-lines', t('featLogs')),
        ),
      ),
      h('div', { class: 'hero-bottom' }, t('heroFoot')),
    ),
    h('main', { class: 'login-main' },
      h('form', { class: 'login-card', onsubmit: submit },
        h('div', { class: 'card-brand' }, badge(), brandBlock(true)),
        h('div', { class: 'login-title' }, t('welcomeBack')),
        h('div', { class: 'login-subtitle' }, t('loginSub')),
        err,
        h('div', { class: 'form-group' },
          h('label', { class: 'form-label' }, t('labelRegion')),
          h('div', { class: 'region-tabs' }, ...REGION_ORDER.map((rc) => h('button', {
            type: 'button',
            class: 'region-tab' + (getRegion() === rc ? ' active' : ''),
            onclick: () => { changeRegion(rc); },
          }, regionLabel(rc)))),
        ),
        field(t('labelUser'), 'admin-username', 'fa-user', username),
        field(t('labelPass'), 'admin-password', 'fa-lock', pass, togglePw),
        btn,
        h('a', {
          class: 'admin-entry',
          href: '../index.html#/devices',
          title: t('goConsole'),
        },
          fa('fa-display'),
          h('span', { class: 'admin-entry-txt' },
            h('strong', {}, t('goConsole')),
            h('em', {}, t('consoleLink')),
          ),
          fa('fa-chevron-right'),
        ),
      ),
    ),
  );
  mount(app, ...switcherBar(false), shellEl);
  username.focus();
}


(async function boot() {
  applyTheme(getTheme());
  setLangChangeHandler(() => {
    if (!state.session) viewLogin();
    else render();
  });
  warmupAuth();
  const cached = peekAdminSession();
  const lastUser = peekCognitoLastUser();
  // 必须有当前 UserPoolClient 的 Cognito LastAuthUser，才允许用 admin_session 先 paint。
  // Gen1→Gen2 切 client 后旧 admin_session 仍在、但无 idToken → OTA/S3 会报「未登录」。
  const stub = lastUser ? { account: lastUser, userRow: { awsUserName: lastUser } } : null;
  const paint = lastUser
    ? ((cached && isAdminAccount(cached)) ? cached : ((stub && isAdminAccount(stub)) ? stub : null))
    : null;
  if (!lastUser && cached) {
    try { localStorage.removeItem(adminPersistKey('session')); } catch (_) {}
  }
  if (paint) {
    state.session = paint;
    hydrateAdminSnap();
    state.dataRegion = getRegion();
    render();
    if (state.users || state.devices || state.packages) dismissAdminBoot();
    loadTab('overview');
  } else {
    dismissAdminBoot();
    viewLogin();
  }
  // 兜底：登录页或异常时不无限遮罩
  setTimeout(() => dismissAdminBoot(), 12000);
  restoringSession = restoreSession().catch(() => null);
  const session = await restoringSession;
  restoringSession = null;
  if (paint && state.session !== paint) return;
  if (!session || !session.userRow) {
    if (state.session) {
      state.session = null;
      clearAdminDataCache();
      clearAdminPersist();
      viewLogin();
    }
    return;
  }
  if (!isAdminAccount(session)) {
    state.session = null;
    viewDenied(session);
    return;
  }
  persistAdminSession(session);
  const already = state.tab === 'overview' && (state.users || state.devices || state.packages || state.loadingTab);
  state.session = session;
  if (!already && !paint) {
    hydrateAdminSnap();
    state.dataRegion = getRegion();
    render();
    await loadTab('overview');
  } else {
    render();
  }
})();


window.addEventListener('pageshow', (ev) => {
  if (!state.enteringDevice && !ev.persisted) return;
  state.enteringDevice = null;
  if (ev.persisted) render();
});
