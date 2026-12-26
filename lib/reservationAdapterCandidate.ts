// Reservation checkout state adapter. No fetch, credentials, database client or mail side effects.
// Ports require server-authenticated persistence and an account-scoped Stripe adapter.
import {createHmac} from "node:crypto";
import {priceOrder, validateOrder, type Catalog, type OrderInput} from "./reservationPricingCandidate.ts";
import {verifyStripeSignature} from "./stripeSignature.ts";

type Metadata = {order_id?: string; order_number?: string; reservation_id?:string};
type Session = {
  id: string; url?: string | null; status: string; payment_status: string;
  amount_total: number | null; currency: string | null; livemode: boolean;
  mode: string; expires_at: number; metadata?: Metadata; payment_intent: string | null;
};
type Intent = {id:string; status:string; amount:number; amount_received:number; currency:string; livemode:boolean; metadata?:Metadata};
export type ProviderSnapshot = {account:string; session:Session; intent:Intent | null};
export type Attempt = {
  id:string; orderNumber:string; ownerHash:string; fingerprint:string;
  state:"reserved"|"unknown"|"bound"|"terminal_unpaid"|"paid"|"reconcile";
  account:string; livemode:boolean; expiresAt:number; siteOrigin:string;
  amount:number; currency:"dkk"; sessionId:string|null; paymentIntentId:string|null;
  priced:OrderInput; cancellationRequested?:boolean;
};
export type Ports = {
  // All reserve/claim/bind/settle transitions are atomic, server-only, and persist
  // before returning. reserve must revalidate exact gift composition, prices,
  // publication and stock under lock (or return catalog_changed), as well as
  // claim ownerHash/fingerprint and preserve immutable order/lines.
  find(ownerHash:string):Promise<Attempt|null>;
  catalog():Promise<Catalog>;
  reserve(input:{ownerHash:string;fingerprint:string;catalog:Catalog;priced:OrderInput;account:string;livemode:boolean;expiresAt:number;siteOrigin:string}):
    Promise<Attempt|"unavailable"|"catalog_changed"|"conflict">;
  claimCreate(attemptId:string):Promise<boolean>;
  abandonUnstarted(attemptId:string):Promise<boolean>;
  bind(input:{attemptId:string;sessionId:string;paymentIntentId:string|null;expiresAt:number}):Promise<boolean>;
  byOrder(orderId:string):Promise<Attempt|null>;
  requestCancellation(attemptId:string):Promise<boolean>;
  settle(input:{attemptId:string;eventId:string;kind:"paid"|"terminal_unpaid";sessionId:string;paymentIntentId:string|null;amount:number;currency:"dkk";account:string;livemode:boolean}):Promise<string>;
  // These ports must use a pinned account/key (verified account/mode), never
  // untrusted event account or destination. create has stable body/key.
  provider:{
    create(body:URLSearchParams,idempotencyKey:string):Promise<ProviderSnapshot>;
    retrieve(sessionId:string):Promise<ProviderSnapshot>;
    expire(sessionId:string):Promise<void>;
  };
};
export type Config = {fingerprintSecret:string;account:string;livemode:boolean;siteOrigin:string;now:number};
export type CheckoutResult = {status:"ready";url:string;orderNumber:string;sessionId:string}|{status:"invalid"|"conflict"|"unavailable"|"catalog_changed"|"reconcile"|"restart"};

