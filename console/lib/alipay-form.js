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
 * @param {Window|null} targetWin 若传入（建议在 await 前 window.open），把表单写进该窗口再 submit，避免异步后弹窗被拦。
 */
export function submitAlipayPay({ gateway, payParams, targetWin }) {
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
  form.submit();
  setTimeout(() => {
    try { form.remove(); } catch (_) {}
  }, 2000);
  return true;
}
