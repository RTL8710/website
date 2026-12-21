// Only the dispatching page receives device progress. A matching receipt owns the verdict.
import { h } from '../lib/ui.js';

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
  if (track.phase===phase && progress<track.progress) return;
  Object.assign(track,{phase,progress,updated:Date.now()});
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
  if (p.status===4) advance(track,'download',p.progress);
  if ([1,2,3].includes(p.status)) advance(track,'install',p.progress);
  if (p.status===6) advance(track,'trial');
}

function elapsed(ms) {
  const sec=Math.floor(Math.max(0,ms)/1000);
  return [Math.floor(sec/60),sec%60].map(v=>String(v).padStart(2,'0')).join(':');
}

export function transferView({track,c,v,zh,compact=false,warning}) {
  const tr=(cn,en)=>zh?cn:en;
  const start=c?Date.parse(c.createdAt):track?.start;
  const end=v && (v.resultAt*1000 || Date.parse(v.at));
  const final=!!v, ok=v?.outcome==='confirmed';
  const cls='ft-flow'+(compact?' ft-compact':'');
  function content() {
    const now=Date.now(), age=now-(track?.updated || start);
    const phase=track?.phase || 'receipt';
    const pos=index(phase);
    const pct=track?.progress;
    const failed=track?.error;
    const stalled=age>=30000 && ['download','install','send'].includes(phase);
    const issue=final?!ok:!!(failed || track?.failure || warning || stalled || (track?.uncertain && phase==='send'));
    const title=final && !failed ? (ok?tr('升级成功 · 已转正','Upgrade confirmed'):tr('升级结果需核查','Check result'))
      : phase==='send' && track?.accepted ? tr('设备已受理','Command accepted')
      : tr(phases[pos][1],phases[pos][2])+(failed?tr('失败',' failed'):'');
    let note='';
    if (final) note=failed || v.summary;
    else if (failed) note=failed;
    else if (warning) note=warning;
    else if (track?.failure) note=tr('设备报告升级失败，等待回执确认原因。','Device reported failure. Awaiting receipt.');
    else if (phase==='send' && track.uncertain) note=tr('未收到下发应答，设备可能已开始升级。请勿重复下发，等待回执。','No acknowledgement. Do not resend. Waiting for receipt.');
    else if (stalled) note=tr('进度暂未更新，请检查设备网络。仍在等待回执，请勿重复下发。','No recent update. Check connectivity and wait for the receipt.');
    else if (phase==='trial') note=tr('安装完成，等待重启与试运行回执。期间可能短暂离线。','Installed. Reconnection and trial confirmation pending.');
    else if (phase==='receipt') note=tr('任务已登记，等待设备回执。如已下发，请勿重复操作。','Registered. Awaiting device receipt. Do not resend.');
    else if (phase==='send' && track.accepted) note=tr('设备已受理，等待下载进度。','Accepted. Waiting for download progress.');
    else if (phase==='download') note=tr('下载进度由设备上报，安装进度单独计算。','Device download progress. Installation is tracked separately.');
    else if (phase==='install') note=tr('正在处理固件，请保持供电。','Keep the device powered on.');
    else if (age>=12000) note=tr('仍在等待响应，请检查网络。','Waiting for a response. Check the network.');
    const showBar=!final && !failed && !track?.failure && Number.isFinite(pct);
    const tone=issue?'issue':ok?'ready':'testing';
    return [
      h('div',{class:'fw-between ft-head fw-'+tone},
        h('strong',{role:'status'},title),
        showBar?h('strong',{},pct+'%'):null),
      showBar?h('progress',{max:100,value:pct,'aria-label':title}):null,
      note?h('div',{class:issue?'ft-warning':'fw-muted',role:issue?'alert':null},note):null,
      !compact && track && !final?h('ol',{class:'ft-steps'},...phases.map(([id,cn,en],i)=>
        h('li',{class:i<pos?'done':i===pos?(issue?'problem':'current'):'','aria-current':i===pos?'step':null},
          h('span',{},i<pos?'✓':String(i+1)),tr(cn,en)))):null,
      h('div',{class:'fw-between fw-muted'},
        Number.isFinite(start) && (!final || end>=start) ? h('span',{},(c?tr('登记后耗时 ','Since registration '):tr('已耗时 ','Elapsed '))+elapsed((end||failed&&track.updated||now)-start)):null,
        !final && !failed && track?h('span',{},tr('最近更新 ','Updated ')+elapsed(age)+tr(' 前',' ago')):null,
        !compact && c && !final?h('span',{},tr('验证截至 ','Verify by ')+new Date(c.verifyUntil).toLocaleTimeString()):null),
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
