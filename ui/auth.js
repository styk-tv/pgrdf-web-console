// The browser's sign-in. When the server asks for logins (GET /api/auth says "oauth"), the
// page signs in with the authorization code flow and PKCE against the issuer the server
// names, as the public client the server names, and keeps the access token for this tab
// only (sessionStorage). Nothing here runs when logins are off.

const TOKEN = 'console.token';
const PENDING = 'console.login';
const MARGIN_MS = 30_000;

const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const random = (n = 32) => b64url(crypto.getRandomValues(new Uint8Array(n)));

/** The S256 code challenge of a verifier (RFC 7636). */
export async function pkceChallenge(verifier) {
  return b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
}

export function authorizeUrl({ endpoint, clientId, redirectUri, scopes, challenge, state, resource }) {
  const u = new URL(endpoint);
  const p = {
    response_type: 'code', client_id: clientId, redirect_uri: redirectUri,
    scope: ['openid', ...scopes.filter((s) => s !== 'openid')].join(' '),
    code_challenge: challenge, code_challenge_method: 'S256', state,
    ...(resource ? { resource } : {}),
  };
  for (const [k, v] of Object.entries(p)) u.searchParams.set(k, v);
  return u.toString();
}

/** What the issuer sent back, if it answers the sign-in this tab started. */
export function returnFrom(href, pending) {
  const p = new URL(href).searchParams;
  if (!pending || p.get('state') !== pending.state) return null;
  if (p.get('error')) return { error: p.get('error') };
  const code = p.get('code');
  return code ? { code, verifier: pending.verifier, back: pending.back } : null;
}

export const tokenFresh = (held, now = Date.now()) => Boolean(held?.token && held.exp - now > MARGIN_MS);

const read = (k) => { try { return JSON.parse(sessionStorage.getItem(k)); } catch { return null; } };

let mode = 'none';
let held = null;

/** The Authorization header for the next request, when a token is held. */
export const header = () => (mode === 'oauth' && held?.token ? { authorization: `Bearer ${held.token}` } : {});
export const loginsOn = () => mode === 'oauth';

async function discover(issuer) {
  const res = await fetch(`${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`);
  if (!res.ok) throw new Error(`the issuer's discovery document answered ${res.status}`);
  return res.json();
}

/**
 * Makes sure this tab may call the API. Resolves when logins are off or a token is held;
 * otherwise sends the browser to the issuer and never resolves. Rejects with a message a
 * person can act on when the sign-in cannot be done.
 */
export async function ensureLogin() {
  const info = await fetch('/api/auth').then((r) => r.json());
  mode = info.mode;
  if (mode !== 'oauth') return;
  held = read(TOKEN);
  const back = returnFrom(location.href, read(PENDING));
  if (back) {
    sessionStorage.removeItem(PENDING);
    if (back.error) throw new Error(`the sign-in was refused by the issuer: ${back.error}`);
    const conf = await discover(info.issuer);
    const res = await fetch(conf.token_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code', code: back.code, redirect_uri: `${location.origin}/`,
        client_id: info.client_id, code_verifier: back.verifier,
      }),
    });
    const t = await res.json();
    if (!res.ok || !t.access_token) throw new Error(`the issuer did not give a token: ${t.error_description || t.error || res.status}`);
    held = { token: t.access_token, exp: Date.now() + (Number(t.expires_in) || 300) * 1000 };
    sessionStorage.setItem(TOKEN, JSON.stringify(held));
    history.replaceState(null, '', back.back || '/');
    return;
  }
  if (tokenFresh(held)) return;
  await signIn(info);
}

/** Starts a sign-in: the browser leaves for the issuer and comes back with a code. */
export async function signIn(info) {
  if (!info.client_id)
    throw new Error('this door asks for a login, but no client is set for the console page: the operator sets CONSOLE_AUTH_CLIENT_ID');
  const conf = await discover(info.issuer);
  const verifier = random(48);
  const state = random(16);
  sessionStorage.setItem(PENDING, JSON.stringify({ state, verifier, back: location.href }));
  location.assign(authorizeUrl({
    endpoint: conf.authorization_endpoint, clientId: info.client_id, redirectUri: `${location.origin}/`,
    scopes: info.scopes || [], challenge: await pkceChallenge(verifier), state, resource: info.resource,
  }));
  await new Promise(() => {});
}

/** A 401 means the token went stale or was revoked: sign in again. */
export async function expired() {
  sessionStorage.removeItem(TOKEN);
  held = null;
  await ensureLogin();
}
