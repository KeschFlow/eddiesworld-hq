import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createEdeHandler} from '../ede/worker.mjs';

const timestamp = 1_800_000_000;
const answers = {
  productInterest:'books',
  willingnessToPay:'6-10',
  concerns:['price','quality'],
  features:['simple','accessible'],
  productWish:'Ein Buch, das sich gut verschenken lässt.'
};

test('prelaunch page is noindex and not linked from the main menu', () => {
  const page = readFileSync(new URL('../ede/index.html', import.meta.url), 'utf8');
  const home = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(page, /<meta\s+name="robots"\s+content="noindex"\s*\/?\s*>/i);
  assert.doesNotMatch(home, /href=["']\/ede\//i);
});

function fakeD1() {
  const surveys = new Map();
  const waitlist = new Map();
  const rateLimits = new Map();
  return {
    surveys, waitlist, rateLimits,
    prepare(sql) {
      return {bind(...values) {
        return {
          async run() {
            if (sql.startsWith('DELETE FROM ede_rate_limits')) {
              for (const [key, row] of rateLimits) if (row.expires_at <= values[0]) rateLimits.delete(key);
              return {meta:{changes:1}};
            }
            if (sql.startsWith('DELETE FROM ede_waitlist WHERE email_hash')) {
              const [emailHash] = values;
              let changes = 0;
              for (const [key,row] of waitlist) if (row.email_hash === emailHash) {waitlist.delete(key); changes += 1;}
              return {meta:{changes}};
            }
            if (sql.startsWith('DELETE FROM ede_waitlist')) {
              for (const [key, row] of waitlist) if (row.status === 'pending' && row.expires_at <= values[0]) waitlist.delete(key);
              return {meta:{changes:1}};
            }
            if (sql.startsWith('DELETE FROM ede_surveys')) {
              const [cutoff] = values;
              for (const [key,row] of surveys) if (row.created_at <= cutoff) surveys.delete(key);
              return {meta:{changes:1}};
            }
            if (sql.startsWith('INSERT INTO ede_rate_limits')) {
              const [bucket, expiresAt, after] = values;
              const row = rateLimits.get(bucket);
              if (!row || row.expires_at <= after) rateLimits.set(bucket,{hits:1,expires_at:expiresAt});
              else row.hits += 1;
              return {meta:{changes:1}};
            }
            if (sql.startsWith('INSERT INTO ede_surveys')) {
              const [id, json, createdAt] = values;
              const exists = surveys.has(id);
              if (!exists) surveys.set(id,{answers_json:json,created_at:createdAt});
              return {meta:{changes:exists ? 0 : 1}};
            }
            if (sql.startsWith('INSERT INTO ede_waitlist')) {
              const [pendingId,emailHash,consentedAt,version,expiresAt] = values;
              const existing = [...waitlist.entries()].find(([,row]) => row.email_hash === emailHash);
              if (!existing) waitlist.set(pendingId,{pending_id:pendingId,email_hash:emailHash,email:null,status:'pending',consented_at:consentedAt,confirmed_at:null,consent_version:version,expires_at:expiresAt});
              else if (existing[1].status === 'pending') {
                waitlist.delete(existing[0]);
                waitlist.set(pendingId,{...existing[1],pending_id:pendingId,consented_at:consentedAt,confirmed_at:null,consent_version:version,expires_at:expiresAt});
              }
              return {meta:{changes:1}};
            }
            if (sql.startsWith('UPDATE ede_waitlist')) {
              const [email,confirmedAt,pendingId,emailHash,now] = values;
              const row = waitlist.get(pendingId);
              if (row && row.email_hash === emailHash && row.status === 'pending' && row.expires_at > now) {
                Object.assign(row,{email,status:'confirmed',confirmed_at:confirmedAt,expires_at:null});
                return {meta:{changes:1}};
              }
              return {meta:{changes:0}};
            }
            throw new Error(`Unexpected D1 run: ${sql}`);
          },
          async first() {
            if (sql.startsWith('INSERT INTO ede_rate_limits')) {
              const [bucket,expiresAt,after] = values;
              const row = rateLimits.get(bucket);
              if (!row || row.expires_at <= after) rateLimits.set(bucket,{hits:1,expires_at:expiresAt});
              else row.hits += 1;
              return {hits:rateLimits.get(bucket).hits};
            }
            if (sql.startsWith('SELECT status FROM ede_waitlist')) {
              const [emailHash] = values;
              return [...waitlist.values()].find(row => row.email_hash === emailHash) || null;
            }
            throw new Error(`Unexpected D1 first: ${sql}`);
          }
        };
      }};
    }
  };
}

function fixture() {
  const db = fakeD1();
  const requests = [];
  let emailVerified = true;
  const env = {
    EDE_DB:db,
    EDE_ORIGIN:'https://eddiesworld.de',
    EDE_HASH_SECRET:'local-test-rate-limit-secret-0123456789',
    EDE_FIREBASE_API_KEY:'AIzaSyLocalTestKeyOnly123456'
  };
  const fetcher = async (url, init={}) => {
    assert.equal(init.redirect, 'manual');
    requests.push({url:String(url),init});
    if (String(url).includes('sendOobCode')) return Response.json({email:'ada@example.com'});
    if (String(url).includes('accounts:lookup')) return Response.json({users:[{email:'Ada@example.com',emailVerified,localId:'firebase-uid'}]});
    throw new Error(`Unexpected fetch: ${url}`);
  };
  const handler = createEdeHandler({fetcher,now:()=>timestamp});
  const call = (path, body, {headers={},method='POST',origin='https://eddiesworld.de'}={}) => handler(new Request(`https://eddiesworld.de/api/ede/${path}`,{
    method,
    headers:{Origin:origin,'Content-Type':'application/json','CF-Connecting-IP':'203.0.113.8',...headers},
    ...(method === 'POST' ? {body:JSON.stringify(body)} : {})
  }),env);
  return {db,env,requests,call,setEmailVerified(value) { emailVerified=value; }};
}

test('survey accepts only validated anonymous answers and is idempotent', async () => {
  const f = fixture();
  const body = {submissionId:'123e4567-e89b-42d3-a456-426614174000',honeypot:'',answers};
  const first = await f.call('surveys',body);
  assert.equal(first.status,201);
  assert.equal(f.db.surveys.size,1);
  const second = await f.call('surveys',body);
  assert.equal(second.status,200);
  assert.equal(f.db.surveys.size,1);
  assert.deepEqual(JSON.parse([...f.db.surveys.values()][0].answers_json),answers);
  assert.equal(f.db.waitlist.size,0);
});

test('survey rejects invalid values, oversized free text, and honeypots', async t => {
  for (const change of [
    value => {value.answers.productInterest='unknown';},
    value => {value.answers.concerns=['price','price'];},
    value => {value.answers.productWish='x'.repeat(301);},
    value => {value.honeypot='bot';}
  ]) await t.test('rejects invalid survey payload', async () => {
    const f=fixture();
    const body={submissionId:'123e4567-e89b-42d3-a456-426614174000',honeypot:'',answers:{...answers,concerns:[...answers.concerns],features:[...answers.features]}};
    change(body);
    assert.equal((await f.call('surveys',body)).status,400);
    assert.equal(f.db.surveys.size,0);
  });
});

test('survey rate limit blocks the sixth request in a day', async () => {
  const f=fixture();
  for (let i=0;i<5;i++) {
    const id=`123e4567-e89b-42d3-a456-${String(i).padStart(12,'0')}`;
    assert.equal((await f.call('surveys',{submissionId:id,honeypot:'',answers})).status,201);
  }
  const blocked=await f.call('surveys',{submissionId:'123e4567-e89b-42d3-a456-999999999999',honeypot:'',answers});
  assert.equal(blocked.status,429);
});

test('waitlist records explicit consent separately, then confirms only a verified Firebase email', async () => {
  const f=fixture();
  const response=await f.call('waitlist/begin',{email:'Ada@example.com',consent:true,consentVersion:'ede-waitlist-2026-12-05-v1',honeypot:''});
  assert.equal(response.status,202);
  assert.equal(f.db.surveys.size,0);
  assert.equal(f.db.waitlist.size,1);
  const linkRequest=JSON.parse(f.requests.find(item=>item.url.includes('sendOobCode')).init.body);
  const pendingId=new URL(linkRequest.continueUrl).searchParams.get('ede_pending');
  assert.match(pendingId,/^[0-9a-f-]{36}$/i);
  assert.equal(linkRequest.requestType,'EMAIL_SIGNIN');

  const confirmed=await f.call('waitlist/confirm',{pendingId,idToken:'firebase-id-token'});
  assert.equal(confirmed.status,200);
  const record=[...f.db.waitlist.values()][0];
  assert.equal(record.status,'confirmed');
  assert.equal(record.email,'ada@example.com');
  assert.equal(record.consented_at,timestamp);
  assert.equal(record.confirmed_at,timestamp);
  assert.equal(record.consent_version,'ede-waitlist-2026-12-05-v1');
});

test('waitlist rejects missing consent, unverified accounts, and cross-origin requests', async () => {
  const f=fixture();
  assert.equal((await f.call('waitlist/begin',{email:'ada@example.com',consent:false,consentVersion:'ede-waitlist-2026-12-05-v1',honeypot:''})).status,400);
  assert.equal((await f.call('surveys',{submissionId:'123e4567-e89b-42d3-a456-426614174000',honeypot:'',answers},{origin:'https://evil.example'})).status,403);
  await f.call('waitlist/begin',{email:'ada@example.com',consent:true,consentVersion:'ede-waitlist-2026-12-05-v1',honeypot:''});
  const linkRequest=JSON.parse(f.requests.find(item=>item.url.includes('sendOobCode')).init.body);
  const pendingId=new URL(linkRequest.continueUrl).searchParams.get('ede_pending');
  f.setEmailVerified(false);
  assert.equal((await f.call('waitlist/confirm',{pendingId,idToken:'firebase-id-token'})).status,401);
  assert.equal([...f.db.waitlist.values()][0].status,'pending');
});

test('unsubscribing removes the confirmed address and returns only a generic result', async () => {
  const f=fixture();
  await f.call('waitlist/begin',{email:'ada@example.com',consent:true,consentVersion:'ede-waitlist-2026-12-05-v1',honeypot:''});
  const linkRequest=JSON.parse(f.requests.find(item=>item.url.includes('sendOobCode')).init.body);
  const pendingId=new URL(linkRequest.continueUrl).searchParams.get('ede_pending');
  await f.call('waitlist/confirm',{pendingId,idToken:'firebase-id-token'});
  const response=await f.call('waitlist/unsubscribe',{idToken:'firebase-id-token'});
  assert.equal(response.status,200);
  assert.equal(f.db.waitlist.size,0);
});
