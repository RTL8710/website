import { h } from '../lib/ui.js';
import { guidePanel } from './fleet-guides.js?v=20261221m';
import { isNoise } from './diagnostic-log.js?v=20261221f';

const valid = v => Number.isFinite(v) && v >= 0;
const date = v => v ? new Date(v).toLocaleString() : '—';
const amount = v => v >= 1024 ? (v/1024).toFixed(1)+' GiB' : v+' MiB';

// Filtering the visible lines must never change the batch, download, or diagnosis.
export function eventView(events, ignored, zh) {
  const t = (cn,en)=>zh?cn:en;
  const title = h('strong');
  const lines = h('pre',{tabindex:0});
  let filtered = false;
  const toggle = h('button',{type:'button',class:'gbtn btn-sm',onclick:()=>{
    filtered = !filtered;
    display();
  }});
  function display() {
    const query = (search.value||'').trim().toLowerCase();
    const format = e=>[e.ts,e.level,e.module,e.message].join('  ');
    const visible = events.filter(e=>(!filtered || !isNoise(e.message)) &&
      (!query || format(e).toLowerCase().includes(query)));
    copy.textContent=t('复制日志','Copy log');
    copy.disabled=!visible.length;
    title.textContent = (filtered||query?t('筛选后日志','Filtered log'):t('原始日志','Original log'))+
      ' · '+visible.length+(filtered||query?' / '+events.length:'');
    toggle.textContent = filtered ? t('显示全部','Show all') :
      t('隐藏维护和探针日志','Hide maintenance and probes')+' ('+ignored+')';
    lines.textContent = visible.length ? visible.map(format).join('\n') :
      query ? t('未匹配到日志。','No matching events.') : events.length ? t('全部记录已隐藏，点击“显示全部”恢复。','All events hidden. Select Show all to restore them.') :
      t('此批次没有日志记录。','This batch contains no events.');
    lines.scrollTop = 0;
  }
  const search = h('input',{type:'search',placeholder:t('筛选原始日志','Filter log lines'),
    'aria-label':t('筛选原始日志','Filter log lines'),oninput:()=>display()});
  const copy = h('button',{type:'button',class:'gbtn btn-sm',onclick:async()=>{
    try {
      await navigator.clipboard.writeText(lines.textContent);
      copy.textContent=t('已复制','Copied');
    } catch (_) { copy.textContent=t('请手动复制','Copy manually'); }
  }},t('复制日志','Copy log'));
  display();
  return h('div',{class:'diag-events'},h('div',{class:'diag-head'},title,ignored ? toggle : null,search,copy),lines);
}

