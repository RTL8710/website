// A sample is tied to the OTA worker's monotonic clock. MQTT arrival times only
// govern freshness. Delayed, repeated and reordered frames must not invent speed.
import { h } from '../lib/ui.js';

const bounded=(n,max)=>Number.isSafeInteger(n) && n>=0 && n<=max;
const duration=n=>bounded(n,1800000);
export function sampleDownload(track,p,now=Date.now()) {
  const {downloadBytes:b,totalBytes:total,downloadMs:ms}=p;
  if (!track.id || p.campaignId!==track.id || !duration(ms) ||
      !bounded(b,Number.MAX_SAFE_INTEGER) || !bounded(total,Number.MAX_SAFE_INTEGER) ||
      (total && b>total)) return;
  const prev=track.download;
  if (prev && (prev.b>b || prev.ms>ms || (prev.ms===ms && prev.b===b))) return;
  const moved=!prev || b>prev.b;
  const lastMs=moved?ms:prev.lastMs;
  track.download={b,total,ms,lastMs,at:moved?now:prev.at};
  if (moved && b) track.updated=now;
}

function bytes(n) {
  if (n<1024) return n+' B';
  if (n<1048576) return +(n/1024).toFixed(1)+' KiB';
  return +(n/1048576).toFixed(2)+' MiB';
}
function time(ms) {
  const sec=Math.floor(ms/1000);
  return [Math.floor(sec/60),sec%60].map(n=>String(n).padStart(2,'0')).join(':');
}
function stat(label,value) {
  return h('div',{},h('span',{},label),h('strong',{},value));
}

export function liveMetrics(track,tr,now) {
  const d=track.download;
  if (!d || track.downloadBoundary || track.phase!=='download' || track.failure || track.error) return null;
  const moving=d.ms>=1000 && d.b>0 && now-d.at<8000 && d.ms-d.lastMs<8000;
  const rate=moving ? d.b*1000/d.ms : null;
  const eta=rate && d.total>d.b ? Math.ceil((d.total-d.b)/rate) : null;
  const size=d.total && d.b>=1048576 ? +(d.b/1048576).toFixed(1)+' / '+bytes(d.total) : bytes(d.b);
  return h('div',{class:'ft-live'},
    h('div',{class:'ft-data'},h('span',{},size),
      rate?h('span',{title:tr('平均下载速度','Average speed')},bytes(Math.round(rate))+'/s'):null),
    eta ? h('span',{class:'ft-eta'},tr('下载预计剩余 ','Download ETA '),h('b',{},
      eta>=3600?Math.ceil(eta/60)+tr(' 分钟',' min'):time(eta*1000))):null);
}

export function disclosure(title,info,body,open=false) {
  return h('details',{class:'ft-section',open},
    h('summary',{},h('strong',{},title),info,h('i',{class:'fa-solid fa-chevron-down','aria-hidden':'true'})),
    body);
}

function since(start,end) {
  const ms=end-start;
  return Number.isFinite(start) && Number.isFinite(end) && duration(ms)?ms:null;
}

export function timingView(c,v,m,tr) {
  const registered=Date.parse(c?.createdAt), settled=Date.parse(v.at);
  const epoch=n=>bounded(n,9999999999)?n*1000:NaN;
  const result=epoch(v.resultAt), boot=epoch(m?.bootAt), written=epoch(m?.writtenAt);
  const first=epoch(m?.before?.sampledAt);
  const ordered=registered-60000<=first && first<=written && written<=boot && boot<=result && result<=registered+1860000;
  const rows=[
    [tr('登记至下载','Dispatch'),since(registered,first)],
    [tr('下载','Download'),m?.downloadMs],
    [tr('备份与安装','Install'),m?.installMs],
    [tr('重启','Relaunch'),ordered?since(written,boot):null],
    [tr('启动至转正','Trial'),ordered && (v.otaResult==='confirmed'||v.outcome==='confirmed')?since(boot,result):null],
    [tr('回执核查','Receipt check'),since(result,settled)],
  ];
  if (!m && !duration(rows.at(-1)[1])) return null;
  const avg=duration(m?.downloadMs) && m.downloadMs>0 && bounded(m.downloadBytes,Number.MAX_SAFE_INTEGER) &&
    m.downloadBytes>0 && v.otaResult!=='download_failed' ? bytes(Math.round(m.downloadBytes*1000/m.downloadMs))+'/s' : null;
  return disclosure(tr('阶段耗时','Stage times'),
    h('span',{},avg?tr('均速 ','Avg. ')+avg:''),
    h('div',{class:'ft-metrics'},...rows.map(([label,ms])=>stat(label,duration(ms)?time(ms):'—'))));
}

