// Browser push notifications for new expenses.
//
// The sender is a tiny Cloudflare Worker (worker/ in this repo) holding the
// VAPID private key; Firebase stays on Spark. This module registers this
// device when entering a wallet and nudges the Worker after a new expense.
// Everything fails silently: if the Worker is not deployed yet, the browser
// has no push, or we are in local/embedded mode, the app behaves as before.

export const PUSH_ORIGIN = 'https://push.roymam.com';
const REASK_MS = 30 * 24 * 60 * 60 * 1000; // after dismissing the banner, ask again in a month

let deps = null; // { enabled(), store(), uid(), memberId(), ls, icon, toast, rerender(code) }
export function initPush(d) { deps = d; }

const supported = () =>
  'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const isIOS = () =>
  /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const standalone = () =>
  matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

// Per-wallet banner state: undefined = not checked yet, then 'show' | 'ios' | 'hidden'.
const state = new Map();
let vapidKey = null; // cached from the Worker; also the "is push live?" probe

async function fetchVapidKey() {
  if (vapidKey) return vapidKey;
  try {
    const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 4000);
    const r = await fetch(`${PUSH_ORIGIN}/vapid`, { signal: ctl.signal });
    clearTimeout(t);
    if (!r.ok) return null;
    vapidKey = (await r.json())?.publicKey || null;
  } catch { /* Worker not deployed / offline: no banner, no noise */ }
  return vapidKey;
}

const keyBytes = b64u => {
  const b = atob(b64u.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(b64u.length / 4) * 4, '='));
  return Uint8Array.from(b, c => c.charCodeAt(0));
};

// Subscribe (or repair a subscription made with an old VAPID key) and save it
// under this device in the wallet, so the Worker can find it by device uid.
async function subscribeAndSave(code) {
  const key = await fetchVapidKey();
  if (!key) return false;
  const reg = await navigator.serviceWorker.register('sw.js');
  await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  const current = sub?.options?.applicationServerKey;
  if (sub && current && !keyBytes(key).every((b, i) => new Uint8Array(current)[i] === b)) {
    await sub.unsubscribe().catch(() => {}); // key rotated: old subscription can never be used again
    sub = null;
  }
  sub ||= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key) });
  const json = sub.toJSON();
  await deps.store().setPushSub(code, deps.uid(), {
    endpoint: json.endpoint, keys: json.keys, memberId: deps.memberId(), updatedAt: Date.now(),
  });
  return true;
}

// Called on entering a wallet. Decides whether the banner shows, and silently
// refreshes the saved subscription when permission was already granted.
export async function checkPush(code) {
  if (!deps?.enabled()) return;
  const prev = state.get(code);
  if (!state.has(code)) state.set(code, 'hidden'); // assume hidden until proven otherwise; avoids flicker
  const set = s => { state.set(code, s); if (s !== prev) deps.rerender(code); };
  try {
    if (!supported()) {
      // iPhone Safari tab: push exists only after Add to Home Screen (iOS 16.4+).
      if (isIOS() && !standalone() && await fetchVapidKey()) set(dismissed(code) ? 'hidden' : 'ios');
      return;
    }
    if (Notification.permission === 'granted') {
      set('hidden');
      subscribeAndSave(code).catch(() => {});
      return;
    }
    if (Notification.permission !== 'default' || dismissed(code)) return set('hidden');
    if (!await fetchVapidKey()) return; // sender not live yet
    set('show');
  } catch { /* never break entering a wallet */ }
}

const dismissed = code => {
  const at = deps.ls.get('pz_push_dismiss_' + code);
  return at && Date.now() - at < REASK_MS;
};
export function dismissPush(code) {
  deps.ls.set('pz_push_dismiss_' + code, Date.now());
  state.set(code, 'hidden');
}

// The enable button's tap: permission must be requested from the gesture, so
// that happens first, before any await that could lose it (iOS especially).
export async function enablePush(code) {
  try {
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
      state.set(code, 'hidden');
      deps.toast('בלי אישור אי אפשר לשלוח התראות. אפשר לאשר בהגדרות הדפדפן', 'err');
      return false;
    }
    if (!await subscribeAndSave(code)) throw new Error('subscribe failed');
    state.set(code, 'hidden');
    deps.toast('ההתראות הופעלו. תקבל/י עדכון על כל הוצאה חדשה');
    return true;
  } catch {
    deps.toast('הפעלת ההתראות נכשלה. כדאי לנסות שוב', 'err');
    return false;
  }
}

// Fire-and-forget after a new expense is saved; the Worker re-reads the
// expense and decides who gets notified. Never blocks or fails the expense.
export function notifyNewExpense(code, txId) {
  if (!deps?.enabled()) return;
  try {
    fetch(`${PUSH_ORIGIN}/notify`, {
      method: 'POST', keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, txId }),
    }).catch(() => {});
  } catch { /* ignore */ }
}

export function pushBanner(code) {
  const s = state.get(code);
  if (s === 'show') {
    return `<div class="banner push-banner">${deps.icon('bell')}<span><b>התראות על הוצאות חדשות.</b> לקבל עדכון לטלפון בכל פעם שמישהו מוסיף הוצאה שמשתתפים בה?</span>
      <span class="push-actions"><button class="btn primary small" data-act="push-enable">הפעלה</button><button class="push-x" data-act="push-dismiss" aria-label="לא עכשיו">${deps.icon('x')}</button></span></div>`;
  }
  if (s === 'ios') {
    return `<div class="banner push-banner">${deps.icon('bell')}<span><b>התראות על הוצאות חדשות.</b> באייפון צריך קודם להוסיף את Payoza למסך הבית: כפתור השיתוף ← "הוספה למסך הבית", ואז לפתוח מהאייקון ולהפעיל התראות.</span>
      <span class="push-actions"><button class="push-x" data-act="push-dismiss" aria-label="הבנתי">${deps.icon('x')}</button></span></div>`;
  }
  return '';
}
