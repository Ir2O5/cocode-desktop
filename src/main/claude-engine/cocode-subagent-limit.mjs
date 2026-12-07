export function subagentGuard(client, limit) {
  const calls = new Map();
  const roots = new Map();
  const key = (input) => `${input.sessionID}:${input.callID}`;
  const releaseSession = (id) => {
    for (const [k, call] of calls) if (call.session === id) calls.delete(k);
    roots.delete(id);
  };
  async function rootOf(id) {
    if (roots.has(id)) return roots.get(id);
    const seen = new Set();
    let root = id;
    while (!seen.has(root)) {
      seen.add(root);
      const response = await client.session.get({ path: { id: root } });
      if (response.error || !response.data) throw new Error('Cannot resolve the sub-agent conversation budget.');
      const parent = response.data.parentID;
      if (!parent) {
        for (const session of seen) roots.set(session, root);
        return root;
      }
      root = parent;
    }
    throw new Error('Cannot resolve a cyclic sub-agent conversation tree.');
  }
  return {
    async before(input) {
      if (!limit || input.tool !== 'task' || calls.has(key(input))) return;
      const root = await rootOf(input.sessionID);
      const running = [...calls.values()].filter((call) => call.root === root).length;
      if (running >= limit) {
        throw new Error(`Sub-agent concurrency limit reached (${limit} running children). Wait for a child to finish before starting another.`);
      }
      // No await between checking and reserving: parallel tool hooks must not
      // all observe a free slot before the native task creates its session.
      calls.set(key(input), { root, session: input.sessionID });
    },
    release(input) { calls.delete(key(input)); },
    event(event) {
      const p = event?.properties || {};
      if (event?.type === 'message.part.updated') {
        const part = p.part;
        if (part?.type === 'tool' && ['completed', 'error'].includes(part.state?.status)) {
          calls.delete(key(part));
        }
      } else if (event?.type === 'session.deleted') {
        releaseSession(p.info?.id);
      } else if (event?.type === 'session.error' || (event?.type === 'session.status' && p.status?.type === 'idle')) {
        // Native task failures and cancellation do not run tool.execute.after.
        releaseSession(p.sessionID);
      }
    }
  };
}
