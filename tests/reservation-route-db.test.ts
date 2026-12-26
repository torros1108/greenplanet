import assert from "node:assert/strict";
import test from "node:test";
import {createHmac} from "node:crypto";
import {execFileSync,spawn} from "node:child_process";
import {reservedCheckoutPOST,reservedWebhookPOST,reservedAdminPaymentLink,reservedAdminCancel} from "../lib/reservationHttp.ts";
import {priceOrder,type OrderInput,type Catalog} from "../lib/reservationPricingCandidate.ts";
import {readFile} from "node:fs/promises";

if(process.env.GITHUB_ACTIONS!=="true"||process.env.CI!=="true"||!process.env.GP_TEST_SOCKET||!process.env.GP_TEST_PSQL)throw Error("Disposable DB only");
const exe:string=process.env.GP_TEST_PSQL!;
const socket=process.env.GP_TEST_SOCKET;
assert.match(socket,/\/gp-route\.[^/]+\/socket$/);
const args=["--no-psqlrc","--host="+socket,"--port=55441","--dbname=postgres","--username="+process.env.GP_TEST_USER,"-v","ON_ERROR_STOP=1","-Atq"];
const env={NODE_ENV:"test" as const,PATH:process.env.PATH||"/usr/bin:/bin",HOME:process.env.HOME||"/tmp"};
const q=(v:unknown)=>v===null||v===undefined?"null":typeof v==="boolean"||typeof v==="number"?String(v):"'"+(typeof v==="string"?v:JSON.stringify(v)).replaceAll("'","''")+"'";
function sql(s:string){return execFileSync(exe,args.concat(["-c",s]),{env,encoding:"utf8"}).trim();}
function rpc(name:string,params:Record<string,unknown>){assert.match(name,/^reservation_[a-z_]+$/);
  const x=sql("set role service_role; select to_jsonb(public."+name+"("+Object.values(params).map(q).join(",")+"));");
  return x?JSON.parse(x):null;
}
const fakeEnv={GREENPLANET_RESERVATION_ENABLED:"true",GREENPLANET_RESERVATION_HMAC_SECRET:"synthetic-fake-hmac-secret-long-enough",GREENPLANET_STRIPE_ACCOUNT_ID:"acct_synthetic",GREENPLANET_STRIPE_LIVEMODE:"false",NEXT_PUBLIC_SITE_URL:"https://shop.invalid",NEXT_PUBLIC_SUPABASE_URL:"https://db.invalid",SUPABASE_SERVICE_ROLE_KEY:"synthetic-db-token",STRIPE_SECRET_KEY:"synthetic-stripe-key",STRIPE_WEBHOOK_SECRET:"synthetic-signing-secret",RESEND_API_KEY:"synthetic-mail-key",ORDER_NOTIFICATION_EMAIL:"admin@example.invalid",MAIL_FROM:"Synthetic <test@example.invalid>"};
Object.assign(process.env,fakeEnv);
delete process.env.SUPABASE_SECRET_KEY;

