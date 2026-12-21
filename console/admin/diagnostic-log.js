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

export function summarize(batch, catalog) {
  const counts = {errors:0, warnings:0}, codes = new Set();
  const rules = [];
  for (const f of catalog || []) {
    if (!f.code || f.detect?.healthCounter || f.code === 'HEALTHY') continue;
    for (const key of ['logRegex','logRegexAnyLevel']) {
      const exp = f.detect?.[key];
      if (typeof exp !== 'string' || !exp) continue;
      try { rules.push({code:f.code, regex:new RegExp(exp,'i'), any:key.endsWith('AnyLevel')}); }
      catch (_) { /* unsupported catalog syntax */ }
    }
  }
  for (const e of batch.events) {
    if (e.message.includes('[RSS_FN]')) continue;
    const level = String(e.level).toUpperCase();
    const error = ['ERROR','CRITICAL','FATAL'].includes(level);
    const warn = ['WARN','WARNING'].includes(level);
    if (error) counts.errors++;
    if (warn) counts.warnings++;
    for (const rule of rules) {
      if ((error || warn || rule.any) && rule.regex.test(e.message.slice(0,1024))) codes.add(rule.code);
    }
  }
  return {...counts, codes:[...codes]};
}
