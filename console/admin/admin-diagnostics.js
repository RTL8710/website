import { h } from '../lib/ui.js';
import { COGNITO, S3_BUCKET } from '../config.js';
import { resolvedCreds } from '../lib/auth.js';
import { sendCommand } from '../lib/iot-rpc.js';
import { listS3Objects, getS3Object } from '../lib/sigv4.js';
import { getLang } from './i18n.js';
import { listLogs, readLog, matchesRequest, summarize } from './diagnostic-log.js?v=20261221a';

const uid = () => crypto.randomUUID();
const size = n => n < 1024 ? n + ' B' : (n / 1024).toFixed(1) + ' KiB';
const time = iso => new Date(iso).toLocaleString();
const row = (...children) => h('div',{class:'logs-dock',style:{padding:'6px 0',flexWrap:'wrap',gap:'10px'}},...children);
const note = text => h('span',{style:{fontSize:'13px',opacity:'.82',overflowWrap:'anywhere'}},text);
const modes = ['timed','fault_only','ota_diag'];
const panels = new WeakMap();

export function diagnostics(state, devices, canAct, isTest) {
  const zh = getLang().startsWith('zh'), t = (cn,en) => zh ? cn : en;
  const key = JSON.stringify([COGNITO.region,S3_BUCKET,getLang(),canAct,devices,devices.map(d=>isTest(d.value))]);
  const cached = panels.get(state);
  if (cached && cached.session === state.session && cached.key === key)
    return cached.root;
  const root = h('section',{class:'glass',style:{padding:'16px',marginTop:'14px',minWidth:'0'}});
  const session = state.session, region = COGNITO.region, bucket = S3_BUCKET;
  panels.set(state,{session,key,root});
  const live = () => panels.get(state)?.root === root && session === state.session &&
    region === COGNITO.region && bucket === S3_BUCKET && root.isConnected;
  const title = h('strong',{},t('远程诊断','Remote diagnostics'));
  if (!canAct) {
    root.append(row(title,note(t('无诊断操作权限','Diagnostics permission required'))));
    return root;
  }
  const labels = {off:t('已关闭','Off'), timed:t('限时定时','Timed'),fault_only:t('仅异常','Faults only'),
    ota_diag:t('OTA 专项','OTA diagnostics'),timer:t('定时','Timer'),manual:t('点名','Manual'),
    trigger:t('异常','Fault'),post_ota:t('升级结果','OTA result')};
  const choose = (name,items,value,onchange) => h('select',{title:name,'aria-label':name,onchange,
    style:{maxWidth:'100%',minHeight:'34px'}},items.map(([v,l])=>h('option',{value:String(v),selected:v===value},l)));
  const durationOptions = [5,15,30,60,120,360,720,1440].map(v=>[v,v<60?v+' min':v/60+' h']);
  let id = '', info, busy = false, stamp = 0, logs = [], page = 0, mode = 'fault_only', timer;
  const fields = {duration:30,interval:5,level:'warning',lookback:30,module:'all',version:''};
  const device = choose(t('选择设备','Device'),[['',t('选择设备…','Select device…')],...devices.map(d=>[d.value,d.label])],'', () => {
    id = device.value;
    info = null; logs = []; page = 0; mode = 'fault_only';
    fields.version = ''; detail.replaceChildren(); message.textContent = '';
    paint();
    if (id) run(refresh);
  });
  const body = h('div'), message = h('div',{role:'status',style:{fontSize:'13px',margin:'6px 0',color:'var(--accent)'}});
  const history = h('div'), detail = h('div');
  root.append(row(title,device,note(t('默认关闭 · 仅查看本设备日志 · 不调用 AI','Off by default · Selected device only · No AI'))),
    body,message,detail,history);

  async function run(fn) {
    if (!live() || busy || !id) return;
    busy = device.disabled = true;
    message.textContent = t('处理中…','Working…');
    paint();
    try {
      const text = await fn();
      if (live()) message.textContent = text || '';
    } catch (e) {
      message.textContent = String(e.message || e).slice(0,180);
    } finally { busy = device.disabled = false; paint(); }
  }
  function button(label,fn,primary=false,disabled=false) {
    return h('button',{type:'button',class:'gbtn btn-sm' + (primary?' primary':''),disabled:busy||disabled,
      onclick:()=>run(fn)},label);
  }
  async function rpc(method,params={}) {
    if (!live()) throw new Error('Session changed');
    const resp = await sendCommand(id,method,{logShipService:params});
    const status = {getLogShipCommand:1123,setLogShipCommand:1124,requestLogShipCommand:1125}[method];
    const out = resp?.params?.logShipService;
    if (out?.diagnosticVersion !== 1) throw new Error(t('需升级设备固件后再操作','Update device firmware before using diagnostics'));
    info = out; stamp = Date.now();
    if (resp.status !== status || out.accepted === false) throw new Error(out.error || 'Request rejected');
    return out;
  }
  async function refresh() {
    info = null;
    await rpc('getLogShipCommand');
    return t('状态已更新','Status updated');
  }
  async function load() {
    const creds = await resolvedCreds();
    if (!live()) return;
    logs = await listLogs(id,opts=> {
      if (!live()) throw new Error('Session changed');
      return listS3Objects(creds,{bucket,region,...opts});
    });
    page = 0;
    return t('已收到日志包 ','Received batches · ') + logs.length;
  }
  async function openLog(item,requestId) {
    const creds = await resolvedCreds();
    if (!live()) return;
    const batch = await readLog(id,item,key=>getS3Object(creds,{bucket,region,key}));
    if (!live()) return;
    if (requestId && (batch.reason !== 'manual' || batch.requestId !== requestId)) throw new Error('Request ID mismatch');
    const summary = summarize(batch,state.fleetFaultCatalog);
    const text = batch.events.map(e=>[e.ts,e.level,e.module,e.message].join('  ')).join('\n');
    const download = h('button',{type:'button',class:'gbtn btn-sm',onclick:()=>{
      const url = URL.createObjectURL(new Blob([JSON.stringify(batch,null,2)],{type:'application/json'}));
      const a = h('a',{href:url,download:item.key.split('/').pop().replace(/\.gz$/,'')});
      a.click(); setTimeout(()=>URL.revokeObjectURL(url),1000);
    }},t('下载 JSON','Download JSON'));
    detail.replaceChildren(row(h('strong',{},time(item.lastModified)),note(labels[batch.reason] || String(batch.reason)),
      note(String(batch.firmwareVersion||'')),note(String(batch.otaResult||'')),download,
      h('button',{class:'gbtn btn-sm',type:'button',onclick:()=>detail.replaceChildren()},t('收起','Close'))),
      note(t('规则初筛（已排除 RSS 探针）','Rule scan (RSS probes excluded)') + ' · ' + batch.events.length +
        t(' 条事件',' events') + ' · ERROR ' + summary.errors + ' · WARN ' + summary.warnings +
        ' · ' + summary.codes.join(' / ') + (batch.truncated?t(' · 日志已截断',' · Truncated') : '')),
      h('pre',{style:{maxHeight:'300px',overflow:'auto',whiteSpace:'pre-wrap',overflowWrap:'anywhere',fontSize:'12px'}},
        text || t('此范围内没有匹配的日志','No matching events')));
  }
  async function snapshot() {
    const requestId = uid();
    await rpc('requestLogShipCommand',{requestId,lookbackSec:fields.lookback*60,reason:'manual',...filters()});
    message.textContent = t('设备已接受，等待 S3 收到本次日志…','Accepted · Waiting for the matching upload…');
    for (const ms of [1500,3000,6000,10000]) {
      await new Promise(resolve=>setTimeout(resolve,ms));
      if (!live()) return;
      const latest = await rpc('getLogShipCommand');
      const key = latest.lastObjectKey;
      let row;
      if (key && matchesRequest({key},requestId)) {
        row = {key,lastModified:new Date().toISOString()};
      } else if (ms === 10000 || !latest.snapshotPending) {
        await load();
        row = logs.find(x=>matchesRequest(x,requestId));
        if (!row && !latest.snapshotPending) break;
      }
      if (row) {
        await openLog(row,requestId);
        if (row.size === undefined) await load().catch(()=>{});
        return t('已确认收到本次点名日志','Snapshot received');
      }
    }
    return t('尚未确认上传，稍后刷新日志记录','Upload not confirmed yet. Refresh history later.');
  }
  function filters() {
    return {minLevel:fields.level,...(fields.module==='all'?{}:{modules:[fields.module]})};
  }
  function field(label, k, items) {
    return h('label',{style:{display:'flex',alignItems:'center',gap:'6px'}},note(label),
      choose(label,items,fields[k],e=>{fields[k]=typeof fields[k]==='number'?Number(e.target.value):e.target.value;}));
  }
  function paint() {
    clearInterval(timer);
    body.replaceChildren(); history.replaceChildren();
    if (!id) return;
    const active = info?.enable;
    const status = h('strong');
    const countdown = () => {
      if (!live()) { clearInterval(timer); return; }
      const left = Math.max(0,Math.ceil(info.remainingSec - (Date.now()-stamp)/1000));
      status.textContent = labels[info.mode] + (active ? ' · ' + (left ? Math.floor(left/60)+'m '+left%60+'s' :
        t('已到期，请刷新','Expired · Refresh')) : '');
    };
    if (info) {
      countdown();
      if (active) timer = setInterval(countdown,1000);
    }
    body.append(row(status,button(t('刷新设备状态','Refresh status'),refresh),
      ...(info?[note('UTC '+t('今日请求','Today')+' '+info.dailyAttempts+'/100 · '+size(info.dailyBytes)+' / 10 MiB'),
        note(t('最近状态','Last')+' '+info.lastStatus+' · '+t('成功 / 失败','OK / failed')+' '+info.shippedCount+' / '+info.failedCount)]:[])));
    if (info && !active) {
      body.append(note(t('每次诊断最多尝试上传 20 次或 2 MiB，达到任一上限即停止。','Stops at 20 attempts or 2 MiB per session.')));
      body.append(row(choose(t('诊断模式','Mode'),modes.filter(m=>m!=='ota_diag'||isTest(id)).map(m=>[m,labels[m]]),
        mode,e=>{mode=e.target.value;paint();}),field(t('时长','Duration'),'duration',durationOptions),
        mode==='timed'?field(t('间隔','Interval'),'interval',[1,5,10,15,30,60].map(v=>[v,v+' min'])):null,
        mode==='ota_diag'?h('input',{placeholder:t('候选版本','Candidate version'),value:fields.version,oninput:e=>{fields.version=e.target.value.trim();}}):null,
        button(t('开启诊断','Start'),async()=>{
          if (mode==='ota_diag' && (!isTest(id)||!fields.version)) throw new Error(t('请选择测试设备并填候选版本','Test device and version required'));
          await rpc('setLogShipCommand',{action:'start',mode,sessionId:uid(),durationSec:fields.duration*60,
            intervalSec:fields.interval*60,candidateVersion:mode==='ota_diag'?fields.version:'',...filters()});
          return t('诊断已开启，到期自动停止','Started · Auto-stop enabled');
        },true)));
    }
    if (active) {
      const act = async action => {
        await rpc('setLogShipCommand',{action,sessionId:info.sessionId,durationSec:1800});
      };
      body.append(row(note(info.sessionAttempts+'/'+info.maxBatches+' · '+t('已用额度 ','Reserved ') + size(info.uploadedBytes)+' / '+size(info.maxSessionBytes)),
        note(t('到期 ','Until ')+time(info.expiresAt*1000)),button(t('延长 30 分钟','Extend 30 min'),()=>act('extend')),
        button(t('立即停止','Stop now'),()=>act('stop'),true)));
    }
    if (info) body.append(row(field(t('日志级别','Level'),'level',[['info','INFO+'],['warning','WARN+'],['error','ERROR+']]),
      field(t('模块','Module'),'module',[['all',t('全部','All')],...['system','crash','mqtt','camera','record','memory','agora','kvs','ota'].map(k=>[k,k])]),
      field(t('单次回溯','Snapshot range'),'lookback',durationOptions),
      button(t('点名上报一次','Request snapshot'),snapshot,true,info.snapshotPending)));
    body.append(row(button(t('查看 / 刷新日志记录','Load / refresh logs'),load),
      note(t('仅按需从 S3 读取，不更改审批记录。','Reads S3 on demand. Approvals are unchanged.'))));
    if (logs.length) {
      history.append(row(note(t('共 ','Total ')+logs.length+' · '+(page+1)+' / '+Math.ceil(logs.length/6)),
        button(t('上一页','Previous'),async()=>{page--;},false,!page),
        button(t('下一页','Next'),async()=>{page++;},false,(page+1)*6>=logs.length)));
      for (const item of logs.slice(page*6,page*6+6)) {
        const reason = item.key.match(/-(timer|trigger|manual|post_ota)-/)?.[1];
        history.append(row(note(time(item.lastModified)),note(size(item.size)),note(labels[reason]||'—'),
          button(t('查看日志','View log'),()=>openLog(item))));
      }
    }
  }
  return root;
}
