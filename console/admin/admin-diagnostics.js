import { h, firmwareLabel } from '../lib/ui.js?v=20261222d';
import { COGNITO, S3_BUCKET } from '../config.js';
import { resolvedCreds } from '../lib/auth.js';
import { sendCommand } from '../lib/iot-rpc.js?v=20261221q';
import { listS3Objects, getS3Object } from '../lib/sigv4.js';
import { getLang } from './i18n.js';
import { diagnosticView, eventView } from './diagnostic-view.js?v=20261221m';
import { listLogs, readLog, matchesRequest, summarize, filterHistory, logReason } from './diagnostic-log.js?v=20261221f';

import { diagnosticLimit, timePicker } from './diagnostic-time.js?v=20261221j';

const uid = () => crypto.randomUUID();
const size = n => n >= 1048576 ? (n/1048576).toFixed(1)+' MiB' : n < 1024 ? n + ' B' : (n / 1024).toFixed(1) + ' KiB';
const time = iso => new Date(iso).toLocaleString();
const row = (...children) => h('div',{class:'logs-dock',style:{padding:'6px 0',flexWrap:'wrap',gap:'10px'}},...children);
const note = text => h('span',{style:{fontSize:'13px',opacity:'.82',overflowWrap:'anywhere'}},text);
const modes = ['timed','fault_only','ota_diag'];
const panels = new WeakMap();

