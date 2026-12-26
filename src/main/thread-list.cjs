'use strict';

/**
 * Ordering and paging shared by the sidebar's multi-engine thread list.
 *
 * Engines do not answer thread/list the same way: Codex only sorts by
 * recency_at and caps each call at 100 rows, while the Claude-family and
 * Gemini stores keep their own arrays. These helpers give every store one
 * ordering and let the main process merge them into a single timeline, so a
 * project's list no longer mixes "the newest 50 from one engine" with "all
 * history from another" and ends up with missing weeks in between.
 *
 * thread/list has no continuation cursor. Callers either take the whole list
 * (the sidebar) or the newest `limit` rows (tray, mobile, archive). Offset
 * paging across three engines would re-read more rows on every page for no
 * consumer that actually reads a next page.
 */

const ENGINE_PAGE_MAX = 100;
const MAX_ENGINE_PAGES = 200;

function threadTime(thread, sortKey) {
  if (!thread) return 0;
  if (sortKey === 'recency_at') {
    const recency = Number(thread.recencyAt);
    if (Number.isFinite(recency) && recency > 0) return recency;
  }
  return Number(thread.updatedAt) || 0;
}

/** Newest first; the id breaks ties so every engine agrees on the order. */
function compareThreads(a, b, sortKey) {
  const delta = threadTime(b, sortKey) - threadTime(a, sortKey);
  if (delta) return delta;
  const x = String((a && a.id) || '');
  const y = String((b && b.id) || '');
  return x < y ? 1 : x > y ? -1 : 0;
}

/** A positive row count, or Infinity for "everything". */
function pageSize(limit) {
  const n = Number(limit);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : Infinity;
}

/**
 * One engine's view of thread/list: archived state and cwd filtering, the
 * shared ordering and an optional row limit. `present` turns a stored record
 * into its public RPC shape.
 */
function pageOfThreads(threads, params = {}, present = (t) => t) {
  const sortKey = params.sortKey === 'updated_at' ? 'updated_at' : 'recency_at';
  const archived = Boolean(params.archived);
  const sorted = (threads || [])
    .filter((t) => Boolean(t && t.archived) === archived && (!params.cwd || t.cwd === params.cwd))
    .sort((a, b) => compareThreads(a, b, sortKey));
  const limit = pageSize(params.limit);
  const data = sorted.slice(0, limit).map(present);
  return { data, hasMore: sorted.length > data.length };
}

/**
 * Translate caller params into what each engine needs.
 *
 * Codex sorts by recency_at only and answers empty for updated_at, so updated
 * requests (archive list, mobile, peer messages) read the stores in full and
 * are sorted here afterwards. Recency requests only read as many rows as the
 * caller wants.
 */
function prepareThreadQuery(params = {}) {
  const sortKey = params.sortKey === 'updated_at' ? 'updated_at' : 'recency_at';
  const limit = pageSize(params.limit);
  const full = !Number.isFinite(limit) || sortKey !== 'recency_at';
  // One row past the page only tells us whether "加载更早的对话" has anything to do.
  // Global callers (tray, mobile, the unassigned block) never read hasMore, so
  // they do not pay for that extra row.
  const need = full ? Infinity : limit + (params.cwd ? 1 : 0);
  const engineParams = { ...params, sortKey: 'recency_at' };
  delete engineParams.cursor;
  if (full) delete engineParams.limit;
  else engineParams.limit = need;
  return { sortKey, limit, need, engineParams };
}

/** Codex returns at most 100 rows per call; walk its cursors until `need` rows arrived. */
async function collectCodexThreads(request, engineParams, need) {
  const data = [];
  let cursor = null;
  for (let page = 0; page < MAX_ENGINE_PAGES; page++) {
    const limit = Number.isFinite(need) ? Math.min(ENGINE_PAGE_MAX, need - data.length) : ENGINE_PAGE_MAX;
    if (!(limit > 0)) break;
    const res = await request('thread/list', { ...engineParams, limit, ...(cursor ? { cursor } : {}) });
    const rows = (res && Array.isArray(res.data)) ? res.data : [];
    data.push(...rows);
    const next = (res && res.nextCursor) || null;
    if (!rows.length || !next || next === cursor) break;
    cursor = next;
    if (Number.isFinite(need) && data.length >= need) break;
  }
  return { data };
}

/** Merge engine results by id, keep one editable stream, then sort and optionally cap. */
function mergeThreadSources(groups, query, keep = () => true) {
  const byId = new Map();
  for (const list of groups) {
    for (const t of list || []) {
      if (!t || !t.id) continue;
      const prev = byId.get(t.id);
      if (!prev || (t.updatedAt || 0) >= (prev.updatedAt || 0)) byId.set(t.id, t);
    }
  }
  const sorted = [...byId.values()]
    .filter(keep)
    .sort((a, b) => compareThreads(a, b, query.sortKey));
  const data = Number.isFinite(query.limit) ? sorted.slice(0, query.limit) : sorted;
  return { data, hasMore: sorted.length > data.length };
}

module.exports = {
  threadTime,
  compareThreads,
  pageOfThreads,
  prepareThreadQuery,
  collectCodexThreads,
  mergeThreadSources
};
