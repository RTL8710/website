// Read only the root manifest. Never extract files or keep the decompressed firmware in memory.
export function filenameVersion(name) {
  return String(name).match(/(?:^|[_-])v?(\d+\.\d+(?:\.\d+)*(?:[-_][a-z\d_.-]+)?)(?: \(\d+\))?\.(?:tar\.gz|tgz)$/i)?.[1] || '';
}

const builds = ['Debug','Test','Release'];

export function packageBuildType(manifest) {
  return ['system','all'].includes(manifest?.type) && builds.includes(manifest.deviceBuildType)
    ? manifest.deviceBuildType : '';
}

// The three builds share a filename. Keep their objects distinct without changing the OTA version.
export function uploadKey({upgradeType,deviceType,file,deviceBuildType}) {
  const folder = builds.includes(deviceBuildType) ? 'build-' + deviceBuildType + '/' : '';
  return ['public',upgradeType,deviceType,folder + file.name].join('/');
}

export function storedBuildType(key) {
  return String(key || '').match(/\/build-(Debug|Test|Release)\/[^/]+$/)?.[1] || '';
}

export function buildBadge(h, kind, zh) {
  const known = builds.includes(kind);
  const color = kind === 'Release' ? '#34d399' : kind === 'Test' ? '#22d3ee' : '#fbbf24';
  return h('span',{class:'logs-chip',style:{color,marginInlineStart:'6px'}},
    known ? kind : zh ? '类型未知' : 'Unknown build');
}

export async function inspectOta(file, partition, zh) {
  const report = {inspectionError:zh ? '这是测试报告，请选择固件包。' : 'Select firmware instead of a test report.'};
  if (/_test\.(tar\.gz|tgz)$/i.test(file.name)) return report;
  let m;
  try {
    m = await packageManifest(file);
  } catch {
    return {inspectionError:zh ? '无法读取升级包，请检查文件是否完整。' : 'Cannot read package. Check the archive.'};
  }
  if (m?.type === 'test_report') return report;
  if (!m) return {firmware:['system','all'].includes(partition)};
  if (!['system','all'].includes(m.type)) return {};
  const result = {firmware:true, deviceBuildType:packageBuildType(m), partition:m.type};
  if (typeof m.version === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,71}$/.test(m.version)) {
    result.version = m.version.replace(/^v(?=\d)/i,'');
    result.verifiedVersion = true;
  }
  return result;
}

export async function packageManifest(file) {
  if (!file.stream || typeof DecompressionStream === 'undefined') return null;
  const reader = file.stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  const decoder = new TextDecoder();
  let chunk = new Uint8Array(), offset = 0;
  async function read(length, keep = true) {
    const bytes = keep ? new Uint8Array(length) : null;
    for (let i = 0; i < length;) {
      if (!chunk.length) {
        const part = await reader.read();
        if (part.done) throw Error('Incomplete archive');
        chunk = part.value;
      }
      const n = Math.min(chunk.length, length-i);
      if (keep) bytes.set(chunk.subarray(0,n), i);
      chunk = chunk.subarray(n);
      i += n;
      offset += n;
    }
    return bytes;
  }
  try {
    const limit = 512 * 1024 * 1024;
    while (offset < limit) {
      const header = await read(512);
      if (!header[0]) return null;
      const sizeField = decoder.decode(header.subarray(124,136)).replace(/\0.*$/s,'').trim();
      if (!/^[0-7]+$/.test(sizeField)) throw Error('Invalid tar size');
      const size = parseInt(sizeField,8);
      const name = decoder.decode(header.subarray(0,100)).split('\0')[0];
      if (/^(?:\.\/)?MANIFEST\.json$/.test(name) && !header[345] && [0,48].includes(header[156])) {
        if (size > 65536) throw Error('Invalid manifest size');
        return JSON.parse(decoder.decode(await read(size)));
      }
      const skip = Math.ceil(size/512)*512;
      if (offset+skip > limit) return null;
      await read(skip,false);
    }
    return null;
  } finally { await reader.cancel().catch(()=>{}); }
}
