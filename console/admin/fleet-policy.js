import { h } from '../lib/ui.js';
import { modules, policy } from './fleet-intake.js?v=20261221k';

export function policyPanel(settings,zh,save) {
  const t=(a,b)=>zh?a:b;
  let draft,invalid=false;
  try { draft=policy(settings); } catch { draft=policy(); invalid=true; }
  const labels=['系统','崩溃','MQTT','相机','录像','内存','Agora','KVS','OTA'];
  const amount=(title,key,min,max)=>h('label',{},title,h('input',{type:'number',min,max,step:1,
    disabled:!save,value:draft[key],oninput:e=>{draft[key]=e.target.valueAsNumber;}}));
  const message=h('div',{role:'alert',class:'fw-alert'},invalid?t('规则异常，已暂停建单，请重新保存。','Invalid policy. Save again to resume intake.'):'');
  const submit=h('button',{type:'button',class:'gbtn primary btn-sm',disabled:!save,onclick:async()=>{
    submit.disabled=true;
    try { await save(policy(draft)); }
    catch(e) { message.textContent=e.message; }
    finally { submit.disabled=false; }
  }},t('保存建单规则','Save rules'));
  return h('section',{class:'glass fw-panel fw-rule'},
    h('div',{class:'fw-between'},h('h3',{},t('自诊断建单规则','Diagnostic task rules')),save?submit:null),
    h('div',{class:'fw-muted'},t('仅处理已上传的设备自诊断结果。不会开启采集、调用 AI 或下发升级。','Applies to uploaded device diagnoses only. No collection, AI or OTA.')),
    h('div',{class:'fw-filters'},
      h('label',{},t('最低故障等级','Minimum severity'),h('select',{disabled:!save,onchange:e=>{draft.minSeverity=e.target.value;}},
        ['critical','error','warn'].map(v=>h('option',{value:v,selected:v===draft.minSeverity},v.toUpperCase()+'+')))),
      amount(t('24 小时内命中次数','Hits in 24 hours'),'minHits',1,1000),
      amount(t('冷却时间（分钟）','Cooldown (minutes)'),'cooldownMin',0,43200)),
    h('fieldset',{},h('legend',{},t('模块白名单','Allowed modules')),
      h('div',{class:'fw-controls'},modules.map((m,i)=>h('label',{},
        h('input',{type:'checkbox',checked:draft.modules.includes(m),disabled:!save,onchange:e=>{
          draft.modules=e.target.checked?[...draft.modules,m]:draft.modules.filter(k=>k!==m);
        }}),h('span',{},zh?labels[i]:m))))),
    h('div',{class:'fw-muted'},t('同设备、同故障码累计。待审批时合并，建单后进入冷却。保存后新批次按新规则计数，已审批记录保持不变。',
      'Counts per device and code. Open reviews merge. Cooldown starts at creation. New rules apply to new batches.')),message);
}