const clean=(x:unknown)=>String(x??"").trim();
const mac=(secret:string,value:string)=>createHmac("sha256",secret).update(value).digest("hex");
function requestShape(payload:OrderInput) {
  return {
    lines:payload.lines.map(line=>({
      source:line.source?.type, giftboxId:clean(line.source?.giftboxId),
      items:line.items.map(i=>({id:clean(i.id),variant:clean(i.selectedVariant?.id||line.source?.selectedVariants?.[i.id])})),
      note:clean(line.note).slice(0,1000),cardText:clean(line.cardText).slice(0,1000)
    })),
    // Existing orderBody preserves these strings as submitted.
    customer:{name:payload.customer.name||"",email:payload.customer.email||"",phone:payload.customer.phone||"",address:payload.customer.address||"",postcode:payload.customer.postcode||"",city:payload.customer.city||"",createProfile:!!payload.customer.createProfile},
    delivery:{method:payload.delivery.method||"",recipientName:payload.delivery.recipientName||"",address:payload.delivery.address||"",postcode:payload.delivery.postcode||"",city:payload.delivery.city||"",requestedDate:payload.delivery.requestedDate||"",note:payload.delivery.note||""}
  };
}
const amount=(n:number)=>Math.round(n*100);
function quoteMatches(a:Attempt) {
  return Number.isSafeInteger(a.amount)&&a.amount>0&&a.currency==="dkk"&&
    a.priced.lines.length>0&&a.priced.lines.every(l=>Number.isFinite(l.total)&&l.total>=0)&&
    a.priced.lines.reduce((sum,line)=>sum+amount(line.total),0)===a.amount&&amount(a.priced.total)===a.amount;
}
function safeCheckoutUrl(value:unknown):value is string {
  if(typeof value!=="string") return false;
  try {const u=new URL(value);return u.protocol==="https:"&&u.hostname==="checkout.stripe.com"&&!u.username&&!u.password&&!u.port;}catch{return false;}
}
function matchSession(a:Attempt,p:ProviderSnapshot){
  const s=p.session;
  return p.account===a.account&&s.livemode===a.livemode&&s.mode==="payment"&&
    s.amount_total===a.amount&&s.currency===a.currency&&s.metadata?.order_id===a.id&&
    s.metadata?.order_number===a.orderNumber&&s.metadata?.reservation_id===a.id&&s.expires_at===a.expiresAt&&
    typeof s.id==="string"&&s.id.length>0&&(!a.sessionId||s.id===a.sessionId)&&(!a.paymentIntentId||s.payment_intent===a.paymentIntentId);
}
function matchIntent(a:Attempt,p:ProviderSnapshot){
  const s=p.session,pi=p.intent;
  return pi!==null&&s.payment_intent===pi.id&&(!a.paymentIntentId||a.paymentIntentId===pi.id)&&
    pi.amount===a.amount&&pi.currency===a.currency&&pi.livemode===a.livemode&&
    pi.metadata?.order_id===a.id&&pi.metadata?.order_number===a.orderNumber&&pi.metadata?.reservation_id===a.id;
}
function paramsFor(a:Attempt){
  const p=new URLSearchParams();
  p.set("mode","payment");p.set("submit_type","pay");
  p.set("success_url",a.siteOrigin+"/?payment=success&order="+encodeURIComponent(a.orderNumber));
  p.set("cancel_url",a.siteOrigin+"/?payment=cancelled&order="+encodeURIComponent(a.orderNumber)+"#orders");
  p.set("metadata[order_id]",a.id);p.set("metadata[order_number]",a.orderNumber);p.set("metadata[reservation_id]",a.id);
  p.set("payment_intent_data[metadata][order_id]",a.id);
  p.set("payment_intent_data[metadata][order_number]",a.orderNumber);
  p.set("payment_intent_data[metadata][reservation_id]",a.id);
  p.set("expires_at",String(a.expiresAt));
  if(a.priced.customer.email)p.set("customer_email",a.priced.customer.email);
  a.priced.lines.forEach((l,i)=>{
    const prefix="line_items["+i+"]";
    p.set(prefix+"[quantity]","1");p.set(prefix+"[price_data][currency]","dkk");
    p.set(prefix+"[price_data][unit_amount]",String(amount(l.total)));
    p.set(prefix+"[price_data][product_data][name]",l.title||a.orderNumber);
    if(l.note)p.set(prefix+"[price_data][product_data][description]",l.note);
  });return p;
}
// Request owner token is a cryptographically random 32-byte capability issued by
// a trusted client/server boundary. Never return it in URLs or Stripe metadata.
export async function beginReservedCheckout(payload:OrderInput,ownerToken:string,config:Config,ports:Ports):Promise<CheckoutResult>{
  if(!/^[a-f0-9]{64}$/.test(ownerToken)||config.fingerprintSecret.length<32)return {status:"invalid"};
  let fingerprint:string,ownerHash:string;
  try{
    if(validateOrder(payload).length||payload.lines.length>20||payload.lines.reduce((n,l)=>n+l.items.length,0)>100)return {status:"invalid"};
    ownerHash=mac(config.fingerprintSecret,"owner:"+ownerToken);
    fingerprint=mac(config.fingerprintSecret,"request:"+JSON.stringify(requestShape(payload)));
  }catch{return {status:"invalid"};}
  let a=await ports.find(ownerHash);
  if(!a){
    let priced:OrderInput,catalog:Catalog;
    try{catalog=await ports.catalog();priced=priceOrder(payload,catalog);}catch{return {status:"unavailable"};}
    // 31 minutes reserves a small margin before Stripe's 30-minute minimum.
    const result=await ports.reserve({ownerHash,fingerprint,catalog,priced,account:config.account,livemode:config.livemode,expiresAt:config.now+1860,siteOrigin:config.siteOrigin});
    if(typeof result==="string")return {status:result};
    a=result;
  }
  if(a.ownerHash!==ownerHash)return {status:"conflict"};
  if(a.state==="paid"||a.state==="terminal_unpaid")return {status:"restart"};
  if(a.fingerprint!==fingerprint)return {status:"conflict"};
  if(a.account!==config.account||a.livemode!==config.livemode||a.siteOrigin!==config.siteOrigin||!quoteMatches(a))return {status:"reconcile"};
  if(a.cancellationRequested)return {status:"reconcile"};
  if(a.state==="bound"&&a.sessionId){
    try{
      const p=await ports.provider.retrieve(a.sessionId);
      if(matchSession(a,p)&&p.session.status==="open"&&p.session.payment_status==="unpaid"&&p.session.expires_at>config.now&&(p.session.payment_intent===null||matchIntent(a,p))&&safeCheckoutUrl(p.session.url))
        return {status:"ready",url:p.session.url,orderNumber:a.orderNumber,sessionId:p.session.id};
    }catch{/* no release */}
    return {status:"reconcile"};
  }
  return createFirstReservedSession(a,config,ports);
}
async function createFirstReservedSession(a:Attempt,config:Config,ports:Ports):Promise<CheckoutResult>{
  if(a.state!=="reserved"||a.cancellationRequested)return {status:"reconcile"};
  if(a.expiresAt-config.now<1800)return {status:await ports.abandonUnstarted(a.id)?"restart":"reconcile"};
  if(!await ports.claimCreate(a.id))return {status:"reconcile"};
  try{
    // claimCreate must durably set unknown before the provider call.
    const p=await ports.provider.create(paramsFor(a),"greenplanet-reservation-"+a.id);
    if(!matchSession(a,p)||p.session.status!=="open"||p.session.payment_status!=="unpaid"||!safeCheckoutUrl(p.session.url))
      return {status:"reconcile"};
    if(p.session.payment_intent!==null&&!matchIntent(a,p))return {status:"reconcile"};
    if(!await ports.bind({attemptId:a.id,sessionId:p.session.id,paymentIntentId:p.session.payment_intent,expiresAt:p.session.expires_at}))
      return {status:"reconcile"};
    const current=await ports.byOrder(a.id);
    if(current?.state!=="bound"||current.cancellationRequested||current.sessionId!==p.session.id)return {status:"reconcile"};
    return {status:"ready",url:p.session.url,orderNumber:a.orderNumber,sessionId:p.session.id};
  }catch{/* ambiguous creation stays held; never release or blindly retry */}
  return {status:"reconcile"};
}
type Event = {id:string;type:string;livemode:boolean;account?:string;data:{object:Session}};
export async function handleReservationStripeEvidence(raw:string,signature:string,webhookSecret:string,now:number,ports:Ports):Promise<string>{
  if(!verifyStripeSignature(raw,signature,webhookSecret,now))return "invalid_signature";
  let e:Event;
  try{e=JSON.parse(raw) as Event;}catch{return "invalid_event";}
  if(!e?.id||!e.data?.object?.id)return "invalid_event";
  const intendedPaid=e.type==="checkout.session.completed"||e.type==="checkout.session.async_payment_succeeded";
  const intendedUnpaid=e.type==="checkout.session.expired"||e.type==="checkout.session.async_payment_failed";
  if(!intendedPaid&&!intendedUnpaid)return "ignored";
  const orderId=e.data.object.metadata?.order_id;
  if(!orderId)return "invalid_event";
  const a=await ports.byOrder(orderId);
  if(!a||!quoteMatches(a)||(!a.sessionId&&a.state!=="unknown"))return "reconcile";
  if(e.livemode!==a.livemode||(e.account!==undefined&&e.account!==a.account)||
     (a.sessionId&&e.data.object.id!==a.sessionId)||e.data.object.metadata?.reservation_id!==a.id)
    return "mismatch";
  let p:ProviderSnapshot;
  const retrievedId=a.sessionId||e.data.object.id;
  try{p=await ports.provider.retrieve(retrievedId);}catch{return "reconcile";}
  if(p.session.id!==retrievedId||!await bindRetrievedSession(a,p,ports))return "mismatch";
  return settleCurrentSnapshot(a,p,e.id,intendedUnpaid,ports);
}
// A create response may have been lost. Only a current independently retrieved
// session carrying the reservation marker and exact expected identity may bind.
async function bindRetrievedSession(a:Attempt,p:ProviderSnapshot,ports:Ports){
  if(!matchSession(a,p))return false;
  const s=p.session;
  if(s.payment_intent===null?(p.intent!==null||!!a.paymentIntentId):!matchIntent(a,p))return false;
  if(!a.sessionId||(!a.paymentIntentId&&s.payment_intent)){
    return ports.bind({attemptId:a.id,sessionId:s.id,paymentIntentId:s.payment_intent,expiresAt:s.expires_at});
  }
  return true;
}
// Only server-held snapshots from an account-scoped provider port can enter.
async function settleCurrentSnapshot(a:Attempt,p:ProviderSnapshot,eventId:string,intendedUnpaid:boolean,ports:Ports):Promise<string>{
  if(!matchSession(a,p))return "mismatch";
  const s=p.session;
  // Paid proof must come from the authoritative current Session AND PI, not
  // the event type alone. A stale unpaid event with current paid state settles paid.
  if(s.status==="complete"&&s.payment_status==="paid"&&matchIntent(a,p)&&p.intent?.status==="succeeded"&&p.intent.amount_received===a.amount){
    if(!a.paymentIntentId&&!await ports.bind({attemptId:a.id,sessionId:s.id,paymentIntentId:p.intent.id,expiresAt:s.expires_at}))return "reconcile";
    return ports.settle({attemptId:a.id,eventId,kind:"paid",sessionId:s.id,paymentIntentId:p.intent.id,amount:a.amount,currency:"dkk",account:a.account,livemode:a.livemode});
  }
  // An expired session + no PI, or expired/complete unpaid + conclusively
  // cancelled matching PI, is terminal. requires_payment_method is not enough.
  if(intendedUnpaid&&s.payment_status==="unpaid"&&
    ((s.status==="expired"&&s.payment_intent===null&&p.intent===null&&!a.paymentIntentId)||
      ((s.status==="expired"||s.status==="complete")&&matchIntent(a,p)&&p.intent?.status==="canceled"))){
    if(p.intent&&!a.paymentIntentId&&!await ports.bind({attemptId:a.id,sessionId:s.id,paymentIntentId:p.intent.id,expiresAt:s.expires_at}))return "reconcile";
    return ports.settle({attemptId:a.id,eventId,kind:"terminal_unpaid",sessionId:s.id,paymentIntentId:s.payment_intent,amount:a.amount,currency:"dkk",account:a.account,livemode:a.livemode});
  }
  return "pending";
}

