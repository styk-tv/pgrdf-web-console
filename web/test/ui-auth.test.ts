// The browser's sign-in (front end): the parts that are plain functions.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { authorizeUrl, pkceChallenge, returnFrom, tokenFresh } from '../src/lib/auth.js';

test('the PKCE challenge is the base64url SHA-256 of the verifier', async () => {
  // Expected value computed outside this code: sha256 = abb5f6f3…0ef25926 (openssl, shasum).
  assert.equal(await pkceChallenge('dBjftJeZ4CVP-mJ92K9ZiFHMy2V9z1x2mYv8EukVnBU'), 'q7X289ausArYgDfRhZ_2RdJaK1XE3_su1QejzA7yWSY');
});

test('the authorize URL asks for a code with PKCE, for this resource, coming back to the page', () => {
  const u = new URL(authorizeUrl({
    endpoint: 'https://id.example/realms/t/protocol/openid-connect/auth',
    clientId: 'console-ui', redirectUri: 'http://127.0.0.1:3301/', scopes: ['mcp:tools'],
    challenge: 'abc', state: 's1', resource: 'http://127.0.0.1:3301/mcp',
  }));
  assert.equal(u.origin + u.pathname, 'https://id.example/realms/t/protocol/openid-connect/auth');
  const p = Object.fromEntries(u.searchParams);
  assert.deepEqual(p, {
    response_type: 'code', client_id: 'console-ui', redirect_uri: 'http://127.0.0.1:3301/',
    scope: 'openid mcp:tools', code_challenge: 'abc', code_challenge_method: 'S256', state: 's1',
    resource: 'http://127.0.0.1:3301/mcp',
  });
});

test('a return from the issuer is read only when its state is the one this tab sent', () => {
  const pending = { state: 's1', verifier: 'v', back: 'http://127.0.0.1:3301/?graph=x' };
  assert.deepEqual(returnFrom('http://127.0.0.1:3301/?code=c9&state=s1', pending), { code: 'c9', verifier: 'v', back: 'http://127.0.0.1:3301/?graph=x' });
  assert.equal(returnFrom('http://127.0.0.1:3301/?code=c9&state=forged', pending), null);
  assert.equal(returnFrom('http://127.0.0.1:3301/?code=c9&state=s1', null), null);
  assert.deepEqual(returnFrom('http://127.0.0.1:3301/?error=access_denied&state=s1', pending), { error: 'access_denied' });
});

test('a held token is used only while it has more than half a minute left', () => {
  const now = 1_000_000;
  assert.equal(tokenFresh({ token: 't', exp: now + 31_000 }, now), true);
  assert.equal(tokenFresh({ token: 't', exp: now + 29_000 }, now), false);
  assert.equal(tokenFresh(null, now), false);
});
