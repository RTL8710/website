// H5 支付 API：Bearer Cognito idToken → Lambda Function URL /h5
import { activeRegion, payAdminUrl } from '../console/config.js';
import { currentIdToken, refreshIdToken } from '../console/lib/auth.js';
import { withTimeout, writePlansCache } from './h5-util.js';

export function payH5Url() {
  const admin = payAdminUrl() || '';
  return admin.replace(/\/admin\/?$/, '/h5');
}

async function call(action, body = {}, timeoutMs = 20000) {
  let token = currentIdToken();
  if (!token) token = await withTimeout(refreshIdToken(), 12000, '刷新登录超时');
  if (!token) throw new Error('请先登录');
  const url = payH5Url();
  if (!url) throw new Error('未配置支付服务');

  const post = async (t) => {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = setTimeout(() => {
      try {
        ctrl?.abort();
      } catch (_) {}
    }, timeoutMs);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${t}`,
        },
        body: JSON.stringify({ action, ...body }),
        signal: ctrl?.signal,
      });
      const data = await res.json().catch(() => ({}));
      return { res, data };
    } catch (e) {
      if (e && (e.name === 'AbortError' || /aborted/i.test(String(e.message || '')))) {
        throw new Error('网络超时，请检查网络后重试');
      }
      throw e;
    } finally {
      clearTimeout(timer);
    }
  };

  let { res, data } = await post(token);
  if (res.status === 403) {
    const fresh = await withTimeout(refreshIdToken(), 12000, '刷新登录超时').catch(() => null);
    if (fresh && fresh !== token) ({ res, data } = await post(fresh));
  }
  if (!res.ok || data.ok === false) {
    const msg = data.message || data.code || `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data;
}

export async function listPlans(productType) {
  const data = await call('listPlans', { productType });
  if (data?.plans) writePlansCache(productType, data.plans);
  return data;
}

/** 浏览器下单端：手机网页 / 电脑网页。 */
export function detectPayClient() {
  const ua = String(navigator.userAgent || '').toLowerCase();
  if (/android|iphone|ipad|ipod|mobile|micromessenger/.test(ua)) return 'mobile_web';
  return 'desktop_web';
}

export function createWapOrder({ productType, planId, deviceID, returnUrl, quitUrl, client, channel }) {
  const payClient = client || detectPayClient();
  // 桌面默认电脑网站支付(page)；手机默认 wap；显式传入 channel 优先。
  const payChannel = channel || (payClient === 'desktop_web' ? 'page' : 'wap');
  return call(
    'create',
    {
      productType,
      planId,
      deviceID,
      returnUrl,
      quitUrl,
      client: payClient,
      channel: payChannel,
      userAgent: navigator.userAgent || '',
    },
    25000,
  );
}

export function queryOrder(orderNo) {
  return call('query', { orderNo }, 15000);
}

export function listMyOrders() {
  return call('listOrders');
}

export function regionLabel() {
  return activeRegion()?.label || '';
}
