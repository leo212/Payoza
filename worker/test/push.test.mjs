// Run with plain Node:  node --test worker/test/   (or: node worker/test/push.test.mjs)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker, {
  encryptPayload, vapidAuthorization, recipientDevices, b64uToBytes, bytesToB64u,
} from '../src/index.js';

const utf8 = s => new TextEncoder().encode(s);
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
async function hkdf(ikm, salt, info, bits) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, bits));
}

// A fake browser subscription plus the private half, so tests can decrypt
// exactly the way a phone's push service / service worker would (RFC 8291).
async function makeSubscription(endpoint) {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const auth = crypto.getRandomValues(new Uint8Array(16));
  return {
    sub: { endpoint, keys: { p256dh: bytesToB64u(pub), auth: bytesToB64u(auth) } },
    async decrypt(body) {
      const salt = body.slice(0, 16);
      const rs = new DataView(body.buffer, body.byteOffset).getUint32(16);
      const idlen = body[20];
      const asPublic = body.slice(21, 21 + idlen);
      const ciphertext = body.slice(21 + idlen);
      assert.equal(rs, 4096);
      const asKey = await crypto.subtle.importKey('raw', asPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
      const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: asKey }, pair.privateKey, 256));
      const ikm = await hkdf(secret, auth, concat(utf8('WebPush: info'), new Uint8Array([0]), pub, asPublic), 256);
      const cek = await hkdf(ikm, salt, concat(utf8('Content-Encoding: aes128gcm'), new Uint8Array([0])), 128);
      const nonce = await hkdf(ikm, salt, concat(utf8('Content-Encoding: nonce'), new Uint8Array([0])), 96);
      const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']);
      const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce, tagLength: 128 }, key, ciphertext));
      assert.equal(plain[plain.length - 1], 2); // final-record delimiter
      return new TextDecoder().decode(plain.slice(0, -1));
    },
  };
}

async function makeVapidEnv() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  return {
    env: {
      VAPID_PUBLIC_KEY: bytesToB64u(pub), VAPID_PRIVATE_KEY: jwk.d,
      VAPID_SUBJECT: 'https://payoza.roymam.com',
      FIREBASE_PROJECT_ID: 'payzo-f14a3', FIREBASE_API_KEY: 'test-key',
    },
    publicKey: pair.publicKey,
  };
}

test('payload encryption round-trips through receiver-side decrypt (RFC 8291)', async () => {
  const { sub, decrypt } = await makeSubscription('https://push.example/abc');
  const body = await encryptPayload(sub, JSON.stringify({ title: 'שלום', body: 'הוצאה ₪120' }));
  assert.deepEqual(JSON.parse(await decrypt(body)), { title: 'שלום', body: 'הוצאה ₪120' });
});

test('VAPID JWT verifies against the public key and carries aud/sub/exp', async () => {
  const { env, publicKey } = await makeVapidEnv();
  const header = await vapidAuthorization(env, 'https://fcm.googleapis.com/fcm/send/xyz');
  const m = header.match(/^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/);
  assert.ok(m, header);
  assert.equal(m[4], env.VAPID_PUBLIC_KEY);
  const claims = JSON.parse(new TextDecoder().decode(b64uToBytes(m[2])));
  assert.equal(claims.aud, 'https://fcm.googleapis.com');
  assert.equal(claims.sub, 'https://payoza.roymam.com');
  assert.ok(claims.exp > Date.now() / 1000 && claims.exp < Date.now() / 1000 + 24 * 3600);
  const ok = await crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' }, publicKey, b64uToBytes(m[3]), utf8(`${m[1]}.${m[2]}`));
  assert.equal(ok, true);
});

test('recipientDevices: participants only, links expanded, adder excluded', () => {
  const members = {
    adder: { name: 'א', links: ['dev-adder'] },
    shared: { name: 'ב', links: ['dev-b1', 'dev-b2'] },
    legacy: { name: 'ג', linked: 'dev-c' },
    bystander: { name: 'ד', links: ['dev-d'] },
    zero: { name: 'ה', links: ['dev-e'] },
  };
  const tx = { by: 'adder', shares: { adder: 1, shared: 1, legacy: 2, zero: 0 } };
  assert.deepEqual(
    [...recipientDevices(tx, members)].sort(),
    ['dev-b1', 'dev-b2', 'dev-c', 'legacy', 'shared']);
});

/* ───────── /notify with mocked Firestore + push endpoints ───────── */
const enc = v =>
  typeof v === 'string' ? { stringValue: v }
  : Number.isInteger(v) ? { integerValue: String(v) }
  : typeof v === 'number' ? { doubleValue: v }
  : Array.isArray(v) ? { arrayValue: { values: v.map(enc) } }
  : { mapValue: { fields: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, enc(x)])) } };
const doc = (path, data) => ({
  name: `projects/payzo-f14a3/databases/(default)/documents/${path}`,
  fields: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, enc(v)])),
});

