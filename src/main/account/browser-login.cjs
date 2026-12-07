'use strict';

const http = require('http');
const crypto = require('crypto');

/*
 * Browser login, the way Claude Code does it: the user types their account and
 * password in a real browser page, the browser redirects back to a localhost
 * callback with a one-time code, and the client exchanges that code for a
 * session. Nothing to read, nothing to type, no device code to compare.
 *
 * The callback only ever listens on 127.0.0.1, and the server refuses any
 * redirect that is not a localhost address, so a code cannot be sent elsewhere.
 */
function browserLogin({ serverUrl, openExternal, timeoutMs = 180000 }) {
  return new Promise((resolve, reject) => {
    const state = crypto.randomBytes(16).toString('hex');
    let settled = false;
    let timer = null;

    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { srv.close(); } catch (_) {}
      fn(arg);
    };

    const srv = http.createServer((req, res) => {
      let url;
      try { url = new URL(req.url, 'http://127.0.0.1'); } catch (_) { url = null; }
      if (!url || url.pathname !== '/cb') {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('not found');
        return;
      }
      const code = url.searchParams.get('code');
      const back = url.searchParams.get('state');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><meta charset="utf-8"><body style="font:15px -apple-system;padding:40px;text-align:center">'
        + '授权完成，可以关闭这个页面了。</body>');
      if (!code || back !== state) {
        finish(reject, new Error('授权无效，请重新登录'));
        return;
      }
      finish(resolve, code);
    });

    srv.on('error', (err) => finish(reject, err));
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      const redirect = `http://127.0.0.1:${port}/cb`;
      const base = String(serverUrl || '').replace(/\/+$/, '');
      const url = `${base}/login.html?redirect=${encodeURIComponent(redirect)}&state=${encodeURIComponent(state)}`;
      timer = setTimeout(() => finish(reject, new Error('登录超时，请重试')), timeoutMs);
      if (timer.unref) timer.unref();
      try { openExternal(url); } catch (err) { finish(reject, err); }
    });
  });
}

module.exports = { browserLogin };
