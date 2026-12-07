'use strict';

const fs = require('fs');
const path = require('path');
const { BrowserWindow } = require('electron');
const { pathToFileURL } = require('url');
const { CONFIG_DIR } = require('./paths.cjs');

/*
 * HTML → PDF rendering for the `office` tools.
 *
 * Agent commands run inside codex's sandbox, which cannot open windows, so the
 * tools drop a job file into this queue (a sandbox-writable folder) and the app,
 * running outside the sandbox, prints it with a hidden window.
 *
 * To keep the queue from becoming a way out of the sandbox, a job may only read an
 * .html file and create a new .pdf file; existing files are never overwritten.
 *
 * Job:    <id>.job.json   { input: "/abs/file.html", output: "/abs/file.pdf" }
 * Result: <id>.done.json  { ok: true } | { ok: false, error: "..." }
 */
const QUEUE_DIR = path.join(CONFIG_DIR, 'render-queue');
const POLL_MS = 1000; // no watcher: poll
const WATCHED_SWEEP_MS = 15000; // watcher running: only a safety net

class RenderQueue {
  constructor() {
    this.busy = false;
    this.timer = null;
    this.watcher = null;
  }

  start() {
    fs.mkdirSync(QUEUE_DIR, { recursive: true });
    // Clear stale results from earlier runs.
    for (const f of fs.readdirSync(QUEUE_DIR)) {
      const p = path.join(QUEUE_DIR, f);
      try {
        if (Date.now() - fs.statSync(p).mtimeMs > 10 * 60 * 1000) fs.rmSync(p, { force: true });
      } catch (_) {}
    }
    try {
      this.watcher = fs.watch(QUEUE_DIR, () => this.drain());
    } catch (_) {}
    // fs.watch is the trigger. It is not reliable everywhere (network folders,
    // some containers), so a sweep catches a missed event; it only runs every
    // second when there is no watcher at all. A one-second timer on a watched
    // folder woke the app 86,400 times a day to find nothing.
    this.timer = setInterval(() => this.drain(), this.watcher ? WATCHED_SWEEP_MS : POLL_MS);
    if (this.timer.unref) this.timer.unref();
    this.drain();
  }

  stop() {
    if (this.watcher) this.watcher.close();
    clearInterval(this.timer);
  }

  async drain() {
    if (this.busy) return;
    this.busy = true;
    try {
      for (;;) {
        const job = fs.readdirSync(QUEUE_DIR).find((f) => f.endsWith('.job.json'));
        if (!job) break;
        const id = job.slice(0, -'.job.json'.length);
        const jobPath = path.join(QUEUE_DIR, job);
        const working = path.join(QUEUE_DIR, `${id}.working.json`);
        try {
          fs.renameSync(jobPath, working);
        } catch (_) {
          continue; // taken by another drain
        }
        let result;
        try {
          const spec = JSON.parse(fs.readFileSync(working, 'utf-8'));
          await this.render(spec);
          result = { ok: true };
        } catch (err) {
          result = { ok: false, error: err.message };
        }
        fs.rmSync(working, { force: true });
        fs.writeFileSync(path.join(QUEUE_DIR, `${id}.done.json`), JSON.stringify(result));
      }
    } finally {
      this.busy = false;
    }
  }

  async render({ input, output }) {
    if (typeof input !== 'string' || typeof output !== 'string' || !path.isAbsolute(input) || !path.isAbsolute(output)) {
      throw new Error('invalid job');
    }
    if (!/\.html?$/i.test(input)) throw new Error('input must be an .html file');
    if (!/\.pdf$/i.test(output)) throw new Error('output must be a .pdf file');
    if (fs.existsSync(output)) throw new Error('输出文件已存在，请换一个文件名');
    if (!fs.existsSync(input)) throw new Error('找不到要转换的内容');

    const win = new BrowserWindow({ show: false, width: 900, height: 1200, webPreferences: { javascript: false, sandbox: true } });
    try {
      await win.loadURL(pathToFileURL(input).href);
      const pdf = await win.webContents.printToPDF({ pageSize: 'A4', printBackground: true, preferCSSPageSize: true });
      fs.writeFileSync(output, pdf, { flag: 'wx' });
    } finally {
      win.destroy();
    }
  }
}

module.exports = { RenderQueue, QUEUE_DIR };
