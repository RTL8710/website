// Read-only diagnostics. No fleet-state writes or dependence on the analysis worker.
export function logPrefix(id) {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error('Invalid device ID');
  return 'public/diagnostics/fleet-logs/' + id + '/';
}

export async function listLogs(id, list) {
  const prefix = logPrefix(id);
  const items = new Map(), tokens = new Set();
  let token = '';
  do {
    const page = await list({prefix, maxKeys: 1000, continuationToken: token || undefined});
    for (const row of page.items) {
      if (row.key.startsWith(prefix) && /^[\w.-]+\.json\.gz$/.test(row.key.slice(prefix.length)))
        items.set(row.key, row);
    }
    token = page.nextToken;
    if (token && tokens.has(token)) throw new Error('Repeated S3 continuation token');
    tokens.add(token);
  } while (token);
  return [...items.values()].sort((a,b) => b.lastModified.localeCompare(a.lastModified));
}

export async function readLog(id, row, get) {
  const prefix = logPrefix(id);
  if (!row.key.startsWith(prefix) || !/^[\w.-]+\.json\.gz$/.test(row.key.slice(prefix.length)) ||
      row.size > 2097152) throw new Error('Invalid key or size');
  const data = await get(row.key);
  if (data.byteLength > 2097152) throw new Error('Log exceeds 2 MiB');
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('gzip'));
  const reader = stream.getReader(), chunks = [];
  let n = 0;
  for (;;) {
    const {value, done} = await reader.read();
    if (done) break;
    n += value.length;
    if (n > 8388608) { await reader.cancel(); throw new Error('Log exceeds 8 MiB'); }
    chunks.push(value);
  }
  const batch = JSON.parse(await new Blob(chunks).text());
  if (batch.schema !== 'device-log-batch/v1' || batch.deviceId !== id ||
      !Array.isArray(batch.events) || !batch.events.every(e => e && typeof e.message === 'string'))
    throw new Error('Invalid batch or device mismatch');
  return batch;
}

export function matchesRequest(row, id) {
  return row.key.includes('-manual-' + id + '-') &&
    /^[a-f0-9]{16}\.json\.gz$/.test(row.key.split('-manual-' + id + '-').pop());
}

const ranks = {critical:4,error:3,warn:2,info:1};
const rulesCache = new WeakMap();
function catalogRules(catalog) {
  if (!Array.isArray(catalog)) return [];
  if (rulesCache.has(catalog)) return rulesCache.get(catalog);
  const rules = [];
  for (const f of catalog) {
    if (!f.code || f.code === 'HEALTHY') continue;
    // healthCounter and logRegex are independent signals in the device catalog.
    for (const key of ['logRegex','logRegexAnyLevel']) {
      const exp = f.detect?.[key];
      if (typeof exp !== 'string' || !exp) continue;
      try { rules.push({code:f.code,severity:f.severity,regex:new RegExp(exp,'i'),any:key.endsWith('AnyLevel')}); }
      catch (_) { /* Skip non-JS expressions. */ }
    }
  }
  rulesCache.set(catalog,rules);
  return rules;
}

export function isNoise(message) {
  return message.includes('[RSS_FN]') ||
    (message.includes('SdCardService.cpp:') && message.includes('File deleted successfully:'));
}

export function summarize(batch,catalog) {
  const faults = new Map(), rules = catalogRules(catalog);
  let errors = 0, warnings = 0, ignored = 0;
  const diag = batch.diagnosis?.version === 1 ? batch.diagnosis : null;
  if (Array.isArray(diag?.faults)) {
    for (const f of diag.faults.slice(0,64)) {
      if (typeof f?.code !== 'string' || !/^[A-Z0-9_]{1,72}$/.test(f.code) ||
          !Object.hasOwn(ranks,f.severity) || !Number.isSafeInteger(f.count) || f.count < 1 ||
          !Number.isSafeInteger(f.firstSeenAt) || !Number.isSafeInteger(f.updatedAt) ||
          f.firstSeenAt <= 0 || f.firstSeenAt > f.updatedAt || f.updatedAt > 8640000000000) continue;
      faults.set(f.code,{code:f.code,count:f.count,severity:f.severity,first:f.firstSeenAt*1000,
        last:f.updatedAt*1000,source:'device'});
    }
  }
  for (const e of batch.events) {
    if (isNoise(e.message)) { ignored++; continue; }
    const level = String(e.level).toUpperCase();
    const error = ['ERROR','CRITICAL','FATAL'].includes(level);
    const warn = ['WARN','WARNING'].includes(level);
    const n = Number.isSafeInteger(e.count) && e.count > 0 ? e.count : 1;
    if (error) errors += n;
    if (warn) warnings += n;
    const matched = new Set();
    for (const rule of rules) {
      if (!(error || warn || rule.any) || matched.has(rule.code) ||
          faults.get(rule.code)?.source === 'device' || !rule.regex.test(e.message.slice(0,1024))) continue;
      matched.add(rule.code);
      const f = faults.get(rule.code) || {code:rule.code,count:0,source:'browser',
        severity:rule.severity || (error?'error':'warn')};
      f.count += n;
      const stamp = Date.parse(e.ts);
      if (Number.isFinite(stamp)) {
        f.first = Math.min(f.first ?? stamp,stamp);
        f.last = Math.max(f.last ?? stamp,stamp);
      }
      faults.set(rule.code,f);
    }
  }
  const findings = [...faults.values()].sort((a,b)=>ranks[b.severity]-ranks[a.severity] || b.count-a.count);
  return {errors,warnings,ignored,findings,codes:findings.map(f=>f.code),health:diag?.health || null};
}

export function logReason(item) {
  if (/\/post_ota-fleet-[0-9a-f]{32}\.json\.gz$/.test(item.key)) return 'post_ota';
  return item.key.split('/').pop().match(/^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\dZ-(timer|trigger|manual|post_ota)-/)?.[1] || '';
}

// Dates use the operator's local calendar, just like the displayed S3 timestamps.
export function filterHistory(rows, index, {from='',until='',reason='',code=''}) {
  const matches = [], unknown = [];
  const query = code.trim().toUpperCase();
  for (const item of rows) {
    const stamp = new Date(item.lastModified);
    const day = [stamp.getFullYear(),String(stamp.getMonth()+1).padStart(2,'0'),
      String(stamp.getDate()).padStart(2,'0')].join('-');
    if ((from && day < from) || (until && day > until)) continue;
    const entry = index.get(item.key);
    const why = entry?.reason || logReason(item);
    if (reason && why && why !== reason) continue;
    if (!entry && (query || (reason && !why))) { unknown.push(item); continue; }
    if (reason && why !== reason) continue;
    if (query && !entry.codes.some(c=>c.includes(query))) continue;
    matches.push(item);
  }
  return {matches,unknown};
}
