import Stripe from "npm:stripe@23.2.0";
import { createClient } from "npm:@supabase/supabase-js@2";

const enabled = true;
const base = "https://www.houseofdeceit.com/Whitstable/";
const prices: Record<number,string> = {
  9675:"price_1UpOXkGjyRVqIFxElRgeuxvd",12450:"price_1UpOXaGjyRVqIFxEt84jcsfL",
  12900:"price_1UpOXhGjyRVqIFxEA5kK9N6B",16125:"price_1UpOXeGjyRVqIFxEdZKyHsTo",
  16600:"price_1UpOXBGjyRVqIFxEY72D6yFS",20750:"price_1UpOXXGjyRVqIFxEEe5TXgN5"
};
const allowed = new Set(["https://www.houseofdeceit.com","https://houseofdeceit.com"]);
const active = ["holding","awaiting_payment","deposit_paid","balance_paid"];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const table = "hod_whitstable_reservations";
const marker = "hod_whitstable_booking_v1";
const secret = Deno.env.get("HOD_STRIPE_API_KEY") || "";
const signing = Deno.env.get("HOD_STRIPE_WEBHOOK_SECRET") || "";
const stripe = secret ? new Stripe(secret,{httpClient:Stripe.createFetchHttpClient(),maxNetworkRetries:2}) : null;
const db = createClient(Deno.env.get("SUPABASE_URL")!,Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,{auth:{persistSession:false}});
const cryptoProvider = Stripe.createSubtleCryptoProvider();

function answer(data: unknown, status=200, origin="") {
  return new Response(JSON.stringify(data),{status,headers:{
    "Content-Type":"application/json","Cache-Control":"no-store", "Vary":"Origin",
    ...(allowed.has(origin)?{"Access-Control-Allow-Origin":origin}:{}),
    "Access-Control-Allow-Methods":"POST, OPTIONS","Access-Control-Allow-Headers":"content-type, authorization, apikey, x-client-info"
  }});
}
async function rowBy(key:string,value:string) {
  const {data,error} = await db.from(table).select("*").eq(key,value).maybeSingle();
  if(error) throw new Error("database_lookup");
  return data;
}
async function patch(id:string, fields:Record<string,unknown>, statuses?:string[]) {
  let q=db.from(table).update(fields).eq("id",id);
  if(statuses) q=q.in("status",statuses);
  const {data,error}=await q.select("*").maybeSingle();
  if(error) throw new Error("database_update");
  return data;
}
const isOwn=(o:any)=>o.metadata?.system===marker && uuid.test(o.metadata?.booking_id || "");
const formatDate=(d:string)=>new Date(d+"T12:00:00Z").toLocaleDateString("en-GB",{day:"numeric",month:"long",year:"numeric",timeZone:"Europe/London"});
const idOf=(v:any):string|null=>typeof v==="string"?v:v?.id||null;
function depositReceiptDescription(date:string) {
  const due=new Date(date+"T12:00:00Z");
  due.setUTCDate(due.getUTCDate()-14);
  const dueText=due.getTime()<=Date.now()?"immediately":"by "+formatDate(due.toISOString().slice(0,10));
  return "DEPOSIT PAID, DATE CONFIRMED! You have paid the deposit and confirmed your booking at House of Deceit, Whitstable, for "+formatDate(date)+". This is your receipt. Time to collect your friends’ payments! Make sure the full remaining balance is paid "+dueText+". Your balance invoice will follow by email. We are really looking forward to welcoming you at the house!";
}

