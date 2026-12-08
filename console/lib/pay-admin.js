// 支付管理接口（alipayPay Function URL /admin）。
// 鉴权在服务端：校验本区用户池 idToken 签名，且账号须在 Cognito admin 组；前端白名单只决定是否显示入口。
import { payAdminUrl } from '../config.js';
import { currentIdToken, refreshIdToken } from './auth.js';

export class PayAdminError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

async function post(token, body) {
  const r = await fetch(payAdminUrl(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify(body),
  });
  let j = {};
  try { j = await r.json(); } catch (_) {}
  return { status: r.status, body: j };
}

/** action: listOrders | stats | orderDetail | refund | 4gPending | 4gDone | getConfig | setTrialDays；业务失败（ok:false）抛 PayAdminError。 */
export async function payAdmin(action, params = {}) {
  if (!payAdminUrl()) throw new PayAdminError('NO_ENDPOINT', '当前区域未配置支付管理接口');
  const body = Object.assign({ action }, params);
  let token = currentIdToken() || await refreshIdToken();
  if (!token) throw new PayAdminError('NO_TOKEN', '登录已失效，请重新登录');
  let res = await post(token, body);
  // idToken 过期，或刚被加入 admin 组（旧 token 不含组声明）→ 换新 token 重试一次
  if (res.status === 403) {
    token = await refreshIdToken();
    if (token) res = await post(token, body);
  }
  if (res.status === 403) {
    throw new PayAdminError('FORBIDDEN', '无支付管理权限：账号需加入本区 Cognito admin 组（scripts/pay_admin.sh admins add）');
  }
  const b = res.body || {};
  if (res.status >= 400 || b.ok === false) {
    throw new PayAdminError(b.code || 'HTTP_' + res.status, b.message || b.code || 'HTTP ' + res.status);
  }
  return b;
}
