#!/usr/bin/env node
'use strict';

/*
 * Mirror the native agent CLIs listed in tools.json into out/ for the CoCode server.
 *
 *   node build.cjs [--only gemini-cli,qwen-code] [--platforms darwin-arm64,win32-x64]
 *
 * Output (upload the whole directory to https://cocode.one/tools/):
 *   out/manifest.json                 what the app reads
 *   out/<id>/<version>/<file>         archives, with sha256 recorded in the manifest
 *
 * Downloads are cached in .cache/. Archives are listed with `tar -tf` (bsdtar reads
 * zip as well) to find each platform's entry executable.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { apply: patchGeminiAcp } = require('./patch-gemini-acp.cjs');

const ROOT = __dirname;
const OUT = path.join(ROOT, 'out');
const CACHE = path.join(ROOT, '.cache');
const ALL_PLATFORMS = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-arm64', 'win32-x64'];

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1].split(',') : null;
};
const only = opt('only');
const platforms = opt('platforms') || ALL_PLATFORMS;

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function download(url, dest) {
  if (fs.existsSync(dest)) return dest;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  process.stdout.write(`  downloading ${url}\n`);
  const tmp = `${dest}.part`;
  execFileSync("curl", ["-fL", "--retry", "3", "--connect-timeout", "15", "-o", tmp, url], { stdio: "inherit" });
  fs.renameSync(tmp, dest);
  return dest;
}

function listArchive(file) {
  return execFileSync('tar', ['-tf', file], { maxBuffer: 256 * 1024 * 1024 }).toString().split('\n').filter(Boolean);
}

/** Shortest path whose basename matches the first entry name found for this platform. */
function findEntry(entries, names, platform) {
  const files = entries.filter((e) => !e.endsWith('/'));
  const wanted = platform.startsWith('win32') ? names : names.filter((n) => !/\.(cmd|exe|bat)$/i.test(n));
  for (const name of wanted) {
    const hits = files.filter((e) => path.posix.basename(e) === name).sort((a, b) => a.length - b.length);
    if (hits.length) return hits[0];
  }
  return null;
}

