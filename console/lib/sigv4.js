// S3 对象 GET 的 SigV4 query 预签名(桶禁匿名读时,给 <img src> 用)。
// creds 需含 accessKeyId/secretAccessKey/sessionToken;rawUrl 为完整 amazonaws S3 https URL。
// 非 S3/无凭证时原样返回。region 从 host 解析,失败回退 creds.region。
// expiresSec：默认 3600；OTA 包下载建议 7200（与 App Amplify getUrl 2h 对齐）
export function presignS3Get(creds, rawUrl, expiresSec) {
  const C = window.CryptoJS;
  if (!C || !creds || !rawUrl || !/^https:\/\//.test(rawUrl)) return rawUrl || '';
  try {
    const u = new URL(rawUrl);
    if (!u.host.includes('amazonaws.com')) return rawUrl;
    const m = u.host.match(/s3[.-]([a-z0-9-]+)\.amazonaws/);
    const region = (m && m[1]) || creds.region || 'ap-northeast-1';
    const hmac = (key, data) => C.HmacSHA256(data, key);
    const amz = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
    const date = amz.slice(0, 8);
    const scope = `${date}/${region}/s3/aws4_request`;
    const enc = (v) => encodeURIComponent(v).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
    const exp = String(Math.max(60, Math.min(Number(expiresSec) || 3600, 43200)));
    const q = [
      ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
      ['X-Amz-Credential', creds.accessKeyId + '/' + scope],
      ['X-Amz-Date', amz],
      ['X-Amz-Expires', exp],
      ['X-Amz-Security-Token', creds.sessionToken],
      ['X-Amz-SignedHeaders', 'host'],
    ].filter(([, v]) => v);
    const qs = q.map(([k, v]) => k + '=' + enc(v)).sort().join('&');
    const canon = 'GET\n' + u.pathname + '\n' + qs + '\nhost:' + u.host + '\n\nhost\nUNSIGNED-PAYLOAD';
    const sts = 'AWS4-HMAC-SHA256\n' + amz + '\n' + scope + '\n' + C.SHA256(canon).toString(C.enc.Hex);
    const kSigning = hmac(hmac(hmac(hmac('AWS4' + creds.secretAccessKey, date), region), 's3'), 'aws4_request');
    // hmac(key,data)=HmacSHA256(data,key) → 最终签名要 message=sts、key=kSigning,故传 (kSigning, sts)。
    // 之前误写 (sts, kSigning) 算成 HmacSHA256(kSigning, sts) → SignatureDoesNotMatch(设备卡封面加载失败根因)。
    const sig = hmac(kSigning, sts).toString(C.enc.Hex);
    return u.origin + u.pathname + '?' + qs + '&X-Amz-Signature=' + sig;
  } catch (e) { return rawUrl; }
}

// SigV4 签名的 POST 请求(浏览器,用全局 window.CryptoJS)。返回解析后的 JSON。
// 用于 KVS 控制面/归档媒体调用(替代跑不动的 @aws-sdk esm 版)。
export async function sigv4PostJson(creds, { host, path, service, region, body, endpoint }) {
  const C = window.CryptoJS;
  const hmac = (key, data) => C.HmacSHA256(data, key); // CryptoJS: (message, key)
  const sha = (d) => C.SHA256(d).toString(C.enc.Hex);
  const amz = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = amz.slice(0, 8);
  const scope = `${date}/${region}/${service}/aws4_request`;
  const payload = JSON.stringify(body);

  const headers = { 'content-type': 'application/json', 'host': host, 'x-amz-date': amz };
  if (creds.sessionToken) headers['x-amz-security-token'] = creds.sessionToken;
  const signed = Object.keys(headers).sort();
  const signedHeaders = signed.join(';');
  const canonHeaders = signed.map((k) => k + ':' + headers[k] + '\n').join('');
  const canon = `POST\n${path}\n\n${canonHeaders}\n${signedHeaders}\n${sha(payload)}`;
  const sts = `AWS4-HMAC-SHA256\n${amz}\n${scope}\n${sha(canon)}`;
  const kSigning = hmac(hmac(hmac(hmac('AWS4' + creds.secretAccessKey, date), region), service), 'aws4_request');
  // CryptoJS: hmac(key,data)=HmacSHA256(data,key) → 最终须 hmac(kSigning, sts)；旧 hmac(sts,kSigning) 致 KVS 403 SignatureDoesNotMatch
  const sig = hmac(kSigning, sts).toString(C.enc.Hex);
  const auth = `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${sig}`;

  const h = { 'Content-Type': 'application/json', 'X-Amz-Date': amz, 'Authorization': auth };
  if (creds.sessionToken) h['X-Amz-Security-Token'] = creds.sessionToken;
  const r = await fetch((endpoint || `https://${host}`) + path, { method: 'POST', headers: h, body: payload });
  const text = await r.text();
  if (!r.ok) throw new Error(`${r.status}: ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

/**
 * SigV4 POST，返回二进制（KVS GetClip → MP4）。
 * 浏览器勿用 App 那套预签名 URL 直 POST GetClip（CORS/签名易挂）；用 Cognito 临时凭证现签。
 */
export async function sigv4PostBinary(creds, { host, path, service, region, body, endpoint, onProgress }) {
  const C = window.CryptoJS;
  const hmac = (key, data) => C.HmacSHA256(data, key);
  const sha = (d) => C.SHA256(d).toString(C.enc.Hex);
  const amz = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = amz.slice(0, 8);
  const scope = `${date}/${region}/${service}/aws4_request`;
  const payload = typeof body === 'string' ? body : JSON.stringify(body);

  const headers = { 'content-type': 'application/json', 'host': host, 'x-amz-date': amz };
  if (creds.sessionToken) headers['x-amz-security-token'] = creds.sessionToken;
  const signed = Object.keys(headers).sort();
  const signedHeaders = signed.join(';');
  const canonHeaders = signed.map((k) => k + ':' + headers[k] + '\n').join('');
  const canon = `POST\n${path}\n\n${canonHeaders}\n${signedHeaders}\n${sha(payload)}`;
  const sts = `AWS4-HMAC-SHA256\n${amz}\n${scope}\n${sha(canon)}`;
  const kSigning = hmac(hmac(hmac(hmac('AWS4' + creds.secretAccessKey, date), region), service), 'aws4_request');
  const sig = hmac(kSigning, sts).toString(C.enc.Hex);
  const auth = `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${sig}`;

  const h = { 'Content-Type': 'application/json', 'X-Amz-Date': amz, 'Authorization': auth };
  if (creds.sessionToken) h['X-Amz-Security-Token'] = creds.sessionToken;
  const res = await fetch((endpoint || `https://${host}`) + path, { method: 'POST', headers: h, body: payload });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const err = new Error(`${res.status}: ${text.slice(0, 200)}`);
    err.code = (res.status === 400 || /fragment|Limit|too large|NoData/i.test(text))
      ? 'CLIP_TOO_LONG'
      : 'NETWORK';
    throw err;
  }
  if (!onProgress || !res.body || !res.body.getReader) {
    const buf = await res.arrayBuffer();
    if (!buf || !buf.byteLength) {
      const err = new Error('NO_DATA');
      err.code = 'NO_DATA';
      throw err;
    }
    return buf;
  }
  const total = Number(res.headers.get('Content-Length')) || 0;
  const reader = res.body.getReader();
  const chunks = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.byteLength;
    if (total > 0) onProgress(Math.min(1, received / total));
    else onProgress(null);
  }
  if (!received) {
    const err = new Error('NO_DATA');
    err.code = 'NO_DATA';
    throw err;
  }
  if (typeof onProgress === 'function') onProgress(1);
  const out = new Uint8Array(received);
  let offset = 0;
  for (const c of chunks) { out.set(c, offset); offset += c.byteLength; }
  return out.buffer;
}


