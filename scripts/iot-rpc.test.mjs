import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {registerHooks} from 'node:module';
const mocks={
  '../config.js':"export const COGNITO={region:'test'}, IOT_ENDPOINT='test.invalid'",
  './auth.js':"export const resolvedCreds=async()=>({accessKeyId:'fixture'})",
};
const hook=registerHooks({resolve(key,ctx,next){
  return mocks[key]?{shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(mocks[key])}:next(key,ctx);
}});
const rpc=await import('../console/lib/iot-rpc.js');
hook.deregister();
test('WSS close invalidates client, topic identifies device, no automatic retransmission',async()=>{
  const clients=[],messages=[],events=[];
  globalThis.window={mqtt:{connect(){
    const client=new EventEmitter();
    clients.push(client);
    client.subscribe=(topic,opts,cb)=>{client.base=topic.slice(0,-1);cb(null,[{qos:1}]);};
    client.publish=(topic,body)=>{
      messages.push(topic);
      const {requestId}=JSON.parse(body);
      for (const id of ['unrelated','robot'])
        client.emit('message',client.base+id,JSON.stringify({requestId,id}));
      client.emit('message',client.base+'robot',JSON.stringify({method:'updateRemoteOtaStatusCommand',deviceUuid:'wrong'}));
    };
    client.end=()=>{client.connected=false;client.emit('close');};
    queueMicrotask(()=>{client.connected=true;client.emit('connect');});
    return client;
  }},CryptoJS:{HmacSHA256:()=>'',SHA256:()=>'',enc:{}},dispatchEvent:e=>events.push(e.detail)};
  try {
    assert.equal((await rpc.sendCommand('robot','read')).id,'robot');
    assert.equal(events.at(-1).deviceUuid,'robot');
    clients[0].end();
    assert.equal(messages.length,1);
    await rpc.sendCommand('robot','read');
    assert.equal(clients.length,2);
    assert.equal(messages.length,2);
  }finally{rpc.disconnect();delete globalThis.window;}
});