type FakeSession={id:string;url:string;status:string;payment_status:string;amount_total:number;currency:string;livemode:boolean;mode:string;expires_at:number;metadata:{order_id:string;order_number:string;reservation_id:string};payment_intent:string|null};
const sessions=new Map<string,FakeSession>(),intents=new Map<string,unknown>();
let createCalls=0,expireCalls=0;const mailKeys=new Set<string>();
let failCreate=false,loseCreateResponse=false;
const originalFetch=globalThis.fetch;
globalThis.fetch=async (input,init)=>{
 const url=new URL(typeof input==="string"?input:input instanceof URL?input.href:input.url);
 if(url.origin==="https://db.invalid"){
  const path=url.pathname.replace("/rest/v1/","");
  const body=typeof init?.body==="string"?JSON.parse(init.body):{};
  if(path.startsWith("rpc/"))return Response.json(rpc(path.slice(4),body));
  if(path==="orders"){
    const id=url.searchParams.get("id")?.replace(/^eq\./,"");assert.match(id||"",/^[a-f0-9-]{36}$/);
    if(init?.method==="PATCH"){
      const allowed=["order_confirmation_sent_at","customer_welcome_sent_at","admin_notification_sent_at"];
      assert.ok(Object.keys(body).every(k=>allowed.includes(k)));
      sql("update public.orders set "+Object.entries(body).map(([k,v])=>k+"="+q(v)).join(",")+" where id="+q(id));return Response.json([]);
    }
    const result=sql("select coalesce(jsonb_agg(to_jsonb(o)||jsonb_build_object('order_lines',(select jsonb_agg(to_jsonb(l) order by l.reservation_position) from public.order_lines l where l.order_id=o.id))),'[]'::jsonb) from public.orders o where id="+q(id));
    return Response.json(JSON.parse(result));
  }
  if(path==="mail_templates"){
    const slug=url.searchParams.get("slug")?.replace(/^eq\./,"");
    return Response.json(JSON.parse(sql("select coalesce(jsonb_agg(to_jsonb(t)),'[]'::jsonb) from public.mail_templates t where slug="+q(slug))));
  }
  if(path==="customers"){assert.match(body.email,/@example\.invalid$/);sql("insert into public.customers(email,name,source,last_order_number) values("+[body.email,body.name,body.source,body.last_order_number].map(q).join(",")+") on conflict(email) do nothing");return Response.json([]);}
  throw Error("Unexpected fake DB path");
 }
 if(url.origin==="https://api.stripe.com"){
  assert.equal(new Headers(init?.headers).get("authorization"),"Bearer synthetic-stripe-key");
  if(url.pathname==="/v1/account")return Response.json({id:"acct_synthetic"});
  if(url.pathname==="/v1/checkout/sessions"&&init?.method==="POST"){
    createCalls++;if(failCreate)throw Error("Synthetic network timeout");
    const p=new URLSearchParams(String(init.body)),id="cs_synthetic_"+createCalls;
    const metadata={order_id:p.get("metadata[order_id]")!,order_number:p.get("metadata[order_number]")!,reservation_id:p.get("metadata[reservation_id]")!};
    assert.equal(new Headers(init.headers).get("idempotency-key"),"greenplanet-reservation-"+metadata.order_id);
    const total=[...p.entries()].filter(([k])=>k.endsWith("[unit_amount]")).reduce((n,[,v])=>n+Number(v),0);
    const s:FakeSession={id,url:"https://checkout.stripe.com/c/pay/"+id,status:"open",payment_status:"unpaid",amount_total:total,currency:"dkk",livemode:false,mode:"payment",expires_at:Number(p.get("expires_at")),metadata,payment_intent:null};
    sessions.set(id,s);if(loseCreateResponse){loseCreateResponse=false;throw Error("Synthetic lost create response");}return Response.json(s);
  }
  const m=url.pathname.match(/^\/v1\/checkout\/sessions\/([^/]+)(\/expire)?$/);
  if(m){const s=sessions.get(m[1]);assert.ok(s);if(m[2]){expireCalls++;s.status="expired";}return Response.json(s);}
  const pi=url.pathname.match(/^\/v1\/payment_intents\/([^/]+)$/);if(pi)return Response.json(intents.get(pi[1]));
  throw Error("Unexpected fake Stripe path");
 }
 if(url.origin==="https://api.resend.com"){
  const body=JSON.parse(String(init?.body));assert.match(body.to,/@example\.invalid$/);
  const key=new Headers(init?.headers).get("idempotency-key");assert.ok(key);assert.ok(!mailKeys.has(key));mailKeys.add(key);return Response.json({id:"fake-mail"});
 }
 throw Error("External network forbidden");
};
const variant={id:"s",title:"Small",stock:1,sku:"TEST-S",price:0,status:"live"};
const item=(id:string)=>({id,title:"fake browser price",brand:"fake",price:0,...(id==="p1"?{selectedVariant:variant}:{})});
function order(gift=true):OrderInput{
 return {total:0,lines:gift?[{title:"fake",total:0,source:{type:"giftbox",giftboxId:"g1"},items:[item("p1"),item("p2")]},
 {title:"custom",total:0,source:{type:"custom"},items:[item("p2")]}]:[{title:"soap",total:0,source:{type:"product"},items:[item("p2")]}],
 customer:{name:"Synthetic",email:"test@example.invalid",phone:"00000000",address:"Test",postcode:"0000",city:"Test",createProfile:true},
 delivery:{method:"Send direkte til modtager",recipientName:"Synthetic recipient",address:"Test",postcode:"0000",city:"Test"}};
}
function submit(body:OrderInput,token:string){return reservedCheckoutPOST(new Request("https://shop.invalid/api/checkout",{method:"POST",headers:{"x-greenplanet-checkout-owner":token},body:JSON.stringify(body)}));}
function signed(s:FakeSession,eventId:string,type="checkout.session.completed"){
 const raw=JSON.stringify({id:eventId,type,livemode:false,data:{object:s}}),t=Math.floor(Date.now()/1000);
 const signature="t="+t+",v1="+createHmac("sha256",fakeEnv.STRIPE_WEBHOOK_SECRET).update(t+"."+raw).digest("hex");
 return reservedWebhookPOST(new Request("https://shop.invalid/api/stripe/webhook",{method:"POST",headers:{"stripe-signature":signature},body:raw}));
}
function pay(s:FakeSession){
 s.status="complete";s.payment_status="paid";s.payment_intent="pi_"+s.id;
 intents.set(s.payment_intent,{id:s.payment_intent,status:"succeeded",amount:s.amount_total,amount_received:s.amount_total,currency:"dkk",livemode:false,metadata:s.metadata});
}
test("actual route handlers + candidate SQL + mocked Stripe and mail, no real network",async()=>{
 const route=await readFile(new URL("../app/api/checkout/route.ts",import.meta.url),"utf8");
 const webhook=await readFile(new URL("../app/api/stripe/webhook/route.ts",import.meta.url),"utf8");
 assert.match(route,/if \(reservationEnabled\(\)\) return reservedCheckoutPOST\(request\)/);
 assert.match(webhook,/reservedWebhookPOST\(request.clone\(\)\)/);
 const first=await submit(order(),"1".repeat(64));assert.equal(first.status,200);assert.equal(createCalls,1);
 const s=[...sessions.values()][0];assert.equal(s.amount_total,35595);
 const id=s.metadata.order_id;
 assert.equal(sql("select count(*) from public.orders"),"1");
 assert.equal(sql("select count(*) from public.order_lines where order_id="+q(id)),"3");
 assert.equal(sql("select sum(quantity) from public.reservation_holds where order_id="+q(id)),"3");
 assert.equal(sql("select stock from public.products where legacy_id='p1'"),"1");
 assert.throws(()=>sql("update public.products set stock=0 where legacy_id='p1'"));
 assert.throws(()=>sql("select * from public.process_stripe_checkout_payment('fake-legacy',"+q(id)+",35595)"));
 assert.equal((await submit(order(),"2".repeat(64))).status,409);assert.equal(createCalls,1);
 assert.equal((await submit(order(),"1".repeat(64))).status,200);assert.equal(createCalls,1);
 const edited=order();edited.delivery.note="changed";assert.equal((await submit(edited,"1".repeat(64))).status,409);
 assert.equal((await reservedAdminPaymentLink(id,async()=>true)).status,200);assert.equal(createCalls,1);
 assert.equal((await signed(s,"evt_pending","checkout.session.async_payment_failed"))!.status,200);
 assert.equal(sql("select count(*) from public.reservation_holds where order_id="+q(id)),"2");
 pay(s);
 assert.equal((await signed(s,"evt_paid"))!.status,200);
 assert.equal(sql("select status from public.orders where id="+q(id)),"paid");
 assert.equal(sql("select stock from public.products where legacy_id='p1'"),"0");
 assert.equal(sql("select variants->0->>'stock' from public.products where legacy_id='p1'"),"0");
 assert.equal(sql("select stock from public.products where legacy_id='p2'"),"2");
 assert.equal(mailKeys.size,3);
 assert.equal(sql("select count(*) from public.reservation_fulfilment where acknowledged_at is not null"),"1");
 assert.equal((await signed(s,"evt_paid"))!.status,200);
 assert.equal((await signed(s,"evt_distinct","checkout.session.async_payment_succeeded"))!.status,200);
 assert.equal(mailKeys.size,3);
 const restart=await submit(order(),"1".repeat(64));assert.equal(restart.status,409);assert.equal((await restart.json()).code,"restart");
 const cancelled=await submit(order(false),"3".repeat(64));assert.equal(cancelled.status,200);
 const sc=[...sessions.values()][1],cancelId=sc.metadata.order_id;
 assert.equal((await reservedAdminCancel(cancelId,async()=>false)).status,401);assert.equal(expireCalls,0);
 assert.equal((await reservedAdminCancel(cancelId,async()=>true)).status,200);assert.equal(expireCalls,1);
 assert.equal(sql("select status from public.orders where id="+q(cancelId)),"cancelled");
 assert.equal(sql("select count(*) from public.reservation_holds where order_id="+q(cancelId)),"0");
 assert.equal(mailKeys.size,3);
 failCreate=true;
 assert.equal((await submit(order(false),"4".repeat(64))).status,409);
 assert.equal((await submit(order(false),"4".repeat(64))).status,409);
 assert.equal(createCalls,3);assert.equal(sql("select count(*) from public.reservation_attempts where state='unknown'"),"1");
 assert.equal(sql("select sum(quantity) from public.reservation_holds"),"1");

 // Unknown legacy create with no provider result is held and cannot be blindly retried.
 const unknownId=sql("select id from public.reservation_attempts where state='unknown'");
 const unknownLink=await reservedAdminPaymentLink(unknownId,async()=>true);
 assert.equal(unknownLink.status,409);assert.equal((await unknownLink.json()).code,"unknown_session");
 assert.equal((await reservedAdminCancel(unknownId,async()=>true)).status,409);
 assert.equal(sql("select cancellation_requested from public.reservation_attempts where id="+q(unknownId)),"t");
 assert.equal(sql("select sum(quantity) from public.reservation_holds where order_id="+q(unknownId)),"1");
 failCreate=false;

 // Fresh synthetic SKU for recovery paths: no other product or gift composition changes.
 sql("insert into public.products(legacy_id,slug,title,brand,category,description,price,stock,variants,status) values ('p3','synthetic-p3','Synthetic recovery','Test','test','test',100,6,'[]','live')");
 const recoveryOrder=()=>{const v=order(false);v.lines[0].items=[item("p3")];return v;};
 const latestSession=()=>[...sessions.values()].at(-1)!;
 async function lost(token:string){
   loseCreateResponse=true;
   const before=createCalls;
   assert.equal((await submit(recoveryOrder(),token)).status,409);
   assert.equal(createCalls,before+1);
   const v=latestSession();
   assert.equal(sql("select state from public.reservation_attempts where id="+q(v.metadata.order_id)),"unknown");
   assert.equal(sql("select count(*) from public.reservation_holds where order_id="+q(v.metadata.order_id)),"1");
   assert.equal((await submit(recoveryOrder(),token)).status,409);assert.equal(createCalls,before+1);
   return v;
 }
 const recovered=await lost("5".repeat(64)),recoveredId=recovered.metadata.order_id;
 assert.equal((await reservedAdminPaymentLink(recoveredId,async()=>false,recovered.id)).status,401);
 const wrong=await reservedAdminPaymentLink(recoveredId,async()=>true,s.id);
 assert.equal(wrong.status,409);assert.equal((await wrong.json()).code,"conflict");
 assert.equal(sql("select state from public.reservation_attempts where id="+q(recoveredId)),"unknown");
 const existing=await reservedAdminPaymentLink(recoveredId,async()=>true,recovered.id);
 assert.equal(existing.status,200);assert.equal((await existing.json()).id,recovered.id);
 assert.equal(sql("select session_id from public.reservation_attempts where id="+q(recoveredId)),recovered.id);
 assert.equal((await reservedAdminCancel(recoveredId,async()=>true)).status,200);

 // Signed webhook can bind an independently retrieved session when create response
 // was lost, then consume/release exactly once (never trust event body alone).
 const paidEarly=await lost("6".repeat(64));
 assert.equal((await signed({...paidEarly,metadata:{...paidEarly.metadata,reservation_id:"wrong"}},"evt_wrong_marker"))!.status,503);
 assert.equal(sql("select state from public.reservation_attempts where id="+q(paidEarly.metadata.order_id)),"unknown");
 pay(paidEarly);
 assert.equal((await signed(paidEarly,"evt_early_paid"))!.status,200);
 assert.equal(sql("select status from public.orders where id="+q(paidEarly.metadata.order_id)),"paid");
 assert.equal(sql("select stock from public.products where legacy_id='p3'"),"5");
 assert.equal(mailKeys.size,6);
 assert.equal((await signed(paidEarly,"evt_early_paid"))!.status,200);assert.equal(mailKeys.size,6);
 const expiredEarly=await lost("7".repeat(64));expiredEarly.status="expired";
 assert.equal((await signed(expiredEarly,"evt_early_expired","checkout.session.expired"))!.status,200);
 assert.equal(sql("select state from public.reservation_attempts where id="+q(expiredEarly.metadata.order_id)),"terminal_unpaid");
 assert.equal(sql("select count(*) from public.reservation_holds where order_id="+q(expiredEarly.metadata.order_id)),"0");
 const cancelUnknown=await lost("8".repeat(64));
 assert.equal((await reservedAdminCancel(cancelUnknown.metadata.order_id,async()=>true)).status,409);
 const pendingCancel=await reservedAdminPaymentLink(cancelUnknown.metadata.order_id,async()=>true,cancelUnknown.id);
 assert.equal(pendingCancel.status,409);assert.equal((await pendingCancel.json()).code,"terminal_unpaid");
 assert.equal(sql("select state from public.reservation_attempts where id="+q(cancelUnknown.metadata.order_id)),"terminal_unpaid");

 // Current paid evidence from the existing admin link button repairs a missed webhook.
 assert.equal((await submit(recoveryOrder(),"9".repeat(64))).status,200);
 const missed=latestSession();pay(missed);
 const repaired=await reservedAdminPaymentLink(missed.metadata.order_id,async()=>true);
 assert.equal(repaired.status,409);assert.equal((await repaired.json()).code,"paid");
 assert.equal(sql("select status from public.orders where id="+q(missed.metadata.order_id)),"paid");
 assert.equal(sql("select stock from public.products where legacy_id='p3'"),"4");
 assert.equal(mailKeys.size,9);

 // Admin can start the first provider session for an already reserved order,
 // using the same CAS/key; cancellation of a never-started order is atomic.
 function reserveManual(owner:string,deadline:number){
   const catalog=rpc("reservation_catalog",{}) as Catalog;
   const priced=priceOrder(recoveryOrder(),catalog);
   return rpc("reservation_create",{p_owner:owner,p_fingerprint:"e".repeat(64),p_catalog:catalog,p_priced:priced,
     p_account:"acct_synthetic",p_livemode:false,p_expiry:deadline,p_origin:"https://shop.invalid"});
 }
 const manual=reserveManual("c".repeat(64),Math.floor(Date.now()/1000)+1860);
 const beforeManual=createCalls;
 const links=await Promise.all([reservedAdminPaymentLink(manual.id,async()=>true),reservedAdminPaymentLink(manual.id,async()=>true)]);
 assert.ok(links.some(x=>x.status===200));assert.equal(createCalls,beforeManual+1);
 assert.equal((await reservedAdminPaymentLink(manual.id,async()=>true)).status,200);assert.equal(createCalls,beforeManual+1);
 assert.equal((await reservedAdminCancel(manual.id,async()=>true)).status,200);
 const never=reserveManual("d".repeat(64),Math.floor(Date.now()/1000)+1860);
 assert.equal((await reservedAdminCancel(never.id,async()=>true)).status,200);
 assert.equal(sql("select state from public.reservation_attempts where id="+q(never.id)),"terminal_unpaid");
 assert.equal(createCalls,beforeManual+1);
 const old=reserveManual("e".repeat(64),Math.floor(Date.now()/1000)-1);
 const oldLink=await reservedAdminPaymentLink(old.id,async()=>true);assert.equal(oldLink.status,409);
 assert.equal((await oldLink.json()).code,"restart");
 assert.equal(sql("select count(*) from public.reservation_holds where order_id="+q(old.id)),"0");
 assert.equal(createCalls,beforeManual+1);
 const legacyId=sql("insert into public.orders(order_number,total) values('SYNTHETIC-LEGACY',100) returning id");
 const legacy=await reservedAdminPaymentLink(legacyId,async()=>true);
 assert.equal(legacy.status,409);assert.equal((await legacy.json()).code,"legacy_unverified");
 assert.equal(createCalls,beforeManual+1);
 assert.equal(sql("select status from public.orders where id="+q(legacyId)),"new");

 // Distinct requests concurrently compete for remaining soap, using actual RPC.
 const cat=rpc("reservation_catalog",{}) as Catalog;
 const priced=priceOrder(order(false),cat);
 const call=(owner:string)=>"select to_jsonb(public.reservation_create("+[owner,"f".repeat(64),cat,priced,"acct_synthetic",false,Math.floor(Date.now()/1000)+1860,"https://shop.invalid"].map(q).join(",")+"));";
 const run=(statement:string,app:string)=>new Promise<string>((resolve,reject)=>{
  const child=spawn(exe,args.concat(["-c",statement]),{env:{...env,PGAPPNAME:app}});
  let out="",err="";child.stdout.on("data",d=>out+=String(d));child.stderr.on("data",d=>err+=String(d));
  child.on("exit",code=>code===0?resolve(out.trim()):reject(Error(err)));
 });
 const one=run("begin; set local role service_role; "+call("a".repeat(64))+" select pg_sleep(3); commit;","gp-route-first");
 for(let i=0;i<60;i++){if(sql("select count(*) from pg_stat_activity where application_name='gp-route-first' and wait_event='PgSleep'")==="1")break;await new Promise(r=>setTimeout(r,50));}
 assert.equal(sql("select count(*) from pg_stat_activity where application_name='gp-route-first' and wait_event='PgSleep'"),"1");
 const two=run("set role service_role; "+call("b".repeat(64)),"gp-route-second");
 for(let i=0;i<40;i++){if(sql("select count(*) from pg_stat_activity where application_name='gp-route-second' and wait_event_type='Lock'")==="1")break;await new Promise(r=>setTimeout(r,50));}
 assert.equal(sql("select count(*) from pg_stat_activity where application_name='gp-route-second' and wait_event_type='Lock'"),"1");
 const [oneResult,twoResult]=await Promise.all([one,two]);
 assert.equal(JSON.parse(oneResult.split("\n")[0]).state,"reserved");assert.equal(JSON.parse(twoResult),"unavailable");
 assert.equal(sql("select sum(quantity) from public.reservation_holds"),"2");
 globalThis.fetch=originalFetch;
});
