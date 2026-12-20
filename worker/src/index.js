// Payoza push sender — a tiny Cloudflare Worker, no dependencies.
//
// Why this exists: Firebase stays on the free Spark plan (no Blaze), and Spark
// has no Cloud Functions. Sending Web Push needs one trusted place to hold the
// VAPID private key, so that single job lives here. Everything else (Hosting,
// Firestore) stays exactly as it was.
//
//   GET  /vapid   -> { publicKey }            (the site asks before offering the banner)
//   POST /notify  -> { code, txId }           (called by the adder's browser, fire-and-forget)
//
// /notify trusts nothing from the caller: it re-reads the expense, members and
// push subscriptions from Firestore (same trust model as the app — knowing the
// wallet code grants access), checks the expense is new, claims a deterministic
// log doc so each expense notifies at most once, then sends a standard Web Push
// (RFC 8291 encryption + RFC 8292 VAPID) to every split participant except the
// person who added it.

const ALLOWED_ORIGINS = new Set([
  'https://payoza.roymam.com',
  'https://payzo-f14a3.web.app',
  'https://payzo-f14a3.firebaseapp.com',
]);
const FRESH_MS = 15 * 60 * 1000; // only notify about expenses added just now
const TTL_SECONDS = 3 * 24 * 60 * 60; // push services hold the message this long for offline phones

// Category / currency labels, mirrored from js/data.js (the Worker cannot import the site).
const CAT = {
  food: 'מסעדות', market: 'סופר', coffee: 'קפה ומאפה', bar: 'בר ומשקאות', bills: 'חשבונות',
  power: 'חשמל', water: 'מים', gas: 'גז', net: 'אינטרנט', rent: 'שכירות ודיור',
  building: 'ועד בית', repair: 'תיקונים ותחזוקה', clean: 'ניקיון', kids: 'ילדים', pets: 'חיות מחמד',
  edu: 'לימודים וחוגים', sport: 'ספורט', flight: 'טיסות', stay: 'לינה', wine: 'יין ויקבים',
  train: 'רכבת ואוטובוס', taxi: 'מונית', car: 'רכב', fuel: 'דלק', parking: 'חניה ואגרות',
  boat: 'שיט ומעבורת', fun: 'אטרקציות', culture: 'מוזיאונים', nature: 'טבע וטרקים', camp: 'קמפינג',
  beach: 'חוף וים', snow: 'סקי ושלג', tickets: 'כרטיסים והופעות', shop: 'קניות', gift: 'מתנות ומזכרות',
  health: 'בריאות', insure: 'ביטוח', sim: 'סים ותקשורת', laundry: 'כביסה', tip: 'טיפים',
  fees: 'עמלות ומזומן', other: 'אחר',
};
const SYM = {
  ILS: '₪', USD: '$', EUR: '€', GBP: '£', THB: '฿', JPY: '¥', CHF: 'CHF', AED: 'AED', TRY: '₺',
  GEL: '₾', HUF: 'Ft', CZK: 'Kč', PLN: 'zł', RON: 'lei', BGN: 'лв', SEK: 'kr', NOK: 'kr', DKK: 'kr',
  ISK: 'kr', CAD: 'C$', AUD: 'A$', NZD: 'NZ$', MXN: 'MX$', BRL: 'R$', ARS: 'AR$', COP: 'CO$',
  PEN: 'S/', CLP: 'CL$', INR: '₹', LKR: 'Rs', VND: '₫', PHP: '₱', IDR: 'Rp', SGD: 'S$', HKD: 'HK$',
  CNY: 'CN¥', KRW: '₩', ZAR: 'R', EGP: 'E£', JOD: 'JD', MAD: 'MAD', ALL: 'L', RSD: 'дин',
};
const money = (n, cur) => {
  const sym = SYM[cur] || cur, a = Math.abs(n);
  const num = a.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: a >= 100 ? 0 : 2 });
  return sym + (sym.length > 1 ? ' ' : '') + num;
};

/* ───────── base64url / bytes ───────── */
export const b64uToBytes = s => {
  const b = atob(String(s).replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(String(s).length / 4) * 4, '='));
  return Uint8Array.from(b, c => c.charCodeAt(0));
};
export const bytesToB64u = bytes => {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
const utf8 = s => new TextEncoder().encode(s);

/* ───────── Web Push crypto (RFC 8291 + 8292), WebCrypto only ───────── */
async function hkdf(ikm, salt, info, bits) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt, info }, key, bits));
}

