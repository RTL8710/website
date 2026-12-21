import test from 'node:test';
import assert from 'node:assert/strict';
import {policyPanel} from '../console/admin/fleet-policy.js';
import {policy} from '../console/admin/fleet-intake.js';

// Minimal DOM for the real h() helper, including dynamically added fieldsets.
function element(tag) {
  return {tag,kids:[],style:{},props:{},
    setAttribute(k,v){this.props[k]=v;},
    addEventListener(k,fn){this[k]=fn;},
    appendChild(kid){this.kids.push(kid);kid.remove=()=>this.kids.splice(this.kids.indexOf(kid),1);},
    all(tag){return [this,...this.kids.flatMap(k=>k.all(tag))].filter(k=>k.tag===tag);},
    querySelector(tag){return this.all(tag)[0];},
    focus(){},
  };
}
globalThis.document={createElement:element,createTextNode:text=>({...element('#text'),text})};
const button=(root,title)=>root.all('button').find(b=>b.kids.some(k=>k.text===title));
const event=value=>({target:{value,valueAsNumber:Number(value)}});

test('English editor supports module and code overrides, inheritance, duplicate rejection and removal',async()=>{
  const original={...policy(),moduleRules:{mqtt:{cooldownMin:45,minHits:6}},recovery:'check power'};
  let saved;
  const root=policyPanel(original,false,next=>{saved=next;},[{value:'MQTT_FAIL',label:'MQTT unavailable'}]);
  const save=button(root,'Save rules');
  const [moduleAdd,codeAdd]=root.all('button').filter(b=>b.kids[0]?.text==='Add rule');
  const picker=root.all('input').find(k=>k.props.list);
  assert.equal(root.querySelector('datalist').querySelector('option').props.value,'MQTT_FAIL');
  const mqtt=root.all('fieldset')[2];
  mqtt.all('input')[0].input(event(''));
  assert.equal(original.moduleRules.mqtt.minHits,6);
  const modulePicker=root.all('select').find(k=>k.kids.some(o=>o.props.value==='mqtt'));
  modulePicker.value='camera';
  moduleAdd.click();
  root.all('fieldset').at(-1).querySelector('select').change(event('critical'));
  for (const code of ['','HEALTHY','MQTT_FAIL','mqtt_fail']) {
    picker.value=code;
    codeAdd.click();
  }
  assert.equal(root.all('fieldset').length,5);
  const added=root.all('fieldset').at(-1);
  const [hits,minutes,recovery]=added.all('input');
  hits.input(event('2.5'));
  await save.click();
  assert.equal(saved,undefined);
  hits.input(event('2'));
  minutes.input(event('0'));
  recovery.input(event('  Check broker  '));
  await save.click();
  assert.deepEqual(saved.moduleRules,{mqtt:{cooldownMin:45},camera:{minSeverity:'critical'}});
  assert.deepEqual(saved.codeRules,{MQTT_FAIL:{minHits:2,cooldownMin:0,recovery:'Check broker'}});
  button(added,'Remove').click();
  await save.click();
  assert.equal(saved.codeRules,undefined);
  assert.equal(saved.recovery,'check power');
});

test('read-only panel shows existing overrides without edit controls',()=>{
  const root=policyPanel({...policy(),codeRules:{TEST:{recovery:'检查线束'}}},true,null);
  assert.equal(root.all('button').length,0);
  assert.ok(root.all('input').some(n=>n.props.value==='检查线束'));
  assert.ok([...root.all('input'),...root.all('select')].every(n=>Object.hasOwn(n.props,'disabled')));
});
