// Only the dispatching page receives device progress. A matching receipt owns the verdict.
import { h } from '../lib/ui.js';
import { sampleDownload, disclosure, liveMetrics, timingView, healthView } from './fleet-metrics.js?v=20261222c';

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
    if (final) note=ok?'':failed && ['unarmed','rejected'].includes(v.outcome) ? failed : v.summary;
    else if (failed) note=failed;
    else if (warning) note=warning;
    else if (track?.failure) note=tr('等待回执确认原因，请勿重复下发。','Awaiting receipt. Do not resend.');
    else if (phase==='send' && track.uncertain) note=tr('未收到下发应答，设备可能已开始升级。请勿重复下发，等待回执。','No acknowledgement. Do not resend. Waiting for receipt.');
    else if (trialWaiting) note=tr('试运行结果尚未返回。请核查设备在线状态和实际版本，勿重复下发。','Trial result pending. Check connectivity and installed version. Do not resend.');
    else if (boundary && stalled) note=tr('进度暂未更新，等待安装状态。请勿重复下发。','No progress change. Awaiting installation status. Do not resend.');
    else if (stalled) note=tr('进度暂未更新，请检查网络。请勿重复下发。','No update. Check network. Do not resend.');
    else if (phase==='trial') note=tr('试运行约 2 分钟','Trial takes about 2 min');
    else if (phase==='receipt') note=tr('等待设备回执，请勿重复下发。','Waiting for receipt. Do not resend.');
    else if (phase==='install') note=tr('请保持供电','Keep power connected');
    else if (pos<index('download') && age>=12000) note=tr('等待响应，请检查网络','Check network');
    const measured=!final && !failed && !track?.failure && Number.isFinite(pct) && pct>=0 && pct<=100;
    const tone=ok?'ready':final || failed || track?.failure?'issue':issue?'waiting':'testing';
    const icon=ok?'check':issue?'exclamation':phase==='download'&&!boundary?'arrow-down':'clock';
    const meta=[
      final && v.firmwareVersion ? tr('实际版本 ','Installed ')+v.firmwareVersion+(v.deviceBuildType?' · '+v.deviceBuildType:''):null,
      final && Number.isInteger(v.bootAttempts)?tr('启动 ','Boots ')+v.bootAttempts+tr(' 次',''):null,
      (final || compact) && Number.isFinite(start) && (!final || end>=start) ?
        tr('耗时 ','Elapsed ')+elapsed((end||failed&&track.updated||now)-start):null,
    ].filter(Boolean).join(' · ');
    const stages=[['download','下载','Download'],['install','安装','Install'],['trial','试运行','Trial'],['receipt','回执','Receipt']];
    return [
      h('div',{class:'ft-head fw-'+tone},
        compact?null:measured?
          h('div',{class:'ft-ring',role:'progressbar','aria-label':title,'aria-valuenow':pct,
            style:{'--ft-pct':pct+'%'}},h('b',{},pct+'%')):
          h('div',{class:'ft-icon','aria-hidden':'true'},h('i',{class:'fa-solid fa-'+icon})),
        h('div',{class:'ft-info'},
          h('strong',{role:'status'},title,compact && measured?' · '+pct+'%':null),
          meta?h('div',{class:'ft-meta'},meta):null,
          !final && track && !compact?liveMetrics(track,tr,now):null,
          !issue && note && !compact?h('div',{class:'ft-meta'},note):null)),
      issue && note?h('div',{class:'ft-warning',role:'alert'},note):null,
      final && !compact && detailState?h('div',{class:detailState==='error'?'ft-warning':'fw-muted'},
        detailState==='loading'?tr('读取健康数据…','Loading health…'):tr('健康数据读取失败，请重新打开','Reopen to retry health data')):null,
      final && detail ? healthView(detail,tr,compact):null,
      final && !compact && detail ? timingView(c,v,detail.ota,tr):null,
      !compact && track && !final && pos>=index('download')?h('ol',{class:'ft-steps'},
        ...stages.map(([id,cn,en],i)=>{
          const current=id===phase, done=index(id)<pos;
          return h('li',{class:done?'done':current?(issue?'problem':'current'):'','aria-current':current?'step':null},
            h('span',{},done?h('i',{class:'fa-solid fa-check','aria-label':tr('已完成','Done')}):String(i+1)),tr(cn,en));
        })):null,
    ].filter(Boolean);
  }
  const body=h('div',{class:'ft-body'},...content());
  if (final || (compact && track?.error)) return h('div',{class:cls},body);
  const elapsedText=()=>Number.isFinite(start)?tr('已用 ','Elapsed ')+elapsed((track?.error?track.updated:Date.now())-start):'';
  const timeRows=()=>{
    const last=request?.otaChecks?.get(c?.campaignId);
    const rows=phases.map(([id,cn,en])=>{
      const active=track?.phase===id && track.phaseAt && !track.error && !track.failure;
      const ms=active?Date.now()-track.phaseAt:track?.durations?.[id];
      return Number.isFinite(ms)?[tr(cn,en),elapsed(ms)]:null;
    });
    if (track?.updated) rows.push([tr('进度更新','Updated'),new Date(track.updated).toLocaleTimeString()]);
    if (last && !warning) rows.push([tr('上次核查','Last check'),new Date(last).toLocaleTimeString()]);
    if (c?.verifyUntil) rows.push([tr('验证截至','Verify by'),new Date(c.verifyUntil).toLocaleTimeString()]);
    return rows.filter(Boolean).map(([key,value])=>h('div',{},h('span',{},key),h('strong',{},value)));
  };
  // Preserve expanded state and focus when the clock changes or MQTT pushes arrive.
  const timer=h('span',{},elapsedText());
  const stats=compact?null:h('div',{class:'ft-metrics'},...timeRows());
  const panel=compact?null:disclosure(tr('计时详情','Live times'),timer,stats,track?.showTimes);
  if (panel?.addEventListener) panel.addEventListener('toggle',()=>{
    if (track) track.showTimes=panel.open;
    if (panel.open) stats.replaceChildren(...timeRows());
  });
  if (!track?.error && typeof body.replaceChildren==='function') {
    const tick=()=>{
      if (!body.isConnected) return;
      if (!document.hidden) {
        body.replaceChildren(...content());
        if (panel) {
          timer.textContent=elapsedText();
          if (panel.open) stats.replaceChildren(...timeRows());
        }
      }
      if (!track?.error && Date.now()<start+1900000) setTimeout(tick,1000);
    };
    setTimeout(tick,1000);
  }
  return h('div',{class:cls},body,panel);
}
