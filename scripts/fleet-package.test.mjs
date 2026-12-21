import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { filenameVersion, packageManifest } from '../console/admin/fleet-package.js';

function entry(name, body) {
  const header = Buffer.alloc(512);
  header.write(name);
  header.write(body.length.toString(8).padStart(11,'0'),124);
  header[156] = 48;
  return Buffer.concat([header,body,Buffer.alloc((512-body.length%512)%512)]);
}
test('read the root manifest past padded files and ignore nested metadata', async()=>{
  const data = {type:'system',version:'1.3.2',reboot:true};
  const archive = gzipSync(Buffer.concat([
    entry('./lib/MANIFEST.json',Buffer.from('{}')),
    entry('./program',Buffer.alloc(128001)),
    entry('./MANIFEST.json',Buffer.from(JSON.stringify(data))),Buffer.alloc(1024)
  ]));
  assert.deepEqual(await packageManifest(new Blob([archive])),data);
  assert.equal(await packageManifest(new Blob([gzipSync(Buffer.alloc(1024))])),null);
  await assert.rejects(packageManifest(new Blob(['corrupt'])));
});
test('parse standard filenames, pre-release versions and copies without extensions or leading v in the value',()=>{
  assert.equal(filenameVersion('robot_system_v1.3.2.tar.gz'),'1.3.2');
  assert.equal(filenameVersion('robot_all_v1.3.2-rc.1 (1).tar.gz'),'1.3.2-rc.1');
  assert.equal(filenameVersion('robot_system_1.3.2.tgz'),'1.3.2');
  assert.equal(filenameVersion('firmware.tar.gz'),'');
});

test('storage upload forwards browser progress and aborts the active PUT on cancel',async t=>{
  const {putS3Object}=await import('../console/lib/sigv4.js');
  const controller=new AbortController(), observed=[];
  let xhr;
  t.after(()=>{delete globalThis.window;delete globalThis.XMLHttpRequest;});
  globalThis.window={CryptoJS:{enc:{Hex:{}},HmacSHA256:()=>'mock',SHA256:()=>'mock'}};
  globalThis.XMLHttpRequest=class {
    constructor(){this.upload={};xhr=this;}
    open(){}
    setRequestHeader(){}
    send(){this.upload.onprogress({lengthComputable:true,loaded:31,total:50});}
    abort(){this.aborted=true;this.onabort();this.onloadend();}
  };
  const sending=putS3Object({accessKeyId:'mock'},{
    bucket:'test',region:'test',key:'fixture',body:new Blob(['test']),signal:controller.signal,
    onProgress:p=>observed.push(p),
  });
  assert.deepEqual(observed,[62]);
  controller.abort();
  await assert.rejects(sending,{name:'AbortError'});
  assert.equal(xhr.aborted,true);
});
