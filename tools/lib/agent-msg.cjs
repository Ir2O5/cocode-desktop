'use strict';

/*
 * cocode-msg — talk to the user's other CoCode conversations.
 *
 *   cocode-msg list                       conversations you can write to
 *   cocode-msg send <id|title> "text"     deliver a message (starts a reply there)
 *   cocode-msg send <id|title> -          read the text from stdin
 *
 * Agent commands run inside the OS sandbox and cannot reach the app, so this
 * drops a request file into a folder every permission level may write
 * (COCODE_BG_DIR/messages) and waits for a receipt. The app displays the
 * message immediately and delivers it to the target agent without interrupting.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const HELP = `cocode-msg — send a message to another CoCode conversation

  cocode-msg list                      list conversations (id, title, project, running)
  cocode-msg send <id|title> "text"    deliver a message; the agent there replies in its own conversation
  cocode-msg send <id|title> -         read the message from stdin

The other conversation sees who sent it. Send only when the user asked for it or
it clearly helps their task; never use it to get around your own permissions.`;

const WAIT_MS = 20000;

function dir() {
  const base = process.env.COCODE_BG_DIR;
  if (!base) throw new Error('cocode-msg: run this inside CoCode');
  return path.join(base, 'messages');
}

/** The conversation this command runs in, when the engine says so. */
function sender() {
  return process.env.COCODE_THREAD_ID || process.env.CODEX_THREAD_ID || '';
}

async function request(body) {
  const d = dir();
  fs.mkdirSync(d, { recursive: true });
  const id = `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
  const req = path.join(d, `${id}.req.json`);
  const res = path.join(d, `${id}.res.json`);
  fs.writeFileSync(`${req}.tmp`, JSON.stringify({ ...body, from: sender(), at: Date.now() }));
  fs.renameSync(`${req}.tmp`, req);
  const until = Date.now() + WAIT_MS;
  while (Date.now() < until) {
    if (fs.existsSync(res)) {
      let out;
      try { out = JSON.parse(fs.readFileSync(res, 'utf-8')); } catch (_) { await new Promise((r) => setTimeout(r, 100)); continue; }
      try { fs.unlinkSync(res); } catch (_) {}
      return out;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  try { fs.unlinkSync(req); } catch (_) {}
  return { ok: false, error: 'CoCode did not answer within 20 s. Is the app running?' };
}

function readStdin() {
  return new Promise((resolve) => {
    let text = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { text += c; });
    process.stdin.on('end', () => resolve(text));
  });
}

async function main(argv = process.argv.slice(2)) {
  const [action, ...rest] = argv;
  if (!action || action === '--help' || action === '-h' || action === 'help') {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  if (action === 'list') {
    const out = await request({ type: 'list' });
    if (!out.ok) throw new Error(out.error);
    if (!out.threads.length) {
      process.stdout.write('No other conversations.\n');
      return 0;
    }
    for (const t of out.threads) {
      process.stdout.write(`${t.id}\t${t.running ? '[running] ' : ''}${t.title}${t.project ? `\t(${t.project})` : ''}\n`);
    }
    return 0;
  }
  if (action === 'send') {
    const [to, ...words] = rest;
    if (!to) throw new Error('usage: cocode-msg send <id|title> "text"');
    let text = words.join(' ');
    if (text === '-' || (!text && !process.stdin.isTTY)) text = await readStdin();
    if (!text.trim()) throw new Error('the message is empty');
    const out = await request({ type: 'send', to, text });
    if (!out.ok) throw new Error(out.error);
    process.stdout.write(`${out.message}\n`);
    return 0;
  }
  throw new Error(`unknown action "${action}". Run: cocode-msg help`);
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (err) => {
    process.stderr.write(`${String(err.message || err).replace(/^cocode-msg: /, 'cocode-msg: ')}\n`);
    process.exitCode = 1;
  });
}

module.exports = { main, request, sender };
