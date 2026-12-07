// 设备管理控制台 — 非敏感配置(这些 ID 在 Flutter App 内已公开,可提交)
// 多区域:东南亚(ap/tokyomig Gen2)/ 美洲(us/ohiomig Gen2)/ 欧洲(eu/parismig Gen2)。
// 三区均 Gen2 主环境（对齐 App）。
// 登录页选区域 → 用对应区域的 Cognito/AppSync/S3/IoT/KVS 配置。凭证/KVS/IoT 全走裸 fetch + CryptoJS SigV4。

export const REGIONS = {
  ap: {
    code: 'ap', label: '东南亚', region: 'ap-northeast-1',
    userPoolId: 'ap-northeast-1_Jgtqw8WRV', userPoolClientId: '1mjq3hq63uhivai885opbdjmi',
    identityPoolId: 'ap-northeast-1:8f8061c1-f405-456c-aa81-853e5fbaec14',
    appsync: 'https://qbtq7qvhtbg2viv36ksueqdw24.appsync-api.ap-northeast-1.amazonaws.com/graphql',
    apiKey: 'da2-acz2gm2ngjbzbm7cp6zhuolzmy',
    s3Bucket: 'anhaivisionwebsite-storage-77a56c21009c2-tokyomig',
    iotEndpoint: 'atwwuuu2m6zxs-ats.iot.ap-northeast-1.amazonaws.com',
    kvsRegion: 'ap-northeast-1',
    // 支付管理：alipayPay Function URL /admin（Bearer idToken + Cognito admin 组，服务端校验）
    payAdmin: 'https://umi3ambl5rwcfgagwmaut6kaju0tbxkz.lambda-url.ap-northeast-1.on.aws/admin',
  },
  us: {
    code: 'us', label: '美洲', region: 'us-east-2',
    // Gen2 ohiomig（与 App amplify_outputs_ohiomig 对齐）；web client 供浏览器 SRP
    userPoolId: 'us-east-2_xFUKDgngX', userPoolClientId: '3p6rpi0orauke1dt2rq458d5f3',
    identityPoolId: 'us-east-2:7f012167-af4d-4672-8e1b-6a2ae1f721fd',
    appsync: 'https://5vbvp4pgjfganmmannlcjhvalu.appsync-api.us-east-2.amazonaws.com/graphql',
    apiKey: 'da2-zvhe6bl65zg5petpledavay6xe',
    s3Bucket: 'anhaivisionwebsite-storage-77a56c217de89-ohiomig',
    // 默认媒体桶=ohiomig；历史 Gen1 ohio URL 靠 Cognito OhiomigReadDeviceUploadBuckets 跨桶预签名
    iotEndpoint: 'atwwuuu2m6zxs-ats.iot.us-east-2.amazonaws.com',
    kvsRegion: 'us-east-2',
    payAdmin: 'https://go5bj5ikerqv7nqteleuxaaycq0igotu.lambda-url.us-east-2.on.aws/admin',
  },
  eu: {
    code: 'eu', label: '欧洲', region: 'eu-west-3',
    // Gen2 parismig（与 App amplify_outputs_parismig 对齐）；web client 供浏览器 SRP
    userPoolId: 'eu-west-3_Ulc0g38S1', userPoolClientId: '3jl9thaula30450urqcnovf6op',
    identityPoolId: 'eu-west-3:1be777f9-e593-4390-8df7-73d047b96f4c',
    appsync: 'https://yjtnmf5kf5dxrkzcfyykcpdcuu.appsync-api.eu-west-3.amazonaws.com/graphql',
    apiKey: 'da2-k6qhtwrjcnhybm5vup4uiah5lm',
    s3Bucket: 'anhaivisionwebsite-storage-77a56c21fa934-parismig',
    iotEndpoint: 'atwwuuu2m6zxs-ats.iot.eu-west-3.amazonaws.com',
    kvsRegion: 'eu-west-3',
    payAdmin: 'https://ddrmw5sxxbdzmsllkfbytlv25e0snffo.lambda-url.eu-west-3.on.aws/admin',
  },
};
// 登录页区域顺序；旧 localStorage ap-mig → 映射为 ap（见下方 _region 初始化）
export const REGION_ORDER = ['us', 'ap', 'eu'];


let _region = 'ap';
try {
  let r = localStorage.getItem('dv_region');
  if (r === 'ap-mig') r = 'ap'; // 旧 Gen2 演练区码并入 ap
  if (r && REGIONS[r]) _region = r;
  if (localStorage.getItem('dv_region') === 'ap-mig') localStorage.setItem('dv_region', 'ap');
} catch (e) {}
export function getRegion() { return _region; }
export function activeRegion() { return REGIONS[_region]; }
const _regionChangeHandlers = [];
/** 注册切区域回调(清缓存/登出)。fn(newRegionCode) */
export function onRegionChange(fn) {
  if (typeof fn === 'function') _regionChangeHandlers.push(fn);
}
/** @returns {boolean} 是否真的切换了区域 */
export function setRegion(r) {
  if (r === 'ap-mig') r = 'ap';
  if (!REGIONS[r] || r === _region) return false;
  _region = r;
  try { localStorage.setItem('dv_region', r); } catch (e) {}
  _refresh();
  _regionChangeHandlers.forEach((fn) => { try { fn(r); } catch (e) { console.warn('[region]', e); } });
  return true;
}

