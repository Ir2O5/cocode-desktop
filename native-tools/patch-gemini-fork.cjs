'use strict';

const fs = require('node:fs');
const path = require('node:path');

function replaceOnce(source, anchor, replacement, file) {
  if (source.split(anchor).length !== 2) throw new Error(`${file}: Gemini session/fork anchor missing or ambiguous: ${anchor}`);
  return source.replace(anchor, () => replacement);
}

function patchSessionFork(dir, required) {
  const helper = 'gemini-session-fork.mjs';
  let seen = 0;
  for (const name of fs.readdirSync(dir).filter((n) => /^gemini-.*\.js$/.test(n))) {
    const file = path.join(dir, name);
    let src = fs.readFileSync(file, 'utf8');
    if (!src.includes('var GeminiAgent = class')) continue;
    // Standalone optional patches can also be applied to older, pre-fork
    // versions of the ACP SDK. A distribution build must never skip one.
    if (!required && !src.includes('case AGENT_METHODS.session_fork:')) continue;
    seen++;
    if (src.includes(`from "./${helper}"`)) continue;
    for (const anchor of ['case AGENT_METHODS.session_fork:', 'var AcpSessionManager = class', 'var Session = class']) {
      if (!src.includes(anchor)) throw new Error(`${name}: missing ${anchor}`);
    }
    const capabilities = 'agentCapabilities: {\n        loadSession: true,';
    src = replaceOnce(src, capabilities, `${capabilities}
        sessionCapabilities: { fork: { _meta: { cocodeForkAfter: true } } },`, name);
    const load = '  async loadSession(params) {\n    return this.sessionManager.loadSession(params, this.getAuthDetails());\n  }';
    src = replaceOnce(src, load, `${load}
  async unstable_forkSession(params) {
    const { sessionId, cwd, _meta, mcpServers = [] } = params;
    const after = _meta?.cocodeForkAfter;
    if (!/^[a-f\\d]{8}(?:-[a-f\\d]{4}){3}-[a-f\\d]{12}$/i.test(sessionId) ||
        (after !== undefined && after !== null && (typeof after !== "string" || !after))) {
      throw new RequestError(-32602, "Invalid Gemini session or fork checkpoint.");
    }
    if (this.sessionManager.getSession(sessionId)?.cocodeActivePrompts) {
      throw new RequestError(-32602, "Cannot fork while a Gemini prompt is running.");
    }
    const storage = new Storage(cwd);
    await storage.initialize();
    const source = await new SessionSelector(storage).resolveSessionById(sessionId);
    const child = await cocodeCreateForkRecording(source, after);
    try {
      const result = await this.loadSession({ sessionId: child.sessionId, cwd, mcpServers });
      return { ...result, sessionId: child.sessionId };
    } catch (err) {
      await cocodeUnlinkFork(child.filePath);
      throw err;
    }
  }`, name);
    src = replaceOnce(src, '    return session.prompt(params);', `    session.cocodeActivePrompts = (session.cocodeActivePrompts || 0) + 1;
    try {
      const result = await session.prompt(params);
      const recorder = session.context.geminiClient.getChatRecordingService();
      try {
        const id = cocodeMarkForkBoundary(recorder);
        if (id !== undefined) result._meta = { ...result._meta, cocodeForkAfter: id };
      } catch (error) {
        debugLogger.warn("Could not persist Gemini fork checkpoint: " + error.message);
      }
      return result;
    } finally {
      session.cocodeActivePrompts--;
    }`, name);
    fs.writeFileSync(file, `import { createForkRecording as cocodeCreateForkRecording, markForkBoundary as cocodeMarkForkBoundary } from "./${helper}";\nimport { unlink as cocodeUnlinkFork } from "node:fs/promises";\n${src}`);
  }
  if (required && !seen) throw new Error('No Gemini ACP session/fork implementation was patched.');
  if (seen) fs.copyFileSync(path.join(__dirname, helper), path.join(dir, helper));
  return Boolean(seen);
}

module.exports = { patchSessionFork };
