/* =====================================================================
   ChatNest push Worker (Cloudflare Workers, free plan)
   ---------------------------------------------------------------------
   Why: FCM web push needs a server to send. Cloud Functions needs the
   paid Blaze plan, so this free Worker does the sending instead.

   Setup (one time):
   1. Firebase Console > Project settings > Cloud Messaging >
      "Web Push certificates" > Generate key pair. Copy the VAPID key
      into PUSH.vapid in index.html.
   2. Firebase Console > Project settings > Service accounts >
      Generate new private key. From the JSON keep client_email and
      private_key. NEVER put these in index.html or GitHub.
   3. cloudflare.com > Workers & Pages > Create Worker, paste this
      file, then Settings > Variables add secrets:
        FIREBASE_API_KEY  (the web apiKey from firebaseConfig)
        PROJECT_ID        adda-chat-6f3f1
        SA_EMAIL          client_email from step 2
        SA_KEY            private_key from step 2 (whole PEM text)
   4. Copy the Worker URL (https://....workers.dev) into
      PUSH.worker in index.html and redeploy the app.

   The app POSTs {idToken, to, title, body}. This Worker verifies the
   sender's Firebase ID token, checks the two users are friends (or a
   request is pending), reads the receiver's FCM token from
   users/{to}/private/push with the service account, and sends one
   FCM HTTP v1 data message. The service worker shows it even when
   the app is fully closed.
   ===================================================================== */

const ALLOWED_ORIGINS = [
  'https://chatnest-bd.web.app',
  'https://mdjubayer001155-ux.github.io',
];

function cors(origin) {
  return {
    'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
}

const json = (obj, status, origin) =>
  new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', ...cors(origin) } });

function b64url(bytes) {
  let s = '';
  const u = new Uint8Array(bytes);
  for (let i = 0; i < u.length; i += 8192) s += String.fromCharCode.apply(null, u.subarray(i, i + 8192));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/* Service-account OAuth2 access token (RS256 JWT -> token exchange). */
let cachedToken = null, cachedUntil = 0;
async function accessToken(env) {
  if (cachedToken && Date.now() < cachedUntil - 60000) return cachedToken;
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(new TextEncoder().encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const claim = b64url(new TextEncoder().encode(JSON.stringify({
    iss: env.SA_EMAIL,
    scope: 'https://www.googleapis.com/auth/firebase.messaging https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now, exp: now + 3600,
  })));
  const pem = env.SA_KEY.replace(/\\n/g, '\n')
    .replace('-----BEGIN PRIVATE KEY-----', '').replace('-----END PRIVATE KEY-----', '')
    .replace(/\s/g, '');
  const der = Uint8Array.from(atob(pem), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key,
    new TextEncoder().encode(header + '.' + claim));
  const jwt = header + '.' + claim + '.' + b64url(sig);
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=' + jwt,
  });
  const data = await res.json();
  if (!data.access_token) throw new Error('oauth_failed');
  cachedToken = data.access_token;
  cachedUntil = Date.now() + (data.expires_in || 3600) * 1000;
  return cachedToken;
}

async function firestoreGet(env, token, path) {
  const res = await fetch(
    'https://firestore.googleapis.com/v1/projects/' + env.PROJECT_ID +
    '/databases/(default)/documents/' + path,
    { headers: { Authorization: 'Bearer ' + token } });
  if (!res.ok) return null;
  return res.json();
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors(origin) });
    if (request.method !== 'POST') return json({ error: 'method' }, 405, origin);

    let body;
    try { body = await request.json(); } catch { return json({ error: 'bad_json' }, 400, origin); }
    const { idToken, to } = body || {};
    const title = String(body.title || 'ChatNest').slice(0, 80);
    const text = String(body.body || 'নতুন মেসেজ এসেছে').slice(0, 160);
    const icon = /^https:\/\//.test(String(body.icon||'')) ? String(body.icon).slice(0,500) : '';
    const kind = body.kind === 'call' ? 'call' : 'message';
    if (!idToken || !to || typeof to !== 'string' || to.length > 128)
      return json({ error: 'bad_request' }, 400, origin);

    /* 1) Verify the sender's Firebase ID token. */
    const look = await fetch(
      'https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + env.FIREBASE_API_KEY,
      { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }) });
    const lookData = await look.json().catch(() => null);
    const from = lookData && lookData.users && lookData.users[0] && lookData.users[0].localId;
    if (!from) return json({ error: 'unauthorized' }, 401, origin);
    if (from === to) return json({ error: 'self' }, 400, origin);

    const token = await accessToken(env);

    /* 2) Only friends (or a pending request, matching app rules) may push. */
    const pair = [from, to].sort().join('_');
    const friend = await firestoreGet(env, token, 'friends/' + pair);
    const status = friend && friend.fields && friend.fields.status && friend.fields.status.stringValue;
    if (status !== 'accepted' && status !== 'pending')
      return json({ error: 'not_friends' }, 403, origin);

    /* 3) Receiver's FCM token. */
    const pushDoc = await firestoreGet(env, token, 'users/' + to + '/private/push');
    const fcm = pushDoc && pushDoc.fields && pushDoc.fields.fcm && pushDoc.fields.fcm.stringValue;
    if (!fcm) return json({ ok: false, reason: 'no_token' }, 200, origin);

    /* 4) Send via FCM HTTP v1 (data payload; sw.js shows it). */
    const send = await fetch(
      'https://fcm.googleapis.com/v1/projects/' + env.PROJECT_ID + '/messages:send',
      { method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: {
          token: fcm,
          data: { title, body: text, url: './index.html', icon, kind },
          webpush: { headers: { Urgency: 'high', TTL: '86400' } },
        } }) });
    if (!send.ok) {
      const err = await send.text().catch(() => '');
      return json({ ok: false, reason: 'fcm_' + send.status, detail: err.slice(0, 200) }, 200, origin);
    }
    return json({ ok: true }, 200, origin);
  },
};