// Encrypt one payload for one subscription ({endpoint, keys:{p256dh, auth}}).
// Returns the aes128gcm body: salt | record-size | key-id length | sender public key | ciphertext.
export async function encryptPayload(subscription, plaintext) {
  const uaPublic = b64uToBytes(subscription.keys.p256dh); // receiver's P-256 public key, 65 bytes
  const authSecret = b64uToBytes(subscription.keys.auth);
  const sender = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', sender.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdhSecret = new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'ECDH', public: uaKey }, sender.privateKey, 256));

  const keyInfo = concat(utf8('WebPush: info'), new Uint8Array([0]), uaPublic, asPublic);
  const ikm = await hkdf(ecdhSecret, authSecret, keyInfo, 256);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(ikm, salt, concat(utf8('Content-Encoding: aes128gcm'), new Uint8Array([0])), 128);
  const nonce = await hkdf(ikm, salt, concat(utf8('Content-Encoding: nonce'), new Uint8Array([0])), 96);

  const aesKey = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  // Single record: payload + 0x02 final-record delimiter.
  const padded = concat(typeof plaintext === 'string' ? utf8(plaintext) : plaintext, new Uint8Array([2]));
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce, tagLength: 128 }, aesKey, padded));

  const header = new Uint8Array(16 + 4 + 1);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096); // record size
  header[20] = asPublic.length;
  return concat(header, asPublic, ciphertext);
}

// VAPID Authorization header value for one push endpoint origin.
export async function vapidAuthorization(env, endpoint) {
  const pub = b64uToBytes(env.VAPID_PUBLIC_KEY); // 0x04 | x | y
  const jwk = {
    kty: 'EC', crv: 'P-256',
    x: bytesToB64u(pub.slice(1, 33)), y: bytesToB64u(pub.slice(33, 65)),
    d: env.VAPID_PRIVATE_KEY,
  };
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const head = bytesToB64u(utf8(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const body = bytesToB64u(utf8(JSON.stringify({
    aud: new URL(endpoint).origin,
    exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60,
    sub: env.VAPID_SUBJECT || 'https://payoza.roymam.com',
  })));
  const sig = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' }, key, utf8(`${head}.${body}`)); // raw r|s, as JWT wants
  return `vapid t=${head}.${body}.${bytesToB64u(sig)}, k=${env.VAPID_PUBLIC_KEY}`;
}

export async function sendPush(env, subscription, payload) {
  const [body, authorization] = await Promise.all([
    encryptPayload(subscription, JSON.stringify(payload)),
    vapidAuthorization(env, subscription.endpoint),
  ]);
  return fetch(subscription.endpoint, {
    method: 'POST',
    headers: {
      Authorization: authorization,
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: String(TTL_SECONDS),
      Urgency: 'high',
    },
    body,
  });
}

/* ───────── Firestore REST ───────── */
// The apiKey is a public identifier (same one shipped in js/config.js), not a
// secret: Firestore rules are the gate, and they grant access by wallet code.
const fsBase = env =>
  `https://firestore.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID || 'payzo-f14a3'}/databases/(default)/documents`;
const fsUrl = (env, path, params = {}) => {
  const q = new URLSearchParams({ key: env.FIREBASE_API_KEY || '', ...params });
  return `${fsBase(env)}/${path}?${q}`;
};

function decodeValue(v) {
  if (!v || typeof v !== 'object') return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('nullValue' in v) return null;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(decodeValue);
  if ('mapValue' in v) return decodeFields(v.mapValue.fields);
  return null;
}
const decodeFields = fields =>
  Object.fromEntries(Object.entries(fields || {}).map(([k, v]) => [k, decodeValue(v)]));
const docId = doc => decodeURIComponent(doc.name.split('/').pop());

async function fsGet(env, path) {
  const r = await fetch(fsUrl(env, path));
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`firestore get ${path}: ${r.status}`);
  return decodeFields((await r.json()).fields);
}
async function fsList(env, path) {
  const r = await fetch(fsUrl(env, path, { pageSize: '300' }));
  if (!r.ok) throw new Error(`firestore list ${path}: ${r.status}`);
  const { documents = [] } = await r.json();
  return Object.fromEntries(documents.map(d => [docId(d), decodeFields(d.fields)]));
}
const encodeValue = v =>
  typeof v === 'string' ? { stringValue: v }
  : Number.isInteger(v) ? { integerValue: String(v) }
  : typeof v === 'number' ? { doubleValue: v }
  : typeof v === 'boolean' ? { booleanValue: v }
  : { stringValue: String(v) };

/* ───────── who gets notified ───────── */
const linksOf = m => [...new Set([...(m?.links || []), ...(m?.linked ? [m.linked] : [])])];

// Device uids of every split participant except the member who added the expense.
// A member may be shared by several devices (links); the member id itself is
// also a device uid for members who joined as themselves.
export function recipientDevices(tx, members) {
  const devices = new Set();
  for (const [memberId, weight] of Object.entries(tx.shares || {})) {
    if (!(weight > 0) || memberId === tx.by) continue;
    devices.add(memberId);
    for (const uid of linksOf(members[memberId])) devices.add(uid);
  }
  return devices;
}

async function notify(env, code, txId) {
  const tx = await fsGet(env, `wallets/${code}/tx/${txId}`);
  if (!tx) return { status: 404, body: { ok: false, error: 'expense not found' } };
  if (tx.type !== 'x') return { status: 422, body: { ok: false, error: 'not an expense' } };
  if (!tx.ts || Math.abs(Date.now() - tx.ts) > FRESH_MS) {
    return { status: 422, body: { ok: false, error: 'expense is not new' } };
  }

  // Claim the one notification for this expense. The log is append-only, so a
  // second claim fails with 409 and nothing is sent twice. No `ts` field on
  // purpose: the app's activity log orders by ts, so this marker stays out of it.
  const claim = await fetch(fsUrl(env, `wallets/${code}/log`, { documentId: `push-${txId}` }), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fields: {
        act: encodeValue('push.notify'), txId: encodeValue(txId),
        by: encodeValue(tx.by || ''), notifiedAt: encodeValue(Date.now()),
      },
    }),
  });
  if (claim.status === 409) return { status: 200, body: { ok: true, sent: 0, deduped: true } };
  if (!claim.ok) throw new Error(`firestore claim: ${claim.status}`);

  const [meta, members, subs] = await Promise.all([
    fsGet(env, `wallets/${code}`),
    fsList(env, `wallets/${code}/members`),
    fsList(env, `wallets/${code}/push`),
  ]);
  const devices = recipientDevices(tx, members);
  // One send per endpoint, even if two device uids point at the same browser.
  const targets = new Map();
  for (const uid of devices) {
    const sub = subs[uid];
    if (sub?.endpoint && sub.keys?.p256dh && sub.keys?.auth) targets.set(sub.endpoint, { uid, sub });
  }

  const who = members[tx.by]?.name || 'מישהו';
  const label = tx.note || CAT[tx.cat] || CAT.other;
  const payload = {
    title: `${meta?.emoji || '👛'} ${meta?.name || 'Payoza'}`,
    body: `${who} הוסיף/ה הוצאה: ${label} · ${money(tx.amount, tx.cur)}`,
    url: `https://payoza.roymam.com/#/w/${code}`,
    tag: `payoza-${code}-${txId}`,
  };

  let sent = 0, gone = 0, failed = 0;
  await Promise.all([...targets.values()].map(async ({ uid, sub }) => {
    try {
      const r = await sendPush(env, sub, payload);
      if (r.ok || r.status === 201) { sent++; return; }
      if (r.status === 404 || r.status === 410) {
        gone++; // subscription expired/unsubscribed: forget it
        await fetch(fsUrl(env, `wallets/${code}/push/${uid}`), { method: 'DELETE' }).catch(() => {});
        return;
      }
      failed++;
    } catch { failed++; }
  }));
  return { status: 200, body: { ok: true, sent, gone, failed, recipients: targets.size } };
}