// Existing admin-cookie authorization must run inside this server boundary.
// No browser cancellation or unauthenticated request calls this function.
// requestCancellation persists the intent; no direct order-status PATCH.
export async function requestReservedCancellation(orderId:string,authorizeAdmin:()=>Promise<boolean>,ports:Ports):Promise<string>{
  if(!await authorizeAdmin())return "unauthorized";
  const a=await ports.byOrder(orderId);
  if(!a||!quoteMatches(a))return "reconcile";
  if(a.state==="reserved")return await ports.abandonUnstarted(a.id)?"terminal_unpaid":"reconcile";
  if(!await ports.requestCancellation(a.id))return "reconcile";
  if(!a.sessionId)return "reconcile";
  let p:ProviderSnapshot;
  try{
    p=await ports.provider.retrieve(a.sessionId);
    if(!matchSession(a,p))return "mismatch";
    if(p.session.status==="open"&&p.session.payment_status==="unpaid"){
      try{await ports.provider.expire(a.sessionId);}catch{/* completion may have raced expiration */}
      p=await ports.provider.retrieve(a.sessionId); // never trust expire response
    }
  }catch{return "reconcile";}
  return settleCurrentSnapshot(a,p,"cancel-reconcile:"+a.sessionId+":"+p.session.status+":"+p.session.payment_status,true,ports);
}

