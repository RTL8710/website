// 登录 & 凭证 —— 移植 login_controller.dart 的 SRP 流程。
// SRP 用 amazon-cognito-identity-js;临时 AWS 凭证(给 KVS 用)用 Cognito Identity Pool。
import { COGNITO, DEPS } from '../config.js';
import { resolveUserRow } from './graphql.js?v=20261202a';

let _cognito = null;   // amazon-cognito-identity-js 模块
let _pool = null;
let _poolKey = null;   // 当前 _pool 对应的 userPoolId(切区域时 COGNITO 变 → 重建 pool)
let _idToken = null;   // 当前会话 idToken
let _identityId = null;
let _creds = null;     // { accessKeyId, secretAccessKey, sessionToken, expiration(ms) }

async function cognito() {
  if (!_cognito) _cognito = await import(DEPS.cognitoIdentityJs);
  return _cognito;
}
async function pool() {
  const C = await cognito();
  if (!_pool || _poolKey !== COGNITO.userPoolId) {
    _pool = new C.CognitoUserPool({ UserPoolId: COGNITO.userPoolId, ClientId: COGNITO.userPoolClientId });
    _poolKey = COGNITO.userPoolId;
  }
  return _pool;
}

// 预热:启动时后台提前 import 本地 cognito-identity-js + 建 pool，填账号时模块已就绪。
export function warmupAuth() { pool().catch(() => {}); }

// 登录(USER_SRP_AUTH,账号为用户名)。成功后解析出 User 行(含 User.id)。
export async function signIn(username, password) {
  const C = await cognito();
  const p = await pool();
  const user = new C.CognitoUser({ Username: username, Pool: p });
  const details = new C.AuthenticationDetails({ Username: username, Password: password });
  const session = await new Promise((resolve, reject) => {
    user.authenticateUser(details, {
      onSuccess: resolve,
      onFailure: reject,
      newPasswordRequired: () => reject(new Error('需要设置新密码,请在 App 内先完成。')),
    });
  });
  _idToken = session.getIdToken().getJwtToken();
  _creds = null; _identityId = null;
  const sub = session.getIdToken().payload.sub;
  const userRow = await resolveUserRow(sub);
  if (!userRow) throw new Error('登录成功,但未找到该账号的用户档案(User 表无记录)。');
  try { localStorage.setItem('dv_userrow_' + sub, JSON.stringify(userRow)); } catch (e) {}   // 缓存供 restoreSession 秒回
  return { sub, email: userRow.email || username, account: username, idToken: _idToken, userRow };
}

// 恢复已有会话(刷新页面 / 免重复登录)
export async function restoreSession() {
  const C = await cognito();
  const p = await pool();
  const user = p.getCurrentUser();
  if (!user) return null;
  const session = await new Promise((resolve) => {
    user.getSession((err, s) => resolve(err || !s || !s.isValid() ? null : s));
  });
  if (!session) return null;
  _idToken = session.getIdToken().getJwtToken();
  _creds = null; _identityId = null;
  const sub = session.getIdToken().payload.sub;
  // 有缓存立刻返回，后台再刷 User 行，避免刷新卡在 listUsers ~1.5s。
  let userRow = null;
  try { userRow = JSON.parse(localStorage.getItem('dv_userrow_' + sub) || 'null'); } catch (e) {}
  if (userRow && userRow.id) {
    resolveUserRow(sub).then((fresh) => {
      if (!fresh) return;
      if (userRow.id && fresh.id && userRow.id !== fresh.id) {
        try { localStorage.removeItem('dv_devices_' + userRow.id); } catch (e) {}
      }
      try { localStorage.setItem('dv_userrow_' + sub, JSON.stringify(fresh)); } catch (e) {}
    }).catch(() => {});
  } else {
    userRow = await resolveUserRow(sub).catch(() => null);
    if (userRow) {
      try { localStorage.setItem('dv_userrow_' + sub, JSON.stringify(userRow)); } catch (e) {}
    }
  }
  const account = session.getIdToken().payload['cognito:username'] || (userRow && userRow.awsUserName) || '';
  return { sub, account, email: session.getIdToken().payload.email || '', idToken: _idToken, userRow };
}

export function invalidateSessionMemory() {
  _idToken = null; _creds = null; _identityId = null;
  _pool = null; _poolKey = null;
}

