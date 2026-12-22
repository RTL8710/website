// Per-region operations ledger. Reports and OTA verdicts stay owned by fleet-state.
const key='public/diagnostics/fleet-state/operations.json';
export const emptyOps=()=>({schema:'fleet-ops/v1',tickets:{},cases:[]});
export async function readOps(get,list) {
  if (list) {
    const {items}=await list({prefix:key,maxKeys:1});
    if (!items.some(o=>o.key===key)) return {data:emptyOps(),create:true};
  }
  let bytes,etag;
  try { bytes=await get({key,onETag:v=>{etag=v;}}); }
  catch(e){
    if (/^S3 GET 404:/.test(e.message) && !/NoSuchBucket/.test(e.message)) return {data:emptyOps(),create:true};
    throw e;
  }
  const data=JSON.parse(new TextDecoder().decode(bytes));
  if (!etag || data?.schema!=='fleet-ops/v1' || !data.tickets || typeof data.tickets!=='object' ||
      Array.isArray(data.tickets) || !Object.values(data.tickets).every(t=>Array.isArray(t?.events) && t.events.every(e=>e?.action && Number.isFinite(e.at))) ||
      !Array.isArray(data.cases) || data.cases.some(c=>typeof c?.solution!=='string')) throw Error('Invalid operations ledger');
  return {data,etag};
}
export async function saveOps(snapshot,data,put) {
  if (!snapshot.create && !snapshot.etag) throw Error('Missing version');
  const result=await put({key,contentType:'application/json',body:new Blob([JSON.stringify(data)],{type:'application/json'}),
    ...(snapshot.create?{ifNoneMatch:'*'}:{ifMatch:snapshot.etag})});
  if (!result.etag) throw Error('Missing ETag');
  return {data,etag:result.etag};
}
const idOf=(device,code)=>JSON.stringify([device,code]);
const stamp=t=>Date.parse(t)||0;
const atOf=(r,f)=>stamp(f.lastSeen)||stamp(r.range?.to)||stamp(r.updatedAt);
const transitions={take:'support',transfer:'engineering',ignore:'ignored',recover:'recovered',close:'closed',reopen:'reopened'};
function decision(t) {return t?.events.findLast(e=>Object.hasOwn(transitions,e.action));}
export function closedAt(ops,device,code) {
  const events=ops.tickets[idOf(device,code)]?.events;
  return events?.reduce((floor,e)=>Math.max(floor,e.action==='close'?e.at:e.once?e.seen:0),0)||0;
}
export function ignored(ops,device,code,at) {
  const e=decision(ops.tickets[idOf(device,code)]);
  return e?.action==='ignore' && (e.once ? at<=e.seen : !e.until || at<e.until);
}
function pairs(r) {
  return (r.findings||[]).filter(f=>f?.code && f.code!=='HEALTHY').flatMap(f=>
    (f.deviceId?[f.deviceId]:r.devices||[]).filter(Boolean).map(device=>({device,f})));
}
export function finished(ops,r,now=Date.now()) {
  const items=pairs(r);
  return items.length>0 && items.every(({device,f})=>{
    const ticket=ops.tickets[idOf(device,f.code)];
    const once=ticket?.events.findLast(e=>e.action==='ignore' && e.once);
    if (once && atOf(r,f)<=once.seen && !ticket.events.some(e=>
        e.action==='reopen' && e.at>=once.at && e.reportId===r.reportId)) return true;
    const lastClose=ticket?.events.findLast(e=>e.action==='close');
    if (lastClose && atOf(r,f)<=lastClose.at && !ticket.events.some(e=>
        e.action==='reopen' && e.at>=lastClose.at && e.reportId===r.reportId)) return true;
    return !decision(ticket)?.once && ignored(ops,device,f.code,now);
  });
}

// Approval authorizes a fix. A connection or camera symptom alone does not imply a firmware defect.
function route(f) {
  if (f.code==='HW_NET_DNS_FAIL' || f.dnsFailure) return 'dns';
  if (/^(REMOTE_MQTT_CONNECT_FAIL|MQTT_INTERRUPTED|HW_NET_UNREACHABLE)$/.test(f.code)) return 'network';
  if (/^(HW_CAMERA_|KER_CAMERA_DRIVER$|KER_VI_TIMEOUT$|CAM_INIT_FAIL$|CAM_HAL_START_FAIL$)/.test(f.code)) return 'camera';
  return 'software';
}
export function taskStage(stage,row) {
  if (!row || !['review','need_pkg','ready','done'].includes(stage.key)) return stage;
  if (['ignored','closed'].includes(row.stage)) return stage;
  if (['observing','recovered','verify'].includes(row.stage))
    return {key:'recheck',label:'待复查',row};
  if (stage.key==='ready' || stage.key==='done') return stage;
  if (row.stage==='support' || (row.route!=='software' && row.stage!=='engineering'))
    return {key:'triage',label:'待排查',row};
  return {...stage,row};
}

