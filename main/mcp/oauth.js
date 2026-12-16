'use strict';
/**
 * Interactive OAuth 2.1 login for the read-only tim-mcp-bridge HTTP surface.
 *
 * The bridge requires a bearer token for /mcp. This flow registers a local
 * loopback client, opens the bridge consent page in the user's browser, waits
 * for the authorization code, and exchanges it for an access + refresh token.
 * It never changes the bridge process or its policy.
 */
const http = require('http');
const crypto = require('crypto');

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_SCOPE = 'mcp:read offline_access';

function base64url(buffer) {
  return Buffer.from(buffer).toString('base64url');
}

function makePkce() {
  const verifier = base64url(crypto.randomBytes(32));
  const challenge = base64url(crypto.createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

function errorText(payload, fallback) {
  if (!payload || typeof payload !== 'object') return fallback;
  return payload.error_description || payload.error || fallback;
}

async function readJson(response) {
  try { return await response.json(); } catch (_) { return null; }
}

/**
 * @param {object} options
 * @param {string} [options.bridgeUrl]
 * @param {Function} options.openExternal receives the authorize URL
 * @param {Function} [options.fetchImpl]
 * @param {number} [options.timeoutMs]
 * @param {object} [options.logger]
 * @returns {Promise<{accessToken:string, refreshToken:string|null, clientId:string, clientSecret:string|null, expiresIn:number, scope:string}>}
 */
async function oauthConnect(options = {}) {
  const bridgeUrl = String(options.bridgeUrl || 'http://127.0.0.1:8790/mcp');
  let origin;
  try {
    origin = new URL(bridgeUrl).origin;
  } catch (_) {
    throw new Error('Bridge URL must be a valid http:// or https:// URL');
  }
  const fetchFn = options.fetchImpl || (typeof fetch === 'function' ? fetch : null);
  if (!fetchFn) throw new Error('No fetch implementation is available for OAuth');
  const openExternal = options.openExternal;
  if (typeof openExternal !== 'function') throw new Error('No browser opener is available for OAuth');
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const log = options.logger || { info() {}, warn() {}, error() {} };

  const { verifier, challenge } = makePkce();
  const state = base64url(crypto.randomBytes(24));
  let timer = null;
  let callbackResolve = null;
  let callbackReject = null;
  let closed = false;

  const callbackPromise = new Promise((resolve, reject) => {
    callbackResolve = resolve;
    callbackReject = reject;
  });
  // The browser can call back while openExternal() is still running. Keep the
  // rejection handled until the flow reaches its await below.
  callbackPromise.catch(() => {});

  const server = http.createServer((req, res) => {
    try {
      res.setHeader('Connection', 'close');
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname !== '/callback') {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }
      const error = url.searchParams.get('error');
      if (error) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Authorization failed. You can close this window.');
        const reason = url.searchParams.get('error_description') || error;
        cleanup();
        callbackReject(new Error(`OAuth authorization failed: ${reason}`));
        return;
      }
      if ((url.searchParams.get('state') || '') !== state) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Invalid OAuth state. You can close this window.');
        cleanup();
        callbackReject(new Error('OAuth state mismatch'));
        return;
      }
      const code = url.searchParams.get('code') || '';
      if (!code) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Missing authorization code. You can close this window.');
        cleanup();
        callbackReject(new Error('OAuth callback did not include a code'));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body><h1>Black Mirror is connected</h1><p>You can close this window.</p></body></html>');
      cleanup();
      callbackResolve(code);
    } catch (error) {
      try {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('OAuth callback error');
      } catch (_) { /* response may already be closed */ }
      cleanup();
      callbackReject(error);
    }
  });

  function cleanup() {
    if (closed) return;
    closed = true;
    if (timer) clearTimeout(timer);
    timer = null;
    try { server.close(); } catch (_) { /* already closed */ }
  }

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const port = server.address().port;
    const redirectUri = `http://127.0.0.1:${port}/callback`;

    timer = setTimeout(() => {
      cleanup();
      callbackReject(new Error(`OAuth login timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    if (timer.unref) timer.unref();

    const registerRes = await fetchFn(`${origin}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Black Mirror',
        redirect_uris: [redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'client_secret_post',
        scope: DEFAULT_SCOPE
      })
    });
    const registered = await readJson(registerRes);
    if (!registerRes || registerRes.ok === false || !registered || !registered.client_id) {
      const reason = errorText(registered, `HTTP ${registerRes ? registerRes.status : 'unknown'}`);
      throw new Error(`OAuth client registration failed: ${reason}`);
    }

    const authorizeUrl = new URL('/authorize', origin);
    authorizeUrl.searchParams.set('client_id', registered.client_id);
    authorizeUrl.searchParams.set('redirect_uri', redirectUri);
    authorizeUrl.searchParams.set('response_type', 'code');
    authorizeUrl.searchParams.set('code_challenge', challenge);
    authorizeUrl.searchParams.set('code_challenge_method', 'S256');
    authorizeUrl.searchParams.set('scope', DEFAULT_SCOPE);
    authorizeUrl.searchParams.set('state', state);

    log.info('mcp-oauth', `opening browser for ${origin}/authorize`);
    try {
      await openExternal(authorizeUrl.href);
    } catch (error) {
      cleanup();
      throw new Error(`Could not open the browser for OAuth: ${error.message}`);
    }

    const code = await callbackPromise;
    const tokenBody = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: registered.client_id,
      client_secret: registered.client_secret || '',
      code_verifier: verifier
    });
    const tokenRes = await fetchFn(`${origin}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: tokenBody
    });
    const token = await readJson(tokenRes);
    if (!tokenRes || tokenRes.ok === false || !token || !token.access_token) {
      const reason = errorText(token, `HTTP ${tokenRes ? tokenRes.status : 'unknown'}`);
      throw new Error(`OAuth token exchange failed: ${reason}`);
    }
    const expiresIn = Number(token.expires_in);
    return {
      accessToken: token.access_token,
      refreshToken: token.refresh_token || null,
      clientId: registered.client_id,
      clientSecret: registered.client_secret || null,
      expiresIn: Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600,
      scope: token.scope || DEFAULT_SCOPE
    };
  } finally {
    cleanup();
  }
}

module.exports = { oauthConnect, makePkce, DEFAULT_TIMEOUT_MS, DEFAULT_SCOPE };