/** Gemini's bundle is ESM without a package.json; add one, plus a launcher for Electron's Node. */
function repackGemini(src, dest) {
  const tmp = fs.mkdtempSync(path.join(CACHE, 'gemini-'));
  const work = path.join(tmp, 'bundle');
  try {
    execFileSync('unzip', ['-q', '-o', src, '-d', work]);
    fs.writeFileSync(path.join(work, 'package.json'), '{"type":"module"}\n');
    // Under Electron-as-Node, hideBin() otherwise keeps the script path as an argument.
    fs.writeFileSync(path.join(work, 'cocode-launch.mjs'), "process.defaultApp = true;\nawait import('./gemini.js');\n");
    patchGeminiAcp(work, { requireCostSession: true, requireStreamRetry: true });
    if (JSON.parse(fs.readFileSync(path.join(work, 'cocode-patches.json'), 'utf8')).sessionFork !== 1) {
      throw new Error('Gemini CLI bundle is missing the session/fork patch');
    }

    // Info-ZIP stores local mtimes and traversal order even with -X.
    const entries = [];
    const epoch = new Date('2000-01-01T00:00:00Z');
    function collect(dir) {
      for (const name of fs.readdirSync(path.join(work, dir)).sort()) {
        const rel = path.posix.join(dir, name);
        const file = path.join(work, rel);
        const stat = fs.lstatSync(file);
        if (stat.isDirectory()) collect(rel);
        if (stat.isSymbolicLink()) fs.lutimesSync(file, epoch, epoch);
        else {
          fs.chmodSync(file, stat.isDirectory() || (stat.mode & 0o111) ? 0o755 : 0o644);
          fs.utimesSync(file, epoch, epoch);
        }
        entries.push(stat.isDirectory() ? `${rel}/` : rel);
      }
    }
    collect('');
    const archive = path.join(tmp, 'patched.zip');
    execFileSync('zip', ['-q', '-X', '-y', archive, '-@'], {
      cwd: work, env: { ...process.env, TZ: 'UTC', ZIPOPT: '' }, input: `${entries.sort().join('\n')}\n`
    });
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.renameSync(archive, dest);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function main() {
  const { tools } = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools.json'), 'utf-8'));
  const manifestPath = path.join(OUT, 'manifest.json');
  const previous = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) : { tools: [] };
  const result = [];

  for (const tool of tools) {
    if (only && !only.includes(tool.id)) {
      const old = previous.tools.find((t) => t.id === tool.id);
      if (old) result.push(old);
      continue;
    }
    if (tool.manual) {
      const old = previous.tools.find((t) => t.id === tool.id);
      if (old) {
        result.push(old);
        console.log(`${tool.id} ${tool.version} (manual build; keeping existing manifest entry)`);
      } else {
        console.warn(`${tool.id}: manual build, no existing manifest entry; skipping (see PACKAGING-NOTES.md)`);
      }
      continue;
    }
    console.log(`${tool.id} ${tool.version}`);
    const files = {};
    // Releases that publish a checksum list are verified against it before mirroring.
    let upstreamSums = null;
    if (tool.checksums) {
      const sumsUrl = `https://github.com/${tool.repo}/releases/download/${tool.version}/${tool.checksums}`;
      const sumsFile = await download(sumsUrl, path.join(CACHE, tool.id, tool.version, tool.checksums));
      upstreamSums = new Map(fs.readFileSync(sumsFile, 'utf-8').split('\n').map((l) => l.trim().split(/\s+/)).filter((p) => p.length === 2).map(([h, f]) => [f.replace(/^\*/, ''), h.toLowerCase()]));
    }
    const targets = tool.assets.any ? { any: tool.assets.any } : Object.fromEntries(Object.entries(tool.assets).filter(([p]) => platforms.includes(p)));
    for (const [platform, asset] of Object.entries(targets)) {
      const url = `https://github.com/${tool.repo}/releases/download/${tool.version}/${asset}`;
      const cached = await download(url, path.join(CACHE, tool.id, tool.version, asset));
      if (upstreamSums) {
        const want = upstreamSums.get(asset);
        if (!want) throw new Error(`${tool.id}: ${asset} is not listed in ${tool.checksums}`);
        if (sha256(cached) !== want) {
          fs.rmSync(cached, { force: true });
          throw new Error(`${tool.id}: ${asset} does not match ${tool.checksums}`);
        }
      }
      const relDir = path.posix.join(tool.id, tool.version);
      let outName = asset;
      const outFile = path.join(OUT, relDir, outName);
      if (tool.id === 'gemini-cli') {
        outName = `gemini-cli-${tool.version}-${tool.revision}.zip`;
        repackGemini(cached, path.join(OUT, relDir, outName));
      } else {
        fs.mkdirSync(path.dirname(outFile), { recursive: true });
        if (!fs.existsSync(outFile)) fs.copyFileSync(cached, outFile);
      }
      const finalFile = path.join(OUT, relDir, outName);
      const entry = findEntry(listArchive(finalFile), tool.entryNames, platform === 'any' ? 'any' : platform);
      if (!entry) throw new Error(`${tool.id} ${platform}: entry ${tool.entryNames.join('/')} not found in ${outName}`);
      files[platform] = {
        url: path.posix.join(relDir, outName),
        size: fs.statSync(finalFile).size,
        sha256: sha256(finalFile),
        format: outName.endsWith('.zip') ? 'zip' : 'tar.gz',
        entry
      };
      console.log(`  ${platform}: ${entry} (${(files[platform].size / 1e6).toFixed(1)} MB)`);
    }
    const { assets, entryNames, repo, checksums, ...meta } = tool;
    result.push({ ...meta, source: `https://github.com/${repo}/releases/tag/${tool.version}`, files });
  }

  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(manifestPath, JSON.stringify({ schema: 1, generatedAt: new Date().toISOString(), tools: result }, null, 2));
  console.log(`wrote ${manifestPath}`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
