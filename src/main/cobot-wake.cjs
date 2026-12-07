'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes, createHmac, timingSafeEqual } = require('node:crypto');
const { CONFIG_DIR, ensureAppDirs, writeFileAtomic } = require('./paths.cjs');
const { validEvent } = require('./automations.cjs');
const { t } = require('./i18n.cjs');

const FILE = path.join(CONFIG_DIR, 'cobot-wake.json');
const MAX_AGE = 5 * 60 * 1000;
const newKey = () => randomBytes(32).toString('hex');
const allowedPeer = (address) => /^(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2[0-9]|3[01])\.|169\.254\.)/.test(String(address || '').replace(/^::ffff:/, ''));

class CoBotWake {
  constructor(wake) {
    this.wake = wake;
    this.seen = new Map();
    this.config = { enabled: false, lan: false, port: 19731, key: newKey() };
    try { Object.assign(this.config, JSON.parse(fs.readFileSync(FILE, 'utf8'))); } catch (_) {}
  }

  status() {
    const { enabled, lan, port } = this.config;
    return { enabled, lan, port, running: Boolean(this.server?.listening) };
  }

  async configure(input) {
    const next = { enabled: input.enabled === true, lan: input.lan === true, port: Number(input.port), key: input.rotate === true ? newKey() : this.config.key };
    if (!Number.isInteger(next.port) || next.port < 1024 || next.port > 65535) throw new Error(t('监听端口必须在 1024 到 65535 之间'));
    const previous = this.config;
    const reconnect = next.enabled !== previous.enabled || next.lan !== previous.lan || next.port !== previous.port || (next.enabled && !this.server?.listening);
    if (reconnect) await this.stop();
    this.config = next;
    try {
      if (reconnect && next.enabled) await this.start();
      ensureAppDirs();
      writeFileAtomic(FILE, JSON.stringify(next), 0o600);
      return this.status();
    } catch (err) {
      if (reconnect) await this.stop();
      this.config = previous;
      if (reconnect && previous.enabled) await this.start().catch(() => {});
      throw err;
    }
  }

  async start() {
    if (!this.config.enabled || this.server?.listening) return;
    const server = http.createServer((req, res) => this._request(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }));
    server.requestTimeout = 12000;
    server.headersTimeout = 10000;
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.config.port, this.config.lan ? '0.0.0.0' : '127.0.0.1', resolve);
    });
    this.server = server;
  }

  async stop() {
    const server = this.server;
    this.server = null;
    if (!server) return;
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }

  async _request(req, res) {
    if (!allowedPeer(req.socket.remoteAddress)) return res.writeHead(403).end();
    if (req.method !== 'POST' || req.url !== '/cobot/events') return res.writeHead(404).end();
    const timestamp = String(req.headers['x-cobot-time'] || '');
    const signature = String(req.headers['x-cobot-signature'] || '');
    const now = Date.now();
    if (!/^\d{13}$/.test(timestamp) || Math.abs(now - Number(timestamp)) > MAX_AGE || !/^[a-f\d]{64}$/.test(signature)) return res.writeHead(401).end();
    let size = 0;
    const parts = [];
    for await (const chunk of req) {
      if ((size += chunk.length) > 4096) return res.writeHead(413).end();
      parts.push(chunk);
    }
    const body = Buffer.concat(parts);
    const expected = createHmac('sha256', this.config.key).update(`${timestamp}.`).update(body).digest();
    if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) return res.writeHead(401).end();
    let input;
    try { input = JSON.parse(body.toString('utf8')); } catch (_) { return res.writeHead(400).end(); }
    if (!validEvent(input?.event) || !/^[a-z\d_-]{8,96}$/i.test(input?.id || '')) return res.writeHead(400).end();
    for (const [id, time] of this.seen) if (time < now - MAX_AGE * 2) this.seen.delete(id);
    if (this.seen.has(input.id)) return res.writeHead(409).end();
    if (this.seen.size >= 4096) return res.writeHead(429).end();
    this.seen.set(input.id, now);
    const result = await this.wake(input.event);
    res.writeHead(202, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
  }
}

module.exports = { CoBotWake };
