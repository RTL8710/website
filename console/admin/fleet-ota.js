// Test OTA only. No polling worker or inference from transport acknowledgements.
import { logPrefix, readLog } from './diagnostic-log.js?v=20261221f';

const durationSec = 1800;
const labels = {
  confirmed:'设备已转正，实际版本一致。原故障是否修复仍需观察。',
  rolled_back:'设备已回滚，请核查试运行日志。',
  rollback_failed:'回滚失败，请立即检查设备。',
  download_failed:'设备下载候选包失败。',
  apply_failed:'设备安装候选包失败。',
  mismatch:'转正后版本与候选版本不一致，请核查构建产物。',
  crash:'验证期间检测到崩溃信号，请检查日志。',
  restarted:'转正前曾重复启动，请检查试运行日志。',
  no_boot:'未记录守卫启动次数，请核查试运行状态。',
  timeout:'验证超时，未收到回执。请核对设备在线状态及实际版本。',
  rejected:'设备拒绝测试升级，未确认安装。',
  unarmed:'未能开启验证，未发送升级命令。',
};

export function pending(c) {
  return c.verificationVersion === 1 && c.state === 'OTA_TEST';
}

export function receiptKey(c) {
  if (!/^fleet-[0-9a-f]{32}$/.test(c.campaignId)) throw Error('无效的测试任务号');
  return logPrefix(c.uuid) + 'post_ota-' + c.campaignId + '.json.gz';
}

function outcome(c, code, now, batch) {
  return {
    campaignId:c.campaignId, deviceId:c.deviceId, packageVersion:c.packageVersion,
    source:'ota-verification/v1', at:new Date(now).toISOString(), outcome:code,
    // Installation alone never resolves a reported defect or promotes the package.
    decision:'inconclusive', summary:labels[code],
    ...(batch && {receipt:receiptKey(c), otaResult:batch.otaResult, resultAt:batch.resultAt,
      firmwareVersion:batch.firmwareVersion, bootAttempts:batch.bootAttempts,
      crashDetected:batch.diagnosis?.faults?.some(f=>f.code === 'KER_FATAL_SIGNAL') || false}),
  };
}

export async function checkReceipt(c, list, get, now=Date.now(), onDetail) {
  const key = receiptKey(c);
  const start = Date.parse(c.createdAt), deadline = Date.parse(c.verifyUntil);
  if (!Number.isFinite(start) || deadline !== start + durationSec*1000) throw Error('无效验证窗口');
  const page = await list({prefix:key,maxKeys:1});
  const row = page.items.find(item => item.key === key);
  if (!row) return now >= deadline + 60000 ? outcome(c,'timeout',now) : null;
  const {verdict,detail}=await verifyBatch(c,row,get,now,start,deadline);
  onDetail?.(detail);
  return verdict;
}

// The event handler can settle a campaign while the browser is closed. Re-open only
// its canonical receipt on demand, with the same identity and time checks as live OTA.
export async function readTestDetail(c,v,get) {
  const key=receiptKey(c), start=Date.parse(c.createdAt), deadline=Date.parse(c.verifyUntil);
  if (!Number.isFinite(start) || deadline!==start+durationSec*1000 || v.receipt!==key ||
      v.campaignId!==c.campaignId) throw Error('Invalid receipt reference');
  const {verdict,detail}=await verifyBatch(c,{key},get,Date.now(),start,deadline);
  for (const field of ['outcome','resultAt','firmwareVersion','bootAttempts','otaResult'])
    if (v[field]!==verdict[field]) throw Error('Receipt changed');
  return detail;
}

async function verifyBatch(c,row,get,now,start,deadline) {
  const b = await readLog(c.uuid,row,get);
  if (b.campaignId !== c.campaignId || b.sessionId !== c.campaignId ||
      b.reason !== 'post_ota' || b.candidateVersion !== c.packageVersion ||
      typeof b.firmwareVersion !== 'string' || !b.firmwareVersion ||
      !Number.isInteger(b.bootAttempts) || b.bootAttempts < 0 ||
      !Number.isSafeInteger(b.resultAt) || b.resultAt*1000 < start-60000 ||
      b.resultAt*1000 > Math.min(deadline,now)+60000 ||
      !['confirmed','rolled_back','rollback_failed','apply_failed','download_failed'].includes(b.otaResult))
    throw Error('回执与本次任务不匹配');
  let code = b.otaResult;
  if (code === 'confirmed') {
    if (b.firmwareVersion !== c.packageVersion) code = 'mismatch';
    else if (b.diagnosis?.faults?.some(f=>f.code === 'KER_FATAL_SIGNAL')) code = 'crash';
    else if (b.bootAttempts > 1) code = 'restarted';
    else if (b.bootAttempts === 0) code = 'no_boot';
  }
  return {verdict:outcome(c,code,now,b),
    detail:{health:b.diagnosis?.health,ota:b.diagnosis?.otaMetrics}};
}