// S3 PUT（Identity 临时凭证 + SigV4 header）。body 为 Blob/ArrayBuffer/File。
// 大文件用 UNSIGNED-PAYLOAD，避免浏览器整包哈希。
export function putS3Object(creds, { bucket, region, key, body, contentType, onProgress, ifMatch, ifNoneMatch, signal }) {
  return new Promise((resolve, reject) => {
    const C = window.CryptoJS;
    if (!C || !creds || !creds.accessKeyId) return reject(new Error('缺少凭证或 CryptoJS'));
    const host = `${bucket}.s3.${region}.amazonaws.com`;
    const path = '/' + String(key).split('/').map(encodeURIComponent).join('/');
    const amz = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
    const date = amz.slice(0, 8);
    const scope = `${date}/${region}/s3/aws4_request`;
    const hmac = (key, data) => C.HmacSHA256(data, key);
    const headers = {
      host,
      'x-amz-content-sha256': 'UNSIGNED-PAYLOAD',
      'x-amz-date': amz,
    };
    if (creds.sessionToken) headers['x-amz-security-token'] = creds.sessionToken;
    if (contentType) headers['content-type'] = contentType;
    if (ifMatch) headers['if-match'] = ifMatch;
    if (ifNoneMatch) headers['if-none-match'] = ifNoneMatch;
    const signed = Object.keys(headers).sort();
    const signedHeaders = signed.join(';');
    const canonHeaders = signed.map((k) => k + ':' + headers[k] + '\n').join('');
    const canon = `PUT\n${path}\n\n${canonHeaders}\n${signedHeaders}\nUNSIGNED-PAYLOAD`;
    const sts = `AWS4-HMAC-SHA256\n${amz}\n${scope}\n${C.SHA256(canon).toString(C.enc.Hex)}`;
    const kSigning = hmac(hmac(hmac(hmac('AWS4' + creds.secretAccessKey, date), region), 's3'), 'aws4_request');
    const sig = hmac(kSigning, sts).toString(C.enc.Hex);
    const auth = `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${sig}`;

    const xhr = new XMLHttpRequest();
    xhr.open('PUT', `https://${host}${path}`);
    xhr.setRequestHeader('Authorization', auth);
    xhr.setRequestHeader('x-amz-content-sha256', 'UNSIGNED-PAYLOAD');
    xhr.setRequestHeader('x-amz-date', amz);
    if (creds.sessionToken) xhr.setRequestHeader('x-amz-security-token', creds.sessionToken);
    if (contentType) xhr.setRequestHeader('Content-Type', contentType);
    if (ifMatch) xhr.setRequestHeader('If-Match', ifMatch);
    if (ifNoneMatch) xhr.setRequestHeader('If-None-Match', ifNoneMatch);
    if (typeof onProgress === 'function') {
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable) onProgress(Math.round((ev.loaded / ev.total) * 100));
      };
    }
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve({ status: xhr.status, key, etag: xhr.getResponseHeader('ETag') });
      else reject(new Error(`S3 PUT ${xhr.status}: ${(xhr.responseText || '').slice(0, 240)}`));
    };
    xhr.onerror = () => reject(new Error('S3 PUT network error'));
    if (signal) {
      if (signal.aborted) return reject(signal.reason);
      const abort = () => xhr.abort();
      signal.addEventListener('abort', abort, {once:true});
      xhr.onabort = () => reject(signal.reason);
      xhr.onloadend = () => signal.removeEventListener('abort', abort);
    }
    xhr.send(body);
  });
}

