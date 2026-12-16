'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { oauthConnect } = require('../main/mcp/oauth');

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload
  };
}

describe('MCP OAuth login flow', () => {
  test('registers a loopback client, opens consent, exchanges the code and returns tokens', async () => {
    const registerCalls = [];
    const tokenCalls = [];
    let authorizeUrl = null;

    const fetchImpl = async (url, init = {}) => {
      if (String(url).endsWith('/register')) {
        registerCalls.push({ url: String(url), body: JSON.parse(init.body) });
        return jsonResponse({ client_id: 'client-1', client_secret: 'secret-1' }, 201);
      }
      if (String(url).endsWith('/token')) {
        tokenCalls.push({ url: String(url), body: String(init.body || '') });
        return jsonResponse({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600, scope: 'mcp:read offline_access' });
      }
      throw new Error('unexpected fetch: ' + url);
    };

    const openExternal = async (url) => {
      authorizeUrl = new URL(url);
      const redirect = new URL(authorizeUrl.searchParams.get('redirect_uri'));
      redirect.searchParams.set('code', 'code-1');
      redirect.searchParams.set('state', authorizeUrl.searchParams.get('state'));
      const response = await fetch(redirect.href);
      assert.equal(response.status, 200);
      assert.match(await response.text(), /Black Mirror is connected/);
    };

    const auth = await oauthConnect({
      bridgeUrl: 'https://bridge.example/mcp',
      fetchImpl,
      openExternal,
      timeoutMs: 5000
    });

    assert.deepEqual(auth, {
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      clientId: 'client-1',
      clientSecret: 'secret-1',
      expiresIn: 3600,
      scope: 'mcp:read offline_access'
    });

    assert.equal(registerCalls.length, 1);
    assert.equal(registerCalls[0].url, 'https://bridge.example/register');
    assert.equal(registerCalls[0].body.client_name, 'Black Mirror');
    assert.match(registerCalls[0].body.redirect_uris[0], /^http:\/\/127\.0\.0\.1:\d+\/callback$/);

    assert.equal(authorizeUrl.origin, 'https://bridge.example');
    assert.equal(authorizeUrl.pathname, '/authorize');
    assert.equal(authorizeUrl.searchParams.get('client_id'), 'client-1');
    assert.equal(authorizeUrl.searchParams.get('response_type'), 'code');
    assert.equal(authorizeUrl.searchParams.get('code_challenge_method'), 'S256');
    assert.match(authorizeUrl.searchParams.get('scope'), /offline_access/);
    assert.ok(authorizeUrl.searchParams.get('code_challenge'));

    assert.equal(tokenCalls.length, 1);
    assert.equal(tokenCalls[0].url, 'https://bridge.example/token');
    const tokenParams = new URLSearchParams(tokenCalls[0].body);
    assert.equal(tokenParams.get('grant_type'), 'authorization_code');
    assert.equal(tokenParams.get('code'), 'code-1');
    assert.equal(tokenParams.get('redirect_uri'), registerCalls[0].body.redirect_uris[0]);
    assert.equal(tokenParams.get('client_id'), 'client-1');
    assert.equal(tokenParams.get('client_secret'), 'secret-1');
    const verifier = tokenParams.get('code_verifier');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    assert.equal(authorizeUrl.searchParams.get('code_challenge'), challenge);
  });

  test('rejects a callback with the wrong state and never exchanges a token', async () => {
    const tokenCalls = [];
    const fetchImpl = async (url) => {
      if (String(url).endsWith('/register')) return jsonResponse({ client_id: 'client-2', client_secret: 'secret-2' }, 201);
      if (String(url).endsWith('/token')) { tokenCalls.push(String(url)); return jsonResponse({ access_token: 'x' }); }
      throw new Error('unexpected fetch: ' + url);
    };
    const openExternal = async (url) => {
      const authorize = new URL(url);
      const redirect = new URL(authorize.searchParams.get('redirect_uri'));
      redirect.searchParams.set('code', 'code-2');
      redirect.searchParams.set('state', 'wrong-state');
      await fetch(redirect.href);
    };
    await assert.rejects(() => oauthConnect({
      bridgeUrl: 'https://bridge.example/mcp',
      fetchImpl,
      openExternal,
      timeoutMs: 5000
    }), /state mismatch/);
    assert.equal(tokenCalls.length, 0);
  });

  test('reports a registration failure before opening the browser', async () => {
    let opened = false;
    const fetchImpl = async () => jsonResponse({ error: 'invalid_redirect_uri' }, 400);
    await assert.rejects(() => oauthConnect({
      bridgeUrl: 'https://bridge.example/mcp',
      fetchImpl,
      openExternal: async () => { opened = true; },
      timeoutMs: 5000
    }), /OAuth client registration failed: invalid_redirect_uri/);
    assert.equal(opened, false);
  });

  test('reports a token exchange failure', async () => {
    const fetchImpl = async (url) => {
      if (String(url).endsWith('/register')) return jsonResponse({ client_id: 'client-3', client_secret: 'secret-3' }, 201);
      if (String(url).endsWith('/token')) return jsonResponse({ error: 'invalid_grant' }, 400);
      throw new Error('unexpected fetch: ' + url);
    };
    const openExternal = async (url) => {
      const authorize = new URL(url);
      const redirect = new URL(authorize.searchParams.get('redirect_uri'));
      redirect.searchParams.set('code', 'code-3');
      redirect.searchParams.set('state', authorize.searchParams.get('state'));
      await fetch(redirect.href);
    };
    await assert.rejects(() => oauthConnect({
      bridgeUrl: 'https://bridge.example/mcp',
      fetchImpl,
      openExternal,
      timeoutMs: 5000
    }), /OAuth token exchange failed: invalid_grant/);
  });

  test('times out when the user never approves', async () => {
    const fetchImpl = async () => jsonResponse({ client_id: 'client-4', client_secret: 'secret-4' }, 201);
    await assert.rejects(() => oauthConnect({
      bridgeUrl: 'https://bridge.example/mcp',
      fetchImpl,
      openExternal: async () => {},
      timeoutMs: 40
    }), /timed out/);
  });
});
