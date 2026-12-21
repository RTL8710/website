import { h } from '../lib/ui.js';

const day = 1440;
const choices = [5,15,30,60,120,360,720,day,3*day,5*day,7*day,15*day,30*day];

export function diagnosticLimit(info) {
  const seconds = info?.maxDiagnosticSec;
  return Number.isSafeInteger(seconds) && seconds>=86400 ? Math.min(30*day,Math.floor(seconds/60)) : day;
}

export function windowLabel(minutes,zh) {
  if (minutes<60) return minutes+(zh?' 分钟':' min');
  if (minutes<day) return minutes/60+(zh?' 小时':' h');
  return minutes/day+(zh?' 天':minutes===day?' day':' days');
}

// Native modal supplies keyboard focus trapping, Escape and return-to-trigger.
export function timePicker({title,value,limit,zh,disabled,snapshot,onChange}) {
  const t=(cn,en)=>zh?cn:en;
  const label=v=>windowLabel(v,zh);
  const clock=h('i',{class:'fa-regular fa-clock','aria-hidden':'true'});
  const text=h('span',{},label(value));
  const trigger=h('button',{type:'button',class:'fw-time-trigger',disabled,'aria-haspopup':'dialog',
    'aria-label':title+' · '+label(value),onclick:()=>open()},clock,text,
    h('i',{class:'fa-solid fa-chevron-down','aria-hidden':'true'}));
  const host=h('div',{class:'fw-time-field'},h('span',{},title),trigger);
  function open() {
    let selected=value;
    const preview=h('strong');
    const update=()=>{
      const at=new Date(Date.now()+(snapshot?-1:1)*selected*60000);
      preview.textContent=at.toLocaleString(zh?'zh-CN':'en',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'});
    };
    const group=(name,options)=>h('fieldset',{},h('legend',{},name),
      h('div',{class:'fw-time-options'},...options.map(v=>h('label',{},
        h('input',{type:'radio',name:'duration',value:String(v),checked:v===value,disabled:v>limit,
          onchange:()=>{selected=v;update();}}),
        h('span',{},label(v))))));
    const modal=h('dialog',{class:'fw-time-dialog','aria-label':title,
      onclose:()=>modal.remove(),onclick:e=>{if(e.target===modal) modal.close();}},
      h('div',{class:'fw-time-inner'},
        h('div',{class:'fw-between'},h('h3',{},snapshot?t('单次回溯范围','Snapshot range'):t('限时诊断时长','Session duration')),
          h('button',{type:'button',class:'fw-time-close','aria-label':t('关闭','Close'),onclick:()=>modal.close()},
            h('i',{class:'fa-solid fa-xmark','aria-hidden':'true'}))),
        group(t('分钟','Minutes'),choices.slice(0,3)),group(t('小时','Hours'),choices.slice(3,7)),
        group(t('天','Days'),choices.slice(7)),
        limit<30*day ? h('div',{class:'fw-time-limit'},t('当前固件最多支持 ','This firmware supports up to ')+label(limit)+
          t('，升级设备固件后可选更长时间。','. Update firmware for longer windows.')) : null,
        h('div',{class:'fw-time-preview'},h('span',{},snapshot?t('预计回溯至','Look back to'):t('预计结束','Ends around')),preview),
        h('div',{class:'fw-muted'},snapshot?t('受日志留存和单批大小限制，可能只返回部分记录。','Retention and batch limits may reduce coverage.'):
          t('到期或用完 20 次尝试、2 MiB 中的任一额度即停止。','Stops on expiry, 20 attempts or 2 MiB, whichever comes first.')),
        h('div',{class:'fw-actions'},
          h('button',{type:'button',class:'gbtn btn-sm',onclick:()=>modal.close()},t('取消','Cancel')),
          h('button',{type:'button',class:'gbtn btn-sm primary',onclick:()=>{
            modal.close();
            if (!trigger.isConnected || selected>limit) return;
            text.textContent=label(selected);
            trigger.setAttribute('aria-label',title+' · '+label(selected));
            onChange(selected);
          }},t('确定','Apply')))));
    update();
    host.append(modal);
    modal.showModal();
    modal.querySelector('input:checked')?.focus({preventScroll:true});
  }
  return host;
}
