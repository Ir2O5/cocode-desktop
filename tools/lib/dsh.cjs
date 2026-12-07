'use strict';

/*
 * `dsh` inside CoCode: accepts DeepSeek Harness CLI arguments
 * (`dsh plugin --profile web add github:owner/repo`) so an agent following a DSH
 * plugin README installs into CoCode instead of setting up a second harness.
 *
 * This process runs in the agent's sandbox and cannot write CoCode's config, so
 * it hands the arguments to the app through a queue folder and prints the
 * answer. The app downloads, checks, asks the user and installs
 * (src/main/plugin-installer.cjs).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const WAIT_MS = 10 * 60 * 1000;
const POLL_MS = 300;

function fail(msg, code = 1) {
  process.stderr.write(`dsh: ${msg}\n`);
  process.exit(code);
}

async function main() {
  const args = process.argv.slice(2);
  const base = process.env.CODEXAGENT_RENDER_QUEUE;
  if (!base) fail('请在 CoCode 中使用此命令');
  const dir = path.join(base, 'plugins');
  const id = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `${id}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify({ args, cwd: process.cwd() }));
    fs.renameSync(tmp, path.join(dir, `${id}.job.json`));
  } catch (err) {
    if (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'EROFS') {
      fail('当前是只读权限模式，无法安装插件。请让用户把权限切到「默认」后再试。');
    }
    fail(err.message);
  }

  // Same reading as the app: option values (`--profile web`) are not words.
  const words = args.filter((a, i) => !a.startsWith('-') && !/^(--profile|-p|--patch|--cwd)$/.test(args[i - 1] || ''));
  const verb = words[1] || '';
  if (/^(add|install|i|update|upgrade|remove|rm|uninstall)$/.test(verb)) {
    process.stderr.write('dsh: 已交给 CoCode 处理，需要用户在 CoCode 窗口里确认，正在等待…\n');
  }

  const done = path.join(dir, `${id}.done.json`);
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    if (fs.existsSync(done)) {
      let result;
      try {
        result = JSON.parse(fs.readFileSync(done, 'utf-8'));
      } catch (_) {
        await new Promise((r) => setTimeout(r, POLL_MS));
        continue;
      }
      try { fs.rmSync(done, { force: true }); } catch (_) {}
      process.stdout.write(`${String(result.output || '').trimEnd()}\n`);
      process.exit(Number.isInteger(result.code) ? result.code : 1);
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  fail('等了 10 分钟还没有结果：用户可能还没在 CoCode 窗口里确认。稍后运行 `dsh plugin list` 查看是否已安装。', 2);
}

main().catch((err) => fail(err.message));