function _s3CanonicalQuery(params) {
  const enc = (v) => encodeURIComponent(String(v)).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return Object.keys(params)
    .filter((k) => params[k] != null && params[k] !== '')
    .sort()
    .map((k) => enc(k) + '=' + enc(params[k]))
    .join('&');
}

function _s3SignHeaders(creds, { method, host, path, query, region, payloadHash }) {
  const C = window.CryptoJS;
  const hmac = (key, data) => C.HmacSHA256(data, key);
  const amz = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = amz.slice(0, 8);
  const scope = `${date}/${region}/s3/aws4_request`;
  const headers = {
    host,
    'x-amz-content-sha256': payloadHash || 'UNSIGNED-PAYLOAD',
    'x-amz-date': amz,
  };
  if (creds.sessionToken) headers['x-amz-security-token'] = creds.sessionToken;
  const signed = Object.keys(headers).sort();
  const signedHeaders = signed.join(';');
  const canonHeaders = signed.map((k) => k + ':' + headers[k] + '\n').join('');
  const qs = query || '';
  const canon = `${method}\n${path}\n${qs}\n${canonHeaders}\n${signedHeaders}\n${headers['x-amz-content-sha256']}`;
  const sts = `AWS4-HMAC-SHA256\n${amz}\n${scope}\n${C.SHA256(canon).toString(C.enc.Hex)}`;
  const kSigning = hmac(hmac(hmac(hmac('AWS4' + creds.secretAccessKey, date), region), 's3'), 'aws4_request');
  const sig = hmac(kSigning, sts).toString(C.enc.Hex);
  const auth = `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${sig}`;
  return { amz, auth, headers };
}