export function recordVerdict(fleet,c,v) {
  if (!pending(c) || !v || c.campaignId !== v.campaignId ||
      fleet.verdicts.some(old => old.campaignId === c.campaignId)) return false;
  c.state = v.outcome === 'confirmed' ? 'SUMMARY' : 'ROLLBACK_OR_HOLD';
  fleet.verdicts.push(v);
  return true;
}

export async function dispatchTest({candidate,deviceId,uuid,actor,signed,send,register,finish,live,step=()=>{}}) {
  const version = candidate.packageVersion;
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,71}$/.test(version)) throw Error('候选版本格式错误');
  const rpc = async (method,params) => {
    if (!live()) throw Error('当前页面或账号已切换');
    const response = await send(uuid,method,params);
    if (!live()) throw Error('当前页面或账号已切换');
    return response;
  };
  step('check');
  const info = await rpc('getLogShipCommand',{logShipService:{}});
  const grant = info?.params?.logShipService;
  if (+info?.status !== 1123 || grant?.otaVerificationVersion !== 1)
    throw Error('测试机需先安装支持 OTA 验证的基础固件');
  if (grant.mode !== 'off') throw Error('已有诊断任务，请先停止或等待结束');
  const now = Date.now();
  const c = {
    campaignId:'fleet-'+crypto.randomUUID().replaceAll('-',''), verificationVersion:1,
    reportId:candidate.reportId, packageVersion:version, objectKey:candidate.objectKey,
    deviceId, uuid, targets:[deviceId], actor, mode:'manual', state:'OTA_TEST',
    command:'setRemoteOtaServiceCommand', createdAt:new Date(now).toISOString(),
    verifyUntil:new Date(now+durationSec*1000).toISOString(),
  };
  receiptKey(c);
  step('register',c);
  await register(c);
  step('arm',c); // conditional write must succeed before any device change
  const control = params=>rpc('setLogShipCommand',{logShipService:{sessionId:c.campaignId,...params}});
  const stop = () => control({action:'stop'}).catch(()=>{}); // scoped, expires independently
  try {
    const armed = await control({action:'start',mode:'ota_diag',durationSec,candidateVersion:version,
      modules:['ota','crash'],minLevel:'warning'});
    const s = armed?.params?.logShipService;
    if (+armed?.status !== 1124 || s?.accepted !== true || s.mode !== 'ota_diag' ||
        s.sessionId !== c.campaignId || !(s.remainingSec > 0)) throw Error('设备未授权本次验证');
  } catch (err) {
    await stop();
    await finish(c,outcome(c,'unarmed',Date.now()));
    throw err;
  }
  // An ambiguous transport error must not cancel the grant or trigger a second OTA.
  let resp;
  step('send',c);
  try {
    resp = await rpc(c.command,{remoteOtaService:{
      upgradeMode:'normal', upgradeType:'AHS', upgradeFileUrl:signed, upgradeDeviceType:'smartRobot',
      upgradeDeviceVersion:version, upgradeDevicePartion:'system', upgradeDescribe:'fleet candidate '+version,
      upgradeOther:c.campaignId,
    }});
  } catch (_) { return false; }
  if (resp?.status == null) return false;
  if (+resp.status !== 1055) {
    await stop();
    await finish(c,outcome(c,'rejected',Date.now()));
    throw Error('设备拒绝远程 OTA，状态码 '+resp.status);
  }
  return true;
}

// Share this compare-and-swap path with the S3 receipt handler. A retry replays
// only verified evidence for the same test, never the old index or an OTA RPC.
export async function reconcileReceipts(snapshot, results, {actor, read, write, allowed}) {
  for (let attempt=0; ; attempt++) {
    const {fleet,etag}=snapshot;
    if (!etag || !allowed(fleet)) throw Error('Missing index version or permission');
    const next={...fleet,campaigns:fleet.campaigns.map(c=>({...c})),
      verdicts:[...(fleet.verdicts || [])],audit:[...(fleet.audit || [])]};
    const before=next.verdicts.length;
    for (const {campaign,verdict} of results) {
      const c=next.campaigns.find(item=>item.campaignId===campaign.campaignId);
      if (!c || !pending(c)) continue;
      if (['uuid','deviceId','createdAt','verifyUntil','packageVersion','objectKey'].some(k=>c[k]!==campaign[k]))
        throw Error('Campaign binding changed');
      if (recordVerdict(next,c,verdict))
        next.audit.push({actor,action:'ota-verification',target:c.campaignId,detail:verdict.outcome,at:new Date().toISOString()});
    }
    if (next.verdicts.length===before) return {...snapshot,written:false};
    try {
      const saved=await write(next,etag);
      return {fleet:next,etag:saved,written:true};
    } catch (err) {
      if (attempt>=2 || !([409,412].includes(err?.$metadata?.httpStatusCode) ||
          /^S3 PUT (409|412):/.test(err.message))) throw err;
      snapshot=await read();
      if (snapshot.etag===etag) throw err;
    }
  }
}
