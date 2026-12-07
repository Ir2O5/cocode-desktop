'use strict';

const sliceSize = 6000;
const { rankRows } = require('./memory-search.cjs');
const managementLine = '管理权限：CoBot';
const summaryHeading = /^## (?:Objective|Important Details|Work State|Next Move|Relevant Files)[ \t]*$/;

function withoutManagementLine(persona) {
  return String(persona || '').split(/\r?\n/).filter((line) => line.trim() !== managementLine).join('\n');
}

/**
 * Where the Bot's own words resume on the summary's last line. The summary is
 * English; a reply glued onto it starts with CJK text right after the closing
 * punctuation, outside any code span.
 */
function gluedReply(line) {
  let code = false;
  for (let i = 0; i < line.length - 1; i++) {
    if (line[i] === '`') { code = !code; continue; }
    if (!code && /[.)）]/.test(line[i]) && /[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/.test(line[i + 1])) return i + 1;
  }
  return -1;
}

/** The text after a summary that starts `value`, or null when it is not one. */
function afterSummary(value) {
  const lines = value.split(/\r?\n/);
  const headings = lines.map((line, index) => (summaryHeading.test(line) ? index : -1)).filter((index) => index >= 0);
  const names = new Set(headings.map((index) => lines[index].slice(3).trim()));
  if (!['Objective', 'Important Details', 'Work State'].every((name) => names.has(name))) return null;
  let end = headings.at(-1) + 1;
  const numbered = lines[headings.at(-1)].trim() === '## Next Move';
  const body = numbered ? /^\s*(?:[-*]|\d+\.)\s|^\s{2,}\S|^\s*$/ : /^\s*[-*]\s|^\s{2,}\S|^\s*$/;
  while (end < lines.length && (body.test(lines[end]) || /^### (?:Completed|Active|Blocked)\s*$/.test(lines[end]))) end++;
  const rest = lines.slice(end);
  const last = lines.slice(0, end).findLastIndex((line) => line.trim());
  const glue = last > headings.at(-1) ? gluedReply(lines[last]) : -1;
  if (glue >= 0) rest.unshift(lines[last].slice(glue));
  return rest.join('\n').trim();
}

/**
 * OpenCode streams its context-compaction summary as an ordinary assistant
 * message. It is background context for the model, never something to show.
 * It can open the message, or be glued straight onto the end of an earlier
 * answer (no line break before `## Objective`), and the next answer can be
 * glued onto its last line. The newest answer wins; the earlier one is kept
 * only when nothing follows the summary.
 */
function withoutCompactionSummary(text) {
  const value = typeof text === 'string' ? text : '';
  if (/^\s*## Objective[ \t]*\r?\n/.test(value)) {
    const rest = afterSummary(value.trimStart());
    return rest === null ? value : withoutCompactionSummary(rest);
  }
  const glued = value.search(/[^\s]## Objective[ \t]*\r?\n/);
  if (glued < 0) return value;
  const rest = afterSummary(value.slice(glued + 1));
  if (rest === null) return value;
  return withoutCompactionSummary(rest) || value.slice(0, glued + 1).trim();
}

function pageTimeline(rows, cursor, budget = 24000) {
  const chunks = rows.flatMap((row) => {
    const chars = [...String(row.text || '')];
    if (chars.length <= sliceSize) return [row];
    return Array.from({ length: Math.ceil(chars.length / sliceSize) }, (_, i) => ({
      ...row, part: i + 1, text: chars.slice(i * sliceSize, (i + 1) * sliceSize).join('')
    }));
  });
  const at = (row) => JSON.stringify([row.at, row.id, row.part || 0]);
  let index = chunks.length - 1;
  if (typeof cursor === 'string' && cursor) {
    index = chunks.findIndex((row) => at(row) === cursor) - 1;
  }
  const selected = [];
  for (; index >= 0; index--) {
    const row = chunks[index];
    const size = JSON.stringify(row).length + 1;
    if (selected.length && budget < size) break;
    selected.push(row);
    budget -= size;
  }
  return { rows: selected.reverse(), nextCursor: index >= 0 ? at(selected[0]) : null };
}

async function recallPage(rows, query, alternatives, cursor, signal) {
  if (!query?.trim()) return pageTimeline(rows, cursor);
  // pageTimeline walks backwards: highest relevance, then newest, on the first page.
  const ranked = rankRows([...rows].reverse(), [query, ...(Array.isArray(alternatives) ? alternatives : [])],
    (r) => [r.text, r.name, r.conversationName, r.id, r.taskId, r.channel, r.status, r.senderId, r.conversationId].filter(Boolean).join(' '));
  const exact = ranked.some((x) => x.score >= 1000);
  const semantic = exact ? [] : await require('./memory-semantic.cjs').semanticRows(rows, query, { signal });
  const hits = [...new Set([...ranked.map((x) => x.row), ...semantic])];
  return pageTimeline(hits.reverse(), cursor);
}

module.exports = { withoutManagementLine, withoutCompactionSummary, pageTimeline, recallPage };
