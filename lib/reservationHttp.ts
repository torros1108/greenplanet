import {beginReservedCheckout,handleReservationStripeEvidence,requestReservedCancellation} from "./reservationAdapterCandidate.ts";
import {reservationConfig,reservationPorts,reservationAttemptById,claimReservationFulfilment,acknowledgeReservationFulfilment} from "./reservationServer.ts";
import {verifyStripeSignature} from "./stripeSignature.ts";
import {supabaseAdminRequest} from "./supabaseAdmin.ts";
import {sendOrderPaidEmails,type MailOrder} from "./mail.ts";
import type {OrderInput} from "./reservationPricingCandidate.ts";

export async function reservedCheckoutPOST(request:Request):Promise<Response>{
  try{
    const token=request.headers.get("x-greenplanet-checkout-owner")||"";
    const payload=await request.json() as OrderInput;
    const cfg=reservationConfig(),r=await beginReservedCheckout(payload,token,cfg,reservationPorts(cfg));
    if(r.status==="ready")return Response.json({url:r.url,orderNumber:r.orderNumber});
    const message={invalid:"Kontrollér oplysningerne i kurven.",conflict:"Denne bestilling er ændret. Kontakt Greenplanet, før du prøver igen.",
      unavailable:"En vare er ikke længere tilgængelig. Kontrollér kurven.",catalog_changed:"Varer eller priser er ændret. Genindlæs siden.",
      reconcile:"Betalingen afventer kontrol. Prøv ikke at oprette en ny ordre.",restart:"Den tidligere bestilling er afsluttet. Tryk Bestil igen for at starte en ny ordre."}[r.status];
    return Response.json({error:message,code:r.status},{status:r.status==="invalid"?400:409});
  }catch{return Response.json({error:"Betaling kunne ikke startes. Prøv ikke at oprette en ny ordre."},{status:503});}
}
export async function reservedWebhookPOST(request:Request):Promise<Response|null>{
  const secret=process.env.STRIPE_WEBHOOK_SECRET;
  const raw=await request.text(),sig=request.headers.get("stripe-signature");
  if(!secret)return Response.json({error:"Betalingskonfiguration mangler"},{status:503});
  if(!sig||!verifyStripeSignature(raw,sig,secret))return Response.json({error:"Ugyldig Stripe-signatur"},{status:400});
  let event:{data?:{object?:{metadata?:{order_id?:string}}}};
  try{event=JSON.parse(raw);}catch{return Response.json({error:"Ugyldig hændelse"},{status:400});}
  const id=event.data?.object?.metadata?.order_id;
  if(!id)return null; // Existing legacy webhook handles unrelated events.
  if(!/^[a-f0-9-]{36}$/i.test(id))return Response.json({error:"Ugyldig ordre"},{status:400});
  try{
    const a=await reservationAttemptById(id);
    if(!a)return null; // Only legacy orders may use legacy RPC.
    const cfg=reservationConfig();
    if(a.account!==cfg.account||a.livemode!==cfg.livemode)return Response.json({error:"Betalingen kræver kontrol"},{status:503});
    const result=await handleReservationStripeEvidence(raw,sig,secret,cfg.now,reservationPorts(cfg));
    if(paidResult(result))await fulfilReservation(id);
    if(["reconcile","mismatch","unbound","unknown","duplicate:reconcile"].includes(result))
      return Response.json({error:"Betalingen kræver kontrol"},{status:503});
    return Response.json({received:true});
  }catch{return Response.json({error:"Betalingen kræver kontrol"},{status:503});}
}

function paidResult(result:string){return ["paid","already_paid","duplicate:paid","duplicate:already_paid"].includes(result);}
async function fulfilReservation(id:string){
  if(await claimReservationFulfilment(id)){
    const [order]=await supabaseAdminRequest<MailOrder[]>("orders?id=eq."+encodeURIComponent(id)+"&select=*,order_lines(title,note,card_text,total,items)");
    // Existing mail/profile/notification logic and keys; incomplete/ambiguous
    // delivery keeps the durable claim unacknowledged, never blindly resends.
    if(order&&await sendOrderPaidEmails(order))await acknowledgeReservationFulfilment(id);
  }
}
// Existing admin authorization is checked before invoking this boundary.
export async function reservedAdminCancel(id:string,authorize:()=>Promise<boolean>):Promise<Response>{
  try{
    const result=await requestReservedCancellation(id,authorize,reservationPorts(reservationConfig()));
    if(result==="terminal_unpaid"||result==="duplicate:terminal_unpaid"||result==="already_terminal")
      return Response.json({order:{id,status:"cancelled"}});
    if(paidResult(result)){
      await fulfilReservation(id);
      return Response.json({error:"Betalingen er gennemført. Ordren må ikke annulleres automatisk."},{status:409});
    }
    return Response.json({error:"Annulleringen afventer betalingskontrol."},{status:result==="unauthorized"?401:409});
  }catch{return Response.json({error:"Annulleringen afventer kontrol."},{status:503});}
}
export async function reservedAdminPaymentLink(id:string):Promise<Response>{
  try{
    const a=await reservationAttemptById(id);
    if(!a||a.state!=="bound"||!a.sessionId)return Response.json({error:"Betalingslinket kræver manuel afklaring. Opret ikke et ekstra link."},{status:409});
    const cfg=reservationConfig();
    if(cfg.account!==a.account||cfg.livemode!==a.livemode)return Response.json({error:"Betalingslinket kræver kontrol."},{status:409});
    const p=await reservationPorts(cfg).provider.retrieve(a.sessionId);
    const s=p.session,pi=p.intent;
    const validPI=s.payment_intent===null?!a.paymentIntentId&&pi===null:
      pi&&pi.id===s.payment_intent&&(!a.paymentIntentId||pi.id===a.paymentIntentId)&&pi.amount===a.amount&&pi.currency===a.currency&&pi.livemode===a.livemode&&pi.metadata?.order_id===a.id&&pi.metadata?.order_number===a.orderNumber;
    let validUrl=false;
    try{const u=new URL(s.url||"");validUrl=u.protocol==="https:"&&u.hostname==="checkout.stripe.com"&&!u.username&&!u.password&&!u.port;}catch{}
    if(!validUrl||!validPI||p.account!==a.account||s.id!==a.sessionId||s.mode!=="payment"||s.livemode!==a.livemode||
       s.amount_total!==a.amount||s.currency!==a.currency||s.metadata?.order_id!==a.id||s.metadata?.order_number!==a.orderNumber||
       s.expires_at!==a.expiresAt||s.expires_at<=cfg.now||s.status!=="open"||s.payment_status!=="unpaid")
      return Response.json({error:"Det eksisterende betalingslink kræver kontrol."},{status:409});
    return Response.json({id:s.id,url:s.url});
  }catch{return Response.json({error:"Betalingslinket kræver kontrol."},{status:503});}
}
