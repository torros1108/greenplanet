// Fixed first-party bridge. No OpenAI key, no cross-site forwarding, no retry.
// Only account-owned service binding to the fixed named entrypoint is allowed.
const PATH='/api/hoot/ai';
const FALLBACK=()=>Response.json({fallback:true},{status:503,headers:{'Cache-Control':'no-store'}});
const deny=(status)=>Response.json({fallback:true},{status,headers:{'Cache-Control':'no-store'}});
const sites=Object.freeze({
 venuelink:'https://venuelink.dk',nestima:'https://www.nestima.dk',
 weeksaver:'https://www.weeksaver.dk',qubetask:'https://www.qubetask.com',
 greenplanet:'https://www.greenplanet.dk',upmarketjournal:'https://upmarketjournal.com'
});
function ipAddress(ip){
 if(typeof ip!=='string'||ip.length>45)return null;
 if(/^\d{1,3}(\.\d{1,3}){3}$/.test(ip))return ip.split('.').every(p=>String(Number(p))===p&&Number(p)<=255)?ip:null;
 if(!ip.includes(':')||! /^[0-9a-f:.]+$/i.test(ip))return null;
 try{return new URL('http://['+ip+']/').hostname.slice(1,-1)}catch{return null}
}
async function boundedJson(message,max){
 const reader=message.body?.getReader();if(!reader)return null;
 let bytes=0,s='';const d=new TextDecoder('utf-8',{fatal:true});
 try{while(true){const {done,value}=await reader.read();if(done)break;bytes+=value.byteLength;if(bytes>max){await reader.cancel();return null}s+=d.decode(value,{stream:true})}return JSON.parse(s+d.decode())}catch{return null}finally{reader.releaseLock()}
}
const privateData=/\b[^\s@]+@[^\s@]+\.[^\s@]+\b|\b(?:\d[ -]?){8,19}\b/;
export function createFirstPartyBridge(tenant){
 const origin=sites[tenant];if(!origin)throw Error('Unsupported fixed tenant');
 return async function(request,env){
  const url=new URL(request.url);
  if(url.pathname!==PATH)return null; // caller preserves all other routes
  if(env?.HOOT_CHAT_AI_BRIDGE_ENABLED!=='true'||!env.HOOT_CHAT_AI?.fetch)return FALLBACK();
  if(request.method!=='POST')return deny(405);
  if(url.origin!==origin||url.search||request.headers.get('origin')!==origin||
     request.headers.get('sec-fetch-site')!=='same-origin'||request.headers.get('cf-worker')||
     !/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type')||''))return deny(403);
  const ip=ipAddress(request.headers.get('cf-connecting-ip'));if(!ip)return deny(403);
  const x=await boundedJson(request,4096);
  if(!x||Array.isArray(x)||typeof x!=='object'||Object.keys(x).sort().join(',')!=='consent,language,question,token'||x.consent!==true||
   !['da','en'].includes(x.language)||typeof x.question!=='string'||!x.question.trim()||x.question.length>400||privateData.test(x.question)||
   typeof x.token!=='string'||!x.token||x.token.length>2048)return deny(400);
  try{
   const r=await env.HOOT_CHAT_AI.fetch(new Request(origin+PATH,{method:'POST',
    headers:{Origin:origin,'Content-Type':'application/json','X-Hoot-Visitor-IP':ip},
    body:JSON.stringify({consent:true,language:x.language,question:x.question.trim(),token:x.token})}));
   if(!r.ok)return FALLBACK();
   const data=await boundedJson(r,4096);
   if(!data||typeof data.answer!=='string'||!data.answer.trim()||data.answer.length>750||privateData.test(data.answer))return FALLBACK();
   return Response.json({answer:data.answer},{headers:{'Cache-Control':'no-store'}});
  }catch{return FALLBACK()}
 };
}