export async function signOut() {
  try {
    const p = await pool();
    const user = p.getCurrentUser();
    if (user) user.signOut();
  } catch (_) {}
  invalidateSessionMemory();
  // 清缓存(换账号/换区域防错乱):identityId(各区域)+ 所有 userRow + 设备列表缓存
  try {
    Object.keys(localStorage).forEach((k) => { if (k.indexOf('dv_identityid') === 0 || k.indexOf('dv_userrow_') === 0 || k.indexOf('dv_devices_') === 0) localStorage.removeItem(k); });
  } catch (e) {}
}

export function currentIdToken() { return _idToken; }
/** idToken 过期 / 刚加入 Cognito 组后，用 refresh token 换新 idToken；成功返回新 token。 */
export async function refreshIdToken() {
  try {
    const p = await pool();
    const user = p.getCurrentUser();
    if (!user) return null;
    const session = await new Promise((resolve) => user.getSession((err, s) => resolve(err ? null : s)));
    if (!session) return null;
    const fresh = await new Promise((resolve) => {
      user.refreshSession(session.getRefreshToken(), (err, s) => resolve(err ? null : s));
    });
    if (!fresh) return null;
    _idToken = fresh.getIdToken().getJwtToken();
    return _idToken;
  } catch (_) {
    return null;
  }
}
export function currentIdentityId() { return _identityId; }

