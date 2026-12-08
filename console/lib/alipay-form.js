/** 用 DOM 建表单 POST 到支付宝 gateway（勿把带 & 的 return_url 拼进 URL）。 */

const LOG = (...a) => console.log('[ahs-pay][alipay-form]', ...a);
const WARN = (...a) => console.warn('[ahs-pay][alipay-form]', ...a);

export function buildAlipayForm(gateway, params, doc = document) {
  let action = gateway || 'https://openapi.alipay.com/gateway.do?charset=utf-8';
  if (!/[?&]charset=/i.test(action)) {
    action += (action.includes('?') ? '&' : '?') + 'charset=utf-8';
  }
  const keys = Object.keys(params || {});
  LOG('buildAlipayForm', {
    action,
    paramKeys: keys,
    paramCount: keys.length,
    hasSign: keys.includes('sign'),
    method: params && params.method,
  });
  const form = doc.createElement('form');
  form.method = 'POST';
  form.action = action;
  form.acceptCharset = 'utf-8';
  form.style.display = 'none';
  keys.forEach((k) => {
    const input = doc.createElement('input');
    input.type = 'hidden';
    input.name = k;
    input.value = String(params[k] ?? '');
    form.appendChild(input);
  });
  doc.body.appendChild(form);
  return form;
}

/**
 * 提交支付宝表单。
 * @param {Window|null} targetWin 若传入，写入该窗口再 submit。
 * @param {boolean} newTab 无 targetWin 时用 form.target=_blank（须在用户点击回调里调用，才不易被拦）。
 */
export function submitAlipayPay({ gateway, payParams, targetWin, newTab }) {
  LOG('submitAlipayPay enter', {
    hasGateway: !!gateway,
    gateway: gateway || '(default)',
    hasPayParams: !!(payParams && typeof payParams === 'object'),
    payParamKeys: payParams && typeof payParams === 'object' ? Object.keys(payParams) : [],
    hasTargetWin: !!(targetWin && !targetWin.closed),
    newTab: !!newTab,
  });
  if (!payParams || typeof payParams !== 'object') {
    WARN('submitAlipayPay abort: payParams invalid', payParams);
    return false;
  }
  if (targetWin && !targetWin.closed) {
    try {
      const doc = targetWin.document;
      doc.open();
      doc.write('<!DOCTYPE html><html><head><meta charset="utf-8"><title>跳转支付宝…</title></head><body><p>正在跳转支付宝收银台…</p></body></html>');
      doc.close();
      const form = buildAlipayForm(gateway, payParams, doc);
      LOG('submitAlipayPay submit via targetWin', { href: String(targetWin.location && targetWin.location.href) });
      form.submit();
      return true;
    } catch (e) {
      WARN('submitAlipayPay targetWin failed, will fallback', e);
    }
  }
  const form = buildAlipayForm(gateway, payParams);
  if (newTab) {
    form.target = '_blank';
    try { form.setAttribute('rel', 'noopener noreferrer'); } catch (_) {}
    LOG('submitAlipayPay using form.target=_blank');
  } else {
    LOG('submitAlipayPay submit in current window');
  }
  form.submit();
  setTimeout(() => {
    try { form.remove(); } catch (_) {}
  }, 2000);
  return true;
}

/** 在用户点击手势内打开支付宝（优先新标签）。 */
export function openAlipayCheckout({ gateway, payParams }) {
  LOG('openAlipayCheckout enter', {
    hasGateway: !!gateway,
    hasPayParams: !!(payParams && typeof payParams === 'object'),
  });
  if (!payParams || typeof payParams !== 'object') {
    WARN('openAlipayCheckout abort: payParams invalid');
    return false;
  }
  let win = null;
  try {
    win = window.open('about:blank', '_blank');
    LOG('window.open(about:blank) =>', win ? 'Window' : 'null(blocked?)', {
      closed: win ? win.closed : null,
    });
  } catch (e) {
    WARN('window.open threw', e);
  }
  if (win && !win.closed) {
    const ok = submitAlipayPay({ gateway, payParams, targetWin: win });
    LOG('submit via targetWin result', ok);
    if (ok) return true;
    try { win.close(); } catch (_) {}
  } else {
    WARN('popup blocked or null window, fallback form.target=_blank');
  }
  const ok2 = submitAlipayPay({ gateway, payParams, newTab: true });
  LOG('submit via newTab result', ok2);
  return ok2;
}