async function issueBalance(r:any) {
  if(!stripe || !r.stripe_customer_id) throw new Error("missing_customer");
  if(r.status==="balance_paid") return;
  const amount=(r.paying_guests-1)*r.unit_pence;
  if(amount===0) { await patch(r.id,{status:"balance_paid"},["deposit_paid"]); return; }
  const metadata={system:marker,booking_id:r.id,start_date:r.start_date};
  let invoice:any;
  if(r.stripe_invoice_id) invoice=await stripe.invoices.retrieve(r.stripe_invoice_id);
  else {
    // Recovery if Stripe succeeded but storing its invoice ID was interrupted.
    const existing = await stripe.invoices.list({customer:r.stripe_customer_id,limit:100});
    invoice=existing.data.find((i:any)=>isOwn(i)&&i.metadata.booking_id===r.id);
    if(!invoice) {
      const due=Math.floor(new Date(r.invoice_due_at).getTime()/1000);
      if(!Number.isFinite(due)) throw new Error("missing_due_date");
      invoice=await stripe.invoices.create({
        customer:r.stripe_customer_id,currency:"gbp",collection_method:"send_invoice",
        ...(due>Math.floor(Date.now()/1000)?{due_date:due}:{days_until_due:0}),
        auto_advance:false,automatic_tax:{enabled:false},pending_invoice_items_behavior:"exclude",
        description:"Thank you! We’ve received your deposit. Your date of "+formatDate(r.start_date)+" is CONFIRMED! We look forward to welcoming you to the House of Deceit in Whitstable.\n\n"+r.paying_guests+" paying guests; "+r.children+" under 12s.",
        metadata
      },{idempotencyKey:"hod-invoice-"+r.id});
    }
    await patch(r.id,{stripe_invoice_id:invoice.id},["deposit_paid","balance_paid"]);
  }
  if(!isOwn(invoice)||invoice.metadata.booking_id!==r.id||idOf(invoice.customer)!==r.stripe_customer_id) throw new Error("invoice_mismatch");
  if(invoice.status==="paid") {await patch(r.id,{status:"balance_paid"},["deposit_paid"]);return;}
  if(invoice.status==="draft"){
    const lines=await stripe.invoices.listLineItems(invoice.id,{limit:100});
    if(lines.data.length===0){
      await stripe.invoiceItems.create({
        customer:r.stripe_customer_id,invoice:invoice.id,currency:"gbp",amount,
        discountable:false,description:"Remaining balance for "+(r.paying_guests-1)+" guests (one guest paid as deposit)",metadata
      },{idempotencyKey:"hod-balance-line-"+r.id});
    } else if (lines.data.length!==1 || lines.data[0].amount!==amount || lines.data[0].metadata?.booking_id!==r.id) throw new Error("invoice_lines_mismatch");
    invoice=await stripe.invoices.retrieve(invoice.id);
    if(invoice.total!==amount||invoice.currency!=="gbp"||invoice.amount_due!==amount) throw new Error("invoice_total_mismatch");
    invoice=await stripe.invoices.finalizeInvoice(invoice.id,{auto_advance:false},{idempotencyKey:"hod-finalize-"+r.id});
  }
  if(invoice.status==="paid"){await patch(r.id,{status:"balance_paid"},["deposit_paid"]);return;}
  if(invoice.status!=="open"||invoice.total!==amount||invoice.currency!=="gbp") throw new Error("invoice_not_sendable");
  // Stripe can retry a webhook; the stable key prevents an extra email.
  if(!r.invoice_sent_at){
    await stripe.invoices.sendInvoice(invoice.id,{}, {idempotencyKey:"hod-send-"+r.id});
    await patch(r.id,{invoice_sent_at:new Date().toISOString()},["deposit_paid","balance_paid"]);
  }
  // Manual payment remains required; automatic advancement enables configured reminders.
  const latest=await stripe.invoices.retrieve(invoice.id);
  if(latest.status==="open"&&!latest.auto_advance)await stripe.invoices.update(invoice.id,{auto_advance:true},{idempotencyKey:"hod-reminders-"+r.id});
}

