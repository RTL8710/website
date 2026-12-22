// Only the dispatching page receives device progress. A matching receipt owns the verdict.
import { h } from '../lib/ui.js';
import { sampleDownload, liveMetrics, timingView, healthView } from './fleet-metrics.js?v=20261222b';

const phases = [
  ['prepare','准备升级包','Prepare package'],
  ['check','检查设备连接','Check connection'],
  ['register','登记测试任务','Register test'],
  ['arm','开启 OTA 验证','Arm verification'],
  ['send','发送升级指令','Send command'],
  ['download','下载升级包','Download'],
  ['install','备份与安装','Backup and install'],
  ['trial','重启与试运行','Restart and trial'],
  ['receipt','核对升级回执','Verify receipt'],
];
const index = key => phases.findIndex(([id])=>id===key);
export function advance(track,phase,progress=null) {
  if (index(phase)<index(track.phase)) return;
  if (track.phase===phase && (progress===track.progress || progress<track.progress)) return;
  const now=Date.now();
  if (phase!==track.phase) {
    if (track.phase && track.phaseAt && index(phase)===index(track.phase)+1)
      (track.durations ??= {})[track.phase]=now-track.phaseAt;
    track.phaseAt=now;
  }
  Object.assign(track,{phase,progress,updated:now});
}

export function updateTransfer(track,data) {
  const p=data?.params?.remoteOtaStatus;
  if (data?.method!=='updateRemoteOtaStatusCommand' || !p || !track.sent ||
      track.uuid!==data.deviceUuid || track.failure || track.phase==='trial' ||
      (p.campaignId && p.campaignId!==track.id) || (p.type && p.type!=='system')) return;
  if (p.status===5) {
    track.failure=true;
    track.updated=Date.now();
    return;
  }
  if (!Number.isFinite(p.progress) || p.progress<0 || p.progress>100) return;
  if (p.status===4 && index(track.phase)<=index('download')) {
    if (!track.downloadBoundary) sampleDownload(track,p);
    // Older firmware can inherit COMPLETE/100 for the entire next transfer.
    // Keep the last measured value separate from the unverified boundary.
    if (p.progress===100) {
      if (track.downloadBoundary) return;
      if (track.phase!=='download') advance(track,'download');
      track.downloadBoundary=true;
      track.updated=Date.now();
    } else {
      if (track.downloadBoundary && (track.progress>0 || !p.progress)) return;
      track.downloadBoundary=false;
      advance(track,'download',p.progress);
    }
  }
  if ([1,2,3].includes(p.status)) advance(track,'install',p.progress);
  if (p.status===6) advance(track,'trial');
}

function elapsed(ms) {
  const sec=Math.floor(Math.max(0,ms)/1000);
  return [Math.floor(sec/60),sec%60].map(v=>String(v).padStart(2,'0')).join(':');
}

