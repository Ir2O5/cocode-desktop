#!/usr/bin/env node
'use strict';

/*
 * Refuse a deploy whose manifest no longer describes every native tool.
 *
 * `build.cjs --only gemini-cli` keeps the tools already recorded in
 * out/manifest.json, so building a subset in a tree that never built the others
 * silently drops them from the manifest. Uploading that directory then removes
 * the tool from the server while its archives stay behind (2026-11-30: opencode
 * disappeared and every fresh Claude conversation failed with 「找不到这个工具」).
 *
 *   node check-manifest.cjs
 */

const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');

const ROOT = __dirname;
const OUT = path.join(ROOT, 'out');
const { tools } = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools.json'), 'utf-8'));
const manifestPath = path.join(OUT, 'manifest.json');

if (!fs.existsSync(manifestPath)) {
  console.error(`缺少 ${path.relative(ROOT, manifestPath)}，先运行 node build.cjs`);
  process.exit(1);
}

const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
const byId = new Map((manifest.tools || []).map((t) => [t.id, t]));
const problems = [];

for (const tool of tools) {
  const entry = byId.get(tool.id);
  if (!entry) {
    problems.push(`${tool.id}: 清单里没有这个工具`);
    continue;
  }
  if (tool.id === 'gemini-cli' && (entry.version !== tool.version || entry.revision !== tool.revision)) {
    problems.push(`${tool.id}: 清单需要 ${tool.version} / ${tool.revision}，请重新构建`);
  }
  for (const platform of Object.keys(tool.assets || {})) {
    const file = (entry.files || {})[platform];
    if (!file) {
      problems.push(`${tool.id}: 缺 ${platform} 的文件记录`);
      continue;
    }
    const local = path.join(OUT, ...String(file.url).split('/'));
    if (!fs.existsSync(local)) {
      problems.push(`${tool.id}: ${platform} 文件不在 out/（${file.url}）`);
    } else if (fs.statSync(local).size !== file.size) {
      problems.push(`${tool.id}: ${platform} 文件大小与清单不符（应为 ${file.size}）`);
    } else if (tool.id === 'gemini-cli') {
      const url = `${tool.id}/${tool.version}/${tool.id}-${tool.version}-${tool.revision}.zip`;
      if (file.url !== url) problems.push(`${tool.id}: 安装包路径未匹配当前 revision（应为 ${url}）`);
      if (createHash('sha256').update(fs.readFileSync(local)).digest('hex') !== file.sha256) {
        problems.push(`${tool.id}: 安装包 SHA-256 与清单不符`);
      }
    }
  }
}

if (problems.length) {
  console.error('部署清单不完整，未上传：');
  for (const problem of problems) console.error(`  - ${problem}`);
  console.error('先运行 node build.cjs（不带 --only）补齐，再部署。');
  process.exit(1);
}
console.log(`清单完整：${tools.map((t) => t.id).join(', ')}`);