async function onCheckout(event:Stripe.Event){
  if(!stripe) throw new Error("stripe_unconfigured");
  const incoming:any=event.data.object;
  if(!isOwn(incoming)) return;
  let r=await rowBy("id",incoming.metadata.booking_id);
  if(!r) throw new Error("unknown_booking");
  const session:any=await stripe.checkout.sessions.retrieve(incoming.id);
  if(!isOwn(session)||session.metadata.booking_id!==r.id||session.client_reference_id!==r.id||
     !session.livemode||session.mode!=="payment"||session.currency!=="gbp"||session.amount_total!==r.unit_pence||
     (r.stripe_session_id&&r.stripe_session_id!==session.id)) throw new Error("session_mismatch");
  await patch(r.id,{last_stripe_event_type:event.type,last_stripe_event_at:new Date().toISOString()});
  if(session.payment_status==="paid"){
    if(!active.includes(r.status)) throw new Error("paid_after_release");
    const customer=idOf(session.customer);
    if(!customer) throw new Error("missing_customer");
    if(["holding","awaiting_payment"].includes(r.status)){
      const due=new Date(r.start_date+"T12:00:00Z");due.setUTCDate(due.getUTCDate()-14);
      await patch(r.id,{status:"deposit_paid",stripe_session_id:session.id,stripe_customer_id:customer,invoice_due_at:due.toISOString(),checkout_url:null},["holding","awaiting_payment"]);
    }
    r=await rowBy("id",r.id);
    if(r?.status==="deposit_paid") await issueBalance(r);
    return;
  }
  if(session.status==="expired" || event.type==="checkout.session.async_payment_failed"){
    await patch(r.id,{status:session.status==="expired"?"expired":"failed",stripe_session_id:session.id,checkout_url:null},["holding","awaiting_payment"]);
  } else if(session.status==="complete"){
    await patch(r.id,{status:"awaiting_payment",stripe_session_id:session.id,checkout_url:null},["holding"]);
  }
}

async function onInvoice(event:Stripe.Event){
  if(!stripe) throw new Error("stripe_unconfigured");
  const incoming:any=event.data.object;
  if(!isOwn(incoming)) return;
  const r=await rowBy("id",incoming.metadata.booking_id);
  if(!r || r.stripe_invoice_id!==incoming.id) return;
  const invoice:any=await stripe.invoices.retrieve(incoming.id);
  if(invoice.metadata?.booking_id!==r.id||idOf(invoice.customer)!==r.stripe_customer_id||invoice.currency!=="gbp"||invoice.total!==(r.paying_guests-1)*r.unit_pence) throw new Error("invoice_mismatch");
  if(event.type==="invoice.sent") await patch(r.id,{invoice_sent_at:new Date().toISOString()},["deposit_paid","balance_paid"]);
  if(invoice.status==="paid"&&invoice.amount_remaining===0) await patch(r.id,{status:"balance_paid"},["deposit_paid"]);
}

