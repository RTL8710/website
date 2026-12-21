// Filled only when the Tokyo gateway has been provisioned. Never read from a report or URL.
export const tokyoApiId = '';
const fields=['cause','evidence','steps','verification'];
export function enabled(region,apiId=tokyoApiId) {
  return region==='ap-northeast-1' && /^[a-z0-9]{10}$/.test(apiId);
}

// The request object lives only for one authenticated fleet view. Failed attempts keep their ID.
export async function analyzeOnce({request,report,live,confirm,token,send=fetch,apiId=tokyoApiId}) {
  const deviceId=report.devices?.[0],code=report.findings?.[0]?.code;
  if (!enabled(request.region,apiId) || !live() || report.source!=='device' ||
      !report.objectKey || !deviceId || !code || report.devices.length!==1 || report.findings.length!==1) return;
  const cache=request.aiResults ||= new Map();
  const key=JSON.stringify([report.reportId,deviceId,code,report.objectKey]);
  const item=cache.get(key)||{};
  if (item.result) return item.result;
  if (item.pending || !confirm()) return;
  item.pending=true;
  item.id ||= crypto.randomUUID();
  cache.set(key,item);
  try {
    const jwt=await token();
    if (!live()) return;
    if (!jwt) throw Error('401');
    const response=await send('https://'+apiId+'.execute-api.ap-northeast-1.amazonaws.com/analyze',{
      method:'POST',credentials:'omit',redirect:'error',cache:'no-store',signal:AbortSignal.timeout(30000),
      headers:{Authorization:'Bearer '+jwt,'Content-Type':'application/json'},
      body:JSON.stringify({reportId:report.reportId,deviceId,code,requestId:item.id}),
    });
    if (!response.ok) throw Error(String(response.status));
    const body=await response.json();
    if (!live()) return;
    if (!fields.every(k=>typeof body?.[k]==='string' && body[k].trim() && body[k].length<=400)) throw Error('502');
    item.result=Object.fromEntries(fields.map(k=>[k,body[k]]));
    return item.result;
  } finally {item.pending=false;}
}