// Cognito Identity 服务裸调用(AWS JSON 1.1,登录 token 授权,无需签名)
async function cognitoIdentityCall(target, body) {
  const r = await fetch(`https://cognito-identity.${COGNITO.region}.amazonaws.com/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-amz-json-1.1', 'X-Amz-Target': `AWSCognitoIdentityService.${target}` },
    body: JSON.stringify(body),
  });
  let j = {};
  try { j = await r.json(); } catch (_) {}
  if (!r.ok || j.__type || j.message) {
    const msg = j.message || j.__type || ('Cognito Identity HTTP ' + r.status);
    const err = new Error(msg);
    err.status = r.status;
    err.type = j.__type || '';
    throw err;
  }
  return j;
}

let _credsInflight = null;

function clearIdentityCache() {
  _identityId = null;
  try {
    const idKey = 'dv_identityid_' + COGNITO.userPoolId;
    localStorage.removeItem(idKey);
  } catch (e) {}
}

async function refreshIdTokenIfPossible() {
  try {
    const p = await pool();
    const user = p.getCurrentUser();
    if (!user) return false;
    const session = await new Promise((resolve) => {
      user.getSession((err, s) => resolve(err || !s || !s.isValid() ? null : s));
    });
    if (!session) return false;
    _idToken = session.getIdToken().getJwtToken();
    return true;
  } catch (_) { return false; }
}

async function fetchAwsCreds(forceNewIdentity) {
  if (!_idToken) throw new Error('未登录,无法获取 AWS 凭证。');
  const logins = { [`cognito-idp.${COGNITO.region}.amazonaws.com/${COGNITO.userPoolId}`]: _idToken };
  const idKey = 'dv_identityid_' + COGNITO.userPoolId;
  if (forceNewIdentity) clearIdentityCache();
  if (!_identityId) {
    try { _identityId = localStorage.getItem(idKey) || null; } catch (e) {}
  }
  if (!_identityId) {
    const id = await cognitoIdentityCall('GetId', { IdentityPoolId: COGNITO.identityPoolId, Logins: logins });
    _identityId = id.IdentityId;
    try { localStorage.setItem(idKey, _identityId); } catch (e) {}
  }
  const cr = await cognitoIdentityCall('GetCredentialsForIdentity', { IdentityId: _identityId, Logins: logins });
  const c = cr.Credentials;
  if (!c || !c.AccessKeyId) throw new Error('Cognito Identity 未返回凭证');
  _creds = {
    accessKeyId: c.AccessKeyId,
    secretAccessKey: c.SecretKey,
    sessionToken: c.SessionToken || '',
    expiration: c.Expiration ? c.Expiration * 1000 : (Date.now() + 3000000),
    identityId: _identityId,
    region: COGNITO.region,
  };
  // Cognito Identity 连 IoT MQTT 必须挂 IoT Policy（仅 IAM 不够）。幂等 attach，失败不挡登录。
  try { await ensureWebConsoleIotPolicy(_creds, _identityId); } catch (e) {
    console.warn('[auth] attach webConsoleIot failed:', e && e.message ? e.message : e);
  }
  return _creds;
}

// 把 webConsoleIot 挂到当前 Cognito Identity（Gen2 新 identity 否则 IoT WSS 超时）
async function ensureWebConsoleIotPolicy(creds, identityId) {
  if (!identityId || !creds || !creds.accessKeyId) return;
  const region = COGNITO.region || 'ap-northeast-1';
  const flag = 'dv_iot_policy_' + identityId;
  try { if (sessionStorage.getItem(flag) === '1') return; } catch (_) {}
  const account = '196773672762';
  const target = account + ':' + identityId;
  const host = 'iot.' + region + '.amazonaws.com';
  await sigv4IotAttachPolicy(creds, { host, region, policyName: 'webConsoleIot', target });
  try { sessionStorage.setItem(flag, '1'); } catch (_) {}
}

async function sigv4IotAttachPolicy(creds, { host, region, policyName, target }) {
  const CJ = window.CryptoJS;
  if (!CJ) throw new Error('CryptoJS missing for IoT AttachPolicy');
  const hmac = (key, data) => CJ.HmacSHA256(data, key);
  const sha = (d) => CJ.SHA256(d).toString(CJ.enc.Hex);
  const amz = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = amz.slice(0, 8);
  const service = 'iot';
  const scope = `${date}/${region}/${service}/aws4_request`;
  const path = '/target-policies/' + encodeURIComponent(policyName);
  const payload = JSON.stringify({ target });
  const headers = { 'content-type': 'application/json', host, 'x-amz-date': amz };
  if (creds.sessionToken) headers['x-amz-security-token'] = creds.sessionToken;
  const signed = Object.keys(headers).sort();
  const signedHeaders = signed.join(';');
  const canonHeaders = signed.map((k) => k + ':' + headers[k] + '\n').join('');
  const canon = `PUT\n${path}\n\n${canonHeaders}\n${signedHeaders}\n${sha(payload)}`;
  const sts = `AWS4-HMAC-SHA256\n${amz}\n${scope}\n${sha(canon)}`;
  const kSigning = hmac(hmac(hmac(hmac('AWS4' + creds.secretAccessKey, date), region), service), 'aws4_request');
  const sig = hmac(kSigning, sts).toString(CJ.enc.Hex);
  const authHdr = `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${sig}`;
  const h = { 'Content-Type': 'application/json', 'X-Amz-Date': amz, Authorization: authHdr };
  if (creds.sessionToken) h['X-Amz-Security-Token'] = creds.sessionToken;
  const r = await fetch('https://' + host + path, { method: 'PUT', headers: h, body: payload });
  if (r.status === 204 || r.ok) return;
  const text = await r.text().catch(() => '');
  if (r.status === 409 || /ResourceAlreadyExists|already/i.test(text)) return;
  throw new Error('AttachPolicy HTTP ' + r.status + ': ' + text.slice(0, 180));
}

// 临时 AWS 凭证 { accessKeyId, secretAccessKey, sessionToken }(供 IoT/KVS SigV4)。
// 裸 GetId + GetCredentialsForIdentity —— 不用 @aws-sdk(其 esm.sh 版会拉 node fs 在浏览器崩)。
// 缓存到过期前；并发合并为单次请求；僵死 identityId / 过期 token 自动清缓存重试。
export async function resolvedCreds() {
  // 切池 / 首屏 paint 后 _idToken 可能尚未落入内存：先从 Cognito 会话补一次
  if (!_idToken) {
    const ok = await refreshIdTokenIfPossible();
    if (!ok) throw new Error('未登录,无法获取 AWS 凭证。请重新登录后再试。');
  }
  if (_creds && _creds.expiration && Date.now() < _creds.expiration - 60000) return _creds;
  if (_credsInflight) return _credsInflight;
  _credsInflight = (async () => {
    try {
      try {
        return await fetchAwsCreds(false);
      } catch (e1) {
        // 常见: localStorage 里 identityId 与当前登录账号不匹配 → 400；清掉重 GetId
        _creds = null;
        try {
          return await fetchAwsCreds(true);
        } catch (e2) {
          // idToken 过期 → 刷新 Cognito 会话后再试一次
          const refreshed = await refreshIdTokenIfPossible();
          if (!refreshed) throw e2;
          _creds = null;
          return await fetchAwsCreds(true);
        }
      }
    } finally {
      _credsInflight = null;
    }
  })();
  return _credsInflight;
}
