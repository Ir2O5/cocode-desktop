'use strict';

const { execFile } = require('child_process');
const { EventEmitter } = require('events');
const { CodexAppServer } = require('./codex-client.cjs');
const fs = require('fs');
const path = require('path');
const { CODEX_HOME, findCodexBinary, codexToolPath, resourceDir } = require('./paths.cjs');
const { disabledSkillNames } = require('./skills.cjs');
const { QUEUE_DIR } = require('./render-queue.cjs');
const { BACKGROUND_DIR } = require('./claude-engine/runtime.cjs');
const { writeCodexConfig, ENV_API_KEY, ENV_ACCOUNT_KEY } = require('./codex-config.cjs');
const { loadSettings, updateSettings, resolveSubagentModel, getApiKey, getSearchKey } = require('./settings.cjs');
const { listProjects } = require('./projects.cjs');
const { readCatalogSlugs, readCatalogOptions, writeCatalog, promptSignature } = require('./model-catalog.cjs');
const screenControl = require('./screen-control.cjs');
const nodeRuntime = require('./node-runtime.cjs');
const { looksRepeated, REPEAT_WINDOW } = require('./repeat-guard.cjs');
const { extraSkillRoots, skillBallRoot, skillWritableRoots, skillInventorySignature } = require('./skill-sources.cjs');
const { renderToml: renderHooksToml } = require('./hooks.cjs');
const eventLog = require('./event-log.cjs');