export function diagnostics(state, devices, canAct, isTest) {
  const zh = getLang().startsWith('zh'), t = (cn,en) => zh ? cn : en;
  const key = JSON.stringify([COGNITO.region,S3_BUCKET,getLang(),canAct,devices,devices.map(d=>isTest(d.value))]);
  const cached = panels.get(state);
  if (cached && cached.session === state.session && cached.key === key) {
    if (!cached.root.isConnected) queueMicrotask(cached.resume);
    return cached.root;
  }
  const root = h('section',{class:'fw-stack fw-diagnostics'});
  const session = state.session, region = COGNITO.region, bucket = S3_BUCKET;
  panels.set(state,{session,key,root,resume:()=>{if (live() && canAct) paint();}});
  const live = () => panels.get(state)?.root === root && session === state.session &&
    region === COGNITO.region && bucket === S3_BUCKET && root.isConnected;
  const title = h('strong',{},t('远程诊断','Remote diagnostics'));
  if (!canAct) {
    root.append(h('div',{class:'glass fw-panel'},row(title,note(t('无诊断操作权限','Diagnostics permission required')))));
    return root;
  }
  const labels = {off:t('已关闭','Off'), timed:t('限时定时','Timed'),fault_only:t('仅异常','Faults only'),
    ota_diag:t('OTA 专项','OTA diagnostics'),timer:t('定时','Timer'),manual:t('点名','Manual'),
    trigger:t('异常','Fault'),post_ota:t('升级结果','OTA result')};
  const statuses = {idle:'空闲',accepted:'已受理',uploading:'上传中',uploaded:'已上传',failed:'上传失败',
    stopped:'已停止',expired:'已到期',quota:'额度已用完',empty:'没有匹配日志','storage-error':'无法保存诊断状态',
    'identity-error':'设备标识异常','gzip-failed':'日志压缩失败','session-mismatch':'会话已变化，请刷新状态',
    'rate-limit':'上报频繁，请稍后重试','daily-limit':'已达每日限额','already-active':'诊断已开启',
    'invalid-extension':'无法延长，请检查设备支持的最长时长和当前会话','invalid-version':'候选版本无效','invalid-params':'诊断参数无效',
    'clock-or-service':'设备时间或服务异常',duplicate:'请求已处理'};
  const localStatus = key => zh && Object.hasOwn(statuses,key) ? statuses[key] : key;
  const index = new Map(), failedReads = new Set();
  let query = {};
  const choose = (name,items,value,onchange) => h('select',{title:name,'aria-label':name,onchange,
    style:{maxWidth:'100%',minHeight:'34px'}},items.map(([v,l])=>h('option',{value:String(v),selected:v===value},l)));
  let id = '', info, busy = false, stamp = 0, logs = [], page = 0, mode = 'fault_only', timer;
  const fields = {duration:30,interval:5,level:'warning',lookback:30,module:'all',version:''};
  const device = choose(t('选择设备','Device'),[['',t('选择设备…','Select device…')],...devices.map(d=>[d.value,d.label])],'', () => {
    id = device.value;
    info = null; logs = []; page = 0; mode = 'fault_only';
    index.clear(); failedReads.clear(); query = {};
    fields.duration=fields.lookback=30;
    fields.version = ''; detail.replaceChildren(); message.textContent = '';
    paint();
    if (id) run(refresh);
  });
  const body = h('div'), message = h('div',{role:'status',style:{fontSize:'13px',margin:'6px 0',color:'var(--accent)'}});
  const history = h('div'), detail = h('div');
  const identity = note('');
  body.className='fw-stack';
  root.append(h('div',{class:'glass fw-panel'},h('div',{class:'fw-between'},
    row(title,device,identity),note(t('默认关闭 · 仅查看本设备日志 · 不调用 AI','Off by default · Selected device only · No AI'))),
    message),body,history,detail);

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
    if (!live()) throw new Error('Session changed');
    info = out; stamp = Date.now();
    if (resp.status !== status || out.accepted === false) throw new Error(localStatus(out.error) || 'Request rejected');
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
    failedReads.clear();
    const current = new Map(logs.map(item=>[item.key,item.etag]));
    for (const [key,value] of index)
      if (!current.has(key) || (value.etag && current.get(key)!==value.etag)) index.delete(key);
    page = 0;
    return t('已收到日志包 ','Received batches · ') + logs.length;
  }
  async function inspect(item,creds,requestId) {
    const batch = await readLog(id,item,key=>getS3Object(creds,{bucket,region,key}));
    if (!live()) throw new Error('Session changed');
    if (requestId && (batch.reason !== 'manual' || batch.requestId !== requestId)) throw new Error('Request ID mismatch');
    const summary = summarize(batch,state.fleetFaultCatalog);
    failedReads.delete(item.key);
    index.set(item.key,{reason:batch.reason,codes:summary.codes,etag:item.etag});
    return {batch,summary};
  }
  async function openLog(item,requestId) {
    const stamp = h('strong',{},time(item.lastModified));
    detail.replaceChildren();
    message.textContent=t('正在读取日志…','Loading log…');
    try {
      const creds = await resolvedCreds();
      if (!live()) { detail.replaceChildren(); return; }
      const {batch,summary} = await inspect(item,creds,requestId);
      showLog(item,batch,summary,stamp);
    } catch (err) {
      // Retry the same object and request ID without issuing a new device command.
      detail.replaceChildren(row(stamp,note(t('日志读取失败','Failed to read log')),
        h('button',{type:'button',class:'gbtn btn-sm',onclick:()=>run(()=>openLog(item,requestId))},
          t('重试','Retry'))));
      if (live()) detail.scrollIntoView({block:'center'});
      throw err;
    }
  }
  function showLog(item,batch,summary,stamp) {
    const download = h('button',{type:'button',class:'gbtn btn-sm',onclick:()=>{
      const url = URL.createObjectURL(new Blob([JSON.stringify(batch,null,2)],{type:'application/json'}));
      const a = h('a',{href:url,download:item.key.split('/').pop().replace(/\.gz$/,'')});
      a.click(); setTimeout(()=>URL.revokeObjectURL(url),1000);
    }},t('下载 JSON','Download JSON'));
    const {diagnosis,metrics} = diagnosticView(batch,summary,state.fleetFaultCatalog,zh,state.fleetRequest?.cases);
    const views = [[t('原始日志','Original log'),eventView(batch.events,summary.ignored,zh)],
      [t('自诊断结果','Diagnosis'),diagnosis],[t('设备指标','Device metrics'),metrics]];
    const content = h('div',{class:'fw-log-body'});
    const tabs = h('div',{class:'fw-pills'});
    const select = index => {
      Array.from(tabs.children).forEach((el,i)=>el.setAttribute('aria-pressed',String(i===index)));
      content.replaceChildren(views[index][1]);
    };
    views.forEach(([name],i)=>tabs.append(h('button',{type:'button',onclick:()=>select(i)},name)));
    select(0);
    const close = ()=>detail.replaceChildren();
    const exit = h('button',{class:'gbtn btn-sm',type:'button',onclick:close},t('关闭','Close'));
    detail.replaceChildren(h('div',{class:'modal-mask',onclick:e=>{if(e.target===e.currentTarget) close();},
      onkeydown:e=>{if(e.key==='Escape') close();}},
      h('section',{class:'glass modal fw-log',role:'dialog','aria-modal':'true','aria-label':t('日志详情','Log details')},
        h('div',{class:'fw-between'},row(stamp,note(labels[batch.reason] || String(batch.reason)),
          note(firmwareLabel({firmware:batch.firmwareVersion,deviceBuildType:batch.deviceBuildType}))),row(download,exit)),tabs,content)));
    exit.focus({preventScroll:true});
  }

  // ListObjects does not expose codes. Read at most twelve unindexed batches per explicit click.
  async function scan(items) {
    const creds = await resolvedCreds();
    let failures = 0;
    for (const item of items.slice(0,12)) {
      if (!live()) return;
      try { await inspect(item,creds); }
      catch (_) { failedReads.add(item.key); failures++; }
    }
    page = 0;
    return failures ? t('读取失败，可重试 · ','Read failures · ')+failures : t('筛选结果已更新','Results updated');
  }

  function renderHistory() {
    const change = key=>e=>{query[key]=e.target.value;page=0;paint();};
    const dateField = (key,label)=>h('label',{},note(label),h('input',{type:'date','aria-label':label,
      value:query[key]||'',disabled:busy,onchange:change(key)}));
    const codeLabel = t('故障码','Fault code');
    const codeInput = h('input',{type:'text',placeholder:t('输入故障码','Enter fault code'),
      'aria-label':codeLabel,maxlength:72,value:query.code||'',disabled:busy});
    const apply = ()=>{query.code=codeInput.value.trim();page=0;paint();};
    codeInput.addEventListener('keydown',e=>{if(e.key==='Enter') apply();});
    const options = [['',t('全部原因','All reasons')],...['manual','timer','trigger','post_ota'].map(k=>[k,labels[k]])];
    const why = choose(t('上报原因','Reason'),options,query.reason||'',change('reason'));
    why.disabled=busy;
    history.className='glass fw-panel diag-history';
    history.append(row(h('strong',{},t('日志记录','History')),dateField('from',t('从','From')),
      dateField('until',t('至','Through')),why,codeInput,
      h('button',{type:'button',class:'gbtn btn-sm',disabled:busy,onclick:apply},t('筛选','Apply')),
      h('button',{type:'button',class:'gbtn btn-sm',disabled:busy,onclick:()=>{query={};page=0;paint();}},t('重置','Reset'))));
    if (query.from && query.until && query.from > query.until) {
      history.append(note(t('开始日期不能晚于结束日期','Invalid date range'))); return;
    }
    const {matches,unknown} = filterHistory(logs,index,query);
    const pending = unknown.filter(item=>!failedReads.has(item.key));
    const missing = unknown.length-pending.length;
    if (missing) history.append(note(missing+t(' 份读取失败，刷新日志记录后可重试。',' failed. Refresh logs to retry.')));
    if (pending.length) history.append(row(note(t('还有 ','Pending ')+pending.length+
      t(' 份需读取内容才能筛选。每次最多读取 12 份。',' batches need inspection. Up to 12 per click.')),
      button(t('读取并筛选下一批','Inspect next batches'),()=>scan(pending))));
    const pages = Math.max(1,Math.ceil(matches.length/6));
    page = Math.min(page,pages-1);
    history.append(row(note(t('匹配 ','Matches ')+matches.length+' / '+logs.length+' · '+(page+1)+' / '+pages),
      button(t('上一页','Previous'),async()=>{page--;},false,!page),
      button(t('下一页','Next'),async()=>{page++;},false,page+1>=pages)));
    for (const item of matches.slice(page*6,page*6+6)) {
      const entry = index.get(item.key);
      const reason = entry?.reason || logReason(item);
      history.append(h('div',{class:'diag-log-row'},note(time(item.lastModified)),note(size(item.size)),
        note(labels[reason] || t('未读取','Unread')),note(entry?.codes.join(' · ')||''),
        button(t('查看日志','View log'),()=>openLog(item))));
    }
  }
  async function snapshot() {
    const requestId = uid();
    detail.replaceChildren();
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
  function windowField(title,key) {
    const limit=diagnosticLimit(info);
    if (fields[key]>limit) fields[key]=30;
    return timePicker({title,zh,disabled:busy,value:fields[key],limit,snapshot:key==='lookback',
      onChange:minutes=>{fields[key]=minutes;}});
  }
  function paint() {
    clearInterval(timer);
    body.replaceChildren(); history.replaceChildren();
    history.hidden = !logs.length;
    const selected = state.devices?.find(d=>(d.uuid || d.deviceUuid || d.id)===id);
    identity.textContent = [selected?.online==null ? '' : selected.online ? t('在线','Online') : t('离线','Offline'),
      firmwareLabel(selected, info)].filter(Boolean).join(' · ');
    if (!id) {
      body.append(h('div',{class:'glass fw-empty'},t('选择设备后查看状态、发起诊断或读取日志。','Select a device to check status, diagnose or read logs.')));
      return;
    }
    const active = info?.enable;
    const status = h('strong');
    const countdown = () => {
      if (!live()) { clearInterval(timer); return; }
      const left = Math.max(0,Math.ceil(info.remainingSec - (Date.now()-stamp)/1000));
      status.textContent = labels[info.mode] + (active ? ' · ' + (left ? (left>=86400?Math.floor(left/86400)+(zh?' 天 ':'d '):'')+(left>=3600?Math.floor(left%86400/3600)+'h ':'')+Math.floor(left%3600/60)+'m '+left%60+'s' :
        t('正在确认到期状态','Checking deadline')) : '');
      if (!busy && active && !document.hidden && !root.querySelector('dialog[open]') && (!left || Date.now()-stamp >= 60000)) {
        clearInterval(timer);
        queueMicrotask(()=>run(async()=>{
          const previous=info.sessionId;
          try { await rpc('getLogShipCommand'); }
          catch(e) { info=null; throw e; }
          if (!info.enable || info.sessionId!==previous) {
            if (logs.length) await load();
            return t('诊断已结束，设备状态已更新','Session ended. Status updated.');
          }
          return t('设备状态已更新','Status updated');
        }));
      }
    };
    if (info) {
      countdown();
      if (active) timer = setInterval(countdown,1000);
    }
    const once = h('section',{class:'glass fw-panel'},h('h3',{},t('单次上报','Snapshot')));
    const sessionPanel = h('section',{class:'glass fw-panel'},h('h3',{},t('限时诊断','Diagnostic session')));
    const overview = h('div',{class:'glass fw-panel'});
    body.append(overview);
    overview.append(row(status,button(t('刷新设备状态','Refresh status'),refresh),
      ...(info?[note('UTC '+t('今日请求','Today')+' '+info.dailyAttempts+'/100 · '+size(info.dailyBytes)+' / 10 MiB'),
        note(t('最近状态','Last')+' ' +localStatus(info.lastStatus)+' · '+t('成功 / 失败','OK / failed')+' '+info.shippedCount+' / '+info.failedCount)]:[])));
    if (info && !active) {
      sessionPanel.append(note(t('每次诊断最多尝试上传 20 次或 2 MiB，达到任一上限即停止。','Stops at 20 attempts or 2 MiB per session.')));
      if (mode==='fault_only') sessionPanel.append(note(t('仅异常每分钟检查 ERROR / FATAL，同模块同级别上报成功后冷却 30 分钟。','Checks ERROR / FATAL every minute. Same module and level have a 30-minute cooldown.')));
      sessionPanel.append(row(choose(t('诊断模式','Mode'),modes.filter(m=>m!=='ota_diag'||isTest(id)).map(m=>[m,labels[m]]),
        mode,e=>{mode=e.target.value;paint();}),windowField(t('时长','Duration'),'duration'),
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
        if (action==='stop' && logs.length) await load();
        return action==='stop'?t('诊断已停止','Stopped'):t('诊断已延长 30 分钟','Extended 30 minutes');
      };
      if (info.mode==='fault_only') {
        sessionPanel.append(note(t('仅异常监测中 · 每分钟检查新增 ERROR / FATAL。没有符合条件的异常时不上传，点名上报单独计数。',
          'Monitoring new ERROR / FATAL logs every minute. No matching errors means no upload. Snapshots count separately.')));
      }
      sessionPanel.append(row(note(t('上传尝试 ','Attempts ')+info.sessionAttempts+'/'+info.maxBatches+' · '+t('已用额度 ','Reserved ') + size(info.uploadedBytes)+' / '+size(info.maxSessionBytes)),
        note(t('到期 ','Until ')+time(info.expiresAt*1000)),/^fleet-[0-9a-f]{32}$/.test(info.sessionId)
          ? note(t('测试升级验证中，停止后可能无法收到回执','Test OTA active. Stopping may prevent receipt delivery.'))
          : button(t('延长 30 分钟','Extend 30 min'),()=>act('extend'),false,info.durationSec+1800>diagnosticLimit(info)*60),
        button(t('立即停止','Stop now'),()=>act('stop'),true)));
    }
    if (info) {
      overview.append(row(note(t('采集条件','Collection filters')),field(t('日志级别','Level'),'level',[['info','INFO+'],['warning','WARN+'],['error','ERROR+']]),
      field(t('模块','Module'),'module',[['all',t('全部','All')],...['system','crash','mqtt','camera','record','memory','agora','kvs','ota'].map(k=>[k,k])])));
      once.append(note(t('只请求一次日志，不开启持续诊断。','One upload without starting a session.')),
        row(windowField(t('单次回溯','Snapshot range'),'lookback'),
      button(t('点名上报一次','Request snapshot'),snapshot,true,info.snapshotPending)));
      body.append(h('div',{class:'fw-split'},once,sessionPanel));
    }
    body.append(row(button(t('查看 / 刷新日志记录','Load / refresh logs'),load),
      note(t('仅按需从 S3 读取，不更改审批记录。','Reads S3 on demand. Approvals are unchanged.'))));
    if (logs.length) renderHistory();
  }
  return root;
}
