// H5 公共工具：超时、本地会话探测、套餐缓存（缓解 Chrome 冷启动卡在「加载中」）

export function withTimeout(promise, ms, message = '请求超时') {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(message)), ms);
    Promise.resolve(promise).then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

/** 本地是否已有 Cognito idToken；没有则不必拉 200KB 的 cognito SDK。 */
export function hasCognitoLocalSession() {
  try {
    return Object.keys(localStorage).some(
      (k) =>
        k.indexOf('CognitoIdentityServiceProvider') === 0 &&
        (k.endsWith('.idToken') || k.endsWith('.accessToken')),
    );
  } catch {
    return false;
  }
}

const PLAN_CACHE_PREFIX = 'ahs_h5_plans_v1_';

export function readPlansCache(productType) {
  try {
    const raw = sessionStorage.getItem(PLAN_CACHE_PREFIX + productType);
    if (!raw) return null;
    const obj = JSON.parse(raw);
    if (!obj || !Array.isArray(obj.plans) || !obj.at) return null;
    // 30 分钟内有效
    if (Date.now() - obj.at > 30 * 60 * 1000) return null;
    return obj.plans;
  } catch {
    return null;
  }
}

export function writePlansCache(productType, plans) {
  try {
    sessionStorage.setItem(
      PLAN_CACHE_PREFIX + productType,
      JSON.stringify({ at: Date.now(), plans }),
    );
  } catch {
    /* ignore quota */
  }
}