async function notifyScenario({ txTs = Date.now(), claimStatus = 200 } = {}) {
  const { env } = await makeVapidEnv();
  const devices = {};
  for (const uid of ['dev-adder', 'dev-b1', 'dev-b2', 'dev-c', 'dev-d']) {
    devices[uid] = await makeSubscription(`https://push.example/${uid}`);
  }
  const tx = {
    type: 'x', amount: 120, cur: 'ILS', rate: 1, cat: 'food', note: 'פיצה',
    date: '2026-12-17', payer: 'adder', by: 'adder', ts: txTs,
    shares: { adder: 1, shared: 1, legacy: 2, zero: 0 },
  };
  const members = {
    adder: { name: 'ליאור', links: ['dev-adder'] },
    shared: { name: 'יעל', links: ['dev-b1', 'dev-b2'] },
    legacy: { name: 'דנה', linked: 'dev-c' },
    bystander: { name: 'אבי', links: ['dev-d'] },
    zero: { name: 'הילה', links: ['dev-e'] },
  };
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url);
    calls.push({ url: String(url), method: init.method || 'GET', body: init.body, headers: init.headers });
    if (u.hostname === 'push.example') {
      // dev-c's subscription is dead: Worker must delete it from Firestore.
      return new Response(null, { status: u.pathname === '/dev-c' ? 410 : 201 });
    }
    const path = decodeURIComponent(u.pathname.split('/documents/')[1]);
    const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    if (path === 'wallets/ABCD1234/tx/tx1') return reply(200, doc(path, tx));
    if (path === 'wallets/ABCD1234') return reply(200, doc(path, { name: 'בית', emoji: '🏠', base: 'ILS' }));
    if (path === 'wallets/ABCD1234/members') {
      return reply(200, { documents: Object.entries(members).map(([id, m]) => doc(`wallets/ABCD1234/members/${id}`, m)) });
    }
    if (path === 'wallets/ABCD1234/push') {
      return reply(200, {
        documents: Object.entries(devices).map(([uid, d]) =>
          doc(`wallets/ABCD1234/push/${uid}`, { ...d.sub, memberId: uid, updatedAt: 1 })),
      });
    }
    if (path === 'wallets/ABCD1234/log' && init.method === 'POST') {
      assert.equal(u.searchParams.get('documentId'), 'push-tx1');
      return reply(claimStatus, claimStatus === 409 ? { error: { status: 'ALREADY_EXISTS' } } : {});
    }
    if (path.startsWith('wallets/ABCD1234/push/') && init.method === 'DELETE') return reply(200, {});
    throw new Error('unexpected fetch ' + url);
  };
  try {
    const res = await worker.fetch(new Request('https://push.roymam.com/notify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://payoza.roymam.com' },
      body: JSON.stringify({ code: 'ABCD1234', txId: 'tx1' }),
    }), env);
    return { res, body: await res.json(), calls, devices };
  } finally {
    globalThis.fetch = realFetch;
  }
}

test('/notify sends to participants’ devices, skips adder/bystander, deletes dead sub', async () => {
  const { res, body, calls, devices } = await notifyScenario();
  assert.equal(res.status, 200);
  assert.deepEqual(
    { sent: body.sent, gone: body.gone, failed: body.failed, recipients: body.recipients },
    { sent: 2, gone: 1, failed: 0, recipients: 3 });
  const pushed = calls.filter(c => c.url.startsWith('https://push.example/')).map(c => c.url).sort();
  assert.deepEqual(pushed, [
    'https://push.example/dev-b1', 'https://push.example/dev-b2', 'https://push.example/dev-c',
  ]);
  // The payload a phone would show, decrypted with that device's keys.
  const call = calls.find(c => c.url.endsWith('/dev-b1'));
  assert.equal(call.headers['Content-Encoding'], 'aes128gcm');
  assert.match(call.headers.Authorization, /^vapid t=/);
  const payload = JSON.parse(await devices['dev-b1'].decrypt(new Uint8Array(call.body)));
  assert.equal(payload.title, '🏠 בית');
  assert.equal(payload.body, 'ליאור הוסיף/ה הוצאה: פיצה · ₪120');
  assert.equal(payload.url, 'https://payoza.roymam.com/#/w/ABCD1234');
  // Dead subscription cleaned up.
  assert.ok(calls.some(c => c.method === 'DELETE' && c.url.includes('/push/dev-c')));
});

test('/notify dedupes: existing claim doc means no sends', async () => {
  const { res, body, calls } = await notifyScenario({ claimStatus: 409 });
  assert.equal(res.status, 200);
  assert.equal(body.deduped, true);
  assert.equal(calls.filter(c => c.url.startsWith('https://push.example/')).length, 0);
});

test('/notify rejects a stale expense before claiming or sending', async () => {
  const { res, calls } = await notifyScenario({ txTs: Date.now() - 60 * 60 * 1000 });
  assert.equal(res.status, 422);
  assert.equal(calls.filter(c => c.url.startsWith('https://push.example/')).length, 0);
  assert.equal(calls.filter(c => c.method === 'POST' && c.url.includes('/log')).length, 0);
});

test('/vapid serves the public key, 503 before secrets are set, CORS is restricted', async () => {
  const { env } = await makeVapidEnv();
  const ok = await worker.fetch(new Request('https://push.roymam.com/vapid', {
    headers: { Origin: 'https://payoza.roymam.com' },
  }), env);
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).publicKey, env.VAPID_PUBLIC_KEY);
  assert.equal(ok.headers.get('Access-Control-Allow-Origin'), 'https://payoza.roymam.com');

  const unset = await worker.fetch(new Request('https://push.roymam.com/vapid'), {});
  assert.equal(unset.status, 503);

  const evil = await worker.fetch(new Request('https://push.roymam.com/vapid', {
    headers: { Origin: 'https://evil.example' },
  }), env);
  assert.equal(evil.status, 403);
});
