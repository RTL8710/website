import {h} from '../lib/ui.js';
import {available} from './fleet-ops.js?v=20261222g';
import {effectiveRule} from './fleet-intake.js?v=20261222g';

const labels={
  new:['待处理','New'],support:['售后处理中','Support'],engineering:['研发处理中','Engineering'],
  verify:['原故障待验证','Verify fix'],testing:['升级验证中','OTA testing'],issue:['升级异常','OTA issue'],
  observing:['已连通待观察','Reconnected'],recovered:['已恢复待复查','Review recovery'],closed:['已关闭','Closed'],ignored:['已忽略','Ignored'],
  reopened:['重新处理','Reopened'],take:['接单','Take'],transfer:['转交研发','Escalate'],
  note:['添加记录','Add note'],ignore:['忽略','Ignore'],reopen:['重新打开','Reopen'],
  recover:['标记恢复','Record recovery'],close:['确认关闭','Confirm closure'],draft:['提交解决案例','Submit solution'],
  publish:['审核发布','Approve case'],reject:['退回案例','Reject case']
};
const button=(text,onclick,on=false)=>h('button',{type:'button',class:'gbtn btn-sm'+(on?' primary':''),onclick},text);
const muted=text=>h('span',{class:'fw-muted'},text);
const controls=(...kids)=>h('div',{class:'fw-controls'},...kids);
const time=n=>n?new Date(n).toLocaleString():'—';
const tone=s=>({new:'review',verify:'review',recovered:'ready',reopened:'issue',issue:'issue',
  support:'testing',engineering:'need_pkg',testing:'testing'}[s]||'observe');
function words(zh) {
  const t=(a,b)=>zh?a:b;
  const label=k=>labels[k]?.[zh?0:1]||k;
  return {t,label,tag:k=>h('span',{class:'fw-badge fw-'+tone(k)},label(k))};
}
export function opsPage({state,zh,rows,devName,openReport,render,overview}) {
  const {t,label,tag}=words(zh);
  const ui=state.fleetUI;
  const filter=ui.opsFilter||'all';
  const pick=k=>{ui.tab='tickets';ui.opsFilter=k;ui.opsPage=0;render();};
  const groups=[
    ['new',['new','reopened']],['support',['support']],['engineering',['engineering']],
    ['verify',['testing','verify']],['recovered',['recovered','observing']],['issue',['issue']],
    ['closed',['closed']],['ignored',['ignored']]
  ];
  const matches=k=>k==='all'?rows:rows.filter(x=>groups.find(g=>g[0]===k)?.[1].includes(x.stage));
  const name=k=>k==='verify'?t('待验证','Verification'):label(k);
  const actions=r=>button(t('查看工单','Open ticket'),()=>openReport(r.r));
  const line=r=>h('div',{class:'fw-item fw-between'},controls(tag(r.stage),
    h('strong',{},devName(r.device)),h('code',{},r.code),muted('×'+r.count),muted(time(r.seen)),
    r.draft?muted(t('案例待审核','Case awaiting review')):null),actions(r));
  const panel=(title,...items)=>h('section',{class:'glass fw-panel'},h('h3',{},title),...items);
  if (overview) {
    const codes=new Map();
    for(const row of rows.filter(r=>r.stage!=='ignored')) codes.set(row.code,(codes.get(row.code)||0)+row.count);
    return h('div',{class:'fw-stack'},
      panel(t('工单分布','Tickets by stage'),muted(t('同设备、同故障码合并统计。上方数字为审批及下发任务。','One ticket per device and fault code. Top counts cover approvals and delivery.')),
        h('div',{class:'ops-grid'},groups.map(([k])=>h('button',{type:'button',class:'ops-stat',onclick:()=>pick(k)},
          muted(name(k)),h('strong',{},String(matches(k).length)))))),
      h('div',{class:'fw-split'},
        panel(t('高频故障 · 累计次数','Most frequent faults'),...[...codes].sort((a,b)=>b[1]-a[1]).slice(0,6).map(([code,n])=>
          h('div',{class:'fw-between'},h('code',{},code),h('strong',{},String(n)))),!codes.size?muted(t('暂无数据','No data')):null),
        panel(t('处理统计','Activity'),...[['take','接单','Taken'],['transfer','转交研发','Escalations'],['recover','标记恢复','Recoveries'],['close','确认关闭','Closures'],['publish','案例发布','Published cases']].map(([k,cn,en])=>
          h('div',{class:'fw-between'},muted(t(cn,en)),h('strong',{},String(rows.reduce((sum,r)=>sum+r.events.filter(e=>e.action===k).length,0))))))),
      panel(t('最近发生','Recent occurrences'),...rows.filter(r=>r.stage!=='ignored').slice(0,5).map(line),button(t('查看全部工单','All tickets'),()=>pick('all'))));
  }
  const list=matches(filter);
  const page=Math.min(ui.opsPage||0,Math.max(0,Math.ceil(list.length/10)-1));
  return panel(t('故障工单','Fault tickets'),h('div',{class:'fw-pills'},['all',...groups.map(x=>x[0])].map(k=>
    h('button',{type:'button','aria-pressed':String(filter===k),onclick:()=>pick(k)},(k==='all'?t('全部','All'):name(k))+' '+matches(k).length))),
    ...list.slice(page*10,page*10+10).map(line),!list.length?muted(t('暂无对应工单','No matching tickets')):null,
    list.length>10?controls(page?button(t('上一页','Previous'),()=>{ui.opsPage=page-1;render();}):null,
      muted((page+1)+' / '+Math.ceil(list.length/10)),list.length>(page+1)*10?button(t('下一页','Next'),()=>{ui.opsPage=page+1;render();}):null):null);
}

