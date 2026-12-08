// 支付管理接口（alipayPay Function URL /admin）。
// 鉴权在服务端：校验本区用户池 idToken 签名，且账号须在 Cognito admin 组；前端白名单只决定是否显示入口。
import { payAdminUrl } from '../config.js';
import { currentIdToken, refreshIdToken } from './auth.js';

const LOG = (...a) => console.log('[ahs-pay][pay-admin]', ...a);
const WARN = (...a) => console.warn('[ahs-pay][pay-admin]', ...a);

export class PayAdminError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

async function post(token, body) {
  const url = payAdminUrl();
  LOG('POST', url, { action: body.action, keys: Object.keys(body) });
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify(body),
  });
  let j = {};
  try { j = await r.json(); } catch (e) {
    WARN('response JSON parse failed', e);
  }
  LOG('POST response', {
    status: r.status,
    ok: j && j.ok,
    code: j && j.code,
    message: j && j.message,
    orderNo: j && j.orderNo,
    hasPayParams: !!(j && j.payParams),
    payParamKeys: j && j.payParams ? Object.keys(j.payParams) : [],
    gateway: j && j.gateway,
    channel: j && j.channel,
    planCount: j && j.plans ? j.plans.length : undefined,
  });
  return { status: r.status, body: j };
}

/** action: listOrders | stats | orderDetail | refund | 4gPending | 4gDone | getConfig | setTrialDays | grant | createOrder | listPlans | listEntitlements */
export async function payAdmin(action, params = {}) {
  if (!payAdminUrl()) throw new PayAdminError('NO_ENDPOINT', '当前区域未配置支付管理接口');
  const body = Object.assign({ action }, params);
  LOG('payAdmin call', action, params);
  let token = currentIdToken() || await refreshIdToken();
  if (!token) throw new PayAdminError('NO_TOKEN', '登录已失效，请重新登录');
  LOG('token present', !!token, 'len', token ? token.length : 0);
  let res = await post(token, body);
  if (res.status === 403) {
    WARN('403, refresh token and retry');
    token = await refreshIdToken();
    if (token) res = await post(token, body);
  }
  if (res.status === 403) {
    throw new PayAdminError('FORBIDDEN', '无支付管理权限：账号需加入本区 Cognito admin 组（scripts/pay_admin.sh admins add）');
  }
  const b = res.body || {};
  if (res.status >= 400 || b.ok === false) {
    WARN('payAdmin business/http error', res.status, b);
    throw new PayAdminError(b.code || 'HTTP_' + res.status, b.message || b.code || 'HTTP ' + res.status);
  }
  return b;
}
