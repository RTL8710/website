/** 用 DOM 建表单 POST 到支付宝 gateway（勿把带 & 的 return_url 拼进 URL）。 */

export function buildAlipayForm(gateway, params, doc = document) {
  let action = gateway || 'https://openapi.alipay.com/gateway.do?charset=utf-8';
  if (!/[?&]charset=/i.test(action)) {
    action += (action.includes('?') ? '&' : '?') + 'charset=utf-8';
  }
  const form = doc.createElement('form');
  form.method = 'POST';
  form.action = action;
  form.acceptCharset = 'utf-8';
  form.style.display = 'none';
  Object.keys(params || {}).forEach((k) => {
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
  if (!payParams || typeof payParams !== 'object') return false;
  if (targetWin && !targetWin.closed) {
    try {
      const doc = targetWin.document;
      doc.open();
      doc.write('<!DOCTYPE html><html><head><meta charset="utf-8"><title>跳转支付宝…</title></head><body><p>正在跳转支付宝收银台…</p></body></html>');
      doc.close();
      const form = buildAlipayForm(gateway, payParams, doc);
      form.submit();
      return true;
    } catch (e) {
      console.warn('submitAlipayPay targetWin', e);
    }
  }
  const form = buildAlipayForm(gateway, payParams);
  if (newTab) {
    form.target = '_blank';
    try { form.setAttribute('rel', 'noopener noreferrer'); } catch (_) {}
  }
  form.submit();
  setTimeout(() => {
    try { form.remove(); } catch (_) {}
  }, 2000);
  return true;
}

/** 在用户点击手势内打开支付宝（优先新标签）。 */
export function openAlipayCheckout({ gateway, payParams }) {
  if (!payParams || typeof payParams !== 'object') return false;
  // 先尝试空白页再写入，兼容部分浏览器对 target=_blank 表单的限制
  let win = null;
  try { win = window.open('about:blank', '_blank'); } catch (_) {}
  if (win && !win.closed) {
    const ok = submitAlipayPay({ gateway, payParams, targetWin: win });
    if (ok) return true;
    try { win.close(); } catch (_) {}
  }
  return submitAlipayPay({ gateway, payParams, newTab: true });
}
