#!/usr/bin/env node
'use strict';

/*
 * Summarise the tool-call log written by compat/plugin.mjs.
 *
 * The number that matters is the snake_case rate: every time Claude sends
 * `file_path` instead of `filePath`, it is recalling its native harness rather
 * than this one. That rate is the measurable cost of running Claude on
 * opencode, and it is the number to watch when deciding whether a deeper
 * adapter (or the official SDK) is worth the work.
 *
 * Usage:
 *   node src/main/claude-engine/compat/report.cjs [logfile] [--json]
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_LOG = path.join(os.homedir(), '.codex-agent', 'engines', 'opencode', 'telemetry', 'toolcalls.jsonl');

function readRows(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf-8');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch (_) {
      /* a torn last line after a crash is not worth failing over */
    }
  }
  return rows;
}

function summarise(rows) {
  const calls = rows.filter((r) => !r.blocked);
  const blocked = rows.filter((r) => r.blocked);
  const byTool = new Map();
  let snakeCalls = 0;
  let failed = 0;
  let totalMs = 0;

  for (const row of calls) {
    const tool = row.tool || 'unknown';
    const entry = byTool.get(tool) || { tool, calls: 0, snake: 0, failed: 0, ms: 0 };
    entry.calls += 1;
    if (Array.isArray(row.snake) && row.snake.length) {
      entry.snake += 1;
      snakeCalls += 1;
    }
    if (row.ok === false) {
      entry.failed += 1;
      failed += 1;
    }
    entry.ms += Number(row.ms) || 0;
    totalMs += Number(row.ms) || 0;
    byTool.set(tool, entry);
  }

  const tools = [...byTool.values()]
    .map((e) => ({
      ...e,
      snakeRate: e.calls ? e.snake / e.calls : 0,
      failRate: e.calls ? e.failed / e.calls : 0,
      avgMs: e.calls ? Math.round(e.ms / e.calls) : 0
    }))
    .sort((a, b) => b.calls - a.calls);

  return {
    total: rows.length,
    calls: calls.length,
    blocked: blocked.length,
    blockedByReason: blocked.reduce((acc, r) => {
      const key = r.why || r.blocked || 'unknown';
      acc[key] = (acc[key] || 0) + 1;
      return acc;
    }, {}),
    snakeCalls,
    snakeRate: calls.length ? snakeCalls / calls.length : 0,
    failed,
    failRate: calls.length ? failed / calls.length : 0,
    avgMs: calls.length ? Math.round(totalMs / calls.length) : 0,
    tools
  };
}

function print(summary) {
  const pct = (n) => `${(n * 100).toFixed(1)}%`;
  console.log(`\nTool calls      ${summary.calls}   (blocked: ${summary.blocked})`);
  console.log(`snake_case rate ${pct(summary.snakeRate)}   ${summary.snakeCalls}/${summary.calls} calls used native spelling`);
  console.log(`failure rate    ${pct(summary.failRate)}   ${summary.failed}/${summary.calls}`);
  console.log(`avg duration    ${summary.avgMs} ms`);

  if (Object.keys(summary.blockedByReason).length) {
    console.log('\nBlocked');
    for (const [reason, count] of Object.entries(summary.blockedByReason)) console.log(`  ${count}  ${reason}`);
  }

  if (summary.tools.length) {
    console.log('\nBy tool');
    const width = Math.max(6, ...summary.tools.map((t) => t.tool.length));
    console.log(`  ${'tool'.padEnd(width)}  calls  snake   fail   avg`);
    for (const t of summary.tools) {
      console.log(
        `  ${t.tool.padEnd(width)}  ${String(t.calls).padStart(5)}  ${pct(t.snakeRate).padStart(5)}  ${pct(t.failRate).padStart(5)}  ${String(t.avgMs).padStart(4)}ms`
      );
    }
  }
  console.log('');
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const file = args.find((a) => !a.startsWith('--')) || DEFAULT_LOG;
  const rows = readRows(file);
  if (!rows.length) {
    console.error(`No tool calls recorded yet at ${file}`);
    console.error('Run a Claude conversation first; the compat plugin writes one line per call.');
    process.exit(1);
  }
  const summary = summarise(rows);
  if (asJson) console.log(JSON.stringify(summary, null, 2));
  else {
    console.log(`Log: ${file}`);
    print(summary);
  }
}

module.exports = { readRows, summarise };