export function ticketPanel({row,zh,canAct,save,policy,busy,initialAction}) {
  const {t,label,tag}=words(zh);
  const rule=effectiveRule(policy||undefined,row.code,row.f.module);
  const options=available(row);
  const select=(arr,caption)=>h('select',{'aria-label':caption},arr.map(([value,text])=>h('option',{value:String(value)},text)));
  const action=select(options.map(k=>[k,label(k)]),t('处理方式','Action'));
  if (options.includes(initialAction)) action.value=initialAction;
  const duration=select([[-1,t('仅忽略本次，复发提醒','Only this occurrence')],[1,t('1 小时','1 hour')],[24,t('1 天','1 day')],[168,t('7 天','7 days')],[0,t('长期，直至手动解除','Until reopened')]],t('忽略时长','Ignore duration'));
  const reason=select([['误报','False positive'],['低优先级','Low priority'],['人为操作（手动重启等）','Operator action (manual restart, etc.)'],['实验室测试','Lab test'],['正常维护','Maintenance'],['其他','Other']].map(x=>[t(...x),t(...x)]),t('忽略原因','Reason'));
  const ignore=controls(reason,duration);
  const note=h('textarea',{rows:3,maxLength:1200,'aria-label':t('处理记录','Note')});
  const msg=h('span',{role:'alert',class:'fw-muted'});
  const check=h('input',{type:'checkbox'});
  const confirm=h('label',{class:'fw-controls'},check,t('已通过最新有效数据或现场操作验证，确认结果可复现','Verified with current measurements or an on-site check'));
  const submit=h('button',{type:'submit',class:'gbtn primary btn-sm',disabled:busy},t('保存处理','Save action'));
  const update=()=>{
    const a=action.value;
    ignore.hidden=a!=='ignore';confirm.hidden=!['recover','close','publish'].includes(a);
    note.placeholder=a==='draft'?t('填写可复用的解决步骤，移除个人信息','Redacted solution steps'):
      t('记录操作、依据或交接说明。勿填写凭证及客户隐私。','Describe evidence or handoff. No secrets or personal data.');
    check.checked=false;msg.textContent='';
  };
  if (action.addEventListener) {action.addEventListener('change',update);update();}
  const form=h('form',{class:'ops-form',onsubmit:async e=>{
    e.preventDefault();
    if (submit.disabled) return;
    const a=action.value;
    const text=note.value.trim();
    if (!text && a!=='take' && !(a==='ignore' && reason.value!==t('其他','Other'))) {
      msg.textContent=t('请填写处理记录或验证依据','Provide a note or evidence');return;
    }
    if (!confirm.hidden && !check.checked) {msg.textContent=t('请先核实处理结果','First verify the outcome');return;}
    submit.disabled=true;
    try {await save(row,{action:a,note:a==='ignore'?[reason.value,text].filter(Boolean).join(' · '):text,hours:Number(duration.value)});}
    catch(err){msg.textContent=err.message;submit.disabled=false;}
  }},controls(action,submit),ignore,note,confirm,msg);
  const log=row.events.slice().reverse().map(e=>h('li',{},h('strong',{},label(e.action)),
    muted([time(e.at),e.actor,e.version].filter(Boolean).join(' · ')),e.note?h('div',{},e.note):null,
    e.action==='ignore'?muted(e.once?t('仅本次','This occurrence only'):e.until?t('忽略至 ','Ignored until ')+time(e.until):t('长期忽略','Until reopened')):null));
  return h('section',{class:'ops-ticket'},controls(tag(row.stage),h('code',{},row.code),muted(row.device)),
    row.route==='camera'?muted(t('售后先检查摄像头供电、接线和画面。','Support should check camera power, wiring and video.')):null,
    row.route==='dns'?muted(t('检查 DNS 解析、网关和网络出口。','Check DNS, gateway and uplink.')):null,
    row.connectedAt?muted(t('MQTT 已连接 · ','MQTT connected · ')+time(row.connectedAt)):null,
    row.stage==='observing'?muted(t('连接已恢复，复查稳定性后再关闭。','Check stability before closing.')):null,
    row.test?muted('OTA '+row.test.packageVersion+' · '+(row.verdict?.summary||row.test.state)):null,
    row.stage==='verify'?muted(t('固件已转正。原故障证据不足，请点名或现场复查。','Firmware confirmed. Verify the original issue separately.')):null,
    row.stage==='reopened'?muted(t('请复查最新发生时间和此前记录','Compare the latest event with the previous history.')):null,
    row.r.evidenceTruncated?h('div',{class:'fw-alert'},t('最新日志已截断，请补充点名日志或现场复查后再确认恢复。','Latest log truncated. Collect fresh data or verify on site.')):null,
    rule.recovery?muted(t('恢复判据 · ','Recovery criteria · ')+rule.recovery):null,
    row.draft?h('div',{},h('strong',{},t('案例待审核 · ','Review case · ')),row.draft.solution):null,
    canAct?form:null,
    h('details',{},h('summary',{},t('处理记录','Activity')+' · '+log.length),h('ol',{},...log,
      h('li',{},muted(t('报告首次记录 ','First recorded ')+time(stampOf(row)))))));
}
function stampOf(row){return Date.parse(row.f.firstSeen||row.r.range?.from)||row.seen;}
