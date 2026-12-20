// Generate the VAPID keypair for Payoza push. Run locally, once:
//
//   cd worker && node gen-vapid.mjs
//
// It prints the two keys and the exact commands to store them as Worker
// secrets. The private key is a secret: never commit it, never paste it into
// chat/issues. Generating a new pair later invalidates every existing phone
// subscription (people would have to re-enable notifications), so keep the
// same pair for the life of the app.
import { generateKeyPairSync } from 'node:crypto';

const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const jwk = privateKey.export({ format: 'jwk' });
const b64u = s => Buffer.from(s, 'base64url');
const publicKey = Buffer.concat([Buffer.from([4]), b64u(jwk.x), b64u(jwk.y)]).toString('base64url');
const privateKeyB64u = jwk.d; // already base64url, 43 chars

console.log(`
VAPID keypair generated.

  Public key  (safe to share, the site fetches it from the Worker):
    ${publicKey}

  Private key (SECRET — only into the Worker secret below):
    ${privateKeyB64u}

Store them as Worker secrets. Run each command and paste the value when prompted
(pasting at the prompt keeps the private key out of your shell history):

  cd worker
  npx wrangler secret put VAPID_PUBLIC_KEY
  npx wrangler secret put VAPID_PRIVATE_KEY
  npx wrangler secret put VAPID_SUBJECT

For VAPID_SUBJECT paste either your email as  mailto:you@example.com
or simply:  https://payoza.roymam.com

Then deploy:  npx wrangler deploy
`);
