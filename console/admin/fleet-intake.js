// Only the device's structured diagnosis may create a task. Raw messages stay in the log viewer.
export const modules=['system','crash','mqtt','camera','record','memory','agora','kvs','ota'];
const rank={warn:1,error:2,critical:3};
const day=86400000;
export const prefix='public/diagnostics/fleet-logs/';
export const recoveryLimit=500;
export const validCode=code=>typeof code==='string' && /^[A-Z0-9_]{1,72}$/.test(code) && code!=='HEALTHY';
const fields={
  minSeverity:v=>typeof v==='string' && Object.hasOwn(rank,v),
  minHits:v=>Number.isInteger(v) && v>=1 && v<=1000,
  cooldownMin:v=>Number.isInteger(v) && v>=0 && v<=43200,
  recovery:v=>typeof v==='string' && v.length<=recoveryLimit,
};
const record=v=>v && typeof v==='object' && !Array.isArray(v);
export function policy(p) {
  if (p===undefined) return {minSeverity:'error',minHits:1,cooldownMin:30,modules:[...modules]};
  if (!record(p) || !fields.minSeverity(p.minSeverity) || !fields.minHits(p.minHits) || !fields.cooldownMin(p.cooldownMin) ||
      ('recovery' in p && !fields.recovery(p.recovery)) ||
      !Array.isArray(p.modules) || !p.modules.length || !p.modules.every(m=>modules.includes(m)))
    throw Error('请选择至少一个模块，次数为 1–1000，冷却为 0–43200 整分钟，恢复说明最多 500 字。');
  const result={...p,modules:[...new Set(p.modules)]};
  for (const kind of ['moduleRules','codeRules']) {
    if (!Object.hasOwn(p,kind)) continue;
    if (!record(p[kind])) throw Error('无效的自定义规则');
    const overrides={};
    for (const [key,rule] of Object.entries(p[kind])) {
      if (!(kind==='moduleRules'?modules.includes(key):validCode(key)) || !record(rule) ||
          Object.entries(rule).some(([k,v])=>!Object.hasOwn(fields,k) || !fields[k](v)))
        throw Error('无效的自定义规则 · '+key);
      if (Object.keys(rule).length) overrides[key]={...rule};
    }
    if (Object.keys(overrides).length) result[kind]=overrides;
    else delete result[kind];
  }
  return result;
}

// Resolve each field independently. A blocked module stays blocked even with a code rule.
export function effectiveRule(p=policy(),code,module) {
  const {minSeverity,minHits,cooldownMin,recovery=''}=p;
  return {minSeverity,minHits,cooldownMin,recovery,
    ...p.moduleRules?.[module ?? legacyModule(code || '')],...p.codeRules?.[code]};
}

// Older v1 reports have the same codes, without the module label.
function legacyModule(code) {
  const map={CAM:'camera',REC:'record',IDX:'record',CR:'kvs',MQTT:'mqtt',OTA:'ota',AGORA:'agora'};
  if (code==='KER_FATAL_SIGNAL') return 'crash';
  if (code.startsWith('REMOTE_MQTT_')) return 'mqtt';
  if (code.startsWith('SYS_MEDIA_')) return 'camera';
  if (code.startsWith('SYS_RSS_')) return 'memory';
  return map[code.split('_')[0]] || 'system';
}

export function deviceOf(key) {
  if (!key.startsWith(prefix)) return '';
  return /^([a-zA-Z0-9_-]{1,128})\/[\w.-]{1,320}\.json\.gz$/.exec(key.slice(prefix.length))?.[1] || '';
}

// S3 timestamps can tie. Keep every processed key for the last second per device.
export function selectRows(rows,ids,scan,now=Date.now(),limit=20) {
  return rows.filter(row=>{
    const id=deviceOf(row.key), at=Date.parse(row.lastModified);
    if (!id || !ids.has(id) || !Number.isFinite(at) || at<(scan?.start ?? now-day)) return false;
    const mark=scan?.marks?.['d:'+id];
    return !mark || at>mark.at || (at===mark.at && !mark.keys.includes(row.key));
  }).sort((a,b)=>Date.parse(a.lastModified)-Date.parse(b.lastModified)||a.key.localeCompare(b.key)).slice(0,limit);
}

