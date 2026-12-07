#!/usr/bin/env node
'use strict';

/*
 * Add same-turn steering to Gemini CLI's ACP server.
 *
 * Gemini CLI's interactive UI injects hints through InjectionService, but the
 * ACP Session only consumes session/prompt and aborts the running prompt when a
 * second one arrives. That makes "type while it is working" either cancel the
 * turn or wait until the end. This patch adds:
 *
 *   client → agent: session/inject { sessionId, text }
 *   agent:          Session.injectHint(text)
 *   agent loop:     pending hints are appended as a user part before the next
 *                   model call inside the same prompt turn
 *
 * Applied to every gemini-*.js bundle in the extracted CLI. The replacements are
 * anchored to the readable class/method names; if a future bundle changes them,
 * the build fails loudly instead of shipping a half-patched CLI.
 */

const fs = require('fs');
const path = require('path');

const MARK = 'session/inject';

function patchFile(file) {
  let src = fs.readFileSync(file, 'utf-8');
  if (src.includes(MARK)) return false;
  if (!/var GeminiAgent = class/.test(src) || !/var Session = class/.test(src)) return false;

  const field = `  pendingPrompt = null;
  commandHandler = new CommandHandler();`;
  const fieldNext = `  pendingPrompt = null;
  pendingHints = [];
  commandHandler = new CommandHandler();`;
  if (!src.includes(field)) throw new Error(`${path.basename(file)}: pendingPrompt field not found`);
  src = src.replace(field, fieldNext);

  const promptHead = `  async prompt(params) {
    this.pendingPrompt?.abort();`;
  const injectMethod = `  injectHint(text) {
    const trimmed = String(text || "").trim();
    if (!trimmed) return {};
    this.pendingHints.push(trimmed);
    return { queued: true };
  }
  async prompt(params) {
    this.pendingPrompt?.abort();`;
  if (!src.includes(promptHead)) throw new Error(`${path.basename(file)}: Session.prompt head not found`);
  src = src.replace(promptHead, injectMethod);

  const loop = `    while (true) {
      turnCount++;
      if (maxTurns >= 0 && turnCount > maxTurns) {`;
  const loopNext = `    while (true) {
      if (this.pendingHints.length) {
        const hint = this.pendingHints.splice(0).join("\\n");
        currentParts = [...currentParts, { text: \`\\n\\n[User steering update from CoCode — re-evaluate the current plan and adjust the next action]\\n\${hint}\` }];
      }
      turnCount++;
      if (maxTurns >= 0 && turnCount > maxTurns) {`;
  if (!src.includes(loop)) throw new Error(`${path.basename(file)}: Session.prompt loop not found`);
  src = src.replace(loop, loopNext);

  const setMode = `  async setSessionMode(params) {`;
  const extMethod = `  async extMethod(method, params) {
    if (method !== "session/inject") {
      throw new RequestError(-32601, \`Method not found: \${method}\`);
    }
    const session = this.sessionManager.getSession(params.sessionId);
    if (!session) {
      throw new RequestError(-32602, \`Session not found: \${params.sessionId}\`);
    }
    return session.injectHint(params.text);
  }
  async setSessionMode(params) {`;
  if (!src.includes(setMode)) throw new Error(`${path.basename(file)}: GeminiAgent.setSessionMode not found`);
  src = src.replace(setMode, extMethod, 1);

  fs.writeFileSync(file, src);
  return true;
}

/*
 * Windows sandbox for run_shell_command.
 *
 * On macOS/Linux CoCode puts a `bash` shim first on PATH. Gemini CLI on Windows
 * starts PowerShell by name, so PATH cannot intercept it. Instead the shell
 * launcher itself wraps the command in `codex sandbox ... --` when CoCode sets
 * COCODE_WIN_SANDBOX = {"executable","args","codexHome"} for the process.
 * Parsing and quoting still use the real PowerShell configuration; only the
 * final spawn is wrapped. If the variable is malformed the shell tool throws
 * (fails closed) rather than running unsandboxed.
 */
const WIN_MARK = 'COCODE_WIN_SANDBOX';

