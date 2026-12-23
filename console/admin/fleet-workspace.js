// Presentation only. Approvals, uploads, test dispatch and receipt checks stay in admin-fleet.
import { available } from './fleet-ops.js?v=20261222g';
import { buildBadge } from './fleet-package.js?v=20261222f';
import { h } from '../lib/ui.js';
import { getLang } from './i18n.js';

const tr = (zh,en) => getLang().startsWith('zh') ? zh : en;
const build = pkg => buildBadge(h,pkg?.deviceBuildType,getLang().startsWith('zh'));
const icon = name => h('i',{class:'fa-solid fa-'+name,'aria-hidden':'true'});
const muted = text => h('span',{class:'fw-muted'},text);
const controls = (...kids) => h('div',{class:'fw-controls'},...kids);
const actions = (...kids) => h('div',{class:'fw-actions'},...kids);
const badge = (text,tone) => h('span',{class:'fw-badge fw-'+tone},text);
const button = (text,onclick,style='',disabled=false) =>
  h('button',{type:'button',class:'gbtn btn-sm '+style,onclick,disabled},text);
const empty = text => h('div',{class:'fw-empty'},icon('inbox'),text);
const raw = item => h('details',{class:'fw-raw'},h('summary',{},tr('详细记录','Record details')),
  h('pre',{},JSON.stringify(item,null,2)));

function choices(options,current,select,main=false) {
  const bar = h('div',{class:main?'fw-tabs':'fw-pills',role:'group',
    'aria-label':main?tr('自升级导航','Fleet navigation'):tr('分类','Category')},
    ...options.map(([id,text,symbol])=>h('button',{
      type:'button','aria-pressed':String(current===id),onclick:()=>select(id),
    },symbol ? icon(symbol) : null,text)));
  // A full console render recreates the strip. Keep the selected item visible on phones.
  queueMicrotask(()=>{
    if (!bar.isConnected || bar.scrollWidth<=bar.clientWidth) return;
    const active = bar.querySelector('[aria-pressed=true]');
    if (active) bar.scrollLeft = active.offsetLeft - (bar.clientWidth-active.offsetWidth)/2;
  });
  return bar;
}

function pages(items,source,render,draw) {
  const count = Math.ceil(items.length/10);
  const page = Math.min(source.page||0, Math.max(0,count-1));
  const go = offset => {source.page=page+offset;render();};
  return h('div',{class:'fw-list'},
    ...(items.length ? items.slice(page*10,page*10+10).map(draw) : [empty(tr('当前没有匹配的记录','No matching records'))]),
    count>1 ? h('div',{class:'fw-page'},muted((page+1)+' / '+count+' · '+items.length),
      button(tr('上一页','Previous'),()=>go(-1),'',!page),
      button(tr('下一页','Next'),()=>go(1),'',page+1>=count)) : null);
}

function taskTypes() {
  return {
    review:[tr('待审批','Review'),'clipboard-check'],
    triage:[tr('待排查','Triage'),'stethoscope'],
    recheck:[tr('待复查','Recheck'),'clipboard-check'],
    need_pkg:[tr('待修复','Needs fix'),'screwdriver-wrench'],
    ready:[tr('待下发','Ready'),'box-archive'],
    testing:[tr('验证中','Verifying'),'satellite-dish'],
    issue:[tr('异常','Attention'),'triangle-exclamation'],
  };
}

