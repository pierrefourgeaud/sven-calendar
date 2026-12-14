// Sven's calendar: one Worker that serves the page and a tiny JSON API.
//
//   GET  /            the calendar page
//   GET  /api/state   { rev, state, me }   (anyone on ALLOWED_EMAILS)
//   PUT  /api/state   { baseRev, state }   (only EDITOR_EMAILS)
//
// Who is calling comes from Cloudflare Access, which sits in front of the Worker.
// If a request somehow arrives without an Access identity, everything is refused.

import PAGE from './index.html';
import SEED from './seed.json';

const STATE_KEY = 'state';
const HISTORY_PREFIX = 'history:';
const HISTORY_TTL = 60 * 24 * 60 * 60; // keep previous versions for 60 days
const MAX_BODY = 256 * 1024;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const isApi = url.pathname.startsWith('/api/');

    if (url.pathname === '/favicon.ico') return new Response(null, { status: 204 });
    // Reachable without an identity check, so anyone signed in (even with the wrong address) can sign out.
    if (url.pathname === '/signout') return signoutPage(request, env);

    const who = await identify(request, env, ctx, url);
    if (!who.ok) return refuse(who, isApi);

    const me = { email: who.email, canEdit: emailList(env.EDITOR_EMAILS).includes(who.email) };

    if (url.pathname === '/' || url.pathname === '/index.html') {
      if (request.method !== 'GET' && request.method !== 'HEAD') return json({ error: 'method_not_allowed' }, 405);
      return page();
    }

    if (url.pathname === '/api/state') {
      if (request.method === 'GET') return json({ ...(await load(env)), me });
      if (request.method === 'PUT') {
        if (!me.canEdit) return json({ error: 'read_only' }, 403);
        return save(request, env, me);
      }
      return json({ error: 'method_not_allowed' }, 405);
    }

    return isApi ? json({ error: 'not_found' }, 404) : new Response('Not found', { status: 404 });
  }
};

// ---------- identity ----------

async function identify(request, env, ctx, url) {
  const allowed = emailList(env.ALLOWED_EMAILS);
  const editors = emailList(env.EDITOR_EMAILS);
  if (!allowed.length || !editors.length || [...allowed, ...editors].some((e) => e.endsWith('@example.com'))) {
    return { ok: false, status: 500, reason: 'not_configured' };
  }

  let email = null;

  // 1. The normal path: Access protects this Worker and hands us the identity.
  if (ctx && ctx.access) {
    try {
      const identity = await ctx.access.getIdentity();
      if (identity && identity.email) email = identity.email;
    } catch (e) {
      console.log('ctx.access.getIdentity failed', String(e));
    }
  }

  // 2. Verify the token Access attaches to every request it lets through (needs TEAM_DOMAIN).
  const token = request.headers.get('Cf-Access-Jwt-Assertion');
  if (!email && token && env.TEAM_DOMAIN) email = await verifyAccessJwt(token, env);

  // 3. Local development only (`wrangler dev` reads DEV_EMAIL from .dev.vars, which is never deployed).
  if (!email && env.DEV_EMAIL && (url.hostname === 'localhost' || url.hostname === '127.0.0.1')) {
    email = env.DEV_EMAIL;
  }

  if (!email) {
    // Say which case this is, so the fix is obvious from the page itself.
    if (!token) return { ok: false, status: 401, reason: 'no_identity' };
    return { ok: false, status: 401, reason: env.TEAM_DOMAIN ? 'token_rejected' : 'needs_team_domain', team: teamFromToken(token) };
  }
  email = email.trim().toLowerCase();
  if (!allowed.includes(email)) return { ok: false, status: 403, reason: 'not_allowed', email };
  return { ok: true, email };
}

