import { h } from '../lib/ui.js';
import { modules, policy, recoveryLimit, validCode } from './fleet-intake.js?v=20261221m';

export function policyPanel(settings,zh,save,catalog=[]) {
  const t=(a,b)=>zh?a:b;
  let draft,invalid=false;
  try { draft=policy(settings); } catch { draft=policy(); invalid=true; }
  const labels=['系统','崩溃','MQTT','相机','录像','内存','Agora','KVS','OTA'];
  const label=m=>zh?labels[modules.indexOf(m)]:m;
  const inherit=t('继承','Inherit');
  const message=h('div',{role:'alert',class:'fw-alert'},invalid?t('规则异常，已暂停建单，请重新保存。','Invalid policy. Save again to resume intake.'):'');
  const submit=h('button',{type:'button',class:'gbtn primary btn-sm',disabled:!save,onclick:async()=>{
    submit.disabled=true;
    try {
      let next;
      try { next=policy(draft); }
      catch {
        message.textContent=t('请至少选择一个模块，并核对所有规则。次数为 1–1000，冷却为 0–43200 整分钟。',
          'Select at least one module. Check all rules for whole numbers of 1–1000 hits and 0–43200 cooldown minutes.');
        return;
      }
      message.textContent='';
      await save(next);
    }
    catch(e) { message.textContent=e.message; }
    finally { submit.disabled=false; }
  }},t('保存建单规则','Save rules'));

  function fields(rule) {
    const partial=rule!==draft;
    const amount=(title,key,min,max)=>h('label',{},title,h('input',{type:'number',min,max,step:1,
      disabled:!save,value:rule[key],placeholder:partial?inherit:null,oninput:({target})=>{
        if (partial && target.value==='' && !target.validity?.badInput) delete rule[key];
        else rule[key]=target.valueAsNumber;
      }}));
    return h('div',{class:'fw-filters'},
      h('label',{},t('最低故障等级','Minimum severity'),h('select',{disabled:!save,onchange:({target})=>{
        if (target.value) rule.minSeverity=target.value;
        else delete rule.minSeverity;
      }},partial?h('option',{value:''},inherit):null,
      ['critical','error','warn'].map(v=>h('option',{value:v,selected:v===rule.minSeverity},v.toUpperCase()+'+')))),
      amount(t('24 小时内命中次数','Hits in 24 hours'),'minHits',1,1000),
      amount(t('冷却时间（分钟）','Cooldown (minutes)'),'cooldownMin',0,43200),
      h('label',{style:{flex:'1 1 320px'}},t('恢复说明','Recovery instructions'),
        h('input',{type:'text',style:{flex:1,maxWidth:'100%'},disabled:!save,value:rule.recovery,maxlength:recoveryLimit,
          placeholder:partial?inherit:t('可选，仅用于人工处置','Optional, for operators only'),
          oninput:({target})=>{
            if (target.value.trim()) rule.recovery=target.value.trim();
            else delete rule.recovery;
          }})));
  }

  function overrides(kind,title) {
    const byCode=kind==='codeRules';
    const rules=draft[kind] ||= {};
    const row=key=>{
      const item=h('fieldset',{},
        h('legend',{style:{overflowWrap:'anywhere'}},byCode?key:label(key),' ',
          save?h('button',{type:'button',class:'gbtn btn-sm',onclick:()=>{
            delete rules[key];
            item.remove();
            notice.textContent='';
          }},t('移除','Remove')):null),
        fields(rules[key]));
      return item;
    };
    const list=h('div',{class:'fw-stack'},Object.keys(rules).map(row));
    const notice=h('span',{role:'alert',class:'fw-alert'});
    const picker=byCode?h('input',{list:'fw-policy-codes',type:'text',maxlength:72,placeholder:t('输入或选择故障码','Enter or choose a code')}):
      h('select',{},modules.map(m=>h('option',{value:m},label(m))));
    const add=h('button',{type:'button',class:'gbtn btn-sm',onclick:()=>{
      const key=byCode?picker.value.trim().toUpperCase():picker.value;
      if (byCode && !validCode(key)) {
        notice.textContent=t('故障码仅限字母、数字和下划线，不能为 HEALTHY。','Use letters, digits or underscores. HEALTHY is reserved.');
        return;
      }
      if (Object.hasOwn(rules,key)) {
        notice.textContent=t('已有此规则，请直接编辑。','This rule already exists. Edit it below.');
        return;
      }
      notice.textContent='';
      rules[key]={};
      const added=row(key);
      list.appendChild(added);
      if (byCode) picker.value='';
      added.querySelector('select').focus();
    }},t('添加规则','Add rule'));
    return h('div',{class:'fw-stack'},
      save?h('div',{class:'fw-filters'},h('label',{},title,picker),add,notice,
        byCode?h('datalist',{id:'fw-policy-codes'},catalog.map(c=>{
          const code=c?.value ?? c?.code;
          return validCode(code)?h('option',{value:code,label:c.title||c.label||code}):null;
        })):null):h('div',{class:'fw-muted'},title,Object.keys(rules).length?'':t(' · 无',' · None')),
      list);
  }

  return h('section',{class:'glass fw-panel fw-rule'},
    h('div',{class:'fw-between'},h('h3',{},t('自诊断建单规则','Diagnostic task rules')),save?submit:null),
    message,
    h('div',{class:'fw-muted'},t('仅处理已上传的设备自诊断结果。不会开启采集、调用 AI 或下发升级。','Applies to uploaded device diagnoses only. No collection, AI or OTA.')),
    h('fieldset',{},h('legend',{},t('全局默认规则','Global defaults')),fields(draft)),
    h('fieldset',{},h('legend',{},t('模块白名单','Allowed modules')),
      h('div',{class:'fw-controls'},modules.map(m=>h('label',{},
        h('input',{type:'checkbox',checked:draft.modules.includes(m),disabled:!save,onchange:e=>{
          draft.modules=e.target.checked?[...draft.modules,m]:draft.modules.filter(k=>k!==m);
        }}),h('span',{},label(m)))))),
    h('div',{class:'fw-muted'},t('仅白名单模块参与建单。各项优先使用故障码规则，留空时依次沿用模块规则和全局默认值。恢复说明仅供人工参考。',
      'Only allowed modules can create tasks. Blank fields inherit from the module, then global defaults. Recovery instructions are for operators only.')),
    overrides('moduleRules',t('模块规则','Module rules')),
    overrides('codeRules',t('故障码规则','Fault code rules')),
    h('div',{class:'fw-muted'},t('同设备、同故障码累计。建单后进入冷却，待审批且未结案时合并。保存后新批次按新规则计数，已审批记录保持不变。',
      'Counts per device and code. Open reviews merge. Cooldown starts at creation. New rules apply to new batches.')));
}