function patchShell(file) {
  let src = fs.readFileSync(file, 'utf-8');
  if (src.includes(WIN_MARK)) return false;
  const head = `    const resolvedExecutable = resolveExecutable(executable) ?? executable;
    const guardedCommand = ensurePromptvarsDisabled(commandToExecute, shell);`;
  if (!src.includes(head)) return null;
  const wrapped = `    const cocodeWin = isWindows3 && !isStrictSandbox && process.env.${WIN_MARK} ? JSON.parse(process.env.${WIN_MARK}) : null;
    if (cocodeWin) {
      argsPrefix = [...cocodeWin.args, "--", executable, ...argsPrefix];
      executable = cocodeWin.executable;
    }
${head}`;
  src = src.replace(head, wrapped);
  const envLine = `    baseEnv["GIT_CONFIG_COUNT"] = gitConfigCount.toString();`;
  if (!src.includes(envLine)) throw new Error(`${path.basename(file)}: GIT_CONFIG_COUNT anchor not found`);
  src = src.replace(envLine, `${envLine}
    if (cocodeWin && cocodeWin.codexHome) baseEnv.CODEX_HOME = cocodeWin.codexHome;`);
  fs.writeFileSync(file, src);
  return true;
}

function applyShell(dir, backup) {
  let changed = 0;
  let seen = 0;
  for (const name of fs.readdirSync(dir).filter((f) => /^chunk-.*\.js$/.test(f))) {
    const file = path.join(dir, name);
    const before = fs.readFileSync(file, 'utf-8');
    if (!before.includes('let { executable, argsPrefix, shell } = getShellConfiguration();')) continue;
    seen++;
    if (patchShell(file)) {
      if (backup) fs.writeFileSync(`${file}.bak-cocode-win`, before, { mode: 0o644 });
      changed++;
    }
  }
  if (!seen) throw new Error('no Gemini CLI shell-execution chunk found');
  return changed;
}

/*
 * No silent context loss.
 *
 * Gemini CLI masks older tool outputs on every turn once they pass ~50K tokens
 * (ToolOutputMaskingService): the output is moved to a file and the history
 * keeps a placeholder. Its thresholds are not settings (only remote experiment
 * flags), so the user's compaction point in CoCode was not the only place the
 * context shrank. CoCode compacts Gemini only where the user set it, so the
 * service is turned off unless COCODE_GEMINI_TOOL_MASKING=1.
 */