function emailList(value) {
  return String(value || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

// Minimal RS256 verification of the Cf-Access-Jwt-Assertion header, using Web Crypto (no dependencies).
let jwksCache = { at: 0, keys: [] };

async function verifyAccessJwt(token, env) {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [h, p, s] = parts;
    const header = JSON.parse(b64urlText(h));
    const payload = JSON.parse(b64urlText(p));
    if (header.alg !== 'RS256' || !header.kid) return null;

    const issuer = 'https://' + String(env.TEAM_DOMAIN).replace(/^https?:\/\//, '').replace(/\/+$/, '');
    if (payload.iss !== issuer) return null;
    if (env.ACCESS_AUD) {
      const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
      if (!aud.includes(env.ACCESS_AUD)) return null;
    }
    const now = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== 'number' || payload.exp <= now) return null;
    if (typeof payload.nbf === 'number' && payload.nbf > now + 60) return null;
    if (typeof payload.email !== 'string' || !payload.email) return null;

    let jwk = (await accessKeys(issuer, false)).find((k) => k.kid === header.kid);
    if (!jwk) jwk = (await accessKeys(issuer, true)).find((k) => k.kid === header.kid); // keys rotate
    if (!jwk) return null;

    const key = await crypto.subtle.importKey(
      'jwk',
      { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify']
    );
    const valid = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      key,
      b64urlBytes(s),
      new TextEncoder().encode(h + '.' + p)
    );
    return valid ? payload.email : null;
  } catch (e) {
    console.log('JWT verification failed', String(e));
    return null;
  }
}

// Read (without trusting) which Access team issued a token, only to tell you what to put in TEAM_DOMAIN.
function teamFromToken(token) {
  try {
    const iss = String(JSON.parse(b64urlText(token.split('.')[1])).iss || '').replace(/^https:\/\//, '');
    return /^[a-z0-9-]+\.cloudflareaccess\.com$/i.test(iss) ? iss : null;
  } catch (e) {
    return null;
  }
}

async function accessKeys(issuer, force) {
  if (!force && jwksCache.keys.length && Date.now() - jwksCache.at < 60 * 60 * 1000) return jwksCache.keys;
  const res = await fetch(issuer + '/cdn-cgi/access/certs');
  if (!res.ok) return jwksCache.keys;
  const body = await res.json();
  jwksCache = { at: Date.now(), keys: Array.isArray(body.keys) ? body.keys : [] };
  return jwksCache.keys;
}

function b64urlBytes(s) {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64urlText(s) {
  return new TextDecoder().decode(b64urlBytes(s));
}

// ---------- storage ----------

async function load(env) {
  const stored = await env.SVEN.get(STATE_KEY, { type: 'json' });
  if (stored && stored.state) return { rev: stored.rev || 0, state: stored.state, savedAt: stored.savedAt || null };
  return { rev: 0, state: SEED, savedAt: null };
}

async function save(request, env, me) {
  const len = Number(request.headers.get('content-length') || 0);
  if (len > MAX_BODY) return json({ error: 'too_large' }, 413);

  let body;
  try {
    const text = await request.text();
    if (text.length > MAX_BODY) return json({ error: 'too_large' }, 413);
    body = JSON.parse(text);
  } catch (e) {
    return json({ error: 'bad_json' }, 400);
  }

  const problem = checkState(body && body.state);
  if (problem) return json({ error: 'bad_state', detail: problem }, 400);

  const current = await load(env);
  if (body.baseRev !== current.rev) {
    // Someone (you, on another device) saved in between. Send back the latest so the page can refresh.
    return json({ error: 'conflict', ...current, me }, 409);
  }

  const next = { rev: current.rev + 1, state: body.state, savedBy: me.email, savedAt: new Date().toISOString() };
  const serialized = JSON.stringify(next);
  await env.SVEN.put(STATE_KEY, serialized);
  await env.SVEN.put(HISTORY_PREFIX + String(next.rev).padStart(6, '0'), serialized, { expirationTtl: HISTORY_TTL });
  return json({ rev: next.rev, state: next.state, savedAt: next.savedAt, me });
}

// Shape check so a buggy or hand-crafted request can't store garbage.
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

function checkState(st, nested) {
  if (!st || typeof st !== 'object' || Array.isArray(st)) return 'state must be an object';
  if (!st.anchor || !DATE.test(st.anchor.date) || !['P', 'S'].includes(st.anchor.holder)) return 'bad anchor';
  if (!DATE.test(st.generatedThrough)) return 'bad generatedThrough';
  if (!Array.isArray(st.handovers) || st.handovers.length > 600) return 'bad handovers';
  const seen = new Set();
  for (const h of st.handovers) {
    if (!h || typeof h !== 'object') return 'bad handover';
    if (typeof h.id !== 'string' || h.id.length > 40) return 'bad handover id';
    if (!DATE.test(h.date) || seen.has(h.date)) return 'bad or duplicate handover date';
    seen.add(h.date);
    if (h.time !== null && h.time !== undefined) {
      if (typeof h.time !== 'object' || !TIME.test(h.time.from) || !TIME.test(h.time.to) || h.time.from >= h.time.to) return 'bad handover time';
    }
    if (h.note !== undefined && (typeof h.note !== 'string' || h.note.length > 200)) return 'bad note';
  }
  if (st.updatedAt !== undefined && st.updatedAt !== null && (typeof st.updatedAt !== 'string' || st.updatedAt.length > 40)) return 'bad updatedAt';
  if (!nested && st.undo !== undefined && st.undo !== null) {
    const p = checkState({ ...st.undo, undo: null }, true);
    if (p) return 'undo: ' + p;
  }
  return null;
}

// ---------- responses ----------

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
  'x-frame-options': 'DENY'
};

function page() {
  return new Response(PAGE, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': [
        "default-src 'self'",
        "script-src 'unsafe-inline'",
        "style-src 'unsafe-inline' https://fonts.googleapis.com",
        'font-src https://fonts.gstatic.com',
        "img-src 'self' data:",
        "connect-src 'self'",
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'none'"
      ].join('; '),
      ...SECURITY_HEADERS
    }
  });
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...SECURITY_HEADERS }
  });
}

