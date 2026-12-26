// Server-only typed adapter. Candidate feature remains disabled by default.
import {supabaseAdminRequest} from "./supabaseAdmin.ts";
import type {Attempt,Config,Ports,ProviderSnapshot} from "./reservationAdapterCandidate.ts";
type Session=ProviderSnapshot["session"];
type Intent=NonNullable<ProviderSnapshot["intent"]>;

export function reservationEnabled(){return process.env.GREENPLANET_RESERVATION_ENABLED==="true";}
export function reservationConfig():Config{
  const fingerprintSecret=process.env.GREENPLANET_RESERVATION_HMAC_SECRET;
  const account=process.env.GREENPLANET_STRIPE_ACCOUNT_ID;
  const mode=process.env.GREENPLANET_STRIPE_LIVEMODE;
  const siteOrigin=(process.env.NEXT_PUBLIC_SITE_URL||"").replace(/\/$/,"");
  if(!fingerprintSecret||fingerprintSecret.length<32||!account||!["true","false"].includes(mode||"")||
     !/^https:\/\/[a-z0-9.-]+$/i.test(siteOrigin))throw Error("Reservation configuration incomplete");
  return {fingerprintSecret,account,livemode:mode==="true",siteOrigin,now:Math.floor(Date.now()/1000)};
}
async function rpc<T>(name:string,body:Record<string,unknown>={}){
  return supabaseAdminRequest<T>("rpc/"+name,{method:"POST",body:JSON.stringify(body)});
}
export const reservationAttemptById=(id:string)=>rpc<Attempt|null>("reservation_attempt",{p_id:id,p_owner:null});
export const claimReservationFulfilment=(id:string)=>rpc<boolean>("reservation_claim_fulfilment",{p_id:id});
export const acknowledgeReservationFulfilment=(id:string)=>rpc<boolean>("reservation_ack_fulfilment",{p_id:id});
async function stripe<T>(path:string,method:"GET"|"POST"="GET",body?:URLSearchParams,key?:string):Promise<T>{
  const secret=process.env.STRIPE_SECRET_KEY;
  if(!secret)throw Error("Reservation Stripe configuration incomplete");
  const response=await fetch("https://api.stripe.com/v1/"+path,{method,headers:{
    Authorization:"Bearer "+secret,...(body?{"Content-Type":"application/x-www-form-urlencoded"}:{}),
    ...(key?{"Idempotency-Key":key}:{})
  },...(body?{body}:{})});
  if(!response.ok)throw Error("Stripe request unsuccessful "+response.status); // do not log provider body
  return response.json() as Promise<T>;
}
async function checkAccount(expected:string){
  const a=await stripe<{id:string}>("account");
  if(a.id!==expected)throw Error("Stripe account mismatch");
  return a.id;
}
async function snapshot(account:string,session:Session):Promise<ProviderSnapshot>{
  const intent=session.payment_intent
    ? await stripe<Intent>("payment_intents/"+encodeURIComponent(session.payment_intent)) : null;
  return {account,session,intent};
}
export function reservationPorts(config:Config):Ports{
  return {
    find:ownerHash=>rpc("reservation_attempt",{p_id:null,p_owner:ownerHash}),
    catalog:()=>rpc("reservation_catalog"),
    reserve:v=>rpc("reservation_create",{p_owner:v.ownerHash,p_fingerprint:v.fingerprint,p_catalog:v.catalog,
      p_priced:v.priced,p_account:v.account,p_livemode:v.livemode,p_expiry:v.expiresAt,p_origin:v.siteOrigin}),
    claimCreate:id=>rpc("reservation_claim_create",{p_id:id}),
    abandonUnstarted:id=>rpc("reservation_abandon_unstarted",{p_id:id}),
    bind:v=>rpc("reservation_bind",{p_id:v.attemptId,p_session:v.sessionId,p_pi:v.paymentIntentId,p_expiry:v.expiresAt}),
    byOrder:reservationAttemptById,
    requestCancellation:id=>rpc("reservation_request_cancel",{p_id:id}),
    settle:v=>rpc("reservation_settle",{p_id:v.attemptId,p_event:v.eventId,p_kind:v.kind,p_session:v.sessionId,p_pi:v.paymentIntentId,
      p_amount:v.amount,p_currency:v.currency,p_account:v.account,p_livemode:v.livemode}),
    provider:{
      async create(body,key){const account=await checkAccount(config.account);return snapshot(account,await stripe<Session>("checkout/sessions","POST",body,key));},
      async retrieve(id){const account=await checkAccount(config.account);return snapshot(account,await stripe<Session>("checkout/sessions/"+encodeURIComponent(id)));},
      async expire(id){await checkAccount(config.account);await stripe("checkout/sessions/"+encodeURIComponent(id)+"/expire","POST",new URLSearchParams());}
    }
  };
}