const MASK_MARK = 'COCODE_GEMINI_TOOL_MASKING';
const MASK_HEAD = /(var ToolOutputMaskingService = class \{\n  async mask\((\w+), (\w+)\) \{\n)/;

function patchMasking(file) {
  let src = fs.readFileSync(file, 'utf-8');
  if (src.includes(MASK_MARK)) return false;
  const m = MASK_HEAD.exec(src);
  if (!m) return null;
  src = src.replace(MASK_HEAD, `$1    if (process.env.${MASK_MARK} !== "1") {\n      return { newHistory: $2, maskedCount: 0, tokensSaved: 0 };\n    }\n`);
  fs.writeFileSync(file, src);
  return true;
}

function applyMasking(dir) {
  let changed = 0;
  let seen = 0;
  for (const name of fs.readdirSync(dir).filter((f) => /\.js$/.test(f))) {
    const file = path.join(dir, name);
    const text = fs.readFileSync(file, 'utf-8');
    if (!text.includes('var ToolOutputMaskingService = class')) continue;
    seen++;
    const r = patchMasking(file);
    if (r === null) throw new Error(`${name}: ToolOutputMaskingService.mask anchor not found`);
    if (r) changed++;
  }
  // A bundle without the service (older Gemini CLI, test fixtures) has nothing
  // to turn off; a bundle that has it but no longer matches the anchor fails above.
  return { changed, seen };
}

/*
 * A thought without a subject rendered as "**undefined**" in the ACP stream
 * (seen with the gateway's thought summaries). Keep the subject line only when
 * there is one.
 */
const THOUGHT = /const thoughtText = `\*\*\$\{([\w.]+)\.subject\}\*\*\n\$\{\1\.description\}`;/g;

function patchThoughts(file) {
  const src = fs.readFileSync(file, 'utf-8');
  const next = src.replace(THOUGHT, (_, v) => `const thoughtText = ${v}.subject ? \`**\${${v}.subject}**\\n\${${v}.description}\` : ${v}.description;`);
  if (next === src) return false;
  fs.writeFileSync(file, next);
  return true;
}

/*
 * Gemini 3 tool definitions for CoCode's model ids.
 *
 * getToolFamily picks GEMINI_3_SET only for ids matching /^gemini-3/ — case
 * sensitive — so CoCode's "Gemini-3.8-flash" got the legacy definitions. Those
 * lack the Gemini 3 guidance ("use replace for targeted edits to large files to
 * minimize token usage", read_file start_line/end_line), and the model rewrote
 * whole files with write_file. Only the tool family is made case-insensitive;
 * model routing and fallback chains keep the original check.
 */
const FAMILY_MARK = 'cocodeToolFamily';
const FAMILY_HEAD = `function getToolFamily(modelId) {
  if (!modelId) {
    return "default-legacy";
  }
  if (isGemini3Model(modelId)) {`;

function patchToolFamily(file) {
  const src = fs.readFileSync(file, 'utf-8');
  if (src.includes(FAMILY_MARK)) return false;
  if (!src.includes(FAMILY_HEAD)) return null;
  fs.writeFileSync(file, src.replace(FAMILY_HEAD, `function getToolFamily(modelId) {
  if (!modelId) {
    return "default-legacy";
  }
  const ${FAMILY_MARK} = String(modelId).toLowerCase();
  if (isGemini3Model(modelId) || isGemini3Model(${FAMILY_MARK})) {`));
  return true;
}

function applyToolFamily(dir) {
  let changed = 0;
  let seen = 0;
  for (const name of fs.readdirSync(dir).filter((f) => /\.js$/.test(f))) {
    const file = path.join(dir, name);
    if (!fs.readFileSync(file, 'utf-8').includes('function getToolFamily(modelId)')) continue;
    seen++;
    const r = patchToolFamily(file);
    if (r === null) throw new Error(`${name}: getToolFamily anchor not found`);
    if (r) changed++;
  }
  return { changed, seen };
}

/** Features this copy of Gemini CLI has been patched with; read by CoCode at run time. */
function writeMarker(dir, extra = {}) {
  fs.writeFileSync(path.join(dir, 'cocode-patches.json'), `${JSON.stringify({ inject: true, winSandbox: 1, ...extra })}\n`);
}

function patchCostSession(dir) {
  const mark = 'x-cocode-cost-session';
  const anchor = '      const httpOptions = { headers };\n      if (baseUrl) {';
  const replacement = `      if (sessionId && baseUrl && baseUrl === process.env.COCODE_GEMINI_COST_ORIGIN) {
        headers["${mark}"] = sessionId;
      }
${anchor}`;
  let seen = 0;
  for (const name of fs.readdirSync(dir).filter((f) => /^chunk-.*\.js$/.test(f))) {
    const file = path.join(dir, name);
    const src = fs.readFileSync(file, 'utf-8');
    if (!src.includes('async function createContentGenerator(config2, gcConfig, sessionId)')) continue;
    if (!src.includes(mark)) {
      if (src.split(anchor).length !== 2) throw new Error(`${name}: Gemini cost session anchor is not unique`);
      fs.writeFileSync(file, src.replace(anchor, replacement));
    }
    seen++;
  }
  if (!seen) throw new Error('no Gemini CLI content generator was patched');
}

function patchStreamRetry(dir, required) {
  const marker = 'cocodeStreamRetry';
  let core = 0;
  let acp = 0;
  for (const name of fs.readdirSync(dir).filter((name) => /^(gemini-|chunk-).*\.js$/.test(name))) {
    const file = path.join(dir, name);
    const src = fs.readFileSync(file, 'utf-8');
    const classifier = /^(function isRetryableError\((\w+), retryFetchErrors\) \{\n)/m;
    if (classifier.test(src)) {
      core++;
      if (!src.includes(marker)) fs.writeFileSync(file, src.replace(classifier, (_, head, error) => `${head}  // cocodeStreamRetry: fetch uses this TypeError when the response body breaks mid-stream.
  if (${error} instanceof TypeError && ${error}.message.toLowerCase() === "terminated") return true;
`));
    }
    if (!src.includes('const buildPromptResponse = (stopReason) => (') || !src.includes('var Session = class')) continue;
    acp++;
    if (src.includes(marker)) continue;
    const switchHead = /^          switch \(event\.type\) \{\n(            case (?:GeminiEventType\.Content|"content" \/\* Content \*\/): \{)/m;
    const sampleHead = `                  sessionUpdate: "usage_update",
                  used: turnInputTokens + turnOutputTokens,`;
    if (Array.from(src.matchAll(new RegExp(switchHead, 'gm'))).length !== 1 || src.split(sampleHead).length !== 2) {
      throw new Error(`${name}: Gemini ACP retry/usage anchor is not unique`);
    }
    fs.writeFileSync(file, src.replace(switchHead, (_, contentCase) => `          switch (event.type) {
            case "retry": {
              toolCallRequests.length = 0;
              turnInputTokens = turnOutputTokens = turnCachedTokens = turnThoughtTokens = 0;
              await this.sendUpdate({
                sessionUpdate: "agent_thought_chunk",
                content: { type: "text", text: "" },
                _meta: { cocodeStreamRetry: true }
              });
              break;
            }
${contentCase}`).replace(sampleHead, `${sampleHead}
                  _meta: { cocodeUsage: {
                    inputTokens: totalInputTokens + turnInputTokens,
                    outputTokens: totalOutputTokens + turnOutputTokens,
                    cachedReadTokens: totalCachedTokens + turnCachedTokens,
                    thoughtTokens: totalThoughtTokens + turnThoughtTokens
                  } },`));
  }
  if ((required || core || acp) && (!core || !acp)) throw new Error('no Gemini CLI stream retry classifier or ACP handler was patched');
  return Boolean(core && acp);
}

function replaceOnce(src, anchor, replacement, name) {
  if (src.split(anchor).length !== 2) throw new Error(`${name}: Gemini stream patch anchor is not unique`);
  return src.replace(anchor, () => replacement);
}

// The bundled SDK assumes every event starts with literal "data: ". Real SSE
// can carry comments, metadata, multiline data and an optional space after
// the colon. An unrecognised frame blocks all following chunks in the SDK.
function patchStreamProtocol(dir, required) {
  const readerMark = 'cocodeSseBoundary';
  const sdkAnchor = 'var responseLineRE = /^\\s*data: (.*)(?:\\n\\n|\\r\\r|\\r\\n\\r\\n)/;';
  const acpMark = 'cocodeGeminiStream';
  let readers = 0;
  let handlers = 0;
  for (const name of fs.readdirSync(dir).filter((name) => /^(gemini-|chunk-).*\.js$/.test(name))) {
    const file = path.join(dir, name);
    const before = fs.readFileSync(file, 'utf8');
    let src = before;
    if (src.includes(readerMark) || src.includes(sdkAnchor)) {
      readers++;
      if (!src.includes(readerMark)) {
        const start = '          const chunkString = decoder.decode(value, { stream: true });\n          try {\n            const chunkJson = JSON.parse(chunkString);';
        const end = '\n        }\n      } finally {\n        reader.releaseLock();';
        const from = src.indexOf(start, src.indexOf(sdkAnchor));
        const to = src.indexOf(end, from);
        if (from < 0 || to < 0 || !src.slice(from, to).includes('buffer.match(responseLineRE)')) {
          throw new Error(`${name}: Gemini SDK stream reader anchor not found`);
        }
        src = src.slice(0, from) + String.raw`          const chunkString = decoder.decode(value, { stream: true });
          // Keep accepting standalone JSON errors as well as framed errors.
          if (!buffer && chunkString.trimStart().startsWith("{")) {
            cocodeCheckGeminiSseError(chunkString);
          }
          const cocodeSseBoundary = /\r\n\r\n|\r\n\n|\n\r\n|\n\n|\r\r/g;
          cocodeSseBoundary.lastIndex = Math.max(0, buffer.length - 3);
          buffer += chunkString;
          let eventStart = 0;
          let boundary;
          while ((boundary = cocodeSseBoundary.exec(buffer))) {
            const frame = buffer.slice(eventStart, boundary.index);
            eventStart = cocodeSseBoundary.lastIndex;
            const data = frame.split(/\r\n|\n|\r/)
              .filter((line) => line === "data" || line.startsWith("data:"))
              .map((line) => line.slice(5).replace(/^ /, "")).join("\n");
            if (!data.trim()) continue;
            if (data.trim() === "[DONE]") {
              yield __await(reader.cancel().catch(() => {}));
              return;
            }
            cocodeCheckGeminiSseError(data);
            const partialResponse = new Response(data, {
              headers: response.headers,
              status: response.status,
              statusText: response.statusText
            });
            yield yield __await(new HttpResponse(partialResponse));
          }
          buffer = buffer.slice(eventStart);` + src.slice(to);
        src = replaceOnce(src, sdkAnchor, `function cocodeCheckGeminiSseError(payload) {
  let doc;
  try { doc = JSON.parse(payload); } catch { return; }
  const error = doc?.error;
  if (!error || typeof error !== "object") return;
  const filtered = [error.code, error.type].some((kind) => kind === "content_filter" || kind === "safety_limit_exceeded");
  const code = Number(error.code);
  const status = filtered ? 400 : Number.isInteger(code) && code >= 400 && code < 600 ? code : 502;
  throw new ApiError({
    message: typeof error.message === "string" ? error.message : "Gemini upstream stream failed",
    status
  });
}`, name);
      }
    }
    if (src.includes('const buildPromptResponse = (stopReason) => (') && src.includes('var Session = class')) {
      handlers++;
      if (!src.includes(acpMark)) {
        const anchor = '          switch (event.type) {\n            case "retry": {';
        src = replaceOnce(src, anchor, `          switch (event.type) {
            case "invalid_stream":
              throw new RequestError(502, "Gemini returned an invalid stream after retries.", {
                ${acpMark}: event.value.type
              });
            case "retry": {`, name);
        src = replaceOnce(src,
          '          return buildPromptResponse("end_turn");\n        }\n        throw new RequestError(',
          `          throw new RequestError(502, "Gemini returned an invalid stream after retries.", {
            ${acpMark}: error.type
          });
        }
        throw new RequestError(`, name);
      }
    }
    if (src !== before) fs.writeFileSync(file, src);
  }
  if ((required || readers || handlers) && (!readers || !handlers)) {
    throw new Error('no Gemini CLI SSE reader or invalid-stream handler was patched');
  }
  return Boolean(readers && handlers);
}

// ACP loads the real model history. CoCode renders its own persisted
// transcript, so a second (asynchronous) history stream is not a live update.
function patchManagedSessions(dir) {
  const mark = 'COCODE_GEMINI_MANAGED_SESSION';
  let seen = 0;
  for (const name of fs.readdirSync(dir).filter((f) => /^gemini-.*\.js$/.test(f))) {
    const file = path.join(dir, name);
    let src = fs.readFileSync(file, 'utf8');
    if (!src.includes('const buildPromptResponse = (stopReason) => (') || !src.includes('var Session = class')) continue;
    seen++;
    if (src.includes(mark)) continue;
    const replay = `      session.streamHistory(messages).catch((err) => {
        debugLogger.error(\`Error streaming history: \${err}\`);
      });`;
    src = replaceOnce(src, replay, `      if (process.env.${mark} !== "1") {
  ${replay.replaceAll('\n', '\n  ')}
      }`, name);
    const usage = '        totalTokens: totalInputTokens + totalOutputTokens\n      },\n      _meta: {';
    src = replaceOnce(src, usage, `${usage}
        ...(process.env.${mark} === "1" && cocodeHeapPressure() ? { cocodeRecycleWhenIdle: true } : {}),`, name);
    src = `import { getHeapStatistics as cocodeHeapStatistics } from "node:v8";
function cocodeHeapPressure() {
  const heap = cocodeHeapStatistics();
  return heap.used_heap_size >= heap.heap_size_limit * 0.7;
}
${src}`;
    fs.writeFileSync(file, src);
  }
  if (!seen) throw new Error('no Gemini CLI managed session handler was patched');
}

function patchSessionModelRouting(dir) {
  const { HELPER_MODELS, isGeminiModel } = require('../src/main/gemini-engine/runtime.cjs');
  let acp = 0;
  let core = 0;
  for (const name of fs.readdirSync(dir).filter((f) => /^(gemini-|chunk-).*\.js$/.test(f))) {
    const file = path.join(dir, name);
    const before = fs.readFileSync(file, 'utf8');
    let src = before;
    if (src.includes('var Session = class') && src.includes('const buildPromptResponse = (stopReason) => (')) {
      acp++;
      if (!src.includes('cocodeSessionModel')) {
        const anchor = '  setModel(modelId) {\n    this.context.config.setModel(modelId);';
        src = replaceOnce(src, anchor, `  setModel(modelId) {
    if (process.env.COCODE_GEMINI_MANAGED_SESSION === "1") {
      const isGeminiModel = ${isGeminiModel.toString()};
      this.context.config.modelConfigService.cocodeSessionModel = isGeminiModel(modelId)
        ? modelId.trim().replace(/--cocode-effort-(?:low|medium|high|xhigh)$/i, "")
        : "";
    }
    this.context.config.setModel(modelId);`, name);
      }
    }
    if (src.includes('var ModelConfigService = class')) {
      core++;
      if (!src.includes('cocodeSessionModel')) {
        src = replaceOnce(src, 'var ModelConfigService = class',
          `const cocodeHelperModels = new Set(${JSON.stringify(HELPER_MODELS)});
var ModelConfigService = class`, name);
        const anchor = `    const allOverrides = [
      ...overrides,
      ...customOverrides,
      ...this.runtimeOverrides
    ];`;
        // Each ACP session owns a ModelConfigService. Keep helper generation
        // settings, changing only the target, after the alias resolves.
        src = replaceOnce(src, anchor, `    const isCocodeHelper = (model) => cocodeHelperModels.has(String(model || "").toLowerCase());
    const cocodeRouteHelper = this.cocodeSessionModel && !context2.isChatModel &&
      (isCocodeHelper(context2.model) || isCocodeHelper(baseModel));
    const allOverrides = [
      ...overrides,
      ...(this.cocodeSessionModel ? customOverrides.filter(
        (rule) => !(isCocodeHelper(rule.match?.model) && Object.keys(rule.match).length === 1 && rule.modelConfig?.model)
      ) : customOverrides),
      ...this.runtimeOverrides
    ];`, name);
        src = replaceOnce(src, '      model: currentConfig.model,\n      generateContentConfig: currentConfig.generateContentConfig ?? {}',
          `      model: cocodeRouteHelper ? this.cocodeSessionModel : currentConfig.model,
      generateContentConfig: currentConfig.generateContentConfig ?? {}`, name);
      }
    }
    if (src !== before) fs.writeFileSync(file, src);
  }
  if (!acp || !core) throw new Error('no Gemini CLI session model binding or helper router was patched');
}

/*
 * Context-window overflow false positives.
 *
 * GeminiClient compares the next request against
 * `tokenLimit - chat.getLastPromptTokenCount()`. On a long session that counter
 * can keep an aggregate or stale value far above the model limit; every new
 * prompt then gets ContextWindowWillOverflow and CoCode shows it as
 * "Gemini 达到单次输出上限". Keep a real estimate of the current history and
 * fall back to it when the stored counter is impossible.
 */
const OVERFLOW_OLD = '    const remainingTokenCount = tokenLimit(modelForLimitCheck) - this.getChat().getLastPromptTokenCount();';
const OVERFLOW_NEW = `    const historyTokenCount = estimateTokenCountSync(this.getChat().getHistory().flatMap((c4) => c4.parts || []));
    const lastPromptTokenCount = this.getChat().getLastPromptTokenCount();
    const contextTokenCount = lastPromptTokenCount > tokenLimit(modelForLimitCheck)
      ? historyTokenCount
      : Math.max(lastPromptTokenCount, historyTokenCount);
    const remainingTokenCount = Math.max(0, tokenLimit(modelForLimitCheck) - contextTokenCount);`;

function alreadyHasOverflowGuard(src) {
  return src.includes('const historyTokenCount = estimateTokenCountSync(')
    && src.includes('const contextTokenCount = lastPromptTokenCount > tokenLimit(modelForLimitCheck)');
}

function patchContextOverflow(dir) {
  let changed = 0;
  let seen = 0;
  for (const name of fs.readdirSync(dir).filter((f) => /^(chunk-|gemini-).*\.js$/.test(f))) {
    const file = path.join(dir, name);
    const src = fs.readFileSync(file, 'utf-8');
    if (alreadyHasOverflowGuard(src)) { seen++; continue; }
    if (!src.includes(OVERFLOW_OLD)) continue;
    seen++;
    if (src.split(OVERFLOW_OLD).length !== 2) throw new Error(`${name}: context overflow anchor is not unique`);
    fs.writeFileSync(file, src.replace(OVERFLOW_OLD, OVERFLOW_NEW));
    changed++;
  }
  if (!seen) throw new Error('no Gemini CLI context overflow guard was patched');
  return { changed, seen };
}

function apply(dir, { backup = false, requireCostSession = false, requireStreamRetry = false } = {}) {
  const contextChanges = require('../src/main/gemini-engine/subagent-context.cjs').patchSubagentContext(dir, { required: false });
  const subagentChanges = require('../src/main/gemini-engine/subagent-limit.cjs').patchSubagentLimit(dir, { required: false });
  const overflow = patchContextOverflow(dir);
  const masking = applyMasking(dir);
  const family = applyToolFamily(dir);
  const shellChanged = applyShell(dir, backup) + masking.changed + family.changed;
  if (requireCostSession) patchCostSession(dir);
  const streamRetry = patchStreamRetry(dir, requireStreamRetry);
  const streamProtocol = streamRetry && patchStreamProtocol(dir, requireStreamRetry);
  if (streamProtocol) {
    patchManagedSessions(dir);
    patchSessionModelRouting(dir);
    require('./patch-gemini-shell-jobs.cjs').patchShellJobs(dir);
  }
  for (const name of fs.readdirSync(dir).filter((f) => /^gemini-.*\.js$/.test(f))) patchThoughts(path.join(dir, name));
  const files = fs.readdirSync(dir).filter((f) => /^gemini-.*\.js$/.test(f));
  let changed = 0;
  for (const name of files) {
    const file = path.join(dir, name);
    const before = fs.readFileSync(file, 'utf-8');
    if (!patchFile(file)) continue;
    if (backup) fs.writeFileSync(`${file}.bak-cocode-acp`, before, { mode: 0o644 });
    changed++;
  }
  if (!changed) {
    const any = files.some((f) => fs.readFileSync(path.join(dir, f), 'utf-8').includes(MARK));
    if (!any) throw new Error('no Gemini CLI ACP bundle was patched');
  }
  const fork = require('./patch-gemini-fork.cjs').patchSessionFork(dir, requireStreamRetry);
  writeMarker(dir, { ...(overflow.seen ? { contextOverflowFix: 1 } : {}), ...(masking.seen ? { noToolMasking: 1 } : {}), ...(family.seen ? { toolFamily: 1 } : {}), thoughtFormat: 1, ...(streamRetry ? { streamRetry: 1 } : {}), ...(streamProtocol ? { streamProtocol: 1, managedSessions: 1, sessionModelRouting: 1, shellJobs: 1 } : {}), ...(fork ? { sessionFork: 1 } : {}) });
  return changed + shellChanged + subagentChanges + contextChanges + overflow.changed;
}

if (require.main === module) {
  const dir = process.argv[2];
  if (!dir) {
    console.error('usage: patch-gemini-acp.cjs <gemini-cli-directory> [--backup]');
    process.exit(2);
  }
  try {
    const n = apply(dir, { backup: process.argv.includes('--backup') });
    console.log(`patched ${n} Gemini CLI bundle(s)`);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}

module.exports = { apply, MARK };