function refuse(who, isApi) {
  const team = who.team || '<your-team>.cloudflareaccess.com';
  const messages = {
    not_configured: ['The calendar is not set up yet: ALLOWED_EMAILS and EDITOR_EMAILS in wrangler.jsonc still need your real addresses. Edit them and run npm run deploy.'],
    no_identity: ['Cloudflare Access is not in front of this address yet, so no sign-in happened. In the Cloudflare dashboard open Workers & Pages → sven → Access, choose “Protect this Worker behind Access”, pick “All traffic” and your policy, then reload this page.'],
    needs_team_domain: [
      'You are signed in through Cloudflare Access. The Worker needs one more setting to read who you are. In wrangler.jsonc, add this line inside "vars", then run npm run deploy:',
      '"TEAM_DOMAIN": "' + team + '",'
    ],
    token_rejected: [
      'Your Cloudflare Access sign-in could not be verified. Check that TEAM_DOMAIN in wrangler.jsonc is exactly the line below (and that ACCESS_AUD, if you set it, matches the application’s AUD tag), then run npm run deploy:',
      '"TEAM_DOMAIN": "' + team + '",'
    ],
    not_allowed: ['You are signed in as ' + (who.email || 'someone') + ', which is not on this calendar’s list.']
  };
  const [message, code] = messages[who.reason] || ['Access refused.'];
  if (isApi) return json({ error: who.reason, message: code ? message + ' ' + code : message }, who.status);
  // Offer sign-out whenever Access has signed someone in.
  const signedIn = ['not_allowed', 'needs_team_domain', 'token_rejected'].includes(who.reason);
  const body = '<p>' + escapeHtml(message) + '</p>' + (code ? '<pre>' + escapeHtml(code) + '</pre>' : '') +
    (signedIn ? '<p><a class="btn" href="/signout">Sign out</a></p>' : '');
  return new Response(simplePage(body), { status: who.status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...SECURITY_HEADERS } });
}

// Ends both Access sessions: the calendar's own cookie, then the shared one on your team domain.
// Otherwise Access could let you straight back in without a new code.
function signoutPage(request, env) {
  const configured = String(env.TEAM_DOMAIN || '').replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const fromToken = teamFromToken(request.headers.get('Cf-Access-Jwt-Assertion') || '');
  const team = /^[a-z0-9-]+\.cloudflareaccess\.com$/i.test(configured) ? configured : fromToken;
  // After the team sign-out, Access sends you back here, which shows the sign-in screen.
  const back = new URL(request.url).origin;
  const finalUrl = team ? 'https://' + team + '/cdn-cgi/access/logout?returnTo=' + back : '/cdn-cgi/access/logout';
  const body = '<p>Signing you out…</p>' +
    '<noscript><p><a class="btn" href="/cdn-cgi/access/logout">Finish signing out</a></p></noscript>' +
    '<script>(function(){var done=function(){location.replace(' + JSON.stringify(finalUrl) + ');};' +
    'fetch("/cdn-cgi/access/logout",{credentials:"same-origin",redirect:"manual",cache:"no-store"}).then(done,done);' +
    'setTimeout(done,3000);})();</script>';
  return new Response(simplePage(body), {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
      ...SECURITY_HEADERS
    }
  });
}

function simplePage(inner) {
  return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Sven</title>' +
    '<style>body{margin:0;font:16px/1.5 system-ui,sans-serif;background:#F3F5F8;color:#18202B;display:grid;place-items:center;min-height:100vh;padding:24px;box-sizing:border-box}' +
    'main{max-width:520px}h1{font-size:22px;margin:0 0 8px}pre{font:14px/1.4 ui-monospace,Menlo,monospace;background:rgba(127,127,127,.15);padding:10px 12px;border-radius:8px;white-space:pre-wrap;word-break:break-all;user-select:all}' +
    '.btn{display:inline-block;font:500 14px/1 system-ui,sans-serif;padding:9px 14px;border-radius:8px;border:1px solid rgba(127,127,127,.4);color:inherit;text-decoration:none}' +
    '@media (prefers-color-scheme:dark){body{background:#101318;color:#E6EBF1}}</style></head>' +
    '<body><main><h1>Sven’s calendar</h1>' + inner + '</main></body></html>';
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