export function intake(fleet,entries,now=Date.now(),isTerminal=()=>false,isIgnored=()=>false,closedAt=()=>0) {
  const settings=policy(fleet.taskPolicy);
  const taskScan=structuredClone(fleet.taskScan || {start:now-day,marks:{},hits:{}});
  const reports=[...fleet.reports], jobs=[...fleet.jobs];
  const reset=taskScan.resetAt || 0;
  let created=0, merged=0, unsupported=0;
  for (const {row,batch} of entries) {
    const id=deviceOf(row.key), at=Date.parse(row.lastModified);
    if (!id || id!==batch.deviceId || !Number.isFinite(at)) throw Error('设备与日志路径不匹配');
    if (reset && at<=reset) continue;
    const mark=taskScan.marks['d:'+id];
    if (mark && (at<mark.at || (at===mark.at && mark.keys.includes(row.key)))) continue;
    taskScan.marks['d:'+id]={at,keys:mark?.at===at?[...mark.keys,row.key]:[row.key]};
    if (batch.diagnosis?.version!==1 || !Array.isArray(batch.diagnosis.faults)) { unsupported++; continue; }
    // Use a timestamped device measurement only. Silence and an OTA receipt prove nothing about MQTT.
    const health=batch.diagnosis.health, sampled=health?.sampledAt*1000;
    if (typeof health?.mqtt==='boolean' && Number.isSafeInteger(health.sampledAt) &&
        sampled>reset && sampled<=at+300000) {
      const readings=taskScan.mqtt ||= {};
      const prev=readings['d:'+id];
      if (!prev || sampled>prev.at || (sampled===prev.at && !health.mqtt))
        readings['d:'+id]={at:sampled,connected:health.mqtt};
    }
    for (const f of batch.diagnosis.faults.slice(0,64)) {
      if (!f || !validCode(f.code) ||
          !Number.isSafeInteger(f.count) || f.count<1 || f.count>1000000 ||
          !Number.isSafeInteger(f.firstSeenAt) || !Number.isSafeInteger(f.updatedAt) ||
          f.firstSeenAt<=0 || f.firstSeenAt>f.updatedAt || f.updatedAt*1000>at+300000) continue;
      if (f.updatedAt*1000<=reset) continue;
      const module=f.module ?? legacyModule(f.code);
      const severity=f.severity==='fatal'?'critical':f.severity;
      if (!settings.modules.includes(module) || !fields.minSeverity(severity)) continue;
      const rule=effectiveRule(settings,f.code,module);
      if (rank[severity]<rank[rule.minSeverity]) continue;
      const key=id+':'+f.code;
      const hit=taskScan.hits[key] ||= {last:0,count:0};
      if (f.updatedAt<=hit.last) continue;
      const closed=Math.max(reset,closedAt(id,f.code));
      if (closed && f.updatedAt*1000<=closed) continue;
      // A delayed upload may have opened the prior task well after the dismissed occurrence.
      if (closed && hit.last*1000<=closed) {
        hit.opened=0;
        hit.count=0;
        hit.last=Math.max(hit.last,Math.floor(closed/1000));
      }
      const evidenceTruncated=batch.truncated===true;
      // Overlapping snapshots do not identify individual events. Count only the proven new endpoint.
      const n=f.firstSeenAt<=hit.last || f.firstSeenAt*1000<=closed ? 1 : f.count;
      const dns=module==='mqtt' && batch.dnsAt>=Math.max(closed+1,f.firstSeenAt*1000) &&
        batch.dnsAt<=f.updatedAt*1000+60000 ? {dnsFailure:true} : {};
      hit.last=f.updatedAt;
      if (isIgnored(id,f.code,f.updatedAt)) { hit.count=0; continue; }
      const date=new Date(at).toISOString(), lastSeen=new Date(f.updatedAt*1000).toISOString();
      const pos=reports.findIndex(r=>r.source==='device' && r.status==='WAIT_CONFIRM' &&
        r.devices[0]===id && r.findings[0].code===f.code && !isTerminal(r));
      if (pos>=0) {
        const r=reports[pos], prev=r.findings[0];
        const finding={...prev,...dns,firmwareVersion:typeof batch.firmwareVersion==="string"?batch.firmwareVersion.slice(0,72):prev.firmwareVersion,lastSeen,count:prev.count+n,severity:rank[severity]>rank[prev.severity]?severity:prev.severity};
        reports[pos]={...r,findings:[finding],updatedAt:date,objectKey:row.key,evidenceTruncated};
        merged++;
        continue;
      }
      if (hit.opened>closed && at-hit.opened<rule.cooldownMin*60000) continue;
      if (!hit.count || at-hit.since>=day) {
        hit.since=at; hit.first=f.firstSeenAt*1000<=closed?f.updatedAt:f.firstSeenAt; hit.count=0; hit.severity=severity;
      }
      hit.count+=n;
      if (rank[severity]>rank[hit.severity]) hit.severity=severity;
      if (hit.count<rule.minHits) continue;
      const token=crypto.randomUUID(), jobId='j-device-'+token, reportId='r-device-'+token;
      const version=typeof batch.firmwareVersion==='string'?batch.firmwareVersion.slice(0,72):'';
      const finding={...dns,code:f.code,module,deviceId:id,firmwareVersion:version,count:hit.count,severity:hit.severity,
        firstSeen:new Date(hit.first*1000).toISOString(),lastSeen};
      reports.push({source:'device',reportId,jobId,status:'WAIT_CONFIRM',actionLevel:'needs_confirm',
        devices:[id],firmwareVersions:version?{[version]:1}:{},updatedAt:date,objectKey:row.key,evidenceTruncated,
        findings:[finding],summary:'设备自诊断 · '+module+' · '+f.code});
      jobs.push({source:'device',jobId,deviceId:id,state:'WAIT_CONFIRM',watermark:date,batchIds:[]});
      hit.count=0; hit.opened=at; created++;
    }
  }
  return {fleet:{...fleet,reports,jobs,taskScan,audit:[...fleet.audit]},created,merged,unsupported};
}
