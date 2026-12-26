import assert from "node:assert/strict";
import test from "node:test";
import {createHmac} from "node:crypto";
import {readFile} from "node:fs/promises";
import {beginReservedCheckout,handleReservationStripeEvidence,requestReservedCancellation,type Attempt,type Config,type Ports,type ProviderSnapshot} from "../lib/reservationAdapterCandidate.ts";
import {priceOrder,type Catalog,type OrderInput} from "../lib/reservationPricingCandidate.ts";

const config:Config={fingerprintSecret:"fictional-server-secret-only-for-contract-test",account:"acct_fake",livemode:false,siteOrigin:"https://shop.invalid",now:1800000000};
const owner="1".repeat(64),otherOwner="2".repeat(64);
const variant={id:"s",title:"Small",stock:3,sku:"TEST-S",price:199.95,status:"live"};
const catalog:Catalog={products:[
  {legacy_id:"p1",title:"Synthetic activewear",brand:"Test",price:50,stock:3,sku:"TEST",variants:[variant]},
  {legacy_id:"p2",title:"Synthetic soap",brand:"Test",price:10.25,stock:3,sku:"SOAP",variants:[]}
],giftboxes:[{legacy_id:"g1",title:"Synthetic gift",box_price:37.5}],giftboxLinks:[
  {giftboxes:{legacy_id:"g1"},products:{legacy_id:"p1"}},
  {giftboxes:{legacy_id:"g1"},products:{legacy_id:"p2"}}
]};
const item=(id:string)=>({id,title:"fake browser price/title",brand:"wrong",price:0, ...(id==="p1"?{selectedVariant:{...variant,price:0}}:{})});
function order():OrderInput {
  return {total:0,lines:[
    {title:"fake gift",total:0,source:{type:"giftbox",giftboxId:"g1"},items:[item("p1"),item("p2")]},
    {title:"fake custom",total:0,source:{type:"custom"},items:[item("p2")]},
    {title:"fake product",total:0,source:{type:"product"},items:[item("p1")]}
  ],customer:{name:"Synthetic Tester",email:"tester@example.invalid",phone:"00000000",address:"Test street",postcode:"0000",city:"Test"},
    delivery:{method:"Send direkte til modtager",recipientName:"Synthetic Recipient",address:"Test road",postcode:"0000",city:"Test",note:"Fictional"}};
}
function fake(){
  let records=new Map<string,Attempt>(),calls={create:0,retrieve:0,settle:0,claim:0,bind:0,cancel:0,expire:0},body:URLSearchParams|null=null,key="",createFails=false,catalogChanges=false,expireRace=false;
  let latest:ProviderSnapshot|null=null;
  const settled:Array<{kind:string,eventId:string}>=[],events=new Set<string>();
  const ports:Ports={
    async find(h){return records.get(h)||null;},
    async catalog(){return structuredClone(catalog);},
    async reserve(v){
      const existing=records.get(v.ownerHash);
      if(existing)return existing.fingerprint===v.fingerprint?existing:"conflict";
      if(catalogChanges)return "catalog_changed";
      const a:Attempt={...v,id:"00000000-0000-0000-0000-000000000099",orderNumber:"GP-SYNTHETIC",state:"reserved",sessionId:null,paymentIntentId:null,amount:Math.round(v.priced.total*100),currency:"dkk"};
      records.set(v.ownerHash,a);return a;
    },
    async claimCreate(id){calls.claim++;const a=get(id);if(!a||a.state!=="reserved")return false;a.state="unknown";return true;},
    async abandonUnstarted(id){const a=get(id);if(!a||a.state!=="reserved")return false;a.state="terminal_unpaid";return true;},
    async bind(v){calls.bind++;const a=get(v.attemptId);if(!a||a.sessionId&&a.sessionId!==v.sessionId||a.paymentIntentId&&a.paymentIntentId!==v.paymentIntentId)return false;
      a.sessionId=v.sessionId;a.paymentIntentId=v.paymentIntentId;if(a.state==="unknown")a.state="bound";return true;},
    async byOrder(id){return get(id)||null;},
    async requestCancellation(id){calls.cancel++;const a=get(id);if(!a)return false;a.cancellationRequested=true;return true;},
    async settle(v){calls.settle++;const a=get(v.attemptId);if(!a)return "unknown";
      if(events.has(v.eventId))return "duplicate";
      events.add(v.eventId);settled.push({kind:v.kind,eventId:v.eventId});
      if(a.state==="paid")return "already_paid";
      if(a.state==="terminal_unpaid"&&v.kind==="paid"){a.state="reconcile";return "reconcile";}
      a.state=v.kind;return v.kind;},
    provider:{
      async create(p,k){calls.create++;body=p;key=k;if(createFails)throw Error("synthetic timeout");
        const a=[...records.values()][0];
        latest={account:a.account,session:{id:"cs_fake",url:"https://checkout.stripe.com/c/pay/cs_fake",status:"open",payment_status:"unpaid",amount_total:a.amount,currency:"dkk",livemode:false,mode:"payment",expires_at:a.expiresAt,metadata:{order_id:a.id,order_number:a.orderNumber,reservation_id:a.id},payment_intent:null},intent:null};
        return structuredClone(latest);},
      async retrieve(id){calls.retrieve++;if(!latest||latest.session.id!==id)throw Error("synthetic missing");return structuredClone(latest);},
      async expire(id){calls.expire++;if(!latest||latest.session.id!==id)throw Error("synthetic missing");if(expireRace){setPaid();throw Error("synthetic completion race");}latest.session.status="expired";}
    }
  };
  function get(id:string){return [...records.values()].find(a=>a.id===id);}
  function setPaid(){
    const a=[...records.values()][0],p=latest!;
    p.session.status="complete";p.session.payment_status="paid";p.session.payment_intent="pi_fake";
    p.intent={id:"pi_fake",status:"succeeded",amount:a.amount,amount_received:a.amount,currency:"dkk",livemode:false,metadata:{order_id:a.id,order_number:a.orderNumber,reservation_id:a.id}};
  }
  return {ports,calls,settled,records,get body(){return body!;},get key(){return key;},get latest(){return latest!;},setPaid,
    failCreate(){createFails=true;},changeCatalog(){catalogChanges=true;},raceExpire(){expireRace=true;}};
}
function sign(f:ReturnType<typeof fake>,type="checkout.session.completed",id="evt_fake",secret="fictional-webhook-secret"){
  const raw=JSON.stringify({id,type,livemode:false,data:{object:f.latest.session}});
  const signature="t="+config.now+",v1="+createHmac("sha256",secret).update(config.now+"."+raw).digest("hex");
  return {raw,signature,secret};
}
async function evidence(f:ReturnType<typeof fake>,type?:string,id?:string){
  const e=sign(f,type,id);return handleReservationStripeEvidence(e.raw,e.signature,e.secret,config.now,f.ports);
}

