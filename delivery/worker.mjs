// Mount in an existing Worker at /api/delivery; requires a PRIVATE R2 binding.
import {createEdeHandler} from '../ede/worker.mjs';

const BASE = '/api/delivery';
const TTL = 300; // Reusable for five minutes, with Stripe revalidation on every download.
const headers = {'Cache-Control':'no-store', 'Referrer-Policy':'no-referrer', 'X-Content-Type-Options':'nosniff'};
function reply(status, message) { return new Response(JSON.stringify({message}), {status, headers:{...headers,'Content-Type':'application/json'}}); }
function reject() { throw new Error('denied'); }
function settings(env) {
  if (!['test', 'live'].includes(env.DELIVERY_MODE) ||
      !env.STRIPE_SECRET_KEY?.startsWith(env.DELIVERY_MODE === 'live' ? 'sk_live_' : 'sk_test_') ||
      !env.DOWNLOAD_SIGNING_KEY || env.DOWNLOAD_SIGNING_KEY.length < 32 || !env.PRODUCT_FILES?.get) reject();
  const products = JSON.parse(env.DELIVERY_PRODUCTS || '{}');
  for (const id of ['tracker', 'calendar']) {
    const p = products[id];
    if (!p || !/^price_\w+$/.test(p.price) || !/^prod_\w+$/.test(p.product) ||
        !Number.isSafeInteger(p.amount) || p.amount !== (id === 'calendar' ? 666 : 490) || p.currency !== 'eur' ||
        typeof p.key !== 'string' || !p.key || p.key.includes('..')) reject();
  }
  if (products.tracker.price === products.calendar.price || products.tracker.product === products.calendar.product ||
      products.tracker.key === products.calendar.key) reject();
  return products;
}
async function stripe(path, env, fetcher) {
  const response = await fetcher('https://api.stripe.com/v1/' + path, {
    headers:{Authorization:'Bearer ' + env.STRIPE_SECRET_KEY, 'Stripe-Version':'2024-06-20'},
    signal:AbortSignal.timeout(10000), redirect:'error'
  });
  if (!response.ok) reject();
  return response.json();
}
async function verify(sessionId, product, env, fetcher) {
  const live = env.DELIVERY_MODE === 'live';
  if (!(live ? /^cs_live_[A-Za-z0-9_]{8,240}$/ : /^cs_test_[A-Za-z0-9_]{8,240}$/).test(sessionId || '')) reject();
  const session = await stripe('checkout/sessions/' + encodeURIComponent(sessionId), env, fetcher);
  if (session.id !== sessionId || session.livemode !== live || session.mode !== 'payment' ||
      session.status !== 'complete' || session.payment_status !== 'paid' ||
      session.amount_total !== product.amount || session.currency !== product.currency ||
      typeof session.payment_intent !== 'string') reject();
  const items = await stripe('checkout/sessions/' + encodeURIComponent(sessionId) + '/line_items?limit=2', env, fetcher);
  const item = items.data?.[0];
  if (items.has_more !== false || items.data?.length !== 1 || item.quantity !== 1 ||
      item.price?.id !== product.price || item.price?.product !== product.product ||
      item.price?.unit_amount !== product.amount || item.price?.currency !== product.currency ||
      item.price?.type !== 'one_time' || item.amount_total !== product.amount) reject();
  const intent = await stripe('payment_intents/' + encodeURIComponent(session.payment_intent), env, fetcher);
  if (intent.id !== session.payment_intent || intent.livemode !== live || intent.status !== 'succeeded' ||
      intent.amount !== product.amount || intent.amount_received !== product.amount ||
      intent.currency !== product.currency || typeof intent.latest_charge !== 'string') reject();
  const charge = await stripe('charges/' + encodeURIComponent(intent.latest_charge), env, fetcher);
  if (charge.id !== intent.latest_charge || charge.payment_intent !== intent.id || charge.livemode !== live ||
      charge.status !== 'succeeded' || charge.paid !== true || charge.captured !== true ||
      charge.amount !== product.amount || charge.amount_captured !== product.amount ||
      charge.currency !== product.currency || charge.refunded !== false ||
      charge.amount_refunded !== 0 || charge.disputed !== false) reject();
}
function b64(bytes) { return btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_').replaceAll('=',''); }
function unb64(s) { if (!/^[A-Za-z0-9_-]+$/.test(s)) reject(); return Uint8Array.from(atob(s.replaceAll('-','+').replaceAll('_','/') + '='.repeat((4-s.length%4)%4)), c=>c.charCodeAt(0)); }
async function key(secret) { return crypto.subtle.importKey('raw', new TextEncoder().encode(secret), {name:'HMAC',hash:'SHA-256'}, false, ['sign','verify']); }
async function issue(session, product, env, now) {
  const payload = b64(new TextEncoder().encode(JSON.stringify({v:1,session,product,exp:now+TTL,nonce:crypto.randomUUID()})));
  const signature = await crypto.subtle.sign('HMAC', await key(env.DOWNLOAD_SIGNING_KEY), new TextEncoder().encode(payload));
  return payload + '.' + b64(new Uint8Array(signature));
}
async function read(token, env, now) {
  if (typeof token !== 'string' || token.length > 2048) reject();
  const parts = token.split('.'); if (parts.length !== 2) reject();
  if (!await crypto.subtle.verify('HMAC', await key(env.DOWNLOAD_SIGNING_KEY), unb64(parts[1]), new TextEncoder().encode(parts[0]))) reject();
  const data = JSON.parse(new TextDecoder().decode(unb64(parts[0])));
  if (data.v !== 1 || !Number.isSafeInteger(data.exp) || data.exp <= now || data.exp > now+TTL || typeof data.nonce !== 'string') reject();
  return data;
}
export function createHandler({fetcher=fetch, now=()=>Math.floor(Date.now()/1000)}={}) {
  return async function(request, env) {
    const url = new URL(request.url);
    if (![BASE+'/authorize', BASE+'/download'].includes(url.pathname)) return reply(404,'Nicht gefunden.');
    if (request.method !== 'POST') return new Response(null,{status:405,headers:{...headers,Allow:'POST'}});
    // Same-origin mounting only. No CORS and no query-string credentials.
    if (request.headers.get('Origin') !== url.origin || url.search ||
        request.headers.get('Content-Type')?.split(';')[0] !== 'application/json') return reply(403,'Nicht freigegeben.');
    try {
      const bodyText = await request.text(); if (bodyText.length > 4096) reject();
      const body = JSON.parse(bodyText); const products = settings(env);
      const authorized = url.pathname.endsWith('/authorize');
      const data = authorized ? body : await read(body.token,env,now());
      if (!Object.hasOwn(products,data.product) || !['tracker','calendar'].includes(data.product)) reject();
      const product = products[data.product];
      await verify(data.session,product,env,fetcher);
      if (authorized) {
        // Do not issue a token when the private file is missing.
        if (!await env.PRODUCT_FILES.head(product.key)) reject();
        const token = await issue(data.session,data.product,env,now());
        return new Response(JSON.stringify({token,expiresIn:TTL}),{headers:{...headers,'Content-Type':'application/json'}});
      }
      const file = await env.PRODUCT_FILES.get(product.key); if (!file) reject();
      return new Response(file.body,{headers:{...headers,'Content-Type':'application/pdf',
        'Content-Disposition':`attachment; filename="${data.product}.pdf"`}});
    } catch { return reply(403,'Download nicht freigegeben. Zahlung und Konfiguration prüfen.'); }
  };
}
const deliveryHandler = createHandler();
const edeHandler = createEdeHandler();

export default {fetch(request, env) {
  const {pathname} = new URL(request.url);
  if (pathname.startsWith('/api/ede/')) return edeHandler(request, env);
  return deliveryHandler(request, env);
}};
