import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { filenameVersion, packageManifest, inspectOta, uploadKey, storedBuildType, releaseUploadAllowed, officialPackage, verifyRelease } from '../console/admin/fleet-package.js';

function entry(name, body) {
  const header = Buffer.alloc(512);
  header.write(name);
  header.write(body.length.toString(8).padStart(11,'0'),124);
  header[156] = 48;
  return Buffer.concat([header,body,Buffer.alloc((512-body.length%512)%512)]);
}
test('identify builds from the manifest only, keep numeric versions and isolate identical filenames',async()=>{
  const fileFor = m=>new File([gzipSync(Buffer.concat([
    entry('./MANIFEST.json',Buffer.from(JSON.stringify(m))),Buffer.alloc(1024),
  ]))],'robot_system_v1.0.0.tar.gz');
  const keys = new Set();
  const meta = {type:'system',version:'1.3.8',reboot:true};
  for (const kind of ['Debug','Test','Release',undefined,'other']) {
    const file = fileFor({...meta,deviceBuildType:kind});
    const info = await inspectOta(file,'model',true);
    const expected = !kind || kind==='other' ? '' : kind;
    assert.equal(info.version,'1.3.8');
    assert.equal(info.partition,'system');
    assert.equal(info.deviceBuildType,expected);
    const key = uploadKey({...info,file,upgradeType:'AHS',deviceType:'smartRobot'});
    assert.equal(storedBuildType(key),expected);
    if (!expected) assert.equal(key,'public/AHS/smartRobot/'+file.name);
    keys.add(key);
  }
  assert.equal(keys.size,4);
  assert.equal((await inspectOta(fileFor({...meta,type:'all',deviceBuildType:'Test'}),'system',true)).deviceBuildType,'Test');
  assert.deepEqual(await inspectOta(fileFor({...meta,type:'model',deviceBuildType:'Release'}),'model',true),{resourceType:'model',partition:'model'});
  assert.match((await inspectOta(fileFor({type:'test_report'}),'system',true)).inspectionError,/测试报告/);
  assert.match((await inspectOta(new File(['broken'],'bad.tgz'),'system',true)).inspectionError,/无法读取/);
});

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

test('official release gates check type, partition, stored object and the live version', async t=>{
  const original=globalThis.fetch;
  t.after(()=>{globalThis.fetch=original;});
  const data={type:'system',version:'1.3.8',reboot:true};
  const fileFor=m=>new File([gzipSync(Buffer.concat([entry('./MANIFEST.json',Buffer.from(JSON.stringify(m))),
      Buffer.alloc(1024)]))],'robot_system_v1.3.8.tar.gz');
  const pkg={upgradeDevicePartion:'system',upgradeDeviceType:'smartRobot',upgradeDeviceVersion:'1.3.8',
    upgradeFileUrl:'public/AHS/smartRobot/build-Release/robot_system_v1.3.8.tar.gz'};
  for (const deviceBuildType of ['Release','Test','Debug',undefined,'release']) {
    const file=fileFor({...data,deviceBuildType});
    const u={file,...await inspectOta(file,'model',true)};
    const allowed=deviceBuildType==='Release';
    assert.equal(releaseUploadAllowed(u),allowed);
    assert.equal(releaseUploadAllowed({...u,partition:'website'}),false);
    assert.equal(officialPackage({...pkg,upgradeFileUrl:pkg.upgradeFileUrl.replace('Release',String(deviceBuildType))}),allowed);
    globalThis.fetch=async()=>new Response(file);
    if (allowed) await verifyRelease(pkg,'url','1.3.7');
    else await assert.rejects(verifyRelease(pkg,'url','1.3.7'),/清单/);
  }
  assert.equal(officialPackage(pkg,'config'),false);
  assert.equal(officialPackage({...pkg,upgradeFileUrl:'public/diagnostics/fleet-candidates/build-Release/file.tgz'}),false);
  await assert.rejects(verifyRelease(pkg,'url','1.3.8'),/同版本/);
  await assert.rejects(verifyRelease(pkg,'url',''),/设备版本/);
  const file=fileFor({type:'model',version:'1.3.8'});
  assert.equal(releaseUploadAllowed({file,...await inspectOta(file,'system',true)}),true);
});