function portAnswers(port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const sock = require('net').connect({ host: '127.0.0.1', port });
    const done = (ok) => { sock.destroy(); resolve(ok); };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

/**
 * GUI apps on macOS/Linux start with a minimal PATH, so tools installed through
 * Homebrew, nvm, pyenv… would be invisible to the agent's shell. Resolve the PATH a
 * login shell would see, once.
 */
let loginPathPromise = null;
function resolveLoginShellPath() {
  if (process.platform === 'win32') return Promise.resolve(null);
  if (!loginPathPromise) {
    loginPathPromise = new Promise((resolve) => {
      const shell = process.env.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash');
      const marker = '__CODEX_AGENT_PATH__';
      execFile(shell, ['-ilc', `printf '${marker}%s${marker}' "$PATH"`], { timeout: 5000, env: process.env }, (err, stdout) => {
        const m = !err && String(stdout).match(new RegExp(`${marker}(.*)${marker}`));
        nodeRuntime.setLoginPath(m ? m[1] : null);
        resolve(m ? m[1] : null);
      });
    });
  }
  return loginPathPromise;
}

/**
 * Owns the codex app-server process. Restarts are deferred while a turn is running so
 * changing provider settings never kills in-flight work.
 *
 * Events: 'state' (state), 'notification' (method, params), 'serverRequest' (id, method, params)
 */
class Engine extends EventEmitter {
  constructor({ app, accountManager, gatewayProxy, apiProxy = null, nativeTools, extraServers = () => [], isUpdating = () => false }) {
    super();
    this.app = app;
    this.isUpdating = isUpdating;
    this.requestsInFlight = 0;
    this._catalogSync = null;
    // More built-in MCP servers owned by main.cjs (DSH plugin tools).
    this.extraServers = extraServers;
    this.accountManager = accountManager;
    this.gatewayProxy = gatewayProxy;
    // API-key mode goes through a loopback proxy too, so third-party endpoints get
    // the same tool-shape adaptation (MCP tools) as the account gateway.
    this.apiProxy = apiProxy;
    this.nativeTools = nativeTools;
    this.client = null;
    this.state = { status: 'stopped', error: null, userAgent: null, codexHome: CODEX_HOME };
    this.activeTurns = new Map(); // threadId -> turnId
    this.repeatBuf = new Map(); // threadId -> last REPEAT_WINDOW chars of streamed text
    this.repeatHits = new Map(); // turnId -> repeat-guard hit that interrupted it
    this.restartPending = false;
    this.startRequests = 0;
    this.awaitingTurnStart = new Map();
    this.starting = null;
    this.stderrTail = '';
  }

  /** Resolve the user's login-shell PATH (also tells node-runtime what the machine already has). */
  resolveLoginPath() {
    return resolveLoginShellPath();
  }

  /** Regenerate CODEX_HOME/config.toml; new threads pick it up without a restart. */
  writeConfig() {
    const settings = loadSettings();
    writeCodexConfig(settings, {
      accountGatewayUrl: this.gatewayProxy.baseUrl,
      apiGatewayUrl: this.apiProxy ? this.apiProxy.baseUrl : null,
      projects: listProjects(),
      catalogPath: this.catalogPath,
      // BACKGROUND_DIR: `bgjob` records its jobs there for the app's background panel.
      // The skill activation root lets the coordinator mount a skill in 默认权限.
      writableRoots: [QUEUE_DIR, BACKGROUND_DIR, ...skillWritableRoots(settings)],
      // 只读 writes nothing the user keeps; `bgjob` records and temp files only.
      readOnlyWritable: [BACKGROUND_DIR, require('os').tmpdir()],
      disabledSkills: disabledSkillNames(resourceDir(this.app, 'skills')),
      // Built-in servers next to the user's connectors. Web search stays a shell
      // command (`websearch`, see tools/): every model already has exec_command,
      // so it works even on channels the tool-shape adapter does not cover.
      extraMcpServers: [screenControl.mcpServer(settings), ...this.extraServers(settings)].filter(Boolean),
      hooksToml: renderHooksToml(settings, this.app)
    });
  }

  /** Skill roots codex should scan: the app bundle plus the user's external folder. */
  skillRoots() {
    return extraSkillRoots(resourceDir(this.app, 'skills'), loadSettings());
  }

  /** Apply a changed external skill folder to the running app-server. */
  async setSkillRoots() {
    const client = this.client;
    if (!client) return false;
    const roots = this.skillRoots();
    await client.request('skills/extraRoots/set', { extraRoots: roots }, 10000);
    await client.request('skills/list', { forceReload: true }, 20000).catch(() => {});
    this._skillBallActive = Boolean(skillBallRoot(loadSettings()));
    this._skillSignature = this._skillInventory(roots);
    return true;
  }

  /** What codex discovers: its own skills folder plus the extra roots. */
  _skillInventory(roots = this.skillRoots()) {
    return skillInventorySignature([path.join(CODEX_HOME, 'skills'), ...roots]);
  }

  /**
   * Skills may change between turns without the app knowing: the coordinator
   * mounts one, or the user edits, adds or removes folders by hand or switches
   * the external folder. Re-register only when the inventory actually changed.
   */
  async _refreshSkillsIfChanged() {
    let current;
    try { current = this._skillInventory(); } catch (_) { return; }
    if (current === this._skillSignature && !this._skillBallActive === !skillBallRoot(loadSettings())) return;
    await this.setSkillRoots().catch((err) => console.error('[skills] refresh failed:', err.message));
  }

  /**
   * 默认权限 turns carry their own writable roots, which replace config.toml's.
   * The app's own scratch folders must be in every such turn: `bgjob` keeps its
   * job store and logs in BACKGROUND_DIR, and auto-background runs every shell
   * call that is not a quick command through `bgjob run`. Without that root the
   * detached supervisor dies at its first log write, which the model sees as
   * "could not confirm startup".
   */
  _withWritableRoots(params) {
    const policy = params && params.sandboxPolicy;
    if (!policy || policy.type !== 'workspaceWrite') return params;
    const extra = [QUEUE_DIR, BACKGROUND_DIR, ...skillWritableRoots(loadSettings())];
    const writableRoots = [...new Set([...(policy.writableRoots || []), ...extra])];
    return { ...params, sandboxPolicy: { ...policy, writableRoots } };
  }

  /**
   * config.toml carries the loopback gateway's port, and the proxy picks a random
   * port on every launch. Anything else that rewrites the file (another build
   * started from the same home, a tool that regenerates the config) leaves codex
   * pointing at a port nobody listens on: every request then dies with
   * "Reconnecting... waiting for network" and never reaches the server
   * (observed 2026-10-31 02:10: config said :49445, proxy was on :61423).
   * Returns true when the file was stale and has been rewritten.
   */
  async heal({ restartIfFixed = false } = {}) {
    const settings = loadSettings();
    if (settings.authMode !== 'account') return false;
    const base = this.gatewayProxy.baseUrl;
    if (!base) return false;
    let text;
    try {
      text = fs.readFileSync(path.join(CODEX_HOME, 'config.toml'), 'utf-8');
    } catch (_) {
      return false;
    }
    if (text.includes(`base_url = "${base}"`)) return false;
    // Several builds can share one CODEX_HOME (test launches, a second profile).
    // If the address in the file still answers, another live instance owns it:
    // rewriting would make the two instances fight over the file forever.
    const m = text.match(/base_url\s*=\s*"http:\/\/127\.0\.0\.1:(\d+)\/v1"/);
    if (m && await portAnswers(Number(m[1]))) return false;
    console.warn(`[engine] config.toml no longer points at the local gateway ${base}; rewriting`);
    this.writeConfig();
    if (restartIfFixed) await this.restart({ force: true }).catch((err) => console.error('[engine] restart after heal failed:', err.message));
    return true;
  }

  /**
   * Make sure every model the user can pick is in the model catalog with the
   * configured context window. codex reads the catalog only at startup, so a change
   * restarts the engine (after running turns finish).
   *
   * A background refresh and a turn/start can ask at the same time; serialize
   * them and share the promise when both want the same list so the engine is
   * never restarted twice for one change.
   */
  syncCatalog(slugs, rows = slugs) {
    const key = JSON.stringify(rows);
    if (this._catalogSync && this._catalogSync.key === key) return this._catalogSync.promise;
    const prev = this._catalogSync ? this._catalogSync.promise.catch(() => {}) : Promise.resolve();
    const promise = prev.then(() => this._syncCatalog(slugs, rows));
    const entry = { key, promise };
    this._catalogSync = entry;
    promise.finally(() => { if (this._catalogSync === entry) this._catalogSync = null; }).catch(() => {});
    return promise;
  }

  async _syncCatalog(slugs, rows) {
    const settings = loadSettings();
    if (!settings.authMode) return;
    const known = readCatalogSlugs();
    // When we have a fresh list from the provider, it *is* the truth: models the
    // admin disabled must disappear from the picker, otherwise the user can select
    // something the gateway will reject with model_unavailable. With no list
    // (startup before the first fetch, or an offline launch) keep what we have
    // rather than wiping the catalog to a single entry.
    const base = require('./model-catalog.cjs').prioritizeSpawnModels(slugs && slugs.length ? slugs : known);
    if (slugs && slugs.length) require('./model-catalog.cjs').writeOfferedSlugs(slugs, rows);
    // A fresh provider list is the truth for the child model as well. If the
    // saved id is gone, inherit the current model instead of adding the id to the
    // catalog: a catalog entry makes codex treat it as available, so every spawn
    // would be rejected by the gateway instead of falling back.
    if (slugs && slugs.length) {
      const resolved = resolveSubagentModel(settings, slugs);
      if (resolved !== settings.subagentModel) {
        console.warn(`[catalog] sub-agent model ${settings.subagentModel} is no longer offered; inheriting the current model`);
        updateSettings({ subagentModel: '', subagentEffort: '' });
        settings.subagentModel = '';
        settings.subagentEffort = '';
      }
    }
    // The child model must exist in the catalog too: `spawn_agent` can only
    // override to a model the catalog advertises. Tier and custom-role models
    // are added only when the provider actually offered them, so a third-party
    // API is never asked for an id it does not have.
    const offered = require('./model-catalog.cjs').readOfferedModels();
    const offeredSet = new Set(offered.map((row) => row.id));
    const custom = require('./custom-agents.cjs');
    const roleModels = [
      ...custom.enabledAgents(),
      ...require('./subagent-tiers.cjs').resolveTierAgents(settings, offered, 'codex')
    ].flatMap((a) => [...Object.values(a.models || {}), a.model || ''])
      .filter((m) => m && (!slugs || !slugs.length || offeredSet.has(m)));
    const wanted = [...new Set([...base, settings.model, settings.subagentModel, ...roleModels].filter(Boolean))];
    const current = readCatalogOptions();
    const changed = wanted.length !== known.length
      || wanted.some((s, i) => known[i] !== s)
      || current.contextWindow !== settings.contextWindow
      || current.multiAgent !== settings.multiAgent
      // Prompt edits only reach the model through the catalog, and codex reads it
      // once at startup — so a changed prompt (or reasoning language) has to
      // rebuild and restart too.
      || current.promptHash !== promptSignature(settings, wanted);
    if (!changed) return;
    const built = writeCatalog(this.binary || findCodexBinary(this.app), wanted, settings);
    // A catalog that could not be built leaves the old one (or none) in place,
    // so the next model-list refresh sees "changed" again. Restarting anyway
    // turned that into a loop on Windows (2026-10-27): the engine bounced every
    // few seconds, the window flickered with "引擎启动中", and every new
    // conversation died before codex wrote its rollout ("no rollout found").
    // Keep the running engine; it still works with its current catalog.
    if (!built) return;
    this.catalogPath = built;
    this.writeConfig();
    await this.restart();
  }

  _setState(patch) {
    this.state = { ...this.state, ...patch };
    this.emit('state', this.state);
  }

  async _buildEnv(settings) {
    const env = { ...process.env, CODEX_HOME };
    delete env.OPENAI_API_KEY;
    delete env.ELECTRON_RUN_AS_NODE;
    // On Windows the variable is usually spelled "Path"; keep a single key.
    const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
    const loginPath = await resolveLoginShellPath();
    if (loginPath) env[pathKey] = loginPath;
    // codex-path/rg is the ripgrep build the official prompt expects. Put it
    // first so rg resolves before any older copy the user may have.
    const codexPath = codexToolPath(this.binary);
    if (codexPath) env[pathKey] = [codexPath, env[pathKey]].filter(Boolean).join(path.delimiter);
    // Office tools (`office`, `office-node`) run on this app's Electron binary.
    env[pathKey] = [path.join(resourceDir(this.app, 'office-runtime'), 'bin'), env[pathKey]].filter(Boolean).join(path.delimiter);
    // `websearch` lives here: a shell command, so every model can reach it.
    env[pathKey] = [path.join(resourceDir(this.app, 'tools'), 'bin'), env[pathKey]].filter(Boolean).join(path.delimiter);
    // Native agent tools (Qwen, Kimi, Gemini, etc.) downloaded by user are available directly in PATH
    if (this.nativeTools && typeof this.nativeTools.binDirs === "function") {
      const toolDirs = this.nativeTools.binDirs();
      if (toolDirs.length) env[pathKey] = [...toolDirs, env[pathKey]].filter(Boolean).join(path.delimiter);
    }
    env.CODEXAGENT_ELECTRON = process.execPath;
    env.CODEXAGENT_RENDER_QUEUE = QUEUE_DIR;
    // One job store for every engine: `bgjob` (codex, Gemini) and bash_background (Claude).
    env.COCODE_BG_DIR = BACKGROUND_DIR;
    // A writable root that does not exist yet is not a root the sandbox can grant.
    fs.mkdirSync(BACKGROUND_DIR, { recursive: true });
    if (!this.app.isPackaged) env.CODEXAGENT_APP_DIR = this.app.getAppPath();
    if (settings.authMode === 'apiKey') env[ENV_API_KEY] = this.apiProxy && this.apiProxy.baseUrl ? this.apiProxy.localKey : (getApiKey() || 'none');
    if (settings.authMode === 'account') env[ENV_ACCOUNT_KEY] = this.gatewayProxy.localKey;
    // 登录用户的在线搜索：websearch 只连本地回环网关（随时可用、令牌不外流）；
    // 未登录或非账号模式不提供线上搜索，CLI 会直接回到 Bing。
    if (settings.authMode === 'account' && this.gatewayProxy && this.gatewayProxy.baseUrl) {
      env.COCODE_SEARCH_URL = `${this.gatewayProxy.baseUrl}/search`;
      env.COCODE_SEARCH_TOKEN = this.gatewayProxy.localKey;
    } else {
      delete env.COCODE_SEARCH_URL;
      delete env.COCODE_SEARCH_TOKEN;
    }
    // 用户自己的搜索 Key：变量名避开 Claude/Gemini baseEnv 对 *API_KEY 的清理。
    const searchCfg = settings.search || {};
    if (searchCfg.mode === 'own' && searchCfg.apiKeyEnc) {
      const key = getSearchKey(settings);
      if (key) {
        env.COCODE_SEARCH_PROVIDER = searchCfg.provider === 'deepseek' ? 'deepseek' : 'exa';
        env.COCODE_SEARCH_OWN_KEY = key;
      }
    } else {
      delete env.COCODE_SEARCH_PROVIDER;
      delete env.COCODE_SEARCH_OWN_KEY;
    }
    return env;
  }

  start() {
    if (this.starting) return this.starting;
    if (this.client && this.client.alive) return Promise.resolve();
    this.starting = this._start().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  async _start() {
    const startedAt = Date.now();
    const binary = findCodexBinary(this.app);
    if (!binary) {
      eventLog.log('engine', 'initialize-failed', { engine: 'codex', durationMs: 0, reason: 'startup-failure' });
      this._setState({ status: 'error', error: '找不到 codex 可执行文件，请重新安装应用。' });
      return;
    }
    const settings = loadSettings();
    this.binary = binary;
    if (settings.authMode === 'account') await this.gatewayProxy.start();
    if (settings.authMode === 'apiKey' && this.apiProxy) await this.apiProxy.start();
    this.catalogPath = settings.authMode
      ? writeCatalog(binary, [...readCatalogSlugs(), settings.model], settings)
      : null;
    this.writeConfig();

    this._setState({ status: 'starting', error: null });
    this.stderrTail = '';
    const client = new CodexAppServer({
      binary,
      env: await this._buildEnv(settings),
      cwd: CODEX_HOME,
      clientInfo: { name: 'codex_agent_desktop', title: 'CoCode', version: this.app.getVersion() }
    });
    this.client = client;
    this.activeTurns.clear();
    if (this.healTimer) clearInterval(this.healTimer);
    this.healTimer = setInterval(() => { this.heal().catch(() => {}); }, 15000);
    if (this.healTimer.unref) this.healTimer.unref();

    client.on('notification', (method, params) => {
      if (this.client === client) this._onNotification(method, params);
    });
    client.on('serverRequest', (id, method, params) => this.emit('serverRequest', id, method, params));
    client.on('stderr', (text) => {
      this.stderrTail = (this.stderrTail + text).slice(-4000);
    });
    client.on('exit', ({ code, signal }) => {
      if (this.client !== client) return;
      this.client = null;
      this._clearTurnHolds();
      const sessions = this.activeTurns.size;
      this.activeTurns.clear();
      const expected = this.state.status === 'stopping';
      eventLog.log('engine', 'exit', { engine: 'codex', code, signal, expected, sessions });
      this._setState({
        status: expected ? 'stopped' : 'error',
        error: expected ? null : `codex 进程意外退出 (code=${code}, signal=${signal})\n${this.stderrTail.slice(-1200)}`
      });
    });

    try {
      const init = await client.start();
      // Bundled office skills live outside CODEX_HOME (read-only app resources),
      // and an external folder is whatever agent the user pointed us at.
      await this.setSkillRoots()
        .catch((err) => console.error('[skills] could not register skill roots:', err.message));
      this._setState({ status: 'ready', userAgent: init.userAgent, codexHome: init.codexHome || CODEX_HOME });
      eventLog.log('engine', 'spawn', { engine: 'codex', pid: client.proc && client.proc.pid });
    } catch (err) {
      eventLog.log('engine', 'initialize-failed', {
        engine: 'codex',
        durationMs: Date.now() - startedAt,
        reason: /timeout|timed out/i.test(err.message || '') ? 'timeout' : 'startup-failure'
      });
      client.stop();
      if (this.client === client) this.client = null;
      this._setState({ status: 'error', error: `codex 启动失败：${err.message}\n${this.stderrTail.slice(-1200)}` });
    }
  }

  _onNotification(method, params) {
    if (method === 'turn/started' && params.turn) {
      this.activeTurns.set(params.threadId, params.turn.id);
      this._releaseTurnHold(params.threadId);
    } else if (method === 'turn/completed') {
      this.activeTurns.delete(params.threadId);
      this._releaseTurnHold(params.threadId);
      this.gatewayProxy.imageTurns?.active.delete(params.threadId);
      this.apiProxy?.imageTurns?.active.delete(params.threadId);
      this.repeatBuf.delete(params.threadId);
      const hit = params.turn && params.turn.id ? this.repeatHits.get(params.turn.id) : null;
      if (hit) {
        // Tell the renderer this stop was ours, not the user's: it may carry on once.
        params.turn.repeatLoop = { kind: hit.kind || 'unit', period: hit.period || null, chars: hit.unit.length, count: hit.count };
        this.repeatHits.delete(params.turn.id);
      }
      this._drainRestart();
    } else if (method === 'thread/deleted') {
      this._releaseTurnHold(params.threadId);
    } else if (
      method === 'item/agentMessage/delta' ||
      method === 'item/reasoning/textDelta' ||
      method === 'item/reasoning/summaryTextDelta'
    ) {
      this._watchRepeat(params);
    }
    this.emit('notification', method, params);
  }

  /**
   * A model that starts repeating one short phrase will keep going until the
   * output cap. Interrupt the turn once, rather than streaming the same line
   * for minutes; the renderer keeps what already arrived.
   */
  _watchRepeat(params) {
    const threadId = params && params.threadId;
    const delta = params && typeof params.delta === 'string' ? params.delta : '';
    if (!threadId || !delta) return;
    const next = ((this.repeatBuf.get(threadId) || '') + delta).slice(-REPEAT_WINDOW);
    this.repeatBuf.set(threadId, next);
    const hit = looksRepeated(next);
    if (!hit) return;
    const turnId = this.activeTurns.get(threadId);
    if (!turnId || this.repeatHits.has(turnId)) return;
    this.repeatHits.set(turnId, hit);
    const shape = hit.kind === 'cycle' ? `cycle of ${hit.period} sentences, ratio ${hit.ratio.toFixed(2)}` : (hit.kind || 'unit');
    console.warn(`[engine] repeated output (${shape}; ${hit.unit.length} chars x ${hit.count}); interrupting ${turnId}`);
    this.request('turn/interrupt', { threadId, turnId }, 15000).catch((err) => {
      console.error('[engine] repeat interrupt failed:', err.message);
    });
  }

  // Codex doesn't persist a new thread until its first turn. A catalog restart
  // between thread/start and turn/started would leave nothing to resume.
  _holdUntilTurnStart(id) {
    if (!id || this.activeTurns.has(id)) return;
    clearTimeout(this.awaitingTurnStart.get(id));
    // A cancelled composer or a thread opened without a prompt must not
    // block settings changes indefinitely.
    const timer = setTimeout(() => this._releaseTurnHold(id), 60000);
    timer.unref();
    this.awaitingTurnStart.set(id, timer);
  }

  _releaseTurnHold(id) {
    clearTimeout(this.awaitingTurnStart.get(id));
    if (this.awaitingTurnStart.delete(id)) this._drainRestart();
  }

  _clearTurnHolds() {
    for (const timer of this.awaitingTurnStart.values()) clearTimeout(timer);
    this.awaitingTurnStart.clear();
  }

  _restartBusy() {
    return this.activeTurns.size || this.startRequests || this.awaitingTurnStart.size;
  }

  _drainRestart() {
    if (!this.restartPending || this._restartBusy()) return;
    this.restartPending = false;
    setImmediate(() => this.restart().catch((err) => console.error('[engine] deferred restart:', err.message)));
  }

  /** Apply new provider settings. Waits for running turns unless `force`. */
  async restart({ force = false } = {}) {
    if (!force && this._restartBusy()) {
      this.restartPending = true;
      return { deferred: true };
    }
    // Several callers (login, catalog sync, settings) may restart at once; run the
    // restarts one after another so none kills a process another is initializing.
    this.restartChain = (this.restartChain || Promise.resolve()).catch(() => {}).then(async () => {
      if (this.starting) await this.starting.catch(() => {});
      // A send can begin while this restart is waiting behind another one.
      if (!force && this._restartBusy()) {
        this.restartPending = true;
        return { deferred: true };
      }
      this.restartPending = false;
      this.stop();
      await this.start();
      return { deferred: false };
    });
    return this.restartChain;
  }

  stop() {
    this._clearTurnHolds();
    if (this.healTimer) { clearInterval(this.healTimer); this.healTimer = null; }
    if (!this.client) return;
    this._setState({ status: 'stopping' });
    const client = this.client;
    this.client = null;
    client.stop();
    this.activeTurns.clear();
    this._setState({ status: 'stopped' });
  }

  async request(method, params, timeoutMs) {
    if (this.isUpdating?.(method)) throw new Error('正在重启以完成更新，请稍后重试');
    this.requestsInFlight = (this.requestsInFlight || 0) + 1;
    const starting = method === 'thread/start' || method === 'turn/start';
    if (starting) this.startRequests = (this.startRequests || 0) + 1;
    let clearImage;
    try {
      // A background catalog refresh may be restarting codex right now; wait
      // for it so this turn talks to the process that loaded the new list.
      if (starting && this.restartChain) await this.restartChain.catch(() => {});
      if (this.starting || !this.client || !this.client.alive) await this.start();
      if (!this.client) throw new Error(this.state.error || 'codex 未运行');
      // A new turn must never start against a stale gateway address.
      if (method === 'turn/start') {
        await this.heal().catch(() => {});
        await this.syncCatalog([]);
        // A coordinator may activate skills during the preceding turn.
        await this._refreshSkillsIfChanged();
        params = this._withWritableRoots(params);
        const { imageGeneration, ...clean } = params;
        const proxy = loadSettings().authMode === 'apiKey' ? this.apiProxy : this.gatewayProxy;
        if (imageGeneration && !proxy) throw new Error('生图选项需要通过本地网关发送。');
        clearImage = proxy?.imageTurns?.set(clean.threadId, clean.model, imageGeneration);
        params = clean;
      }
      if (this.isUpdating?.(method)) throw new Error('正在重启以完成更新，请稍后重试');
      const client = this.client;
      const result = await client.request(method, params, timeoutMs);
      if (client === this.client && method === 'thread/start') this._holdUntilTurnStart(result.thread?.id);
      // A successful start response can precede the turn/started notification
      // that normally keeps the process alive, including on existing threads.
      if (client === this.client && method === 'turn/start' && result?.turn?.status === 'inProgress') {
        this._holdUntilTurnStart(params.threadId);
      }
      return result;
    } catch (err) {
      clearImage?.();
      if (starting) eventLog.log('engine', 'start-failed', {
        engine: 'codex', method, thread: params?.threadId, code: err.code ?? null
      });
      throw err;
    } finally {
      this.requestsInFlight--;
      if (starting) {
        this.startRequests--;
        if (this.restartPending) this._drainRestart();
      }
    }
  }

  respond(id, result) {
    if (!this.client) return false;
    return this.client.respond(id, result);
  }

  respondError(id, code, message) {
    if (!this.client) return false;
    return this.client.respondError(id, code, message);
  }
}

module.exports = { Engine };