// Reconstruct from current evidence rather than manufacturing a recovery on a quiet device.
export function tickets(fleet,ops,now=Date.now()) {
  const map=new Map();
  for (const r of fleet.reports) for (const {device,f} of pairs(r)) {
    const id=idOf(device,f.code),events=ops.tickets[id]?.events||[];
    if (r.status==='REJECTED' && !events.length) continue;
    if (!events.length && !['error','critical','fatal'].includes(f.severity) && r.source!=='device') continue;
    const seen=atOf(r,f),old=map.get(id);
    const dismissed=events.findLast(e=>e.once);
    const hits=Number(f.count)||1;
    const samePeriod=!dismissed || !old || (old.seen<=dismissed.seen)===(seen<=dismissed.seen);
    const prior=samePeriod ? old?.count||0 : 0;
    if (old && old.seen>=seen) {
      if (samePeriod) old.count+=hits;
      continue;
    }
    map.set(id,{id,device,code:f.code,f,r,events,seen,count:prior+hits,
      version:f.firmwareVersion||Object.keys(r.firmwareVersions||{})[0]||''});
  }
  for (const row of map.values()) {
    const {r,device,seen,events}=row,e=decision(row);
    const tests=fleet.campaigns.filter(c=>c.reportId===r.reportId && (c.uuid||c.deviceId)===device)
      .sort((a,b)=>stamp(b.createdAt)-stamp(a.createdAt));
    const test=tests[0],v=test && fleet.verdicts.find(v=>v.campaignId===test.campaignId);
    const verified=Number(v?.resultAt)*1000||stamp(v?.at);
    row.test=test;row.verdict=v;
    row.route=route(row.f);
    const mqtt=fleet.taskScan?.mqtt?.['d:'+device];
    const connected=['REMOTE_MQTT_CONNECT_FAIL','MQTT_INTERRUPTED'].includes(row.code) &&
      mqtt?.connected===true && mqtt.at>=seen+60000;
    if (connected) row.connectedAt=mqtt.at;
    let stage=e?transitions[e.action]:r.status==='APPROVED' && row.route==='software'?'engineering':'new';
    if (e?.once && seen>e.seen) stage='reopened';
    if ((!e || e.action==='take' && mqtt?.at>e.at) && connected && row.f.count<=2 &&
        !['critical','fatal'].includes(row.f.severity)) stage='observing';
    if (e?.action==='ignore' && !e.once && e.until && now>=e.until) stage='reopened';
    if (['closed','recovered'].includes(stage) && seen>e.at) stage='reopened';
    if (test && ['OTA_TEST','OBSERVE_POST'].includes(test.state)) stage='testing';
    else if (test && Math.max(verified||0,stamp(test.createdAt))>(e?.at||0)) {
      if (test.state==='SUMMARY' && v?.outcome==='confirmed') stage=seen>verified?'reopened':'verify';
      else if (test.state==='ROLLBACK_OR_HOLD') stage='issue';
    }
    row.stage=stage;
    row.draft=ops.cases.find(c=>c.ticket===row.id && c.status==='draft');
  }
  return [...map.values()].sort((a,b)=>b.seen-a.seen);
}

export function available(row) {
  if (row.stage==='testing') return ['note'];
  if (row.stage==='ignored') return ['reopen','note'];
  if (row.stage==='closed') return ['reopen','note',...(row.draft?['publish','reject']:['draft'])];
  if (row.stage==='recovered') return ['close','reopen','ignore','note'];
  if (row.stage==='observing') return ['recover','ignore','transfer','reopen','note'];
  return [...(row.stage==='support'?[]:['take']),...(row.stage==='engineering'?[]:['transfer']),
    'note','recover','ignore'];
}

export function change(ops,row,input,actor,now=Date.now()) {
  const {action,hours}=input,note=String(input.note||'').trim();
  if (!actor || !available(row).includes(action) || (action!=='take' && !note) || note.length>1200)
    throw Error('Invalid action or note');
  const {id,device,code,version,r}=row;
  const event={action,actor,at:now,note,reportId:r.reportId,version,objectKey:r.objectKey,
    campaignId:row.test?.campaignId,seen:row.seen};
  if (action==='ignore') {
    if (![-1,0,1,24,168].includes(hours)) throw Error('Invalid duration');
    if (hours===-1) {
      if (!Number.isFinite(row.seen) || row.seen<=0) throw Error('Missing occurrence timestamp');
      event.once=true;
      // Older consoles understand only 'until'. Never let a single dismissal look permanent.
      event.until=row.seen+1;
    }
    else event.until=hours?now+hours*3600000:0;
  }
  let cases=ops.cases;
  if (action==='draft') {
    const item={ticket:id,id:crypto.randomUUID(),code,model:row.model||'',version,title:input.title||code,
      solution:note,at:new Date(now).toISOString(),author:actor,status:'draft'};
    cases=[item,...cases];
  }
  if (action==='publish'||action==='reject'){
    cases=cases.map(c=>c===row.draft?{...c,status:action==='publish'?'published':'rejected',
      reviewer:actor,reviewedAt:new Date(now).toISOString()}:c);
  }
  return {...ops,cases,tickets:{...ops.tickets,[id]:{device,code,events:[...row.events,event]}}};
}
