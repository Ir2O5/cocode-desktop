'use strict';

/*
 * Sidebar layout: pins, the flat project order and the manual conversation
 * order.
 *
 * Projects are always siblings. Dragging a project only changes its place in
 * the list; projects never gain a parent/child relationship. Conversations may
 * be filed under a project by dragging one in, which changes nothing about the
 * conversation itself (its cwd and sandbox stay put).
 *
 *   projectOrder    order of the flat project list
 *   pinnedProjects  pinned project ids, in display order
 *   pinnedThreads   pinned conversation ids, in display order
 *   threadOrder     project id -> conversation ids in the order the user dropped
 *                   them (a conversation missing from the list is new and is
 *                   shown above the manually ordered ones)
 *   threadProjects  conversation id -> project id chosen by dragging it out of
 *                   its cwd project ('' means uncategorised)
 *
 * Browser global: window.SidebarLayout. Node: module.exports.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.SidebarLayout = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const UNCATEGORIZED = '_uncategorized';
  const MAX_LIST = 500;
  const MAX_ORDER_KEYS = 300;

  const isId = (v) => typeof v === 'string' && v.length > 0 && v.length <= 200;

  function uniqueIds(list, limit = MAX_LIST) {
    const out = [];
    const seen = new Set();
    for (const value of Array.isArray(list) ? list : []) {
      if (!isId(value) || seen.has(value)) continue;
      seen.add(value);
      out.push(value);
      if (out.length >= limit) break;
    }
    return out;
  }

  function emptyLayout() {
    return {
      version: 1,
      projectOrder: [],
      pinnedProjects: [],
      pinnedThreads: [],
      threadOrder: {},
      threadProjects: {}
    };
  }

  /** Accept only the shape this module writes; anything else is ignored. */
  function normalizeLayout(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const out = emptyLayout();
    out.projectOrder = uniqueIds(src.projectOrder);
    out.pinnedProjects = uniqueIds(src.pinnedProjects);
    out.pinnedThreads = uniqueIds(src.pinnedThreads);

    const orders = src.threadOrder && typeof src.threadOrder === 'object' ? src.threadOrder : {};
    let keys = 0;
    for (const [projectId, ids] of Object.entries(orders)) {
      if (keys >= MAX_ORDER_KEYS) break;
      if (!isId(projectId)) continue;
      out.threadOrder[projectId] = uniqueIds(ids);
      keys++;
    }

    const placement = src.threadProjects && typeof src.threadProjects === 'object' ? src.threadProjects : {};
    let placed = 0;
    for (const [threadId, projectId] of Object.entries(placement)) {
      if (placed >= MAX_LIST) break;
      if (!isId(threadId)) continue;
      if (projectId === UNCATEGORIZED) { out.threadProjects[threadId] = UNCATEGORIZED; placed++; continue; }
      if (!isId(projectId)) continue;
      out.threadProjects[threadId] = projectId;
      placed++;
    }
    return out;
  }

  function indexMap(ids) {
    const map = new Map();
    (ids || []).forEach((id, i) => map.set(id, i));
    return map;
  }

  /** Projects in the sidebar, always flat. Missing ids keep their store order. */
  function orderedProjects(projects, layout) {
    const clean = Array.isArray(projects) ? projects.filter((p) => p && isId(p.id)) : [];
    const rank = indexMap(layout && layout.projectOrder);
    const original = indexMap(clean.map((p) => p.id));
    return [...clean].sort((a, b) => {
      const ra = rank.has(a.id) ? rank.get(a.id) : Infinity;
      const rb = rank.has(b.id) ? rank.get(b.id) : Infinity;
      return ra - rb || original.get(a.id) - original.get(b.id);
    });
  }

  function normalizePath(p) {
    return String(p || '').replace(/[\\/]+$/, '').toLowerCase();
  }

  /**
   * Extra folders a new conversation in this project may write to. The main
   * folder is the workspace itself, so it is not repeated here.
   */
  function foldersForProject(project) {
    if (!project || typeof project.path !== 'string') return [];
    const main = normalizePath(project.path);
    const out = [];
    const seen = new Set([main]);
    for (const dir of Array.isArray(project.folders) ? project.folders : []) {
      if (typeof dir !== 'string' || !dir) continue;
      const key = normalizePath(dir);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(dir);
      if (out.length >= 32) break;
    }
    return out;
  }

  /**
   * Conversations in manual order. Ids that were dragged keep their place;
   * threads the user has not seen yet (new ones) come first, newest first.
   * If supplied, the live priority groups take precedence over manual order.
   */
  function applyManualOrder(list, order, stamp, priority) {
    const rank = indexMap(order);
    const time = typeof stamp === 'function' ? stamp : (t) => t.updatedAt || 0;
    return list
      .map((item, i) => {
        const position = rank.get(item.id) ?? -1;
        return { item, i, rank: position, time: position < 0 ? time(item) : 0, priority: priority ? priority(item) : 0 };
      })
      .sort((a, b) => {
        if (a.priority !== b.priority) return b.priority - a.priority;
        if (a.rank < 0 && b.rank < 0) return b.time - a.time || a.i - b.i;
        if (a.rank < 0) return -1;
        if (b.rank < 0) return 1;
        return a.rank - b.rank;
      })
      .map((x) => x.item);
  }

  /** Move `id` before/after `targetId` in a list of ids; append when target is gone. */
  function reorderIds(ids, id, targetId, position) {
    const out = (Array.isArray(ids) ? ids : []).filter((x) => x !== id);
    const at = targetId ? out.indexOf(targetId) : -1;
    if (at < 0) out.push(id);
    else out.splice(position === 'after' ? at + 1 : at, 0, id);
    return out;
  }

  return {
    UNCATEGORIZED,
    emptyLayout,
    normalizeLayout,
    orderedProjects,
    foldersForProject,
    applyManualOrder,
    reorderIds,
    normalizePath
  };
});