test("candidate preserves exact v44 pricing body after catalog dependency injection",async()=>{
  const active=await readFile(new URL("../app/api/checkout/route.ts",import.meta.url),"utf8"),
    candidate=await readFile(new URL("../lib/reservationPricingCandidate.ts",import.meta.url),"utf8");
  const section=(s:string)=>s.slice(s.indexOf("  const productMap"),s.indexOf("function orderBody")).replace(/export\s*$/,"").trim();
  assert.equal(section(candidate),section(active));
  const priced=priceOrder(order(),catalog);
  assert.deepEqual(priced.lines.map(l=>l.total),[247.7,59.25,199.95,49]);assert.equal(priced.total,555.9);
  const pickup=order();pickup.delivery.method="Afhentes / aftales";assert.equal(priceOrder(pickup,catalog).total,506.9);
  const wrong=order();wrong.lines[0].items[1]=item("p1");assert.throws(()=>priceOrder(wrong,catalog));
  const unavailable=structuredClone(catalog);unavailable.products[0].variants![0].stock=1;assert.throws(()=>priceOrder(order(),unavailable));
});

test("committed priced cart creates stable provider payload once, no client prices, owner or PII in metadata",async()=>{
  const f=fake(),r=await beginReservedCheckout(order(),owner,config,f.ports);
  assert.equal(r.status,"ready");assert.equal(f.calls.create,1);
  assert.equal(f.body.get("line_items[0][price_data][unit_amount]"),"24770");
  assert.equal(f.body.get("line_items[3][price_data][unit_amount]"),"4900");
  assert.equal(f.body.get("metadata[order_number]"),"GP-SYNTHETIC");
  assert.equal(f.body.get("expires_at"),String(config.now+1860));
  assert.equal(f.key,"greenplanet-reservation-00000000-0000-0000-0000-000000000099");
  const meta=[...f.body.entries()].filter(([k])=>k.includes("metadata")).flat().join(" ");
  assert.doesNotMatch(meta,/example\.invalid|Synthetic Tester|Test road|111111/);
  const modified=order();modified.total=99999;modified.lines[0].items[0].price=99999;
  assert.equal((await beginReservedCheckout(modified,owner,config,f.ports)).status,"ready");
  assert.equal(f.calls.create,1);assert.equal(f.calls.retrieve,1);
  modified.delivery.note="Changed recipient note";
  assert.equal((await beginReservedCheckout(modified,owner,config,f.ports)).status,"conflict");
});

test("atomic reserve revalidation, invalid owner and ambiguous create never call or retry provider blindly",async()=>{
  const f=fake();f.changeCatalog();
  assert.equal((await beginReservedCheckout(order(),owner,config,f.ports)).status,"catalog_changed");assert.equal(f.calls.create,0);
  assert.equal((await beginReservedCheckout(order(),"guess",config,f.ports)).status,"invalid");
  const g=fake();g.failCreate();
  assert.equal((await beginReservedCheckout(order(),owner,config,g.ports)).status,"reconcile");
  assert.equal((await beginReservedCheckout(order(),owner,config,g.ports)).status,"reconcile");
  assert.equal(g.calls.create,1);assert.equal([...g.records.values()][0].state,"unknown");
  const original=[...g.records.values()][0];g.ports.find=async()=>original;
  assert.equal((await beginReservedCheckout(order(),otherOwner,config,g.ports)).status,"conflict");
});

