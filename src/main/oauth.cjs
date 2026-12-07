'use strict';

/*
 * OAuth broker for connectors.
 *
 * A desktop app cannot ship one shared client id per platform: Feishu, DingTalk
 * and WeCom all require the user's own application credentials. What the app can
 * do is take the ugly part away — the redirect dance — so the user pastes two
 * values once and everything after that is a browser click:
 *
 *   open the authorize URL → wait for http://127.0.0.1:<port>/callback?code=…
 *   → exchange the code for tokens → hand them back to the caller.
 *
 * The redirect URI has to be registered in the provider's console ahead of time,
 * which is why the port is fixed (3000 by default, the value the Feishu docs
 * tell people to register) and why `redirectUri` is returned to the caller: it
 * has to be shown to the user when it differs.
 */

const http = require('http');
const crypto = require('crypto');

const DEFAULT_PORT = 3000;
const DEFAULT_TIMEOUT_MS = 180000;

/** Per-provider endpoints. Everything provider-specific lives here. */
const PROVIDERS = {
  feishu: {
    label: '飞书',
    authorizeUrl: 'https://open.feishu.cn/open-apis/authen/v1/authorize',
    authorizeParams: (c) => ({ app_id: c.clientId, redirect_uri: c.redirectUri, state: c.state, scope: c.scope || 'offline_access' }),
    tokenUrl: 'https://open.feishu.cn/open-apis/authen/v2/oauth/token',
    tokenBody: (c) => ({
      grant_type: 'authorization_code',
      client_id: c.clientId,
      client_secret: c.clientSecret,
      code: c.code,
      redirect_uri: c.redirectUri
    }),
    refreshBody: (c) => ({
      grant_type: 'refresh_token',
      client_id: c.clientId,
      client_secret: c.clientSecret,
      refresh_token: c.refreshToken
    }),
    // v2 returns camelCase; older endpoints use snake_case.
    pick: (raw) => ({
      accessToken: raw.access_token || raw.accessToken || '',
      refreshToken: raw.refresh_token || raw.refreshToken || '',
      expiresIn: Number(raw.expires_in || raw.expiresIn || 0) || 0
    })
  }
};

function provider(name) {
  const p = PROVIDERS[String(name || '').toLowerCase()];
  if (!p) throw new Error(`unsupported provider: ${name}`);
  return p;
}

/** Open an ephemeral loopback listener; falls back to a free port if 3000 is taken. */
function listen(preferredPort) {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    const onError = (err) => {
      if (err && err.code === 'EADDRINUSE' && preferredPort) {
        listen(0).then(resolve, reject);
        return;
      }
      reject(err);
    };
    server.once('error', onError);
    server.listen(preferredPort || 0, '127.0.0.1', () => {
      server.removeListener('error', onError);
      resolve({ server, port: server.address().port });
    });
  });
}

function page(title, body) {
  return `<!doctype html><meta charset="utf-8"><title>${title}</title>
<body style="font:15px/1.6 -apple-system,system-ui,sans-serif;padding:48px;max-width:520px;margin:auto;color:#111">
<h2 style="margin:0 0 12px">${title}</h2><p style="color:#555">${body}</p></body>`;
}

/**
 * Run the authorization-code flow.
 *
 * @param {object} opts
 * @param {string} opts.provider      key in PROVIDERS
 * @param {string} opts.clientId
 * @param {string} opts.clientSecret
 * @param {string} [opts.scope]
 * @param {number} [opts.port]
 * @param {number} [opts.timeoutMs]
 * @param {(url:string)=>any} [opts.openUrl]  test seam: how the browser is opened
 * @returns {Promise<{accessToken:string, refreshToken:string, expiresIn:number, redirectUri:string, raw:object}>}
 */
async function authorize(opts) {
  const p = provider(opts.provider);
  const state = crypto.randomBytes(12).toString('hex');
  const { server, port } = await listen(opts.port === undefined ? DEFAULT_PORT : opts.port);
  const redirectUri = `http://127.0.0.1:${port}/callback`;

  const url = new URL(p.authorizeUrl);
  for (const [k, v] of Object.entries(p.authorizeParams({ ...opts, state, redirectUri }))) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }

  const codePromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('授权超时，请重试'));
    }, opts.timeoutMs || DEFAULT_TIMEOUT_MS);
    function cleanup() {
      clearTimeout(timer);
      try { server.close(); } catch (_) {}
    }
    server.on('request', (req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname !== '/callback') {
        res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(page('找不到页面', '这个地址只用来接收授权回调。'));
        return;
      }
      const err = u.searchParams.get('error');
      const code = u.searchParams.get('code');
      const gotState = u.searchParams.get('state');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      if (err) {
        res.end(page('授权没有完成', `平台返回：${err}`));
        cleanup();
        reject(new Error(`授权失败：${err}`));
        return;
      }
      if (!code || gotState !== state) {
        res.end(page('授权没有完成', '回调缺少 code，或者 state 不匹配（可能是一次伪造的请求）。'));
        cleanup();
        reject(new Error('回调校验失败'));
        return;
      }
      res.end(page('授权成功', '可以回到 CoCode 了，这个窗口可以关掉。'));
      cleanup();
      resolve(code);
    });
  });

  const opener = opts.openUrl || ((u) => require('electron').shell.openExternal(u));
  try {
    await opener(url.toString());
  } catch (err) {
    server.close();
    throw new Error(`打不开浏览器：${err.message}`);
  }

  const code = await codePromise;
  // tokenUrl override: Lark international lives on another host, and tests point
  // it at a local endpoint.
  const tokenUrl = opts.tokenUrl || p.tokenUrl;
  const raw = await postJson(tokenUrl, p.tokenBody({ ...opts, code, redirectUri }));
  const picked = p.pick(raw);
  if (!picked.accessToken) throw new Error('平台没有返回 access_token');
  return { ...picked, redirectUri, raw };
}

/** Refresh an access token. Kept separate so callers can decide when to run it. */
async function refresh({ provider: name, clientId, clientSecret, refreshToken, tokenUrl }) {
  const p = provider(name);
  const raw = await postJson(tokenUrl || p.tokenUrl, p.refreshBody({ clientId, clientSecret, refreshToken }));
  const picked = p.pick(raw);
  if (!picked.accessToken) throw new Error('刷新失败：平台没有返回 access_token');
  return { ...picked, raw };
}

async function postJson(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify(body)
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) {}
  if (!res.ok) {
    const msg = (json && (json.error_description || json.msg || json.error)) || `HTTP ${res.status}`;
    throw new Error(`换取令牌失败：${msg}`);
  }
  // Feishu wraps v2 responses in { code, data }; a non-zero code is a failure.
  if (json && typeof json.code === 'number' && json.code !== 0) {
    throw new Error(`换取令牌失败：${json.msg || `code ${json.code}`}`);
  }
  return (json && json.data) || json || {};
}

module.exports = { authorize, refresh, PROVIDERS, DEFAULT_PORT };