/** ListObjectsV2（prefix 翻页）。返回 { items:[{key,size,lastModified,etag}], nextToken, truncated } */
export async function listS3Objects(creds, { bucket, region, prefix, continuationToken, maxKeys }) {
  const C = window.CryptoJS;
  if (!C || !creds || !creds.accessKeyId) throw new Error('缺少凭证或 CryptoJS');
  const host = `${bucket}.s3.${region}.amazonaws.com`;
  const params = {
    'list-type': '2',
    'max-keys': String(Math.max(1, Math.min(Number(maxKeys) || 200, 1000))),
  };
  if (prefix) params.prefix = prefix;
  if (continuationToken) params['continuation-token'] = continuationToken;
  const qs = _s3CanonicalQuery(params);
  const { amz, auth } = _s3SignHeaders(creds, {
    method: 'GET', host, path: '/', query: qs, region, payloadHash: 'UNSIGNED-PAYLOAD',
  });
  const h = {
    Authorization: auth,
    'x-amz-content-sha256': 'UNSIGNED-PAYLOAD',
    'x-amz-date': amz,
  };
  if (creds.sessionToken) h['x-amz-security-token'] = creds.sessionToken;
  const r = await fetch(`https://${host}/?${qs}`, { method: 'GET', headers: h });
  const text = await r.text();
  if (!r.ok) throw new Error(`S3 List ${r.status}: ${text.slice(0, 240)}`);
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('Invalid S3 listing');
  const err = doc.querySelector('Error Code');
  if (err) throw new Error(`S3 List: ${err.textContent} ${(doc.querySelector('Message') || {}).textContent || ''}`);
  const items = [...doc.querySelectorAll('Contents')].map((node) => ({
    key: (node.querySelector('Key') || {}).textContent || '',
    size: Number((node.querySelector('Size') || {}).textContent || 0),
    lastModified: (node.querySelector('LastModified') || {}).textContent || '',
    etag: ((node.querySelector('ETag') || {}).textContent || '').replace(/"/g, ''),
  })).filter((x) => x.key);
  const truncated = ((doc.querySelector('IsTruncated') || {}).textContent || '').toLowerCase() === 'true';
  const nextToken = (doc.querySelector('NextContinuationToken') || {}).textContent || '';
  return { items, nextToken: truncated ? nextToken : '', truncated };
}

/** 删除单个对象 */
export async function deleteS3Object(creds, { bucket, region, key }) {
  const C = window.CryptoJS;
  if (!C || !creds || !creds.accessKeyId) throw new Error('缺少凭证或 CryptoJS');
  if (!key) throw new Error('缺少 key');
  const host = `${bucket}.s3.${region}.amazonaws.com`;
  const path = '/' + String(key).split('/').map(encodeURIComponent).join('/');
  const { amz, auth } = _s3SignHeaders(creds, {
    method: 'DELETE', host, path, query: '', region, payloadHash: 'UNSIGNED-PAYLOAD',
  });
  const h = {
    Authorization: auth,
    'x-amz-content-sha256': 'UNSIGNED-PAYLOAD',
    'x-amz-date': amz,
  };
  if (creds.sessionToken) h['x-amz-security-token'] = creds.sessionToken;
  const r = await fetch(`https://${host}${path}`, { method: 'DELETE', headers: h });
  if (r.status === 204 || r.status === 200) return { key };
  const text = await r.text();
  throw new Error(`S3 DELETE ${r.status}: ${text.slice(0, 240)}`);
}

/** 下载单个对象（ArrayBuffer）。与 list/delete 同一套 header 签名，走已开通的 S3 CORS。 */
export async function getS3Object(creds, { bucket, region, key, onETag }) {
  const C = window.CryptoJS;
  if (!C || !creds || !creds.accessKeyId) throw new Error('缺少凭证或 CryptoJS');
  if (!key) throw new Error('缺少 key');
  const host = `${bucket}.s3.${region}.amazonaws.com`;
  const path = '/' + String(key).split('/').map(encodeURIComponent).join('/');
  const { amz, auth } = _s3SignHeaders(creds, {
    method: 'GET', host, path, query: '', region, payloadHash: 'UNSIGNED-PAYLOAD',
  });
  const h = {
    Authorization: auth,
    'x-amz-content-sha256': 'UNSIGNED-PAYLOAD',
    'x-amz-date': amz,
  };
  if (creds.sessionToken) h['x-amz-security-token'] = creds.sessionToken;
  const r = await fetch(`https://${host}${path}`, { method: 'GET', headers: h });
  if (!r.ok) {
    const text = await r.text();
    throw new Error(`S3 GET ${r.status}: ${text.slice(0, 240)}`);
  }
  onETag?.(r.headers.get('ETag'));
  return r.arrayBuffer();
}