test("signed event alone cannot consume; provider current paid session and matching succeeded PI required",async()=>{
  const f=fake();await beginReservedCheckout(order(),owner,config,f.ports);
  const e=sign(f);
  assert.equal(await handleReservationStripeEvidence(e.raw,e.signature,"wrong",config.now,f.ports),"invalid_signature");
  assert.equal(f.calls.retrieve,0);
  assert.equal(await evidence(f,"checkout.session.async_payment_succeeded"),"pending");assert.equal(f.calls.settle,0);
  f.setPaid();
  f.latest.intent!.amount_received=1;assert.equal(await evidence(f),"pending");
  f.latest.intent!.amount_received=55590;
  f.latest.intent!.metadata!.order_id="wrong";assert.equal(await evidence(f),"mismatch");
  f.latest.intent!.metadata!.order_id=f.latest.session.metadata!.order_id;
  f.latest.session.currency="usd";assert.equal(await evidence(f),"mismatch");
  f.latest.session.currency="dkk";f.latest.account="acct_other";assert.equal(await evidence(f),"mismatch");
  f.latest.account=config.account;
  assert.equal(await evidence(f),"paid");
  assert.equal(await evidence(f),"duplicate");
  assert.equal(await evidence(f,"checkout.session.async_payment_succeeded","evt_other"),"already_paid");
  assert.equal(f.calls.settle,3);assert.equal([...f.records.values()][0].paymentIntentId,"pi_fake");
});

test("signed expired/failure event doesn't release open or async PI; only terminal retrieval settles",async()=>{
  const f=fake();await beginReservedCheckout(order(),owner,config,f.ports);
  assert.equal(await evidence(f,"checkout.session.expired"),"pending");
  f.setPaid();f.latest.session.payment_status="unpaid";f.latest.intent!.status="processing";f.latest.intent!.amount_received=0;
  assert.equal(await evidence(f,"checkout.session.async_payment_failed"),"pending");
  f.latest.intent!.status="requires_payment_method";assert.equal(await evidence(f,"checkout.session.async_payment_failed"),"pending");
  assert.equal(f.calls.settle,0);
  f.latest.intent!.status="canceled";assert.equal(await evidence(f,"checkout.session.async_payment_failed"),"terminal_unpaid");
  f.latest.session.payment_status="paid";f.latest.intent!.status="succeeded";f.latest.intent!.amount_received=55590;
  assert.equal(await evidence(f,"checkout.session.async_payment_succeeded","evt_late"),"reconcile");
  const g=fake();await beginReservedCheckout(order(),owner,config,g.ports);
  g.latest.session.status="expired";assert.equal(await evidence(g,"checkout.session.expired"),"terminal_unpaid");
});

test("a stale unpaid event with current paid proof settles payment rather than blindly releases",async()=>{
  const f=fake();await beginReservedCheckout(order(),owner,config,f.ports);f.setPaid();
  assert.equal(await evidence(f,"checkout.session.expired"),"paid");assert.equal(f.settled[0].kind,"paid");
});

test("replay URL requires existing matching unexpired open session and trusted provider host",async()=>{
  const f=fake();await beginReservedCheckout(order(),owner,config,f.ports);
  f.latest.session.url="https://checkout.stripe.com.evil.invalid/";
  assert.equal((await beginReservedCheckout(order(),owner,config,f.ports)).status,"reconcile");
  f.latest.session.url="https://checkout.stripe.com/c/pay/cs_fake";
  assert.equal((await beginReservedCheckout(order(),owner,{...config,now:config.now+2000},f.ports)).status,"reconcile");
  assert.equal(f.calls.create,1);
});

test("admin cancellation requires authorization, persists intent, retrieves after expire, and handles completion race",async()=>{
  const f=fake();await beginReservedCheckout(order(),owner,config,f.ports);
  const a=[...f.records.values()][0];
  assert.equal(await requestReservedCancellation(a.id,async()=>false,f.ports),"unauthorized");
  assert.equal(f.calls.cancel,0);assert.equal(f.calls.expire,0);
  assert.equal(await requestReservedCancellation(a.id,async()=>true,f.ports),"terminal_unpaid");
  assert.equal(f.calls.cancel,1);assert.equal(f.calls.retrieve,2);assert.equal(f.calls.expire,1);
  const g=fake();await beginReservedCheckout(order(),owner,config,g.ports);g.raceExpire();
  assert.equal(await requestReservedCancellation([...g.records.values()][0].id,async()=>true,g.ports),"paid");
  assert.equal(g.calls.expire,1);assert.equal(g.settled[0].kind,"paid");
  const h=fake();await beginReservedCheckout(order(),owner,config,h.ports);
  h.setPaid();h.latest.session.payment_status="unpaid";h.latest.intent!.status="processing";
  assert.equal(await requestReservedCancellation([...h.records.values()][0].id,async()=>true,h.ports),"pending");
  assert.equal(h.calls.expire,0);assert.equal(h.calls.settle,0);
});