export function workspace(ctx) {
  const {state,fleet,api,canAct,groups,otherActive,stageMap,primaryFinding,devName,fmtTime,
    openReport,openUpload,openDispatch,manageReady,approveGroup,rejectReports,approve,settings,diagnostics} = ctx;
  const ui = state.fleetUI ||= {tab:'tasks',filter:'all',history:'reports',expanded:new Set(),tasks:{},packages:{},tests:{}};
  if (state.openLogDiagnostics) { ui.tab = 'diag'; state.openLogDiagnostics = false; }
  const types = taskTypes();
  const titles = new Map(ctx.codeOptions.map(o=>[o.value,o.title]));
  const title = code => titles.get(code) || (code ? tr('设备故障','Device fault') : tr('设备报告','Device report'));
  const byReport = new Map(fleet.reports.map(r=>[r.reportId,r]));
  const byTest = new Map(fleet.verdicts.map(v=>[v.campaignId,v]));
  const latest = new Map(fleet.candidates.map(c=>[c.reportId,c]));
  const tests = [...fleet.campaigns].reverse().sort((a,b)=>String(b.createdAt||'').localeCompare(String(a.createdAt||'')));
  const activeTest = c => ['OTA_TEST','OBSERVE_POST'].includes(c.state);
  const items = groups.map(group=>({key:'review',r:group.reports[0],group}));
  for (const r of otherActive) {
    const st = stageMap.get(r.reportId);
    const test = st.test;
    items.push({key:st.key==='waiting'?'testing':st.key,r,test});
  }
  const independent = fleet.standaloneCandidates.filter(c=>c.standalone===true && !c.reportId &&
    c.channel==='candidate' && c.latestPackage===false && c.objectKey);
  for (const pkg of independent) {
    if (!pkg.archivedAt && !tests.some(c=>c.objectKey===pkg.objectKey)) items.push({key:'ready',pkg});
  }
  // Also surface independent verification tasks without a corresponding report.
  for (const test of tests) {
    if (byReport.has(test.reportId)) continue;
    if (activeTest(test) || test.state==='ROLLBACK_OR_HOLD')
      items.push({key:activeTest(test)?'testing':'issue',test});
  }
  const archived=[...stageMap.values()].filter(s=>s.key==='archived').length + independent.filter(p=>p.archivedAt).length;
  const order = ['issue','triage','review','ready','need_pkg','testing','recheck'];
  items.sort((a,b)=>order.indexOf(a.key)-order.indexOf(b.key));
  const jump = (tab,filter) => {
    const entering=tab==='tasks' && ui.tab!==tab;
    ui.tab=tab;
    if (entering) ctx.scan();
    if (filter) { ui.filter=filter; ui.tasks.page=0; }
    api.render();
  };
  function showTest(test) {
    ui.tests.page=Math.max(0,Math.floor(tests.indexOf(test)/10));
    ui.target=test.campaignId;
    jump('upgrade');
  }
  const counters=['review','triage','need_pkg','ready','testing','recheck','issue'].filter(k=>
    !['triage','recheck'].includes(k) || items.some(x=>x.key===k));
  const stats = h('div',{class:'fw-stats',style:{'--fw-count':String(counters.length)}},...counters.map(k=>{
    const active = ui.tab==='tasks' && ui.filter===k;
    const n = items.filter(x=>x.key===k).length;
    return h('button',{type:'button',class:'glass fw-stat fw-'+k,'aria-pressed':String(active),
      onclick:()=>jump('tasks',active?'all':k)},icon(types[k][1]),h('span',{},types[k][0]),h('strong',{},String(n)));
  }));
  const tabs = choices([
    ['ops',tr('运维总览','Operations'),'chart-line'],['tasks',tr('任务中心','Tasks'),'list-check'],
    ['tickets',tr('故障工单','Tickets'),'clipboard-list'],['diag',tr('远程诊断','Diagnostics'),'stethoscope'],
    ['upgrade',tr('升级管理','Upgrades'),'rocket'],['guides',tr('故障知识库','Knowledge base'),'book-medical'],['history',tr('历史记录','History'),'clock-rotate-left'],
    ['settings',tr('系统设置','Settings'),'gear'],
  ],ui.tab,tab=>jump(tab),true);
  const view = r => button(tr('查看详情','Details'),()=>openReport(r));
  function packageActions(r) {
    if (!canAct || !r) return null;
    const key = stageMap.get(r.reportId)?.key;
    if (key==='archived') return button(tr('恢复待下发','Restore to ready'),()=>manageReady(latest.get(r.reportId),true));
    if (key==='ready') return actions(
      button(tr('移出待下发','Remove from queue'),()=>manageReady(latest.get(r.reportId))),
      button(tr('更换候选包','Replace candidate'),()=>openUpload(r)),
      button(tr('下发到测试机','Send to test device'),()=>openDispatch(r,latest.get(r.reportId)),'primary',fleet.mode==='paused'));
    if (key==='need_pkg' || key==='issue') return button(tr('上传修复包','Upload fix'),()=>openUpload(r),'primary');
    return null;
  }
  function standaloneActions(pkg) {
    if (!canAct) return null;
    const prior=tests.filter(c=>c.objectKey===pkg.objectKey);
    if (prior.some(activeTest)) return badge(tr('验证中','Verifying'),'testing');
    if (pkg.archivedAt) return button(tr('恢复待下发','Restore to ready'),()=>manageReady(pkg,true));
    return actions(!prior.length ? button(tr('移出待下发','Remove from queue'),()=>manageReady(pkg)) : null,
      button(tr('下发到测试机','Send to test device'),()=>openDispatch(null,pkg),'primary',fleet.mode==='paused'));
  }
  function ticketActions(row) {
    if (!row || !canAct || !ctx.ticketActions) return [];
    const labels={recover:tr('标记已恢复','Recovered'),ignore:tr('忽略','Ignore'),
      transfer:tr('转交研发','Escalate'),close:tr('确认关闭','Close')};
    const allowed=available(row);
    return Object.keys(labels).filter(k=>allowed.includes(k)).map(k=>
      button(labels[k],()=>openReport(row.r,k),k==='close'?'primary':''));
  }
  function taskRow({key,r,group:g,test,pkg}) {
    if (pkg) return h('div',{class:'fw-item'},h('div',{class:'fw-row'},
      badge(types.ready[0],'ready'),
      h('div',{class:'fw-subject'},h('strong',{},tr('独立候选包','Standalone candidate')+' · '+pkg.packageVersion,build(pkg)),
        muted(tr('仅供白名单测试机使用','Test devices only'))),
      muted(fmtTime(pkg.builtAt)),actions(standaloneActions(pkg))));
    const code = g?.code || primaryFinding(r,false)?.code;
    const ids = g ? [...g.devices] : r?.devices || [];
    const who = ids.length>1 ? ids.length+tr(' 台设备',' devices') : devName(ids[0] || test?.deviceId) || '—';
    const multiple = g && g.reports.length>1;
    const expanded = multiple && ui.expanded.has(code);
    const v = test && byTest.get(test.campaignId);
    const row=!multiple && stageMap.get(r?.reportId)?.row;
    const advice={
      dns:tr('检查 DNS 解析及网络出口','Check DNS and uplink'),
      network:tr('检查网络与 MQTT 连接','Check network and MQTT'),
      camera:tr('售后检查摄像头供电、接线和画面','Support: check camera power, wiring and video'),
      software:tr('复现问题，核对固件和日志','Reproduce and check firmware logs')
    }[row?.route];
    const hint = {
      triage:[advice,row?.connectedAt?tr('MQTT 已重连，检查是否反复断开','Reconnected, check for repeated drops'):''].filter(Boolean).join(' · '),
      recheck:row?.stage==='observing'?tr('MQTT 已重连，观察稳定性','MQTT reconnected, check stability'):
        row?.stage==='verify'?tr('升级已转正，复查原故障','Verify the original fault'):tr('已标记恢复，复查后关闭','Review before closure'),
      review:multiple ? tr('批准将保留最新一份，其余合并','Approval keeps the latest and merges the others') : '',
      ready:tr('修复包 ','Candidate ')+latest.get(r?.reportId)?.packageVersion+tr(' 已就绪',' ready'),
      need_pkg:tr('研发排查 · 等待修复方案','Engineering · Awaiting a fix'),
      testing:test?.verifyUntil ? tr('验证截至 ','Verify by ')+fmtTime(test.verifyUntil) : tr('等待判定','Awaiting verdict'),
      issue:v?.summary || tr('需核查升级结果','Check upgrade result'),
    }[key];
    return h('div',{class:'fw-item'},
      h('div',{class:'fw-row'},
        badge(types[key][0],key),
        h('div',{class:'fw-subject'},
          h('strong',{},r ? title(code) : 'OTA '+(test.packageVersion||'')),
          code ? h('code',{},code,g ? ' · '+g.sev : '') : null,
          hint ? muted(hint) : null,
          key==='ready' && latest.get(r?.reportId)?.deviceBuildType ? build(latest.get(r.reportId)) : null),
        h('div',{class:'fw-meta'},who,
          g ? muted(g.reports.length+tr(' 份报告',' reports')+' · '+g.hits+tr(' 次',' hits')) : null,
          muted(fmtTime(test?.createdAt && ['issue','testing'].includes(key)?test.createdAt:r?.updatedAt))),
        actions(
          multiple ? button(expanded?tr('收起','Collapse'):tr('展开 ','Expand ')+g.reports.length,()=>{
            if (expanded) ui.expanded.delete(code); else ui.expanded.add(code);
            api.render();
          }) : r ? view(r) : null,
          ...ticketActions(row),
          ['issue','testing'].includes(key) ? button(tr('查看验证','Verification'),()=>showTest(test)) : null,
          g && canAct ? button(multiple?tr('全部驳回','Reject group'):tr('驳回','Reject'),
            ()=>multiple?rejectReports(g.reports,code):approve(r,'reject'),'danger') : null,
          g && canAct ? button(tr('批准','Approve'),()=>approveGroup(g),'primary') : packageActions(r))),
      expanded ? h('div',{class:'fw-children'},...g.reports.map(x=>h('div',{class:'fw-between'},
        muted(fmtTime(x.updatedAt)+' · '+(x.devices||[]).map(devName).join(', ')),view(x)))) : null);
  }

  function tasks() {
    const list = items.filter(x=>ui.filter==='all'||x.key===ui.filter);
    const reviews = groups.flatMap(g=>g.reports);
    const previous = tests.find(c=>byTest.get(c.campaignId)?.outcome==='confirmed');
    return h('section',{class:'glass fw-panel'},
      h('div',{class:'fw-between'},choices([['all',tr('全部','All')],...Object.entries(types).map(([k,[s]])=>[k,s])],
        ui.filter,k=>jump('tasks',k)),
        canAct && reviews.length && ['all','review'].includes(ui.filter)
          ? button(tr('驳回所有待审批','Reject all')+' ('+reviews.length+')',()=>rejectReports(reviews,tr('全部待审批报告','All reports in review')),'danger') : null),
      h('div',{class:'fw-task-note'},icon('circle-info'),
        muted(fleet.mode==='paused'?tr('已暂停自动建单','Intake paused'):
          !canAct?tr('只读 · 仅显示已保存的任务','Read only · Saved tasks'):
          ctx.scanNote || tr('打开或刷新时检查设备诊断，首次检查最近 24 小时。','Checks diagnoses on entry and refresh. First scan covers 24h.'))),
      pages(list,ui.tasks,api.render,taskRow),
      h('div',{class:'fw-foot'},muted(tr('AI 请求排队 ','Queued AI requests ')+ctx.waiting+'  ·  '+tr('仅观察 ','Observation ')+ctx.observeN),
        archived ? button(tr('已移出 ','Archived ')+archived+tr(' · 查看或恢复',' · View or restore'),()=>jump('upgrade')) : null,
        previous ? button(tr('最近转正 · ','Latest confirmed · ')+devName(previous.deviceId)+' · '+previous.packageVersion,()=>showTest(previous)) : null));
  }

  function timeline(c) {
    const v = byTest.get(c.campaignId);
    const pending = activeTest(c);
    const tone = pending?'testing':c.state==='ROLLBACK_OR_HOLD'?'issue':'ready';
    const status = pending ? tr('验证中','Verifying') : v?.outcome==='confirmed'?tr('已转正','Confirmed')
      : tone==='issue'?tr('需核查','Check result'):v?.decision||c.state||'—';
    const entry = h('div',{class:'fw-item'},
      h('div',{class:'fw-between'},controls(badge(status,tone),h('strong',{},devName(c.deviceId)+' · '+(c.packageVersion||'—')),c.targetBuildType ? buildBadge(h,c.targetBuildType,getLang().startsWith('zh')) : null),
        muted(fmtTime(c.createdAt))),
      [1,2].includes(c.verificationVersion) ? ctx.transfer(c,v) : h('div',{class:'fw-track'},muted(tr('任务已登记','Registered')),
        v?.receipt ? muted(tr('已收到回执','Receipt received')) : null,
        muted(v?.summary || (pending && c.verifyUntil ? tr('等待回执，验证截至 ','Waiting for receipt until ')+fmtTime(c.verifyUntil):status))),
      ![1,2].includes(c.verificationVersion) && v?.firmwareVersion ? muted(tr('实际版本 ','Installed ')+v.firmwareVersion+' · '+tr('启动次数 ','Boots ')+v.bootAttempts) : null,
      v?.crashDetected ? badge(tr('检出崩溃信号','Crash detected'),'issue') : null,
      raw({campaign:c,verdict:v}));
    if (ui.target && c.campaignId===ui.target) {
      ui.target=null;
      queueMicrotask(()=>{
        if (!entry.isConnected) return;
        entry.classList.add('fw-target');
        entry.scrollIntoView({block:'center'});
      });
    }
    return entry;
  }
  function upgrades() {
    const packages = [...fleet.candidates,...independent].reverse()
      .sort((a,b)=>String(b.builtAt||'').localeCompare(String(a.builtAt||'')));
    const missing = items.filter(x=>x.r && ['need_pkg','issue'].includes(x.key) && !latest.has(x.r.reportId));
    return h('div',{class:'fw-stack'},
      h('section',{class:'glass fw-panel'},
        h('div',{class:'fw-between'},h('h3',{},tr('候选固件','Candidate firmware')),
          canAct ? button(tr('独立上传升级包','Upload standalone package'),()=>openUpload(null),'primary') : null),
        muted(tr('仅用于测试设备，正式发布请前往 OTA。','For test devices only. Use OTA for releases.')),
        pages([...missing.map(x=>({reportId:x.r.reportId})),...packages],ui.packages,api.render,c=>{
          if (independent.includes(c)) return h('div',{class:'fw-item'},
            h('div',{class:'fw-between'},controls(h('strong',{},c.packageVersion),build(c),badge(tr('独立上传','Standalone'),'review'),
              muted(fmtTime(c.builtAt))),standaloneActions(c)),raw(c));
          const r = byReport.get(c.reportId);
          const current = !c.packageVersion || latest.get(c.reportId)===c;
          const code = primaryFinding(r,false)?.code;
          return h('div',{class:'fw-item'},h('div',{class:'fw-between'},
            controls(h('strong',{},c.packageVersion||tr('待上传','Upload needed')),
              c.packageVersion ? build(c) : null,muted(code || title(code)),muted(fmtTime(c.builtAt)),
              current && stageMap.get(c.reportId)?.key==='archived'
                ? badge(tr(stageMap.get(c.reportId).label,stageMap.get(c.reportId).label==='手动移出'?'Removed':'Newer release confirmed'),'observe') : null),
            actions(r?view(r):null,current?packageActions(r):null)),
            c.packageVersion ? raw(c) : null);
        })),
      h('section',{class:'glass fw-panel'},h('h3',{},tr('测试升级','Test upgrades')),
        tests.length ? muted(tr('自动核查回执，原故障需另行验证。','The console automatically checks receipts. Confirmation does not resolve the original fault.'))
          : muted(tr('暂无测试记录','Dispatch a candidate to see verification results here.')),
        tests.length ? pages(tests,ui.tests,api.render,timeline) : null));
  }
  const body = {tasks,ops:()=>ctx.operations(true),tickets:()=>ctx.operations(false),guides:ctx.guides,diag:diagnostics,upgrade:upgrades,settings,
    history:()=>historyPanel(ctx,ui,byReport,timeline,view,title)}[ui.tab]();
  return h('div',{class:'fw-stack'},stats,tabs,body);
}

