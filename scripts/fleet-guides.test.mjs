import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {guidePanel,knowledgeBase} from '../console/admin/fleet-guides.js';
import {diagnosticView} from '../console/admin/diagnostic-view.js';

const {faults:catalog}=JSON.parse(readFileSync(new URL('../console/device/fault-catalog.json',import.meta.url)));
const code='KER_FATAL_SIGNAL';
// Use the real h() implementation. Cases are untrusted text, never HTML.
globalThis.document={
  createTextNode:value=>value,
  createElement:tag=>({
    tag,children:[],attrs:{},
    setAttribute(k,v){this.attrs[k]=v;},
    addEventListener(k,v){this[k]=v;},
    appendChild(child){this.children.push(child);},
    append(...nodes){this.children.push(...nodes);},
    replaceChildren(...nodes){this.children=nodes;},
    set innerHTML(_){assert.fail('unsafe HTML');},
  }),
};
const all = (node,tag)=>typeof node==='string'?[]:[...(node.tag===tag?[node]:[]),...node.children.flatMap(child=>all(child,tag))];
const content = node=>typeof node==='string'?node:node.children.map(content).join(' ');
const byClass = (node,name)=>all(node,'details').filter(d=>d.className===name);
const input = value=>({target:{value}});

test('every catalog code has bilingual guidance with separate engineering and case disclosures',()=>{
  assert.equal(catalog.length,189);
  for (const f of catalog) for (const zh of [true,false]) {
    const node=guidePanel({catalog,code:f.code,zh});
    assert.equal(node.tag,'details');
    assert.equal(node.attrs.open,undefined);
    const service=content(all(node,'dl')[0]);
    assert.ok(service.includes(f.summary_i18n[zh?'zh':'en']));
    assert.match(service,zh?/恢复依据/:/Recovery evidence/);
    assert.match(service,zh?/可能原因/:/Possible cause/);
    const [technical]=byClass(node,'fg-tech');
    assert.equal(technical.attrs.open,undefined);
    assert.ok(content(technical).includes(f.playbook_i18n[zh?'zh':'en'][0]));
    assert.equal(byClass(node,'fg-cases')[0].attrs.open,undefined);
  }
});
test('approved cases match only this code, with explicit model and version evidence ranked first',()=>{
  const cases=[
    {code,version:'1.3',solution:'Version alone'},
    {code,model:'Mini',solution:'Model alone'},
    {code:'IDX_DB_LOCK',solution:'Unrelated'},
    {code,model:'mini',version:'v1.3',solution:'<img onerror="test">'},
    {code,solution:'Unknown inputs'},
  ];
  const node=guidePanel({catalog,code,cases,model:'Mini',version:'1.3',zh:false});
  const articles=all(node,'article').map(content);
  assert.equal(articles.length,4);
  assert.match(articles[0],/Model and version match.*<img/);
  assert.match(articles[1],/Model match/);
  assert.match(articles[2],/Version match/);
  assert.doesNotMatch(content(all(node,'dl')[0]),/<img|Model alone/);
  const missing=guidePanel({catalog,code,cases,zh:false});
  assert.doesNotMatch(content(missing),/Model match|Version match|Model and version match/);
  assert.match(content(missing),/No incident version provided/);
});
test('incremental bilingual search, module, severity and page changes are intersected locally',()=>{
  const state={fleetUI:{}};
  const node=knowledgeBase({catalog,state,zh:true,render:assert.fail});
  const [q]=all(node,'input'), [module,level]=all(node,'select');
  const codes=()=>all(node,'code').map(content);
  assert.equal(codes().length,12);
  all(node,'button').find(b=>content(b)==='下一页').click();
  assert.equal(codes()[0],catalog[12].code);
  q.input(input('crash 崩溃'));
  assert.ok(codes().includes(code));
  module.change(input('system_kernel'));
  level.change(input('critical'));
  assert.deepEqual(codes(),[code]);
  level.change(input('info'));
  assert.deepEqual(codes(),[]);
  level.change(input(''));
  module.change(input(''));
  q.input(input('cam_stream_stalled'));
  assert.deepEqual(codes(),['CAM_STREAM_STALLED']);
  q.input(input('传感器'));
  assert.ok(codes().length);
});
test('diagnosis includes one panel per finding, uses only batch metadata and labels restart sources',()=>{
  const batch={firmwareVersion:'1.2',candidateVersion:'9.9'};
  const summary={findings:[{code},{code:'NEW_CODE'}],health:{restartKind:'guard',restartAt:1700000000}};
  const {diagnosis,metrics}=diagnosticView(batch,summary,catalog,true,[{code,version:'1.2',solution:'例'}]);
  assert.equal(byClass(diagnosis,'fg-guide').length,2);
  assert.match(content(diagnosis),/同版本/);
  assert.match(content(diagnosis),/目录暂无此码/);
  assert.doesNotMatch(content(diagnosis),/9\.9/);
  assert.match(content(metrics),/内存保护/);
  assert.ok(content(metrics).includes(new Date(1700000000000).toLocaleString()));
  assert.doesNotMatch(content(diagnosticView(batch,{...summary,health:{}},catalog,true).metrics),/最近重启/);
  assert.match(content(diagnosticView(batch,{...summary,health:{restartKind:'other'}},catalog,false).metrics),/Unknown source/);
});