export function transferView({track,c,v,zh,compact=false,warning,request,detail,detailState}) {
  const tr=(cn,en)=>zh?cn:en;
  const start=c?Date.parse(c.createdAt):track?.start;
  const end=v && (v.resultAt*1000 || Date.parse(v.at));
  const final=!!v, ok=v?.outcome==='confirmed';
  const cls='ft-flow'+(compact?' ft-compact':'');
  function content() {
    const now=Date.now(), age=now-(track?.updated || start);
    const phase=track?.phase || 'receipt';
    const pos=index(phase);
    const boundary=phase==='download' && track.downloadBoundary;
    const unknown=boundary && !track.progress && !(track.download?.total>0 && track.download.b===track.download.total);
    const pct=boundary || (phase==='download' && !track.progress) ? null : track?.progress;
    const lastCheck=request?.otaChecks?.get(c?.campaignId);
    const failed=track?.error;
    const trialWaiting=phase==='trial' && age>=150000;
    const stalled=age>=30000 && ['download','install','send'].includes(phase);
    const issue=final?!ok:!!(failed || track?.failure || warning || trialWaiting || stalled || (track?.uncertain && phase==='send'));
    const title=final ? (ok?tr('升级成功 · 已转正','Upgrade confirmed')
        : v.outcome==='rolled_back'?tr('升级已回滚','Rolled back')
        : v.outcome==='timeout'?tr('验证超时','Verification timed out')
        : tr('升级结果需核查','Check result'))
      : track?.failure ? tr('设备报告升级失败','Device reported failure')
      : trialWaiting ? tr('等待升级回执','Awaiting receipt')
      : unknown ? tr('下载进度待确认','Download progress unverified')
      : boundary ? tr('等待安装确认','Waiting for installation')
      : phase==='send' && track?.accepted ? tr('设备已受理','Command accepted')
      : tr(phases[pos][1],phases[pos][2])+(failed?tr('失败',' failed'):'');
    let note='';
    if (final) note=failed && ['unarmed','rejected'].includes(v.outcome) ? failed : v.summary;
    else if (failed) note=failed;
    else if (warning) note=warning;
    else if (track?.failure) note=tr('等待回执确认原因，请勿重复下发。','Awaiting receipt. Do not resend.');
    else if (phase==='send' && track.uncertain) note=tr('未收到下发应答，设备可能已开始升级。请勿重复下发，等待回执。','No acknowledgement. Do not resend. Waiting for receipt.');
    else if (trialWaiting) note=tr('试运行结果尚未返回。请核查设备在线状态和实际版本，勿重复下发。','Trial result pending. Check connectivity and installed version. Do not resend.');
    else if (boundary && stalled) note=tr('进度暂未更新，等待安装状态。请勿重复下发。','No progress change. Awaiting installation status. Do not resend.');
    else if (unknown) note=tr('设备已响应，下载比例暂不可靠。收到安装状态后会自动更新。','Device responded. The download percentage is unreliable. Waiting for installation status.');
    else if (boundary) note=tr('设备已报告下载结束，尚未收到安装状态。','Download reported complete. Awaiting installation status.');
    else if (stalled) note=tr('进度暂未更新，请检查设备网络。仍在等待回执，请勿重复下发。','No recent update. Check connectivity and wait for the receipt.');
    else if (phase==='trial') note=tr('固件已写入。设备重启后通常需试运行约 2 分钟，收到回执后确认结果。','Firmware written. Allow about 2 minutes after restart for trial verification.');
    else if (phase==='receipt') note=tr('任务已登记，等待设备回执。如已下发，请勿重复操作。','Registered. Awaiting device receipt. Do not resend.');
    else if (phase==='send' && track.accepted) note=tr('设备已受理，等待下载进度。','Accepted. Waiting for download progress.');
    else if (phase==='download') note=track.download?
      tr('剩余时间按平均速度估算，仅包含下载。','ETA uses average speed and covers download only.'):
      tr('仅显示设备上报的进度，暂无速度数据。','Device progress only. Speed unavailable.');
    else if (phase==='install') note=tr('正在处理固件，请保持供电。','Keep the device powered on.');
    else if (age>=12000) note=tr('仍在等待响应，请检查网络。','Waiting for a response. Check the network.');
    const showBar=!final && !failed && !track?.failure && Number.isFinite(pct);
    const stepOffset=pos>=index('download') ? index('download') : 0;
    const tone=ok?'ready':final || failed || track?.failure?'issue':issue || boundary?'waiting':'testing';
    const ageText=age<1000?tr('刚刚','just now'):age<60000?
      Math.floor(age/1000)+tr(' 秒前','s ago'):elapsed(age)+tr(' 前',' ago');
    return [
      h('div',{class:'fw-between ft-head fw-'+tone},
        h('strong',{role:'status'},title),
        showBar?h('strong',{},pct+'%'):null),
      showBar?h('progress',{max:100,value:pct,'aria-label':title}):null,
      !final && track?liveMetrics(track,tr,now):null,
      note?h('div',{class:issue?'ft-warning':'fw-muted',role:issue?'alert':null},note):null,
      !compact && final && v.firmwareVersion?h('div',{class:'fw-between fw-muted'},
        h('span',{},tr('实际版本 ','Installed version ')+v.firmwareVersion),
        Number.isInteger(v.bootAttempts)?h('span',{},tr('启动次数 ','Boot attempts ')+v.bootAttempts):null):null,
      final && !compact && detailState?h('div',{class:detailState==='error'?'ft-warning':'fw-muted'},
        detailState==='loading'?tr('正在读取健康快照…','Loading health snapshots…'):
          tr('暂时无法读取健康快照，请重新打开结果重试。','Cannot read health snapshots. Reopen to retry.')):null,
      final && !compact && detail ? timingView(c,v,detail.ota,tr):null,
      final && detail ? healthView(detail,tr,compact):null,
      !compact && track && !final?h('ol',{class:'ft-steps'+(stepOffset?' ft-stages':'')},
        ...(stepOffset?phases.slice(stepOffset):phases.slice(0,index('download'))).map(([id,cn,en],i)=>{
          const current=id===phase, done=i+stepOffset<pos;
          const ms=current && track.phaseAt && !failed && !track.failure ? now-track.phaseAt : track.durations?.[id];
          return h('li',{class:done?'done':current?(issue?'problem':'current'):'','aria-current':current?'step':null},
            h('span',{},done?'✓':String(i+1)),tr(cn,en),Number.isFinite(ms)?h('small',{},elapsed(ms)):null);
        })):null,
      !compact && !final && stepOffset?h('div',{class:'fw-muted'},tr('阶段计时按本页收到的消息估算，最终以回执为准。','Live times use message arrival. Receipt measurements take precedence.')):null,
      h('div',{class:'fw-between fw-muted'},
        Number.isFinite(start) && (!final || end>=start) ? h('span',{},(c?tr('登记后耗时 ','Since registration '):tr('已耗时 ','Elapsed '))+elapsed((end||failed&&track.updated||now)-start)):null,
        !final && !failed && track?h('span',{},tr('进度变化 ','Progress changed ')+ageText):null,
        !compact && c && !final?h('span',{},tr('验证截至 ','Verify by ')+new Date(c.verifyUntil).toLocaleTimeString()):null),
      !compact && !final && lastCheck && !warning?h('div',{class:'fw-muted'},
        tr('上次核查 ','Last checked ')+new Date(lastCheck).toLocaleTimeString()+tr(' · 暂无回执',' · No receipt yet')):null,
    ].filter(Boolean);
  }
  const body=h('div',{class:'ft-body'},...content());
  // Update just this view. Do not rebuild the page, move focus or issue network requests.
  if (!final && !track?.error && typeof body.replaceChildren==='function') {
    const tick=()=>{
      if (!body.isConnected) return;
      if (!document.hidden) body.replaceChildren(...content());
      if (!track?.error && Date.now()<start+1900000) setTimeout(tick,1000);
    };
    setTimeout(tick,1000);
  }
  return h('div',{class:cls},body);
}
