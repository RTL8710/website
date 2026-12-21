// Read only the root manifest. Never extract files or keep the decompressed firmware in memory.
export function filenameVersion(name) {
  return String(name).match(/(?:^|[_-])v?(\d+\.\d+(?:\.\d+)*(?:[-_][a-z\d_.-]+)?)(?: \(\d+\))?\.(?:tar\.gz|tgz)$/i)?.[1] || '';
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