Deno.serve(async(req)=>{
  const origin=req.headers.get("origin")||"";
  if(req.method==="OPTIONS")return answer({},allowed.has(origin)?200:403,origin);
  if(req.method!=="POST")return answer({error:"Method not allowed"},405,origin);
  const signature=req.headers.get("stripe-signature");
  if(signature){
    if(!stripe||!signing)return answer({error:"Webhook not configured"},503);
    let evt:Stripe.Event;
    try{evt=await stripe.webhooks.constructEventAsync(await req.text(),signature,signing,undefined,cryptoProvider);}
    catch{return answer({error:"Invalid signature"},400);}
    try{
      if(!evt.livemode)return answer({received:true});
      if(["checkout.session.completed","checkout.session.async_payment_succeeded","checkout.session.async_payment_failed","checkout.session.expired"].includes(evt.type))await onCheckout(evt);
      if(["invoice.paid","invoice.sent"].includes(evt.type))await onInvoice(evt);
      return answer({received:true});
    }catch(e){console.error("HOD webhook processing failed",evt.type,evt.id,e instanceof Error?e.name:"unknown");return answer({error:"Processing failed"},500);}
  }
  if(!allowed.has(origin))return answer({error:"Forbidden"},403,origin);
  try{
    const body=await req.json();
    if(body.action==="availability"){
      const {data,error}=await db.from(table).select("start_date,status").in("status",active);
      if(error)throw new Error("availability");
      return answer({unavailable:data.map(x=>x.start_date),booked:data.filter(x=>["deposit_paid","balance_paid"].includes(x.status)).map(x=>x.start_date),checkoutEnabled:enabled&&!!stripe&&signing.startsWith("whsec_")},200,origin);
    }
    if(body.action==="cancel"){
      if(typeof body.token!=="string"||!uuid.test(body.token))return answer({error:"Invalid booking reference"},400,origin);
      const r=await rowBy("request_token",body.token);
      if(!r)return answer({error:"Booking not found"},404,origin);
      if(!stripe||!r.stripe_session_id||r.status!=="holding")return answer({status:r.status},200,origin);
      let session=await stripe.checkout.sessions.retrieve(r.stripe_session_id);
      if(!isOwn(session)||session.metadata?.booking_id!==r.id)throw new Error("session_mismatch");
      if(session.status==="open"){
        try{session=await stripe.checkout.sessions.expire(r.stripe_session_id,{}, {idempotencyKey:"hod-cancel-"+r.id});}
        catch{session=await stripe.checkout.sessions.retrieve(r.stripe_session_id);}
      }
      if(session.status==="expired"&&session.payment_status!=="paid")await patch(r.id,{status:"expired",checkout_url:null},["holding"]);
      const latest=await rowBy("id",r.id);return answer({status:latest.status},200,origin);
    }
    if(body.action==="status"){
      if(typeof body.token!=="string"||!uuid.test(body.token))return answer({error:"Invalid booking reference"},400,origin);
      const r=await rowBy("request_token",body.token);
      if(!r)return answer({error:"Booking not found"},404,origin);
      return answer({status:r.status,date:r.start_date,paying:r.paying_guests,children:r.children,deposit:r.unit_pence,balance:(r.paying_guests-1)*r.unit_pence},200,origin);
    }
    if(body.action!=="create")return answer({error:"Unknown action"},400,origin);
    if(!enabled||!stripe||!signing.startsWith("whsec_"))return answer({error:"Online booking is not yet available"},503,origin);
    if(typeof body.token!=="string"||!uuid.test(body.token)||typeof body.date!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(body.date)||!Number.isInteger(body.paying)||!Number.isInteger(body.children)||body.paying<1||body.children<0||body.paying+body.children<10||body.paying+body.children>15)
      return answer({error:"Invalid booking details"},400,origin);
    const quoted=await db.rpc("hod_whitstable_price",{p_date:body.date});
    if(quoted.error||!prices[quoted.data])return answer({error:"Invalid booking date"},400,origin);
    const price=await stripe.prices.retrieve(prices[quoted.data]);
    if(!price.livemode||!price.active||price.currency!=="gbp"||price.unit_amount!==quoted.data)throw new Error("price_mismatch");
    const {data:r,error}=await db.rpc("hod_whitstable_reserve",{p_date:body.date,p_paying:body.paying,p_children:body.children,p_token:body.token});
    if(error||!r)return answer({error:"This date is no longer available or booking details are invalid."},409,origin);
    if(r.status!=="holding")return answer({error:"This booking request is no longer open."},409,origin);
    if(r.checkout_url&&r.stripe_session_id&&Date.parse(r.checkout_expires_at)>Date.now())return answer({url:r.checkout_url},200,origin);
    if(Date.parse(r.checkout_expires_at)<Date.now()+30*60*1000)return answer({error:"This reservation has expired. Please try again later."},409,origin);
    if(r.unit_pence!==quoted.data)throw new Error("price_mismatch");
    const session=await stripe.checkout.sessions.create({
      mode:"payment",line_items:[{price:prices[r.unit_pence],quantity:1}],
      customer_creation:"always",client_reference_id:r.id,
      metadata:{system:marker,booking_id:r.id,start_date:r.start_date},
      payment_intent_data:{description:depositReceiptDescription(r.start_date),metadata:{system:marker,booking_id:r.id,start_date:r.start_date}},
      automatic_tax:{enabled:false},adaptive_pricing:{enabled:false},
      integration_identifier:"hod-whitstable-qzmxkptv",
      expires_at:Math.floor(Date.parse(r.checkout_expires_at)/1000),
      success_url:base+"?booking="+encodeURIComponent(r.request_token),
      cancel_url:base+"?cancelled="+encodeURIComponent(r.request_token),
      custom_text:{submit:{message:"Deposit for "+formatDate(r.start_date)+". Remaining balance due 14 days before arrival."}}
    },{idempotencyKey:"hod-checkout-"+r.id});
    await patch(r.id,{stripe_session_id:session.id,checkout_url:session.url},["holding"]);
    if(!session.url)throw new Error("checkout_missing_url");
    return answer({url:session.url},200,origin);
  }catch(e){console.error("HOD checkout request failed", e instanceof Error?e.name:"unknown");return answer({error:"Booking service unavailable. Please try again."},503,origin);}
});