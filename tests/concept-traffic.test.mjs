import test from "node:test"
import assert from "node:assert/strict"
import { countPage, withConceptTraffic } from "../lib/concept-traffic.mjs"
import { parseSummary, SUMMARY_HEADER } from "../lib/concept-traffic-policy.ts"
const origin="https://greenplanet.dk"
const headers={"sec-fetch-mode":"navigate","user-agent":"Mozilla/5.0","accept":"text/html"}
const html=new Response("ok",{headers:{"content-type":"text/html"}})
test("only public production navigations count",()=>{
  assert.equal(countPage(new Request(origin+"/",{headers}),html),true)
  assert.equal(countPage(new Request(origin+"/admin",{headers}),html),false)
  assert.equal(countPage(new Request("https://preview.invalid/",{headers}),html),false)
  assert.equal(countPage(new Request(origin+"/?test=1",{headers}),html),false)
  assert.equal(countPage(new Request(origin+"/",{headers:{...headers,"user-agent":"Googlebot"}}),html),false)
  assert.equal(countPage(new Request(origin+"/",{headers:{...headers,"sec-purpose":"prefetch"}}),html),false)
  assert.equal(countPage(new Request(origin+"/",{headers}),new Response("not found",{status:404})),false)
})
test("summary rejects invalid counts; unauthorized request cannot supply internal metric header",async()=>{
  assert.equal(parseSummary(JSON.stringify({day:"2026-12-11",rows:[]})),null)
  const resp=await withConceptTraffic(new Request(origin+"/api/admin/traffic",{headers:{[SUMMARY_HEADER]:"fake"}}),{}, {waitUntil(){}},r=>new Response(String(r.headers.has(SUMMARY_HEADER))))
  assert.equal(await resp.text(),"false")
})
test("browser signals require same origin and bounded schema",async()=>{
  let records=0
  const env={CONCEPT_TRAFFIC:{idFromName:x=>x,get:()=>({fetch:async()=>{records++;return new Response(null,{status:204})}})}}
  const jobs=[]
  const context={waitUntil:p=>jobs.push(p)}
  const send=(body,signalOrigin=origin)=>withConceptTraffic(new Request(origin+"/api/traffic/browser-signal",{method:"POST",headers:{"content-type":"application/json","origin":signalOrigin,"sec-fetch-site":"same-origin","user-agent":"Mozilla/5.0"},body}),env,context,()=>{throw Error("unexpected app handler")})
  assert.equal((await send('{"step":"interaction"}')).status,204)
  assert.equal((await send('{"step":"interaction"}',"https://elsewhere.invalid")).status,400)
  assert.equal((await send('{"step":"browser","identifier":"private"}')).status,400)
  await Promise.all(jobs)
  assert.equal(records,1)
})
