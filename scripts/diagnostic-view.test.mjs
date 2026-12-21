// Offline view regressions with a minimal replacement for the DOM builder.
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { summarize } from '../console/admin/diagnostic-log.js';

const hooks = registerHooks({
  resolve(specifier,context,next) {
    if (specifier !== '../lib/ui.js') return next(specifier,context);
    const mock = 'export const h=(tag,props,...children)=>({tag,props,children,append(...kids){children.push(...kids)}})';
    return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(mock)};
  },
});
const {eventView,diagnosticView} = await import('../console/admin/diagnostic-view.js');
const {diagnosticLimit,timePicker,windowLabel}=await import('../console/admin/diagnostic-time.js');
hooks.deregister();

function view(events) {
  const summary = summarize({events},[]);
  const root = eventView(events,summary.ignored,true);
  const [header,lines] = root.children;
  const [title,toggle] = header.children;
  return {summary,title,lines,toggle};
}
const maintenance = {level:'WARNING',message:'SdCardService.cpp:357] File deleted successfully: sample.MP4'};

test('every maintenance event is visible on open even when diagnosis excludes the entire batch',()=>{
  const events = Array.from({length:218},(_,i)=>({...maintenance,ts:String(i)}));
  const original = JSON.stringify(events);
  const {summary,title,lines,toggle} = view(events);
  assert.equal(summary.warnings,0);
  assert.equal(summary.ignored,218);
  assert.match(title.textContent,/原始日志 · 218/);
  assert.equal(lines.tag,'pre');
  const raw = lines.textContent;
  assert.equal(raw.split('\n').length,218);
  toggle.props.onclick();
  assert.match(lines.textContent,/全部记录已隐藏/);
  assert.match(title.textContent,/0 \/ 218/);
  toggle.props.onclick();
  assert.equal(lines.textContent,raw);
  assert.equal(JSON.stringify(events),original);
});

test('optional filtering keeps errors and does not carry over to another batch',()=>{
  const events = [maintenance,{level:'WARN',message:'[RSS_FN] sample'},
    {level:'ERROR',message:'No space left on device'}];
  const {summary,lines,toggle} = view(events);
  assert.equal(summary.errors,1);
  toggle.props.onclick();
  assert.match(lines.textContent,/No space/);
  assert.doesNotMatch(lines.textContent,/deleted|RSS_FN/);
  assert.match(view(events).lines.textContent,/RSS_FN/);
});

test('an empty upload is distinct from a hidden batch',()=>{
  const {lines,toggle} = view([]);
  assert.match(lines.textContent,/此批次没有日志记录/);
  assert.equal(toggle,null);
});

test('log search works independently of noise filtering and resets to original text',()=>{
  const events=[maintenance,{level:'ERROR',message:'Abnormal restart'}];
  const root=eventView(events,1,true);
  const [header,lines]=root.children;
  const [,toggle,search,copy]=header.children;
  const full=lines.textContent;
  search.value='SAMPLE';
  search.props.oninput();
  assert.match(lines.textContent,/sample.MP4/);
  assert.doesNotMatch(lines.textContent,/restart/);
  toggle.props.onclick();
  assert.equal(copy.disabled,true);
  search.value='';
  search.props.oninput();
  toggle.props.onclick();
  assert.equal(lines.textContent,full);
  assert.equal(copy.disabled,false);
});

test('device metrics come from the selected batch and legacy logs keep the diagnosis without invented readings',()=>{
  const batch={events:[],diagnosis:{version:1,health:{cpuPercent:13.5,mqtt:true,ota:'confirmed'}}};
  const current=diagnosticView(batch,summarize(batch,[]),[],true);
  assert.match(JSON.stringify(current.metrics),/13.5%/);
  assert.match(JSON.stringify(current.diagnosis),/已转正/);
  assert.doesNotMatch(JSON.stringify(current.diagnosis),/13.5%/);
  const old={events:[]};
  const legacy=diagnosticView(old,summarize(old,[]),[],true);
  assert.match(JSON.stringify(legacy.metrics),/未采集设备指标/);
  assert.doesNotMatch(JSON.stringify(legacy.metrics),/13.5%/);
  assert.match(JSON.stringify(legacy.diagnosis),/历史日志初筛/);
});

test('window options use device capabilities, retain minute units and never exceed 30 days',()=>{
  assert.equal(diagnosticLimit({}),1440);
  assert.equal(diagnosticLimit({maxDiagnosticSec:86400}),1440);
  assert.equal(diagnosticLimit({maxDiagnosticSec:2592000}),43200);
  assert.equal(diagnosticLimit({maxDiagnosticSec:3000000}),43200);
  assert.equal(windowLabel(30,true),'30 分钟');
  assert.equal(windowLabel(720,true),'12 小时');
  for (const days of [3,5,7,15,30]) assert.equal(windowLabel(days*1440,true),days+' 天');
  const field=timePicker({title:'时长',value:30,limit:43200,zh:true});
  assert.equal(field.children[1].props['aria-haspopup'],'dialog');
});