// Health belongs to one batch. Never fill historical gaps with the current device state.
export function diagnosticView(batch, summary, catalog, zh, cases=[]) {
  const t = (cn,en)=>zh?cn:en;
  const {errors,warnings,ignored,findings,health} = summary;
  const m = health || {};
  const unknown = t('未采集','Not sampled');
  const box = h('div',{class:'diag-result'});
  const grid = h('div',{class:'diag-grid'});
  const signals = h('div',{class:'diag-grid'});
  const metric = (name,value,tone='neutral',target=grid)=>target.append(h('div',{class:'diag-metric '+tone},
    h('span',{},name), h('strong',{},value)));
  const binary = (key,yes,no)=>key===true ? yes : key===false ? no : unknown;
  const mood = v=>v===true?'good':v===false?'bad':'neutral';
  const when = valid(m.sampledAt) ? date(m.sampledAt*1000) : date(batch.windowEnd);
  box.append(h('div',{class:'diag-head'},h('strong',{},t('诊断结果','Diagnosis')),
    h('span',{},(health?t('设备采样','Device sample'):t('历史日志初筛','Historical log review'))+' · '+when)));
  if (!health) box.append(h('p',{},t('此批次没有设备指标，仅分析已上传的日志。','This batch has no device measurements. Only log events are evaluated.')));
  if (health) {
    const kinds = {graceful:t('正常退出路径','Graceful exit'),fatal:t('异常崩溃','Fatal crash'),
      signal:t('终止信号','Termination signal'),web:t('网页操作','Web operation'),
      reboot:t('系统重启','System reboot'),guard:t('内存保护','Memory guard'),unknown:t('来源未知','Unknown source')};
    if (m.restartKind || m.restartAt>0) {
      const kind = Object.hasOwn(kinds,m.restartKind)?kinds[m.restartKind]:kinds.unknown;
      const at = Number.isSafeInteger(m.restartAt) && m.restartAt>0 && m.restartAt<=8640000000000;
      metric(t('最近重启','Last restart'),kind+(at?' · '+date(m.restartAt*1000):''));
    }
    metric('CPU', valid(m.cpuPercent) ? m.cpuPercent+'%' : unknown);
    metric(t('最高温度','Peak temperature'),valid(m.peakTempC)?m.peakTempC+' °C':unknown);
    metric(t('可用内存 / 总量','Free / total RAM'),valid(m.memoryAvailableMiB)&&valid(m.memoryTotalMiB)?
      amount(m.memoryAvailableMiB)+' / '+amount(m.memoryTotalMiB):unknown);
    const low = valid(m.diskAvailableMiB) && m.diskAvailableMiB<=512;
    metric(t('录像盘可用空间','Media space'),m.diskReadOnly===true?t('只读','Read-only'):
      valid(m.diskAvailableMiB)?amount(m.diskAvailableMiB)+(low?t(' · 空间不足',' · Low'):''):unknown,
      m.diskReadOnly===true||low?'bad':'neutral');
    metric(t('根分区可用空间','Root space'),valid(m.rootAvailableMiB)?amount(m.rootAvailableMiB):unknown);
    metric(t('IPv4 网络接口','IPv4 interface'),binary(m.linkUp,t('已启用','Up'),t('未连接','Down')),mood(m.linkUp));
    metric('MQTT',binary(m.mqtt,t('已连接','Connected'),t('已断开','Disconnected')),mood(m.mqtt));
    const cameras = Array.isArray(m.cameras) ? m.cameras.filter(c=>c && valid(c.index)).slice(0,16) : [];
    if (!cameras.length) metric(t('摄像头','Cameras'),m.activeCameras===0?t('无活动通道','No active streams'):unknown,m.activeCameras===0?'bad':'neutral');
    for (const cam of cameras) {
      const fps = valid(cam.fps)?cam.fps+' FPS':unknown;
      metric(t('摄像头 ','Camera ')+(cam.index+1),cam.stalled===true?t('画面停滞','Stalled'):fps,
        cam.stalled===true?'bad':cam.fps===0?'warn':cam.stalled===false&&cam.fps>0?'good':'neutral');
      metric(t('循环录像 ','Loop recording ')+(cam.index+1),m.loopEnabled===false?t('未开启','Off'):
        binary(cam.loopOpen,t('录像段已打开','Segment open'),t('无打开的录像段','No open segment')));
    }
  }
  const ota = batch.otaResult || m.ota;
  const outcomes = {confirmed:t('已转正','Confirmed'),rolled_back:t('已回滚','Rolled back'),rollback_failed:t('回滚失败','Rollback failed')};
  metric(t('最近 OTA 结果','Last OTA result'),Object.hasOwn(outcomes,ota)?outcomes[ota]+(valid(m.otaAt)?' · '+date(m.otaAt*1000):''):unknown,
    ota==='confirmed'?'good':Object.hasOwn(outcomes,ota)?'bad':'neutral',signals);
  const crash = findings.find(f=>f.code==='KER_FATAL_SIGNAL');
  metric(t('崩溃信号','Crash signals'),crash?String(crash.count):t('本批次未检出','None detected in batch'),crash?'bad':'neutral',signals);
  const metrics = h('div',{class:'diag-result'},
    h('div',{class:'diag-head'},h('strong',{},t('设备指标','Device metrics')),when),
    health ? grid : h('p',{},t('此批次未采集设备指标。','No measurements in this batch.')));
  box.append(signals);
  box.append(h('div',{class:'diag-head'},
    h('strong',{},t('故障归并','Grouped faults')+' · '+findings.length),
    h('span',{},'ERROR '+errors+' · WARN '+warnings+' · '+t('诊断已排除 ','Excluded from diagnosis: ')+ignored+t(' 条维护或探针日志',' maintenance / probe events'))));
  if (batch.truncated) box.append(h('p',{class:'warn'},t('日志已截断，结论仅覆盖已采集内容。','Truncated. Results cover collected events only.')));
  if (!findings.length) box.append(h('p',{},errors||warnings?t('存在未匹配故障码的异常，请查看原始日志。','Unclassified events. Inspect the logs.'):
    t('已采集的日志中未匹配到故障码。','No fault codes matched the collected logs.')));
  const names = new Map((catalog||[]).map(f=>[f.code,zh?f.title_i18n?.zh||f.title:f.title]));
  for (const f of findings) {
    const code = h('strong',{class:['critical','error'].includes(f.severity)?'bad':'warn'},f.code);
    box.append(h('div',{class:'diag-finding'},
      h('div',{},code,h('div',{},names.get(f.code)||'')),
      h('span',{},(f.source==='device'?t('设备识别','Device'):t('浏览器初筛','Browser'))+' · '+f.count+t(' 次',' hits')),
      h('span',{},t('首次 ','First ')+date(f.first)),h('span',{},t('最近 ','Last ')+date(f.last))),
      guidePanel({catalog,code:f.code,zh,cases,version:batch.firmwareVersion,model:batch.model||batch.deviceModel}));
  }
  return {diagnosis:box,metrics};
}