export type AdminLinkResult = CheckoutResult|{status:"unknown_session"|"legacy_unverified"|"paid"|"terminal_unpaid"|"unauthorized"};
// Same CAS + idempotency key as guest checkout; never create a second session.
// Optional session ID is an admin recovery hint, not proof: retrieve and compare.
export async function recoverReservedAdminLink(orderId:string,sessionHint:string|undefined,authorizeAdmin:()=>Promise<boolean>,config:Config,ports:Ports):Promise<AdminLinkResult>{
  if(!await authorizeAdmin())return {status:"unauthorized"};
  const a=await ports.byOrder(orderId);
  if(!a)return {status:"legacy_unverified"};
  if(a.account!==config.account||a.livemode!==config.livemode||a.siteOrigin!==config.siteOrigin||!quoteMatches(a))return {status:"reconcile"};
  if(a.state==="paid")return {status:"paid"};
  if(a.state==="terminal_unpaid")return {status:"terminal_unpaid"};
  if(a.state==="reconcile")return {status:"reconcile"};
  if(a.state==="reserved"){
    if(sessionHint)return {status:"conflict"};
    if(a.cancellationRequested)return {status:await ports.abandonUnstarted(a.id)?"terminal_unpaid":"reconcile"};
    return createFirstReservedSession(a,config,ports);
  }
  if(a.state==="unknown"&&!sessionHint)return {status:"unknown_session"};
  if(sessionHint&&(!/^cs_[A-Za-z0-9_]{3,254}$/.test(sessionHint)||(a.sessionId&&a.sessionId!==sessionHint)))return {status:"conflict"};
  const sessionId=a.sessionId||sessionHint;
  if(!sessionId)return {status:"unknown_session"};
  try{
    const p=await ports.provider.retrieve(sessionId);
    if(p.session.id!==sessionId||!await bindRetrievedSession(a,p,ports))return {status:"conflict"};
    if(a.cancellationRequested){
      const outcome=await requestReservedCancellation(a.id,authorizeAdmin,ports);
      if(["paid","already_paid","duplicate:paid","duplicate:already_paid"].includes(outcome))return {status:"paid"};
      if(["terminal_unpaid","already_terminal","duplicate:terminal_unpaid"].includes(outcome))return {status:"terminal_unpaid"};
      return {status:"reconcile"};
    }
    const s=p.session;
    if(s.status==="open"&&s.payment_status==="unpaid"&&s.expires_at>config.now&&safeCheckoutUrl(s.url)){
      // Re-read durable cancellation/state after possible early bind before
      // showing link. A concurrent cancellation can still expire it; never create again.
      const current=await ports.byOrder(orderId);
      if(current?.state==="bound"&&!current.cancellationRequested&&current.sessionId===sessionId)
        return {status:"ready",url:s.url,orderNumber:a.orderNumber,sessionId};
      return {status:"reconcile"};
    }
    const outcome=await settleCurrentSnapshot(a,p,"admin-reconcile:"+s.id+":"+s.status+":"+s.payment_status+":"+(p.intent?.status||"none"),true,ports);
    if(["paid","already_paid","duplicate:paid","duplicate:already_paid"].includes(outcome))return {status:"paid"};
    if(["terminal_unpaid","already_terminal","duplicate:terminal_unpaid"].includes(outcome))return {status:"terminal_unpaid"};
  }catch{/* no blind create or release */}
  return {status:"reconcile"};
}