/* ───────── HTTP ───────── */
function corsHeaders(request) {
  const origin = request.headers.get('Origin');
  if (!origin || !ALLOWED_ORIGINS.has(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}
const json = (request, status, body) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json', ...corsHeaders(request) },
});

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    const origin = request.headers.get('Origin');
    if (origin && !ALLOWED_ORIGINS.has(origin)) return json(request, 403, { ok: false, error: 'origin not allowed' });
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(request) });

    const configured = env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY;
    try {
      if (pathname === '/vapid' && request.method === 'GET') {
        // 503 until the secrets are set: the site treats that as "no push yet" and hides the banner.
        if (!configured) return json(request, 503, { ok: false, error: 'push not configured' });
        return json(request, 200, { ok: true, publicKey: env.VAPID_PUBLIC_KEY });
      }
      if (pathname === '/notify' && request.method === 'POST') {
        if (!configured) return json(request, 503, { ok: false, error: 'push not configured' });
        const text = await request.text();
        if (text.length > 2048) return json(request, 413, { ok: false, error: 'too large' });
        let code, txId;
        try { ({ code, txId } = JSON.parse(text)); } catch { /* handled below */ }
        if (!/^[A-Z0-9]{4,16}$/.test(code || '') || !/^[A-Za-z0-9_-]{1,64}$/.test(txId || '')) {
          return json(request, 400, { ok: false, error: 'bad code or txId' });
        }
        const { status, body } = await notify(env, code, txId);
        return json(request, status, body);
      }
      if (pathname === '/' && request.method === 'GET') {
        return json(request, 200, { ok: true, service: 'payoza-push', configured: !!configured });
      }
      return json(request, 404, { ok: false, error: 'not found' });
    } catch (e) {
      console.error(e);
      return json(request, 502, { ok: false, error: 'upstream failure' });
    }
  },
};
