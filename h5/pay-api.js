// H5 支付 API：Bearer Cognito idToken → Lambda Function URL /h5
import { activeRegion, payAdminUrl } from '../console/config.js';
import { currentIdToken, refreshIdToken } from '../console/lib/auth.js';

export function payH5Url() {
  const admin = payAdminUrl() || '';
  return admin.replace(/\/admin\/?$/, '/h5');
}

async function call(action, body = {}) {
  let token = currentIdToken();
  if (!token) token = await refreshIdToken();
  if (!token) throw new Error('请先登录');
  const url = payH5Url();
  if (!url) throw new Error('未配置支付服务');
  const post = async (t) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${t}`,
      },
      body: JSON.stringify({ action, ...body }),
    });
    const data = await res.json().catch(() => ({}));
    return { res, data };
  };
  let { res, data } = await post(token);
  if (res.status === 403) {
    const fresh = await refreshIdToken();
    if (fresh && fresh !== token) ({ res, data } = await post(fresh));
  }
  if (!res.ok || data.ok === false) {
    const msg = data.message || data.code || `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data;
}

export function listPlans(productType) {
  return call('listPlans', { productType });
}

export function createWapOrder({ productType, planId, deviceID, returnUrl, quitUrl }) {
  return call('create', { productType, planId, deviceID, returnUrl, quitUrl });
}

export function queryOrder(orderNo) {
  return call('query', { orderNo });
}

export function listMyOrders() {
  return call('listOrders');
}

export function regionLabel() {
  return activeRegion()?.label || '';
}
