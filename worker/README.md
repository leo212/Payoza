# Payoza push notifications — Cloudflare Worker

Sends a browser push to every split participant's phone when a new expense is
added, even when the app is closed. Firebase stays on the free Spark plan
(no Blaze): this Worker is the one small trusted piece that holds the VAPID
private key and signs/sends standard Web Push. It runs on Cloudflare's free
Workers plan (100,000 requests/day; one expense = one request).

How it fits together:

- Entering a wallet, the site asks the Worker for its VAPID public key
  (`GET https://push.roymam.com/vapid`). If the Worker isn't deployed yet,
  nothing changes in the app — no banner, no errors. The site can deploy first.
- Tapping "הפעלה" requests notification permission, subscribes the device, and
  saves the subscription in Firestore at `wallets/{code}/push/{deviceUid}`.
- Adding an expense, the adder's browser calls `POST /notify {code, txId}`.
  The Worker re-reads the expense/members/subscriptions from Firestore, checks
  the expense is new (≤15 min), claims a one-time log marker so it can never
  notify twice for the same expense, and pushes to everyone in the split
  except the person who added it (all their linked devices).
- `sw.js` on the site shows the notification; tapping it opens the wallet.

## One-time deployment (about 5 minutes)

You need Node.js and your Cloudflare account (the one holding `roymam.com`).
The existing `payoza.roymam.com` DNS record is not touched; the Worker gets
its own subdomain, `push.roymam.com`.

```bash
cd worker

# 1. Log in to Cloudflare (opens a browser window)
npx wrangler login

# 2. Generate the VAPID keypair — prints the keys and what to paste where.
#    Run it once and keep the same pair forever: regenerating invalidates
#    every phone's subscription.
node gen-vapid.mjs

# 3. Store the three secrets (paste each value at the prompt)
npx wrangler secret put VAPID_PUBLIC_KEY
npx wrangler secret put VAPID_PRIVATE_KEY
npx wrangler secret put VAPID_SUBJECT
#    For VAPID_SUBJECT paste:  mailto:you@example.com
#    (or simply: https://payoza.roymam.com)

# 4. Deploy. This also creates the push.roymam.com DNS record automatically,
#    because the zone is in your account.
npx wrangler deploy
```

Then merge this branch to `main` — GitHub Actions deploys the site and the
Firestore rules (the new `push` subcollection) as usual. Order doesn't matter:
before the Worker exists the banner stays hidden, and before the site deploys
the Worker simply has nothing to do.

Check it's live:

```bash
curl https://push.roymam.com/        # {"ok":true,"service":"payoza-push","configured":true}
curl https://push.roymam.com/vapid   # {"ok":true,"publicKey":"B..."}
```

## Test on phones

- **Android (Chrome):** open a wallet → banner "התראות על הוצאות חדשות" →
  הפעלה → allow. Then have someone else add an expense you're part of, with
  your app closed. The notification should arrive within seconds.
- **iPhone:** push works only from the Home Screen app (iOS 16.4+). In Safari:
  Share → "הוספה למסך הבית", open Payoza from the new icon, enter the wallet,
  and enable notifications from the banner there. In a plain Safari tab the
  banner explains this instead of offering the button.
- Each person enables notifications per wallet (the subscription is saved per
  wallet), and per device. Dismissing the banner re-asks after 30 days.
- If someone tapped "Block" on the permission prompt, they re-enable it in
  the browser's site settings; the banner won't fight the browser.

## Notes and limits

- The trigger comes from the adder's browser right after the expense saves.
  If they added it offline and closed the app before it synced, no push is
  sent (the expense itself still syncs later). Rare edge case, by design.
- Edits and settlements don't notify — only brand-new expenses.
- Dead subscriptions (push service replies 404/410) are deleted automatically.
- Security model is unchanged: knowing a wallet code already grants read/write
  in the app. The Worker trusts nothing from the caller — it re-reads the
  expense, requires it to be fresh, and notifies at most once per expense.
  The VAPID private key exists only as a Worker secret.
- Free-tier headroom: 100k Worker requests/day, and push delivery itself is
  free (Google/Mozilla/Apple push services).

## Tests

```bash
node --test "worker/test/*.test.mjs"
```

Covers RFC 8291 payload encryption (decrypted receiver-side in the test),
VAPID JWT signing/verification, recipient selection (split participants,
linked devices, adder excluded), dedupe, stale-expense rejection, dead
subscription cleanup, and CORS.
