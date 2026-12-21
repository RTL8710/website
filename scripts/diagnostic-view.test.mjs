// Offline view regressions with a minimal replacement for the DOM builder.
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { summarize } from '../console/admin/diagnostic-log.js';

const hooks = registerHooks({
  resolve(specifier,context,next) {
    if (specifier !== '../lib/ui.js') return next(specifier,context);
    const mock = 'export const h=(tag,props,...children)=>({tag,props,children})';
    return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(mock)};
  },
});
const {eventView} = await import('../console/admin/diagnostic-view.js');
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