// live binding:切区域后 setRegion→_refresh 更新这些导出,import 方(每次读 .xxx)自动拿到新区域配置
export let REGION = REGIONS[_region].region;
export let COGNITO = _mkCognito(_region);
export let APPSYNC = _mkAppsync(_region);
export let S3_BUCKET = REGIONS[_region].s3Bucket;
/** 媒体/缩略图桶；缺省与 S3_BUCKET 相同（ap 已统一 tokyomig）。 */
export let S3_MEDIA_BUCKET = REGIONS[_region].s3MediaBucket || REGIONS[_region].s3Bucket;
export let IOT_ENDPOINT = REGIONS[_region].iotEndpoint;
export function payAdminUrl() { return REGIONS[_region].payAdmin || ''; }
function _mkCognito(r) { const c = REGIONS[r]; return { region: c.region, userPoolId: c.userPoolId, userPoolClientId: c.userPoolClientId, identityPoolId: c.identityPoolId }; }
function _mkAppsync(r) { const c = REGIONS[r]; return { endpoint: c.appsync, region: c.region, apiKey: c.apiKey }; }
function _refresh() {
  const c = REGIONS[_region];
  REGION = c.region;
  COGNITO = _mkCognito(_region);
  APPSYNC = _mkAppsync(_region);
  S3_BUCKET = c.s3Bucket;
  S3_MEDIA_BUCKET = c.s3MediaBucket || c.s3Bucket;
  IOT_ENDPOINT = c.iotEndpoint;
}

// KVS 区域解析(移植 kvsApi.dart:cn→cn-north-1, us→us-east-2, eu→eu-west-3, 默认→ap-northeast-1)
export function resolveKvsRegion(regionCode) {
  switch (regionCode) {
    case 'cn': return 'cn-north-1';
    case 'us': return 'us-east-2';
    case 'eu': return 'eu-west-3';
    default: return 'ap-northeast-1';
  }
}

// 登录用本地自托管 amazon-cognito-identity-js（vendor/，同源加载）。
// 用 import.meta.url 解析：auth.js 里 dynamic import(DEPS.x) 必须是绝对 URL，
// 相对 './vendor/…' 会错误地相对 lib/auth.js 解析。
// 不用 @aws-sdk（其 esm 版会拉 node fs 在浏览器崩）。
export const DEPS = {
  cognitoIdentityJs: new URL('./vendor/amazon-cognito-identity-js.esm.js', import.meta.url).href,
};

// 运维/管理入口：跟随当前站点源（anhaishi.cn 或 Pages 备份），禁止写死跨域跳转
export const CONSOLE_PUBLIC_URL = new URL('./', import.meta.url).href;
export const ADMIN_PUBLIC_URL = new URL('../admin/', import.meta.url).href;

// 云端管理后台白名单（匹配 Cognito 用户名 / awsUserName / email / 手机号，大小写不敏感）
// 铁律:admin 与终端用户账号解耦——运维白名单 ≠ App「我的设备」账号体系；可同一人两用但须显式列入。
// 入口 /admin/（壳页加载 console/admin 逻辑，自带登录）；/console/admin/ 为本机同页。
// Gen2 Pool 当前运维 Cognito 用户名是手机号 13826173658（User.awsUserName 档案为 lvjinhui）。
// 不需要绑定 DeviceUser(管理后台走 listAll* 全库,与「我的设备」无关)。
// 非名单账号直链 admin/ 也会被拦(本页提示无权限)。
// ap：白名单账号必须在 Gen2 Pool ap-northeast-1_Jgtqw8WRV 中存在，否则登不上。
export const ADMIN_ALLOWLIST = [
  'lvjinhui',
  '13826173658',
];
function _adminNorm(s) {
  let x = String(s || '').trim().toLowerCase();
  if (!x) return [];
  const out = [x];
  if (x.indexOf('@') >= 0) out.push(x.split('@')[0]);
  // +8613826173658 / 8613826173658 → 13826173658
  const digits = x.replace(/\D+/g, '');
  if (digits) {
    out.push(digits);
    if (digits.length === 13 && digits.indexOf('86') === 0) out.push(digits.slice(2));
    if (digits.length === 11) out.push(digits);
  }
  return out;
}
export function isAdminAccount(session) {
  if (!session) return false;
  const raw = [
    session.account,
    session.email,
    session.userRow && session.userRow.awsUserName,
    session.userRow && session.userRow.email,
    session.userRow && session.userRow.phoneNumber,
  ].filter(Boolean);
  const cands = [];
  raw.forEach((v) => { _adminNorm(v).forEach((x) => { if (cands.indexOf(x) < 0) cands.push(x); }); });
  const allow = [];
  ADMIN_ALLOWLIST.forEach((v) => { _adminNorm(v).forEach((x) => { if (allow.indexOf(x) < 0) allow.push(x); }); });
  if (!allow.length) return false;
  return cands.some((c) => allow.indexOf(c) >= 0);
}
