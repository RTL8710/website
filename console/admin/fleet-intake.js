// Only the device's structured diagnosis may create a task. Raw messages stay in the log viewer.
export const modules=['system','crash','mqtt','camera','record','memory','agora','kvs','ota'];
const rank={warn:1,error:2,critical:3};
const day=86400000;
export const prefix='public/diagnostics/fleet-logs/';
export function policy(p) {
  if (p===undefined) return {minSeverity:'error',minHits:1,cooldownMin:30,modules:[...modules]};
  if (!p || !Object.hasOwn(rank,p.minSeverity) || !Number.isInteger(p.minHits) || p.minHits<1 || p.minHits>1000 ||
      !Number.isInteger(p.cooldownMin) || p.cooldownMin<0 || p.cooldownMin>43200 ||
      !Array.isArray(p.modules) || !p.modules.length || !p.modules.every(m=>modules.includes(m)))
    throw Error('请选择至少一个模块，次数为 1–1000，冷却为 0–43200 整分钟。');
  return {...p,modules:[...new Set(p.modules)]};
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

export function intake(fleet,entries,now=Date.now()) {
  const rule=policy(fleet.taskPolicy);
  const taskScan=structuredClone(fleet.taskScan || {start:now-day,marks:{},hits:{}});
  const reports=[...fleet.reports], jobs=[...fleet.jobs];
  let created=0, merged=0, unsupported=0;
  for (const {row,batch} of entries) {
    const id=deviceOf(row.key), at=Date.parse(row.lastModified);
    if (!id || id!==batch.deviceId || !Number.isFinite(at)) throw Error('设备与日志路径不匹配');
    const mark=taskScan.marks['d:'+id];
    if (mark && (at<mark.at || (at===mark.at && mark.keys.includes(row.key)))) continue;
    taskScan.marks['d:'+id]={at,keys:mark?.at===at?[...mark.keys,row.key]:[row.key]};
    if (batch.diagnosis?.version!==1 || !Array.isArray(batch.diagnosis.faults)) { unsupported++; continue; }
    for (const f of batch.diagnosis.faults.slice(0,64)) {
      if (!f || typeof f.code!=='string' || !/^[A-Z0-9_]{1,72}$/.test(f.code) || f.code==='HEALTHY' ||
          !Number.isSafeInteger(f.count) || f.count<1 || f.count>1000000 ||
          !Number.isSafeInteger(f.firstSeenAt) || !Number.isSafeInteger(f.updatedAt) ||
          f.firstSeenAt<=0 || f.firstSeenAt>f.updatedAt || f.updatedAt*1000>at+300000) continue;
      const module=f.module ?? legacyModule(f.code);
      const severity=f.severity==='fatal'?'critical':f.severity;
      if (!rule.modules.includes(module) || !Object.hasOwn(rank,severity) || rank[severity]<rank[rule.minSeverity]) continue;
      const key=id+':'+f.code;
      const hit=taskScan.hits[key] ||= {last:0,count:0};
      if (f.updatedAt<=hit.last) continue;
      // Overlapping snapshots do not identify individual events. Count only the proven new endpoint.
      const n=f.firstSeenAt<=hit.last ? 1 : f.count;
      hit.last=f.updatedAt;
      const date=new Date(at).toISOString(), lastSeen=new Date(f.updatedAt*1000).toISOString();
      const pos=reports.findIndex(r=>r.source==='device' && r.status==='WAIT_CONFIRM' &&
        r.devices[0]===id && r.findings[0].code===f.code);
      if (pos>=0) {
        const r=reports[pos], prev=r.findings[0];
        const finding={...prev,lastSeen,count:prev.count+n,severity:rank[severity]>rank[prev.severity]?severity:prev.severity};
        reports[pos]={...r,findings:[finding],updatedAt:date,objectKey:row.key};
        merged++;
        continue;
      }
      if (hit.opened && at-hit.opened<rule.cooldownMin*60000) continue;
      if (!hit.count || at-hit.since>=day) {
        hit.since=at; hit.first=f.firstSeenAt; hit.count=0; hit.severity=severity;
      }
      hit.count+=n;
      if (rank[severity]>rank[hit.severity]) hit.severity=severity;
      if (hit.count<rule.minHits) continue;
      const token=crypto.randomUUID(), jobId='j-device-'+token, reportId='r-device-'+token;
      const version=typeof batch.firmwareVersion==='string'?batch.firmwareVersion.slice(0,72):'';
      const finding={code:f.code,module,deviceId:id,firmwareVersion:version,count:hit.count,severity:hit.severity,
        firstSeen:new Date(hit.first*1000).toISOString(),lastSeen};
      reports.push({source:'device',reportId,jobId,status:'WAIT_CONFIRM',actionLevel:'needs_confirm',
        devices:[id],firmwareVersions:version?{[version]:1}:{},updatedAt:date,objectKey:row.key,
        findings:[finding],summary:'设备自诊断 · '+module+' · '+f.code});
      jobs.push({source:'device',jobId,deviceId:id,state:'WAIT_CONFIRM',watermark:date,batchIds:[]});
      hit.count=0; hit.opened=at; created++;
    }
  }
  return {fleet:{...fleet,reports,jobs,taskScan,audit:[...fleet.audit]},created,merged,unsupported};
}