// Snapshot evidence only. An open segment is not a media integrity test.
function evaluate(s,tr) {
  const missing={text:tr('未采集','Unknown')};
  const flag=(value,yes,no)=>typeof value==='boolean'?{text:value?yes:no,ok:value}:missing;
  const n=s?.activeCameras;
  const cameras=s?.cameras;
  const complete=bounded(n,16) && Array.isArray(cameras) && cameras.length===n &&
    cameras.every((cam,i)=>cam?.index===i);
  function count(read,label) {
    if (!complete) return missing;
    const values=cameras.map(read);
    const good=values.filter(x=>x===true).length;
    if (values.some(x=>x==null) && !values.includes(false)) return missing;
    const measured=values.filter(x=>typeof x==='boolean').length;
    const text=measured===n ? good+'/'+n+' '+label : tr('部分异常','Partial issue');
    return {text,ok:n>0 && good===n,good};
  }
  const camera=count(cam=>cam.stalled===true || cam.fps===0?false:
    cam.stalled===false && bounded(cam.fps,1000)?true:null,tr('有帧','streaming'));
  const loop=s?.loopEnabled===false ? {text:tr('未运行','Inactive'),inactive:true} :
    s?.loopEnabled===true ? count(cam=>cam.loopOpen,tr('已打开','open')) : missing;
  return [
    [tr('循环录像','Recording'),loop],
    [tr('录像索引','Index'),flag(s?.indexReady,tr('已就绪','Ready'),tr('未就绪','Not ready'))],
    ['MQTT',flag(s?.mqtt,tr('已连接','Connected'),tr('未连接','Disconnected'))],
    [tr('摄像头','Cameras'),camera],
  ];
}

export function healthView(detail,tr,compact) {
  const pre=evaluate(detail.ota?.before,tr), post=evaluate(detail.health,tr);
  let issues=0, measured=0, paired=0;
  const rows=post.map(([name,b],i)=>{
    const a=pre[i][1];
    const lost=b.good<a.good || (a.good>0 && b.inactive);
    const issue=b.ok===false || lost;
    if (issue) issues++;
    if (b.ok!==undefined) {
      measured++;
      if (a.ok!==undefined) paired++;
    }
    return h('tr',{},h('th',{scope:'row'},name),h('td',{},a.text),
      h('td',{class:issue?'ft-risk':''},issue?h('i',{class:'fa-solid fa-triangle-exclamation','aria-hidden':'true'}):null,b.text));
  });
  const label=issues?issues+tr(' 项需核查',' to review'):null;
  if (compact) return label?h('span',{class:'ft-risk'},label):null;
  const summary=label || (measured===4 && paired===4 ? tr('4 项正常','4 healthy') :
    paired===0 ? tr('无完整对比','No comparisons') : paired+tr(' 项可对比',' comparable'));
  return disclosure(tr('健康对比','Health comparison'),
    h('span',{class:issues?'ft-risk':paired===4?'ft-good':''},summary),
    h('table',{class:'ft-health'},
      h('thead',{},h('tr',{},...[tr('检查项','Check'),tr('升级前','Before'),tr('回执时','At receipt')].map(x=>h('th',{scope:'col'},x)))),
      h('tbody',{},...rows)),issues>0);
}