function historyPanel(ctx,ui,byReport,timeline,view,title) {
  const {state,fleet,api,stageMap,primaryFinding,fmtTime,devName,deviceOptions,codeOptions} = ctx;
  const datasets = {
    reports:[tr('全部报告','Reports'),fleet.reports],campaigns:[tr('测试升级','Tests'),fleet.campaigns],
    verdicts:[tr('判定','Verdicts'),fleet.verdicts],jobs:[tr('分析任务','Jobs'),fleet.jobs],
    audit:[tr('审计流水','Audit'),fleet.audit],catalogOverlay:[tr('待确认故障码','Proposed codes'),fleet.catalogOverlay],
  };
  const f = state.fleetFilter ||= {};
  const update = patch => { Object.assign(f,{page:0},patch); api.render(); };
  const category = ui.history;
  const select = (key,placeholder,options)=>h('select',{'aria-label':placeholder,
    onchange:e=>update({[key]:e.target.value})},
    h('option',{value:''},placeholder),...options.map(o=>h('option',{value:o.value,selected:f[key]===o.value},o.label)));
  const date = (key,name)=>h('label',{},name,h('input',{type:'date',value:f[key]||'',onchange:e=>update({[key]:e.target.value})}));
  const byJob = new Map(fleet.reports.filter(r=>r.jobId).map(r=>[r.jobId,r]));
  const byCampaign = new Map(fleet.campaigns.map(c=>[c.campaignId,c]));
  const rows = datasets[category][1].map(item=>{
    const test = byCampaign.get(item.campaignId || item.target);
    const report = byReport.get(item.reportId || test?.reportId || item.target) || byJob.get(item.jobId);
    const stamp = item.at || item.updatedAt || item.createdAt || item.requestedAt;
    const status = item.outcome || item.decision || item.status || item.state || item.action || '';
    return {item,test,report,stamp,status};
  }).reverse().sort((a,b)=>String(b.stamp||'').localeCompare(String(a.stamp||'')));
  const statuses = [...new Set(rows.map(r=>r.status).filter(Boolean))].map(value=>({value,label:value}));
  const matches = rows.filter(({item,test,report,stamp,status})=>{
    if (f.status && status!==f.status) return false;
    if (f.device && ![item.deviceId,item.uuid,test?.deviceId,...(item.devices||[]),...(report?.devices||[])].includes(f.device)) return false;
    if (f.code && item.code!==f.code && ![...(report?.findings||[]),...(report?.proposedCodes||[])].some(x=>x.code===f.code)) return false;
    if (f.q && !JSON.stringify(item).toLowerCase().includes(f.q.toLowerCase())) return false;
    if (f.from || f.to) {
      const d = new Date(stamp);
      if (!Number.isFinite(+d)) return false;
      const day = new Date(+d-d.getTimezoneOffset()*60000).toISOString().slice(0,10);
      if ((f.from && day<f.from) || (f.to && day>f.to)) return false;
    }
    return true;
  });
  const search = h('input',{type:'search',value:f.draft ?? f.q ?? '',oninput:e=>{f.draft=e.target.value;},placeholder:tr('搜索 ID 或内容','Search ID or text')});
  return h('section',{class:'glass fw-panel'},
    choices(Object.entries(datasets).map(([id,[name,list]])=>[id,name+' · '+list.length]),category,
      k=>{ui.history=k;update({status:''});}),
    h('form',{class:'fw-filters',onsubmit:e=>{e.preventDefault();update({q:search.value.trim()});}},
      date('from',tr('从','From')),date('to',tr('到','To')),
      select('device',tr('全部设备','All devices'),deviceOptions),select('code',tr('全部故障码','All codes'),codeOptions),
      select('status',tr('全部状态','All states'),statuses),search,
      h('button',{type:'submit',class:'gbtn btn-sm'},tr('搜索','Search')),
      button(tr('重置','Reset'),()=>{state.fleetFilter={};api.render();}),muted(matches.length+' / '+rows.length)),
    pages(matches,f,api.render,({item,stamp,status,report})=>{
      if (category==='campaigns') return timeline(item);
      const code = item.code || primaryFinding(report,false)?.code;
      const stage = stageMap.get(report?.reportId);
      const name = category==='reports' ? title(code) : item.action || item.packageVersion || item.jobId || item.title || code || '—';
      const who = item.actor || devName(item.deviceId || report?.devices?.[0]);
      return h('div',{class:'fw-item'},h('div',{class:'fw-between'},
        controls(h('strong',{},name),code && code!==name ? h('code',{},code) : null,
          category==='reports' && stage ? badge(stage.label,stage.key) : null,
          status && status!==name ? muted(status) : null,who ? muted(who) : null),
        actions(muted(fmtTime(stamp)),report ? view(report) : null)),
        item.summary || item.detail ? muted(String(item.summary || item.detail)) : null,
        item.analysisRequested ? muted(tr('已请求分析','Analysis requested')) : null,
        category==='reports' ? null : raw(item));
    }));
}
