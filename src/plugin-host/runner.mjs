// Runs one DeepSeek Harness plugin's back-end code (its package "main") for CoCode.
//
// Started by src/main/plugin-host.cjs inside codex's OS sandbox: no network,
// reads limited to this runner, the plugin's folder and the runtime, writes
// limited to the plugin's data folder (also HOME and TMPDIR here). It gives the
// plugin a DSH-shaped `ctx`:
//
//   ctx.on('session/event' | 'session/disposed', fn)   conversation activity, without message text
//   ctx.webServer.register({ kind, path, handler })    served to the plugin stage via cocode-plugin://
//   ctx.settings.register(ns, schema, { base })        persisted in the data folder
//   ctx.tools.register(def)                            exposed to the agent through CoCode's MCP bridge
//   ctx.systemPrompt.section / context({ name, text })  rendered when a conversation starts
//   ctx.credentials / userQuestions / commands          kept, asked and run by the app
//   ctx.agentPresets / sessionPersistence (read-only)  CoCode's single preset, the event stream
//   ctx.effect / inject / get / logger / timer / sessions (read-only)
//
// Which services exist comes from the app (`init.services`, see
// src/main/plugin-capabilities.cjs). A plugin whose `inject` requires one that
// is missing is not applied: the runner reports {t:'missing'} and exits. Reaching
// for a known DSH service at run time (`ctx.tools`, `ctx.get('llm')`) is
// reported once as {t:'want'}, so the settings page can say what is missing
// instead of only showing the TypeError that follows.
//
// Talks to the app with JSON lines: stdout carries only protocol messages (the
// plugin's own console output is moved to stderr), stdin carries the app's.
// Capabilities implemented in the app answer `call(cap, method, args)`.

import { register } from 'node:module'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { toJsonSchema, resultText } from './tool-schema.mjs'

const PLUGIN_DIR = process.env.COCODE_PLUGIN_DIR
const ENTRY = process.env.COCODE_PLUGIN_ENTRY
const DATA_DIR = process.env.COCODE_PLUGIN_DATA
// fileURLToPath, not URL.pathname: the latter keeps non-ASCII folder names percent-encoded.
const HERE = path.dirname(fileURLToPath(import.meta.url))

// ---- protocol ---------------------------------------------------------------

const rawWrite = process.stdout.write.bind(process.stdout)
const send = (msg) => rawWrite(JSON.stringify(msg) + '\n')
// Anything the plugin prints goes to stderr, never into the protocol stream.
process.stdout.write = (...args) => process.stderr.write(...args)
for (const k of ['log', 'info', 'debug']) console[k] = (...a) => console.error(...a)
globalThis.__cocodeHost = { send }

const log = (level, ...parts) => send({ t: 'log', level, msg: parts.map((p) => (p instanceof Error ? p.message : typeof p === 'string' ? p : safeJson(p))).join(' ').slice(0, 2000) })
function safeJson(v) {
  try { return JSON.stringify(v) } catch { return String(v) }
}

process.on('uncaughtException', (err) => log('error', 'uncaught', err))
process.on('unhandledRejection', (err) => log('error', 'unhandled', err))

// ---- calls into the app (capabilities) ----------------------------------------

const calls = new Map() // id -> { resolve, reject }
let callId = 1

/** Ask the app's side of a capability. Rejects with the app's error (code ENOCAP when absent). */
function call(cap, method, args = []) {
  const id = callId++
  return new Promise((resolve, reject) => {
    calls.set(id, { resolve, reject })
    send({ t: 'call', id, cap, method, args })
  })
}

function settle(m) {
  const c = calls.get(m.id)
  if (!c) return
  calls.delete(m.id)
  if (m.ok) c.resolve(m.value)
  else {
    const err = new Error((m.error && m.error.message) || 'call failed')
    err.code = m.error && m.error.code
    c.reject(err)
  }
}
globalThis.__cocodeHost.call = call

// ---- what the app provides ------------------------------------------------------

let provided = new Set()
let known = new Set()
const wanted = new Set()

/** A DSH service the plugin reached for and CoCode does not provide: say so once. */
function want(name) {
  if (typeof name !== 'string' || !name || provided.has(name) || wanted.has(name)) return
  wanted.add(name)
  send({ t: 'want', service: name })
}

/** Cordis `inject`: array (all required), { required, optional }, or { name: { required } }. */
function normalizeInject(inject) {
  const required = []
  const optional = []
  if (Array.isArray(inject)) required.push(...inject)
  else if (inject && typeof inject === 'object') {
    if (Array.isArray(inject.required) || Array.isArray(inject.optional)) {
      required.push(...(inject.required || []))
      optional.push(...(inject.optional || []))
    } else {
      for (const [k, v] of Object.entries(inject)) (v === false || (v && v.required === false) ? optional : required).push(k)
    }
  }
  const names = (list) => list.filter((s) => typeof s === 'string' && s && !s.startsWith('@'))
  return { required: names(required), optional: names(optional) }
}

register(pathToFileURL(path.join(HERE, 'hooks.mjs')), import.meta.url, {
  data: { pluginDir: fs.realpathSync(PLUGIN_DIR), shimDir: path.join(HERE, 'shims') }
})

// ---- events -----------------------------------------------------------------

const bus = new EventEmitter()
bus.setMaxListeners(100)
const sessions = new Map()

function on(name, fn) {
  const wrapped = (...args) => {
    try { fn(...args) } catch (err) { log('error', `listener for ${name} failed`, err) }
  }
  bus.on(name, wrapped)
  return () => bus.off(name, wrapped)
}

// ---- settings ---------------------------------------------------------------

const SETTINGS_FILE = path.join(DATA_DIR, 'cocode-settings.json')
let stored = {}
try { stored = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) } catch { stored = {} }

function settingsScope(ns, base) {
  const watchers = new Set()
  const current = () => ({ ...(base || {}), ...(stored[ns] || {}) })
  return {
    namespace: ns,
    describe: () => [{ ns, value: current(), user: stored[ns] || {} }],
    get: current,
    watch(fn) {
      watchers.add(fn)
      return () => watchers.delete(fn)
    },
    async update(patch) {
      stored[ns] = { ...(stored[ns] || {}), ...(patch || {}) }
      fs.writeFileSync(SETTINGS_FILE, JSON.stringify(stored, null, 2))
      const next = current()
      for (const fn of watchers) {
        try { fn(next) } catch (err) { log('warn', 'settings watcher failed', err) }
      }
    },
    dispose() { watchers.clear() }
  }
}

const settingsService = {
  register: (ns, _schema, opts) => settingsScope(String(ns), opts && opts.base),
  describe: () => Object.keys(stored).map((ns) => ({ ns, value: stored[ns], user: stored[ns] })),
  async update(ns, patch) { await settingsScope(String(ns), {}).update(patch) }
}

// ---- web server -------------------------------------------------------------

const routes = new Map() // path -> { kind, handler }
const requests = new Map() // id -> { req, res }

const webServer = {
  register({ kind, path: p, handler }) {
    if (typeof p !== 'string' || typeof handler !== 'function') throw new TypeError('webServer.register needs { path, handler }')
    const k = kind === 'prefix' ? 'prefix' : 'exact'
    routes.set(p, { kind: k, handler })
    send({ t: 'route', kind: k, path: p })
    return () => {
      routes.delete(p)
      send({ t: 'unroute', path: p })
    }
  }
}

/** A Node-style response that streams back to the app. */
function makeResponse(id) {
  const res = new EventEmitter()
  let started = false
  let ended = false
  const headers = {}
  const head = () => {
    if (started) return
    started = true
    send({ t: 'res', id, status: res.statusCode, headers })
  }
  Object.assign(res, {
    statusCode: 200,
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    destroy() {
      if (ended) return res
      ended = true
      res.destroyed = true
      send({ t: 'res-error', id })
      requests.delete(id)
      res.emit('close')
      return res
    },
    setHeader(k, v) { headers[String(k).toLowerCase()] = String(v); return res },
    getHeader: (k) => headers[String(k).toLowerCase()],
    removeHeader(k) { delete headers[String(k).toLowerCase()] },
    writeHead(status, h) {
      res.statusCode = status
      if (h && typeof h === 'object') for (const [k, v] of Object.entries(h)) headers[k.toLowerCase()] = String(v)
      head()
      res.headersSent = true
      return res
    },
    flushHeaders() { head(); res.headersSent = true },
    write(chunk, enc, cb) {
      if (ended) return false
      head()
      res.headersSent = true
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), typeof enc === 'string' ? enc : 'utf8')
      send({ t: 'chunk', id, data: buf.toString('base64') })
      if (typeof cb === 'function') cb()
      else if (typeof enc === 'function') enc()
      return true
    },
    end(chunk, enc, cb) {
      if (ended) return res
      if (chunk !== undefined && chunk !== null && typeof chunk !== 'function') res.write(chunk, enc)
      head()
      ended = true
      res.writableEnded = true
      send({ t: 'end', id })
      requests.delete(id)
      const done = typeof chunk === 'function' ? chunk : typeof enc === 'function' ? enc : cb
      if (typeof done === 'function') done()
      res.emit('finish')
      return res
    }
  })
  return res
}

function handleRequest(m) {
  const url = new URL(m.url, 'http://127.0.0.1')
  let route = routes.get(url.pathname)
  if (route && route.kind !== 'exact' && route.kind !== 'prefix') route = null
  if (!route) {
    for (const [p, r] of routes) if (r.kind === 'prefix' && (url.pathname === p || url.pathname.startsWith(p.endsWith('/') ? p : p + '/'))) route = r
  }
  const res = makeResponse(m.id)
  if (!route) {
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('not found')
    return
  }
  const body = m.body ? Buffer.from(m.body, 'base64') : null
  const req = Readable.from(body ? [body] : [])
  Object.assign(req, {
    method: m.method,
    url: url.pathname + url.search,
    headers: { ...(m.headers || {}), host: '127.0.0.1' },
    // Requests come from CoCode's own plugin page, the only client there is.
    socket: { remoteAddress: '127.0.0.1' },
    connection: { remoteAddress: '127.0.0.1' }
  })
  requests.set(m.id, { req, res })
  try {
    const out = route.handler(req, res)
    if (out && typeof out.catch === 'function') out.catch((err) => fail(err))
  } catch (err) {
    fail(err)
  }
  function fail(err) {
    log('error', `route ${url.pathname} failed`, err)
    if (!res.writableEnded) {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' })
      res.end('plugin error')
    }
  }
}

// ---- ctx --------------------------------------------------------------------

const disposers = []
const logger = {
  info: (...a) => log('info', ...a),
  debug: () => {},
  warn: (...a) => log('warn', ...a),
  error: (...a) => log('error', ...a)
}

// Cordis timer: every scheduler returns its own disposer, and whatever is still
// pending when the plugin stops is cleared.
const timers = new Set()
function schedule(set, clear, fn, ms) {
  const handle = set(() => {
    if (set === setTimeout) timers.delete(dispose)
    try { fn() } catch (err) { log('error', 'timer callback failed', err) }
  }, ms)
  const dispose = () => { clear(handle); timers.delete(dispose) }
  timers.add(dispose)
  return dispose
}
const timer = {
  setTimeout: (fn, ms) => schedule(setTimeout, clearTimeout, fn, ms),
  setInterval: (fn, ms) => schedule(setInterval, clearInterval, fn, ms),
  sleep: (ms) => new Promise((resolve) => schedule(setTimeout, clearTimeout, resolve, ms))
}
timer.timeout = timer.setTimeout
timer.interval = timer.setInterval
disposers.push(() => { for (const d of [...timers]) d() })

// ---- tools and system prompt ------------------------------------------------------
//
// The plugin's half: definitions and text functions stay here; the app learns
// names and schemas (call 'tools' / 'prompt') and asks back through `invoke`
// when the model calls a tool or a conversation starts.

const toolDefs = new Map() // name -> def
const promptSpecs = new Map() // `${sid}\0${name}` -> { sid, name, kind, order, text }
const quiet = (p) => p.catch((err) => log('warn', err.message))

const toolsService = {
  register(def) {
    const d = typeof def === 'function' ? def() : def
    if (!d || typeof d.name !== 'string' || !d.name || typeof d.execute !== 'function') throw new TypeError('tools.register needs { name, execute }')
    toolDefs.set(d.name, d)
    quiet(call('tools', 'register', [{ name: d.name, description: String(d.description || '').slice(0, 4000), inputSchema: toJsonSchema(d.parameters) }]))
    return () => {
      if (toolDefs.get(d.name) !== d) return
      toolDefs.delete(d.name)
      quiet(call('tools', 'unregister', [d.name]))
    }
  },
  get: (name) => toolDefs.get(name),
  list: () => [...toolDefs.values()],
  // DSH's `view()` answers { visible, restrictableNames } (dsh-fish narrows its
  // surface from it); the definitions themselves stay on register/list.
  view: () => ({ visible: [...toolDefs.keys()], restrictableNames: [...toolDefs.keys()], ownLayerNow: [] }),
  // DSH requires a scoped context: a global restriction would mask every agent.
  restrict() { throw new Error('tools.restrict() requires a scoped context (agent.ctx)') },
  guard() { throw new Error('tools.guard() requires a scoped context (agent.ctx)') }
}

// ---- tool restrictions and guards (per conversation) -----------------------------
//
// dsh-fish / dsh-fish-river narrow the tool surface of their own agent, and
// dsh-fish / dsh-fish-soul install a guard that refuses calls touching paths
// outside that agent's home. CoCode can enforce both for the tools it brokers:
// restrictions are intersected (every layer must admit the name), a guard
// returns a string to refuse the call with that text, or undefined to allow it.
// The host's own built-in tools (shell, read_file, …) do not pass through this
// module, so they are outside what a plugin can narrow here.

const agentRestrictions = new Map() // session id -> Set<{ allow: Set|null, deny: Set }>
const agentGuards = new Map() // session id -> Set<(exec) => string|false|undefined>

const nameSet = (list) => new Set((Array.isArray(list) ? list : []).map((x) => String(x || '').trim()).filter(Boolean))

function addRestriction(sid, options) {
  let allow = null
  let deny = new Set()
  if (Array.isArray(options)) allow = nameSet(options)
  else if (options && typeof options === 'object') {
    if (Array.isArray(options.allow)) allow = nameSet(options.allow)
    if (Array.isArray(options.deny)) deny = nameSet(options.deny)
  }
  if (!allow && !deny.size) throw new TypeError('tools.restrict needs { allow } or { deny }')
  const layer = { allow, deny }
  const set = agentRestrictions.get(sid) || new Set()
  set.add(layer)
  agentRestrictions.set(sid, set)
  return () => {
    set.delete(layer)
    if (!set.size && agentRestrictions.get(sid) === set) agentRestrictions.delete(sid)
  }
}

function addGuard(sid, fn) {
  if (typeof fn !== 'function') throw new TypeError('tools.guard needs a function')
  const set = agentGuards.get(sid) || new Set()
  set.add(fn)
  agentGuards.set(sid, set)
  return () => {
    set.delete(fn)
    if (!set.size && agentGuards.get(sid) === set) agentGuards.delete(sid)
  }
}

/** A tool one conversation may not call, or null. */
function restricted(sid, name) {
  const layers = agentRestrictions.get(sid)
  if (!layers) return null
  for (const layer of layers) {
    if (layer.allow && !layer.allow.has(name)) return `没有这个工具：${name}`
    if (layer.deny.has(name)) return `没有这个工具：${name}`
  }
  return null
}

async function guarded(sid, exec) {
  const guards = agentGuards.get(sid)
  if (!guards) return undefined
  for (const fn of guards) {
    let out
    try {
      out = await fn(exec)
    } catch (err) {
      log('warn', 'tool guard failed', err)
      continue
    }
    if (out === undefined || out === null) continue
    if (out === false) return '这件事我做不到。'
    return typeof out === 'string' ? out : String(out)
  }
  return undefined
}

function toolsForAgent(sid) {
  return {
    register: toolsService.register,
    get: toolsService.get,
    list: toolsService.list,
    view: toolsService.view,
    restrict: (options) => addRestriction(String(sid), options),
    guard: (fn) => addGuard(String(sid), fn)
  }
}

// Prompt entries are plugin-wide (sid '') or one conversation's (agent.ctx.systemPrompt).
// Plugin-wide sections are rendered when a conversation starts; plugin-wide
// contexts and everything per conversation are rendered for each turn.
function promptEntry(kind, sid = '') {
  return (spec) => {
    if (!spec || typeof spec.name !== 'string' || !spec.name) throw new TypeError(`systemPrompt.${kind} needs { name, text }`)
    const key = `${sid}\0${spec.name}`
    const entry = { sid, name: spec.name, kind, order: Number.isFinite(spec.order) ? spec.order : 1000, text: spec.text, interpolate: spec.interpolate !== false }
    promptSpecs.set(key, entry)
    quiet(call('prompt', 'register', [{ name: spec.name, kind, order: entry.order, ...(sid ? { sessionId: sid } : {}) }]))
    return () => {
      if (promptSpecs.get(key) !== entry) return
      promptSpecs.delete(key)
      quiet(call('prompt', 'unregister', [spec.name, sid]))
    }
  }
}

// Prompt variables (`{{name}}` in a section that does not set interpolate: false).
// Unknown names are left as written; DSH would throw and fail the whole turn.
const promptVariables = new Map() // name -> value or (context) => value
function variable(name, value) {
  if (typeof name !== 'string' || !name) throw new TypeError('systemPrompt.variable needs a name')
  promptVariables.set(name, value)
  return () => { if (promptVariables.get(name) === value) promptVariables.delete(name) }
}

async function interpolate(text, context) {
  if (!text.includes('{{')) return text
  const names = [...new Set([...text.matchAll(/\{\{\s*([\w.-]+)\s*\}\}/g)].map((m) => m[1]))].filter((n) => promptVariables.has(n))
  const values = new Map()
  for (const n of names) {
    const v = promptVariables.get(n)
    try { values.set(n, String((typeof v === 'function' ? await v(context) : v) ?? '')) } catch (err) { log('warn', `prompt variable ${n} failed`, err) }
  }
  return text.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (all, n) => (values.has(n) ? values.get(n) : all))
}

const promptService = (sid) => ({ section: promptEntry('section', sid), context: promptEntry('context', sid), variable, getSectionOrder: () => undefined })
const systemPromptService = promptService('')

// ---- conversations as DSH sessions and agents ------------------------------------------
//
// A session is what the event stream showed about a conversation (message text
// only with the user's "read the conversation" grant). An agent wraps it with
// options and its own ctx: per-conversation prompt entries and the events
// agent/inbox/inserted (the user's new message, with the grant) and
// agent/turn-stopping. Read-only: starting or steering conversations is C3.

const MAX_EVENTS = 300
const agents = new Map() // session id -> agent
let agentsWatched = false

function sessionOf(id, header) {
  let s = sessions.get(id)
  if (!s) {
    const events = []
    s = { id, header: { id }, cwd: '', events, snapshotEvents: () => events.slice() }
    sessions.set(id, s)
  }
  if (header) {
    Object.assign(s.header, header)
    s.cwd = s.header.cwd || s.cwd
  }
  return s
}

function agentOf(id, info = {}) {
  let a = agents.get(id)
  if (a) {
    if (info.model) a.options.model = info.model
    if (info.cwd) a.options.cwd = info.cwd
    return { agent: a, fresh: false }
  }
  const session = sessionOf(id, info.cwd ? { cwd: info.cwd } : null)
  const emitter = new EventEmitter()
  emitter.setMaxListeners(50)
  const actx = {
    on(name, fn) {
      const wrapped = (...args) => { try { fn(...args) } catch (err) { log('error', `agent listener for ${name} failed`, err) } }
      emitter.on(name, wrapped)
      return () => emitter.off(name, wrapped)
    },
    systemPrompt: promptService(id),
    tools: toolsForAgent(id),
    commands: makeCommands(id),
    // The agent's own services (its systemPrompt, its commands) before the plugin-wide ones.
    get: (n) => (n !== 'get' && Object.prototype.hasOwnProperty.call(actx, n) ? actx[n] : services[n]),
    logger,
    session
  }
  if (!provided.has('commands')) delete actx.commands
  a = { id, session, options: { model: info.model || models.model || '', cwd: info.cwd || session.cwd || '' }, ctx: actx, emitter }
  agents.set(id, a)
  bus.emit('agent/created', a)
  return { agent: a, fresh: true }
}

function dropAgent(id) {
  const a = agents.get(id)
  if (!a) return
  agents.delete(id)
  a.emitter.emit('agent/disposed', a)
  a.emitter.removeAllListeners()
  for (const [key, e] of promptSpecs) {
    if (e.sid !== id) continue
    promptSpecs.delete(key)
    quiet(call('prompt', 'unregister', [e.name, id]))
  }
}

/** First use of `agents`: the app then asks this plugin for per-turn context. */
function watchAgents() {
  if (agentsWatched) return
  agentsWatched = true
  quiet(call('prompt', 'watch', []))
}

const agentsService = {
  list() { watchAgents(); return [...agents.values()] },
  get(id) { watchAgents(); return agents.get(String(id)) || null }
}

// ---- session projections (read-only) ------------------------------------------------
//
// DSH folds a session's event log into named values. CoCode publishes the two
// that plug-ins actually read: the model the conversation is using (dsh-fish
// and dsh-aurabot probe it before deciding whether an image is accepted) and
// the session title. `snapshot` carries both `values` (the shape
// @xmanrui/dsh-im reads) and the same keys at the top level (dsh-fish reads
// `snapshot.modelSelection`).
//
// A projection the app does not keep answers `undefined`, never an error: the
// plug-ins fall back to their own defaults when a value is absent.

const idOfSession = (s) => (typeof s === 'string' ? s : String((s && (s.id || s.sessionId)) || ''))

function sessionModelSelection(id) {
  const key = String(id)
  const a = agents.get(key)
  // An unknown id has no selection; a conversation the event stream has seen
  // but no agent wrapped yet uses the app's current model, which is what the
  // next request would use.
  const model = (a && a.options.model) || (sessions.has(key) ? models.model : '') || ''
  if (!model) return null
  const pick = { provider: models.provider, model }
  return { next: { ...pick }, lastUsed: { ...pick } }
}

function sessionTitleOf(id) {
  const s = sessions.get(String(id))
  if (!s) return undefined
  for (let i = s.events.length - 1; i >= 0; i--) {
    const e = s.events[i]
    if (e && e.type === 'session/title' && e.data && typeof e.data.title === 'string') return e.data.title
  }
  return undefined
}

const sessionProjectionsService = {
  async snapshot(session) {
    const id = idOfSession(session)
    const values = {}
    const selection = id ? sessionModelSelection(id) : null
    if (selection) values.modelSelection = selection
    const title = id ? sessionTitleOf(id) : undefined
    if (title !== undefined) values.title = title
    return { values, ...values }
  },
  async stateOf(session, key) {
    const id = idOfSession(session)
    if (!id) return undefined
    if (key === 'modelSelection') return sessionModelSelection(id) || undefined
    if (key === 'title') return sessionTitleOf(id)
    return undefined
  }
}

const sessionTitleService = {
  get: () => '',
  register: () => () => {},
  rename: (...args) => call('session', 'rename', args)
}

// ---- fs -----------------------------------------------------------------------------------
//
// DSH's FileSystem service, confined to the plugin's data folder. Memory plugins
// keep state there (dsh-companion writes `.selfloom/memories`); the OS sandbox
// already refuses writes elsewhere, and the same boundary is enforced here so an
// escape is a clear FS_SANDBOX_DENIED instead of a raw EACCES. Targets and
// versions follow @deepseek-ai/dsh-fs: an opaque targetKey plus a version built
// from inode, size and mtime, used by guarded writes.

const FS_ROOT = fs.realpathSync(DATA_DIR)
const FS_MAX_TEXT = 8 * 1024 * 1024
const fsVersion = (st) => `${st.ino}:${st.size}:${Math.round(st.mtimeMs * 1000)}`

function fsError(message, code) {
  const err = new Error(message)
  err.code = code
  return err
}

function insideRoot(p) {
  const rel = path.relative(FS_ROOT, p)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/** A target key, or a target object, to an absolute path inside the data folder. */
function fsKey(input, cwd) {
  const raw = input && typeof input === 'object' && typeof input.targetKey === 'string' ? input.targetKey : String(input ?? '')
  if (!raw) throw fsError('路径为空', 'FS_NOT_FOUND')
  const base = cwd ? path.resolve(FS_ROOT, String(cwd)) : FS_ROOT
  if (!insideRoot(base)) throw fsError('只能访问插件自己的数据文件夹', 'FS_SANDBOX_DENIED')
  const full = path.resolve(base, raw)
  if (!insideRoot(full)) throw fsError('只能访问插件自己的数据文件夹', 'FS_SANDBOX_DENIED')
  return full
}

/** Follow symlinks: an existing path that leaves the folder is refused, a new one is allowed. */
function fsInside(file) {
  try {
    return insideRoot(fs.realpathSync(file))
  } catch (_) {
    return true
  }
}

function fsTarget(input, cwd) {
  const full = fsKey(input, cwd)
  return { targetKey: full, displayPath: path.relative(FS_ROOT, full) || '.' }
}

function fsInfo(file) {
  let st
  try {
    st = fs.statSync(file)
  } catch (err) {
    if (err.code === 'ENOENT') return undefined
    throw fsError(String(err.message || err), err.code === 'EACCES' ? 'FS_PERMISSION_DENIED' : 'FS_IO_ERROR')
  }
  return { version: fsVersion(st), type: st.isFile() ? 'file' : st.isDirectory() ? 'directory' : 'other', ...(st.isFile() ? { size: st.size } : {}) }
}

function fsText(buf) {
  if (buf.includes(0)) throw fsError('不是文本文件', 'FS_NOT_TEXT')
  return buf.toString('utf8')
}

const fsService = {
  async resolve(input, opts = {}) {
    return fsTarget(input, opts && opts.cwd)
  },
  processPath: (target) => fsKey(target),
  fileUrl: (target) => pathToFileURL(fsKey(target)).href,
  contains(parent, child) {
    const a = fsKey(parent)
    const b = fsKey(child)
    const rel = path.relative(a, b)
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
  },
  async stat(target) {
    return fsInfo(fsKey(target))
  },
  async lstat(input, opts = {}) {
    const file = fsKey(input, opts && opts.cwd)
    let st
    try {
      st = fs.lstatSync(file)
    } catch (err) {
      if (err.code === 'ENOENT') return undefined
      throw fsError(String(err.message || err), 'FS_IO_ERROR')
    }
    return { version: fsVersion(st), type: st.isFile() ? 'file' : st.isDirectory() ? 'directory' : st.isSymbolicLink() ? 'symlink' : 'other', ...(st.isFile() ? { size: st.size } : {}) }
  },
  async readText(target, signal) {
    const file = fsKey(target)
    if (!fsInside(file)) throw fsError('只能访问插件自己的数据文件夹', 'FS_SANDBOX_DENIED')
    const info = fsInfo(file)
    if (!info) throw fsError('文件不存在', 'FS_NOT_FOUND')
    if (info.type !== 'file') throw fsError('不是普通文件', 'FS_NOT_REGULAR_FILE')
    if (info.size > FS_MAX_TEXT) throw fsError(`文件太大（上限 ${FS_MAX_TEXT / 1048576} MB）`, 'FS_TOO_LARGE')
    if (signal && signal.aborted) throw fsError('已取消', 'FS_ABORTED')
    return fsText(fs.readFileSync(file))
  },
  async *streamText(target, signal) {
    const text = await fsService.readText(target, signal)
    for (let i = 0; i < text.length; i += 65536) {
      if (signal && signal.aborted) throw fsError('已取消', 'FS_ABORTED')
      yield text.slice(i, i + 65536)
    }
  },
  async readBytes(target, signal, maxBytes = FS_MAX_TEXT) {
    const file = fsKey(target)
    if (!fsInside(file)) throw fsError('只能访问插件自己的数据文件夹', 'FS_SANDBOX_DENIED')
    const info = fsInfo(file)
    if (!info) throw fsError('文件不存在', 'FS_NOT_FOUND')
    if (info.type !== 'file') throw fsError('不是普通文件', 'FS_NOT_REGULAR_FILE')
    if (info.size > maxBytes) throw fsError('文件太大', 'FS_TOO_LARGE')
    if (signal && signal.aborted) throw fsError('已取消', 'FS_ABORTED')
    return new Uint8Array(fs.readFileSync(file))
  },
  async listDir(target) {
    const dir = fsKey(target)
    const info = fsInfo(dir)
    if (!info) throw fsError('目录不存在', 'FS_NOT_FOUND')
    if (info.type !== 'directory') throw fsError('不是目录', 'FS_NOT_DIRECTORY')
    return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).map((d) => {
      const child = path.join(dir, d.name)
      const st = fs.statSync(child, { throwIfNoEntry: false })
      const type = d.isFile() ? 'file' : d.isDirectory() ? 'directory' : 'other'
      return { name: d.name, type, target: fsTarget(child), ...(st ? { version: fsVersion(st) } : {}), ...(type === 'file' && st ? { size: st.size } : {}) }
    })
  },
  async writeText(target, content, expected) {
    const file = fsKey(target)
    if (!fsInside(file)) throw fsError('只能访问插件自己的数据文件夹', 'FS_SANDBOX_DENIED')
    const text = String(content ?? '')
    if (Buffer.byteLength(text) > FS_MAX_TEXT) throw fsError(`文件太大（上限 ${FS_MAX_TEXT / 1048576} MB）`, 'FS_TOO_LARGE')
    const info = fsInfo(file)
    if (info && info.type !== 'file') throw fsError('不是普通文件', 'FS_NOT_REGULAR_FILE')
    if (expected && expected.kind === 'createIfAbsent' && info) throw fsError('文件已存在', 'FS_NOT_OBSERVED')
    if (expected && expected.kind === 'replaceIfVersion' && (!info || info.version !== expected.version)) throw fsError('文件已被修改', 'FS_STALE_VERSION')
    let before = null
    if (info) {
      try { before = fsText(fs.readFileSync(file)).replace(/\r\n/g, '\n') } catch (_) {}
    }
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmp, text)
    fs.renameSync(tmp, file)
    const after = fsInfo(file)
    return { operation: info ? 'update' : 'create', version: after ? after.version : '', before, after: text.replace(/\r\n/g, '\n') }
  },
  async deleteFile(target) {
    const file = fsKey(target)
    const info = fsInfo(file)
    if (!info) throw fsError('文件不存在', 'FS_NOT_FOUND')
    if (info.type !== 'file') throw fsError('不是普通文件', 'FS_NOT_REGULAR_FILE')
    let before = null
    try { before = fsText(fs.readFileSync(file)).replace(/\r\n/g, '\n') } catch (_) {}
    fs.rmSync(file)
    return { before }
  }
}

// ---- attachments --------------------------------------------------------------------------
//
// DSH's attachment store, kept in the plugin's own folder: images a plugin saves
// (a QQ photo, a screenshot) become references it can put in llm messages or
// hand back as a local path. Bytes never travel in events or logs.

const ATTACH_DIR = path.join(DATA_DIR, '.attachments')
const MAX_ATTACHMENT = 20 * 1024 * 1024
const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/bmp': 'bmp' }
const ATTACHMENT_ID = /^att_[a-f0-9]{24}$/

function bytesOf(data) {
  if (Buffer.isBuffer(data)) return data
  if (data instanceof Uint8Array) return Buffer.from(data)
  if (typeof data === 'string') return Buffer.from(data.replace(/^data:[^;,]+;base64,/, ''), 'base64')
  throw new TypeError('attachment data must be bytes or base64')
}

function attachmentFile(ref) {
  const id = ref && typeof ref === 'object' ? ref.attachmentId : ref
  if (typeof id !== 'string' || !ATTACHMENT_ID.test(id)) return null
  const hit = fs.existsSync(ATTACH_DIR) ? fs.readdirSync(ATTACH_DIR).find((f) => f.startsWith(`${id}.`)) : null
  return hit ? path.join(ATTACH_DIR, hit) : null
}

const attachmentsService = {
  async saveImage({ data, mediaType = 'image/png', name } = {}) {
    const buf = bytesOf(data)
    if (!buf.length) throw new Error('图片是空的')
    if (buf.length > MAX_ATTACHMENT) throw new Error(`图片太大（${Math.round(buf.length / 1048576)} MB）`)
    const type = EXT[String(mediaType).toLowerCase()] ? String(mediaType).toLowerCase() : 'image/png'
    const { randomBytes } = await import('node:crypto')
    const attachmentId = `att_${randomBytes(12).toString('hex')}`
    fs.mkdirSync(ATTACH_DIR, { recursive: true })
    fs.writeFileSync(path.join(ATTACH_DIR, `${attachmentId}.${EXT[type]}`), buf)
    return { attachmentId, kind: 'image', mediaType: type, size: buf.length, ...(name ? { name: String(name).slice(0, 200) } : {}) }
  },
  /** Prompt content with inline images replaced by attachment blocks. */
  async admitPromptContent(content = []) {
    const out = []
    for (const block of Array.isArray(content) ? content : []) {
      if (block && block.type === 'image' && block.data && !block.attachment) {
        const ref = await attachmentsService.saveImage({ data: block.data, mediaType: block.mediaType, name: block.name })
        const { data, ...rest } = block
        out.push({ ...rest, mediaType: ref.mediaType, attachment: ref })
      } else {
        out.push(block)
      }
    }
    return out
  },
  imageHostPath: (ref) => attachmentFile(ref) || undefined,
  async read(ref) {
    const file = attachmentFile(ref)
    if (!file) throw new Error('没有这个附件')
    return fs.readFileSync(file)
  }
}

/** Attachment blocks in llm messages → inline base64 the app can send to the model. */
function inlineAttachments(messages) {
  if (!Array.isArray(messages)) return messages
  return messages.map((m) => {
    if (!m || !Array.isArray(m.content)) return m
    return {
      ...m,
      content: m.content.map((b) => {
        if (!b || b.type !== 'image' || b.data || !b.attachment) return b
        const file = attachmentFile(b.attachment)
        if (!file) return { type: 'text', text: '[图片已不在附件库里]' }
        return { type: 'image', mediaType: b.attachment.mediaType || b.mediaType || 'image/png', data: fs.readFileSync(file).toString('base64') }
      })
    }
  })
}

/** An Error carrying a DSH error code (UserQuestionError, RemoteError, …). */
function coded(message, code, name) {
  const err = new Error(message)
  err.code = code
  if (name) err.name = name
  return err
}

// ---- credentials ----------------------------------------------------------------------------
//
// @deepseek-ai/dsh-credentials: values are kept by the app, encrypted, per
// plugin (plugin-credentials.cjs). modifyRecord is read → mutate → write,
// serialised per key here; the app is the only other writer and it never
// writes on its own.

const credentialLocks = new Map()
function serialByKey(key, fn) {
  const prev = credentialLocks.get(key) || Promise.resolve()
  const next = prev.then(fn, fn)
  const tail = next.catch(() => {})
  credentialLocks.set(key, tail)
  tail.then(() => { if (credentialLocks.get(key) === tail) credentialLocks.delete(key) })
  return next
}
const orUndefined = (v) => (v === null ? undefined : v)

const credentialsService = {
  resolve: async (ref) => orUndefined(await call('credentials', 'resolve', [ref])),
  describe: (ref) => call('credentials', 'describe', [ref]),
  async set(ref, value) {
    await call('credentials', 'set', [ref, value])
    bus.emit('credentials/reference-updated', ref)
  },
  async unset(ref) {
    await call('credentials', 'unset', [ref])
    bus.emit('credentials/reference-updated', ref)
  },
  readRecord: async (key) => orUndefined(await call('credentials', 'readRecord', [key])),
  describeRecord: (key) => call('credentials', 'describeRecord', [key]),
  listRecords: () => call('credentials', 'listRecords', []),
  modifyRecord(key, mutate) {
    if (typeof mutate !== 'function') return Promise.reject(new TypeError('modifyRecord needs a mutate function'))
    return serialByKey(key, async () => {
      const current = orUndefined(await call('credentials', 'readRecord', [key]))
      const next = await mutate(current)
      if (next === undefined) return current
      await call('credentials', 'writeRecord', [key, next])
      bus.emit('credentials/record-updated', key)
      return orUndefined(await call('credentials', 'readRecord', [key]))
    })
  },
  async deleteRecord(key) {
    await call('credentials', 'deleteRecord', [key])
    bus.emit('credentials/record-updated', key)
  }
}

// ---- user questions -------------------------------------------------------------------------
//
// @deepseek-ai/dsh-user-questions. A question from a conversation shows as the
// question card in that conversation; one without a conversation as a dialog
// (plugin-questions.cjs). The answer comes back DSH-shaped.

let questionSeq = 0
const abortedQuestion = () => coded('ask_user_question was aborted before the user answered', 'ASK_ABORTED', 'UserQuestionError')

function checkQuestions(questions) {
  if (!Array.isArray(questions) || !questions.length) throw coded('ask_user_question requires at least one question', 'EMPTY_QUESTIONS', 'UserQuestionError')
  for (const q of questions) {
    const intent = q && q.intent
    if (!intent) continue
    if (!(q.options || []).some((o) => o && o.label === intent.approve)) throw coded(`question ${q.id} declares intent ${intent.kind} whose approve label ${JSON.stringify(intent.approve)} names none of its options`, 'BAD_INTENT', 'UserQuestionError')
    if (q.detail === undefined) throw coded(`question ${q.id} declares intent ${intent.kind} without the detail it reviews`, 'BAD_INTENT', 'UserQuestionError')
  }
}

const userQuestionsService = {
  async ask(request = {}) {
    const signal = request.signal
    if (signal && signal.aborted) throw abortedQuestion()
    checkQuestions(request.questions)
    const agent = request.agent
    const sessionId = agent ? String(agent.id || (agent.session && agent.session.id) || '') : ''
    const id = `pq_${process.pid}_${++questionSeq}`
    const onAbort = () => quiet(call('questions', 'cancel', [id]))
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    try {
      const questions = request.questions.map((q) => plain({ id: q.id, question: q.question, detail: q.detail, header: q.header, options: q.options, multiSelect: q.multiSelect, intent: q.intent }))
      return await call('questions', 'ask', [{ id, sessionId, questions }])
    } catch (err) {
      if (signal && signal.aborted) throw abortedQuestion()
      throw coded(err.message, err.code || 'NO_PROVIDER', 'UserQuestionError')
    } finally {
      if (signal) signal.removeEventListener('abort', onAbort)
    }
  },
  async askTimed(request = {}, callId, timeoutMs) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) throw coded('timeout must fit a positive platform timer', 'BAD_TIMEOUT', 'UserQuestionError')
    const ac = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; ac.abort() }, timeoutMs)
    const outer = request.signal
    const forward = () => ac.abort()
    if (outer) outer.aborted ? ac.abort() : outer.addEventListener('abort', forward, { once: true })
    try {
      return await userQuestionsService.ask({ ...request, signal: ac.signal })
    } catch (err) {
      if (timedOut) return { pending: true, callId }
      throw err
    } finally {
      clearTimeout(timer)
      if (outer) outer.removeEventListener('abort', forward)
    }
  }
}

// ---- agent presets ----------------------------------------------------------------------------
//
// @deepseek-ai/dsh-agent-preset-registry, as far as CoCode goes: one preset,
// CoCode's own agent. Definitions a plugin registers are listed but marked
// broken, because CoCode does not compose DSH plugin trees per conversation.

const DEFAULT_PRESET = Object.freeze({ id: 'default', name: 'CoCode', description: 'CoCode 的默认智能体' })
const PRESET_UNSUPPORTED = 'CoCode 不会按 DSH 预设组合智能体'
const presetDefs = new Map()
const presetNotFound = (id) => Object.assign(coded(`Unknown agent preset: ${id}`, 'agent-preset/not-found', 'RemoteError'), { details: { agentPreset: id, available: ['default', ...presetDefs.keys()] } })

const agentPresetsService = {
  get defaultId() { return DEFAULT_PRESET.id },
  async list() {
    const own = [...presetDefs.values()].map((d) => ({ id: d.id, ...(d.name ? { name: d.name } : {}), ...(d.description ? { description: d.description } : {}), broken: PRESET_UNSUPPORTED }))
    return [{ ...DEFAULT_PRESET }, ...own]
  },
  async remoteExportList() {
    return { presets: (await agentPresetsService.list()).map((p) => ({ ...p, isDefault: p.id === DEFAULT_PRESET.id })) }
  },
  async resolve(id) {
    const wanted = id ?? DEFAULT_PRESET.id
    if (wanted === DEFAULT_PRESET.id) return { id: wanted }
    if (presetDefs.has(wanted)) return { id: wanted, broken: PRESET_UNSUPPORTED }
    throw presetNotFound(wanted)
  },
  async register(definition = {}) {
    const id = String(definition.id || '').trim()
    if (!id) throw new Error('Preset id must not be empty')
    if (id === DEFAULT_PRESET.id || presetDefs.has(id)) throw new Error(`Duplicate agent preset: ${id}`)
    presetDefs.set(id, { id, name: definition.name, description: definition.description })
    return async () => { presetDefs.delete(id) }
  },
  async select(_agent, id) {
    const r = await agentPresetsService.resolve(id)
    if (r.broken) throw Object.assign(coded(r.broken, 'agent-preset/invalid', 'RemoteError'), { details: { agentPreset: r.id, reason: r.broken } })
    return r.id
  },
  async mount(_ctx, id) { return { id: await agentPresetsService.select(null, id) } },
  composedPreset: () => DEFAULT_PRESET.id,
  composeFrom: () => DEFAULT_PRESET.id,
  inspectCompositions: () => [],
  /** A service as the agent's own context sees it (its systemPrompt is per conversation). */
  serviceFor(agent, name) {
    const actx = agent && agent.ctx
    if (actx && typeof name === 'string' && Object.prototype.hasOwnProperty.call(actx, name)) return actx[name]
    return services[name]
  }
}

// ---- session records (read-only) ---------------------------------------------------------------
//
// @deepseek-ai/dsh-session-persistence, the reading half: what the event
// stream showed (redacted as everywhere else), and the conversations the
// plugin started. Writing a session log is DSH's own runtime; CoCode keeps its
// conversations itself.

const readOnly = () => coded('CoCode 只提供只读的会话记录', 'SESSION_READ_ONLY', 'SessionReadOnlyError')
const snapshotOf = (s) => ({ header: { ...s.header }, revision: String(s.events.length), eventCount: s.events.length })

const sessionPersistenceService = {
  async stat(id) {
    const s = sessions.get(String(id))
    if (s) return snapshotOf(s)
    try { return orUndefined(await call('session', 'stat', [String(id)])) } catch { return undefined }
  },
  async list() { return [...sessions.values()].map(snapshotOf) },
  async open(id, mode = 'read') {
    if (mode !== 'read') throw readOnly()
    const s = sessions.get(String(id))
    if (!s) throw coded(`session ${id} not found`, 'SESSION_NOT_FOUND', 'SessionNotFoundError')
    let closed = false
    const live = () => { if (closed) throw coded(`session ${id} handle is closed`, 'SESSION_HANDLE_CLOSED', 'SessionHandleClosedError') }
    const handle = {
      id: s.id,
      mode: 'read',
      get header() { return { ...s.header } },
      async read(offset = 0, length) {
        live()
        const events = s.events.slice(offset, length === undefined ? undefined : offset + length)
        return { eventState: 'detached', events: structuredClone(events) }
      },
      async stat() { live(); return snapshotOf(s) },
      append() { throw readOnly() },
      async flush() { live() },
      async close() { closed = true }
    }
    handle[Symbol.asyncDispose] = handle.close
    return handle
  },
  async create() { throw readOnly() },
  async flush() {}
}

// ---- slash commands ----------------------------------------------------------------------------
//
// @deepseek-ai/dsh-commands. The user types `/name input` in CoCode's composer;
// the app runs it here (invoke 'commands.execute') and shows the result outside
// the conversation, so neither the line nor the result reaches the model.

const COMMAND_NAME = /^[a-z][a-z0-9_-]*$/
const commandDefs = new Map() // `${sid}\0${name}` -> normalized definition
let commandSeq = 0

function normalizeCommand(def) {
  const d = typeof def === 'function' ? def() : def
  if (!d || !COMMAND_NAME.test(String(d.name))) throw new TypeError(`command name "${d && d.name}" must match ${String(COMMAND_NAME)}`)
  if (typeof d.description !== 'string' || !d.description.trim()) throw new TypeError(`command "${d.name}" description must not be empty`)
  if (typeof d.handler !== 'function') throw new TypeError(`command "${d.name}" handler must be a function`)
  let input
  if (d.input !== undefined) {
    if (!d.input || typeof d.input.hint !== 'string' || !d.input.hint.trim()) throw new TypeError(`command "${d.name}" input hint must be a non-empty string`)
    input = { hint: d.input.hint, ...(d.input.attachments === true ? { attachments: true } : {}) }
  }
  return { name: d.name, description: d.description, input, definitionId: d.definitionId, handler: d.handler }
}

const descriptorOf = (c) => Object.freeze({ ...(c.definitionId === undefined ? {} : { definitionId: c.definitionId }), name: c.name, description: c.description, ...(c.input ? { input: c.input } : {}) })

/** Effective commands for one conversation: its own shadow the plugin-wide ones. */
function commandView(sid) {
  const view = new Map()
  for (const [key, c] of commandDefs) if (key.startsWith('\0')) view.set(c.name, c)
  if (sid) for (const [key, c] of commandDefs) if (key.startsWith(`${sid}\0`)) view.set(c.name, c)
  return view
}

const agentIdOf = (agent) => (agent && typeof agent === 'object' ? String(agent.id || (agent.session && agent.session.id) || '') : String(agent || ''))

function commandResult(name, value) {
  if (typeof value === 'string') return { kind: 'success', text: value }
  if (value === undefined || value === null) return { kind: 'success' }
  if (value.kind === 'success') return { kind: 'success', ...(typeof value.text === 'string' ? { text: value.text } : {}) }
  if (value.kind === 'error') return { kind: 'error', text: String(value.text || `/${name} failed`) }
  // Plugins written for other hosts return their own shapes ({ kind: 'noop' }).
  return { kind: 'success', ...(typeof value.text === 'string' ? { text: value.text } : {}) }
}

function makeCommands(sid = '') {
  return {
    register(def) {
      const c = normalizeCommand(def)
      const key = `${sid}\0${c.name}`
      if (commandDefs.has(key)) throw new Error(`command "${c.name}" is already registered`)
      commandDefs.set(key, c)
      quiet(call('slashCommands', 'register', [{ name: c.name, description: c.description.slice(0, 300), hint: c.input ? c.input.hint.slice(0, 120) : '', ...(sid ? { sessionId: sid } : {}) }]))
      return () => {
        if (commandDefs.get(key) !== c) return
        commandDefs.delete(key)
        quiet(call('slashCommands', 'unregister', [c.name, sid]))
      }
    },
    list: (agent) => Object.freeze([...commandView(agentIdOf(agent) || sid).values()].map(descriptorOf).sort((a, b) => (a.name < b.name ? -1 : 1))),
    find: (agent, name) => commandView(agentIdOf(agent) || sid).get(name),
    async execute(agent, line, attachments = [], signal) {
      const m = /^\/([a-z][a-z0-9_-]*)(?=$|[\t\n\r ])/.exec(String(line || ''))
      if (!m) return undefined
      const c = commandView(agentIdOf(agent) || sid).get(m[1])
      if (!c) return undefined
      if (attachments && attachments.length && !(c.input && c.input.attachments)) return { commandId: `cmd_${++commandSeq}`, result: { kind: 'error', text: `/${c.name} does not accept attachments` } }
      const commandId = `cmd_${process.pid}_${++commandSeq}`
      const invocation = Object.freeze({ commandId, agent, rawInput: String(line).slice(m[0].length), attachments: Object.freeze([...(attachments || [])]), signal: signal || AbortSignal.timeout(110000) })
      return { commandId, result: commandResult(c.name, await c.handler(invocation)) }
    }
  }
}
const commandsService = makeCommands('')

// ---- model calls ------------------------------------------------------------------------

let models = { provider: 'cocode', model: '', providers: [{ id: 'cocode', name: 'CoCode' }] }

function llmOptions(o = {}) {
  const pick = { provider: o.provider, model: o.model, system: o.system, messages: inlineAttachments(o.messages), maxTokens: o.maxTokens ?? o.max_tokens, temperature: o.temperature }
  return JSON.parse(JSON.stringify(pick))
}

// The app answers a whole completion; the stream is one text block then finish,
// which is what plugins that assemble a stream (BlockAssembler, for-await) expect.
const llmService = {
  async * stream(opts) {
    let r
    try {
      r = await call('llm', 'complete', [llmOptions(opts)])
    } catch (err) {
      yield { type: 'finish', reason: { kind: 'error', message: err.message, code: err.code } }
      return
    }
    if (r.text) yield { type: 'text-delta', text: r.text }
    yield { type: 'finish', reason: { kind: 'completed' }, usage: r.usage || null, model: r.model }
  },
  async complete(opts) {
    return (await call('llm', 'complete', [llmOptions(opts)])).text
  },
  listProviders: () => models.providers.map((p) => ({ ...p })),
  listModels: () => call('llm', 'listModels', []),
  // What the app can state about a model (reasoning levels, image input). A
  // model it does not know comes back without those fields, which plug-ins read
  // as "unknown" (dsh-fish / dsh-aurabot decide whether to send an image).
  resolveModelInfo: (provider, model) => call('llm', 'modelInfo', [String(provider || ''), String(model || '')])
}

const agentDefaultModelService = {
  currentSelection: () => (models.model ? { provider: models.provider, model: models.model } : null)
}

/** DSH passes text functions and tools an agent-shaped context; this is what CoCode knows. */
function agentContext(c = {}) {
  const known = c.sessionId ? agents.get(c.sessionId) : null
  if (known) return { agent: known, session: known.session, caller: known, model: c.model || known.options.model, cwd: c.cwd || known.options.cwd }
  const session = c.sessionId ? { id: c.sessionId, header: { id: c.sessionId, cwd: c.cwd || '' }, cwd: c.cwd || '' } : null
  const agent = { session, options: { model: c.model || '', cwd: c.cwd || '' } }
  return { agent, session, caller: agent, model: c.model || '', cwd: c.cwd || '' }
}

async function renderEntries(entries, context) {
  const out = []
  for (const e of entries) {
    try {
      const raw = typeof e.text === 'function' ? await e.text(context) : e.text
      const text = raw && e.interpolate ? await interpolate(String(raw), context) : raw
      if (text) out.push({ name: e.name, kind: e.kind, order: e.order, scope: e.sid ? 'agent' : 'plugin', text: String(text) })
    } catch (err) {
      log('warn', `prompt section ${e.name} failed`, err)
    }
  }
  return out
}

const invokers = {
  'tools.execute': async (name, args, c) => {
    const d = toolDefs.get(name)
    if (!d) throw new Error(`没有这个工具：${name}`)
    const context = agentContext(c)
    const sid = String((c && c.sessionId) || (context.agent && context.agent.id) || '')
    if (sid) {
      const refusal = restricted(sid, name)
      if (refusal) return refusal
    }
    const exec = { ...context, name, arguments: args, signal: AbortSignal.timeout(110000) }
    if (sid) {
      const refusal = await guarded(sid, exec)
      if (refusal !== undefined) return refusal
    }
    return resultText(await d.execute(args || {}, exec))
  },
  // A conversation starts: the plugin-wide sections.
  'prompt.render': async (c) => renderEntries([...promptSpecs.values()].filter((e) => !e.sid && e.kind === 'section'), agentContext(c)),
  // A turn starts: plugin-wide contexts plus this conversation's own entries.
  'prompt.renderTurn': async (c = {}) => {
    const sid = String(c.sessionId || '')
    let agent = null
    if (sid) {
      const r = agentOf(sid, c)
      agent = r.agent
      // A plugin that mounts per conversation on a timer (fish-memory polls
      // agents.list) gets a moment to see a conversation it has not seen yet.
      if (r.fresh && agentsWatched) await new Promise((res) => setTimeout(res, 700))
      if (c.input) {
        agent.emitter.emit('agent/inbox/inserted', { message: { role: 'user', content: [{ type: 'text', text: c.input }] }, text: c.input, sessionId: sid })
        await new Promise((res) => setImmediate(res))
      }
    }
    const context = { ...agentContext(c), input: c.input || '' }
    return renderEntries([...promptSpecs.values()].filter((e) => (sid && e.sid === sid) || (!e.sid && e.kind === 'context')), context)
  },
  // The user ran `/name input` in a conversation.
  'commands.execute': async (line, c = {}) => {
    const sid = String(c.sessionId || '')
    const agent = sid ? agentOf(sid, c).agent : agentContext(c).agent
    const out = await commandsService.execute(agent, line, [], AbortSignal.timeout(110000))
    return out ? { commandId: out.commandId, result: out.result } : null
  }
}

async function onInvoke(m) {
  const fn = invokers[`${m.cap}.${m.method}`]
  try {
    if (!fn) throw new Error(`unknown invoke ${m.cap}.${m.method}`)
    send({ t: 'invoked', id: m.id, ok: true, value: (await fn(...(Array.isArray(m.args) ? m.args : []))) ?? null })
  } catch (err) {
    send({ t: 'invoked', id: m.id, ok: false, error: { message: String((err && err.message) || err).slice(0, 2000) } })
  }
}

// `sessions`: what the event stream has shown (redacted headers). Opening a
// session belongs to the session capability, asked of the app.
const sessionsService = {
  list: () => [...sessions.values()],
  get: (id) => sessions.get(id) || null,
  create: (...args) => call('session', 'create', args)
}

// ---- conversations the plugin drives (C3) ------------------------------------------
//
// Only inside the plugin's own folder, limited per hour; the app enforces both
// (plugin-sessions.cjs). workspaceRegistry.list() is synchronous in DSH, so the
// runner keeps the app's answer and refreshes it after each change.

let workspaces = []
const plain = (o) => JSON.parse(JSON.stringify(o ?? {}))
const refreshWorkspaces = async () => {
  try { workspaces = (await call('session', 'workspaces', [])) || workspaces } catch {}
  return workspaces
}

const workspaceRegistryService = {
  list: () => workspaces.map((w) => ({ ...w })),
  get: (id) => { const w = workspaces.find((x) => x.id === id); return w ? { ...w } : null },
  async create(folder, title) {
    const w = await call('session', 'createWorkspace', [String(folder || ''), title == null ? '' : String(title)])
    await refreshWorkspaces()
    return w
  }
}

const sessionControllerService = {
  async create(o = {}) {
    const r = await call('session', 'create', [plain(o)])
    if (r && r.sessionId) agentOf(r.sessionId, { cwd: typeof o.cwd === 'string' ? o.cwd : '' })
    await refreshWorkspaces()
    return r
  },
  // The second argument (an AbortSignal) cannot cancel a turn that started; it is ignored.
  prompt: (o = {}) => call('session', 'prompt', [plain(o)]),
  rename: (o = {}) => call('session', 'rename', [plain(o)]),
  list: () => call('session', 'list', []),
  async resolveAgent(id) {
    return { agent: agentOf(String(id)).agent }
  }
}

// ---- Typert gateway (IM plugins) ----------------------------------------------
//
// dsh-im drives conversations through DSH's RPC gateway: one {namespace, method,
// args} call at a time, plus follow streams whose first frame is a baseline.
// The app maps them onto its own conversations (plugin-gateway.cjs). A request
// also carries an AbortSignal and a peer object; neither can cross the process
// boundary, so only namespace/method/args are sent.

class TypertGatewayError extends Error {
  constructor(message, code, endpoint) {
    super(message)
    this.name = 'TypertGatewayError'
    this.code = code || 'gateway/internal'
    this.endpoint = endpoint
    this.details = {}
  }
}

function gatewayRequest(request) {
  const r = request && typeof request === 'object' ? request : {}
  return {
    namespace: String(r.namespace || ''),
    method: String(r.method || ''),
    args: r.args && typeof r.args === 'object' ? plain(r.args) : {}
  }
}

async function gatewayInvoke(request) {
  const clean = gatewayRequest(request)
  const endpoint = `${clean.namespace}/${clean.method}`
  try {
    return await call('gateway', 'invoke', [clean])
  } catch (err) {
    throw new TypertGatewayError(String((err && err.message) || err), (err && err.code) || 'gateway/internal', endpoint)
  }
}

function gatewayStream(request) {
  const clean = gatewayRequest(request)
  const endpoint = `${clean.namespace}/${clean.method}`
  const signal = request && request.signal
  return (async function* () {
    let frames
    try {
      const out = await call('gateway', 'stream', [clean])
      frames = (out && out.frames) || []
    } catch (err) {
      throw new TypertGatewayError(String((err && err.message) || err), (err && err.code) || 'gateway/internal', endpoint)
    }
    for (const frame of frames) yield frame
    // A follow stream stays open. dsh-im reads its first frame and closes it.
    if (signal) {
      await new Promise((resolve) => {
        if (signal.aborted) return resolve()
        signal.addEventListener('abort', resolve, { once: true })
      })
    }
  })()
}

const typertGatewayService = { invoke: gatewayInvoke, stream: gatewayStream }

// DSH's writable workspace face (the IM plugins gate their channels on it).
const workspaceControllerService = {
  list: () => workspaceRegistryService.list(),
  get: (id) => workspaceRegistryService.get(id),
  create: (folder, title) => workspaceRegistryService.create(folder, title),
  async rename(id, title) {
    await call('gateway', 'invoke', [{ namespace: 'workspace', method: 'rename', args: { request: { workspaceId: String(id || ''), title: String(title || '') } } }])
    await refreshWorkspaces()
    return true
  }
}

// DSH checks that a web request comes from a trusted page; here the only client
// is CoCode's own plugin page.
//
// `connection.fetch.register` is how DSH 0.2 plugins publish their own HTTP
// endpoints to the Host (dsh-im's management RPC). Such a handler speaks
// Request → Response, so it is wrapped into the same Node-style route table
// the `webServer` service already uses.
const connectionFetch = {
  register({ path: p, methods, fetch: fn } = {}) {
    if (typeof p !== 'string' || !p.startsWith('/') || typeof fn !== 'function') {
      throw new TypeError('connection.fetch.register needs { path, fetch }')
    }
    const allowed = Array.isArray(methods) && methods.length ? new Set(methods.map((m) => String(m).toUpperCase())) : null
    const handler = async (req, res) => {
      if (allowed && !allowed.has(String(req.method || '').toUpperCase())) {
        res.writeHead(405)
        res.end('method not allowed')
        return
      }
      const chunks = []
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      const headers = new Headers()
      for (const [k, v] of Object.entries(req.headers || {})) {
        if (k === 'host' || k === 'connection' || k === 'content-length') continue
        if (v !== undefined && v !== null) headers.set(k, Array.isArray(v) ? v.join(', ') : String(v))
      }
      const method = String(req.method || 'GET').toUpperCase()
      const abort = new AbortController()
      let reader
      const closed = () => {
        abort.abort()
        if (reader) void reader.cancel().catch(() => {})
      }
      res.once('close', closed)
      const request = new Request(`http://127.0.0.1${req.url}`, {
        method,
        headers,
        body: method === 'GET' || method === 'HEAD' ? undefined : Buffer.concat(chunks),
        signal: abort.signal
      })
      try {
        let response = await fn(request)
        if (!(response instanceof Response)) response = new Response('plugin error', { status: 500 })
        if (abort.signal.aborted) {
          await response.body?.cancel()
          return
        }
        res.statusCode = response.status
        response.headers.forEach((value, key) => res.setHeader(key, value))
        res.flushHeaders()
        if (method === 'HEAD') {
          await response.body?.cancel()
        } else if (response.body) {
          reader = response.body.getReader()
          while (!abort.signal.aborted) {
            const { done, value } = await reader.read()
            if (done || abort.signal.aborted) break
            res.write(Buffer.from(value))
          }
        }
        if (!abort.signal.aborted) res.end()
      } catch (err) {
        if (!abort.signal.aborted) {
          log('error', 'fetch route failed', err)
          if (!res.headersSent) {
            res.writeHead(500, { 'content-type': 'text/plain' })
            res.end('plugin error')
          } else {
            res.destroy()
          }
        }
      } finally {
        res.off('close', closed)
        reader?.releaseLock()
      }
    }
    routes.set(p, { kind: 'exact', handler })
    send({ t: 'route', kind: 'exact', path: p })
    return () => {
      routes.delete(p)
      send({ t: 'unroute', path: p })
    }
  }
}

const connectionService = { requestRejection: () => null, fetch: connectionFetch }

// With network allowed, note the hosts the plugin connects to (for Settings).
// An audit, not a filter: the sandbox allows all hosts or none.
async function auditNetwork() {
  const net = await import('node:net')
  const seen = new Set()
  const orig = net.Socket.prototype.connect
  net.Socket.prototype.connect = function (...args) {
    try {
      const a = args[0]
      const host = Array.isArray(a) ? (a[0] && a[0].host) : a && typeof a === 'object' ? (a.servername || a.host) : typeof args[1] === 'string' ? args[1] : ''
      if (host && !seen.has(host) && seen.size < 200) {
        seen.add(host)
        send({ t: 'net', host: String(host).slice(0, 200) })
      }
    } catch {}
    return orig.apply(this, args)
  }
}

const allServices = {
  webServer, settings: settingsService, logger, timer, sessions: sessionsService, tools: toolsService, systemPrompt: systemPromptService,
  llm: llmService, agentDefaultModel: agentDefaultModelService, agents: agentsService, sessionTitle: sessionTitleService, sessionProjections: sessionProjectionsService,
  sessionController: sessionControllerService, workspaceRegistry: workspaceRegistryService, connection: connectionService,
  fs: fsService, attachments: attachmentsService, credentials: credentialsService, userQuestions: userQuestionsService,
  agentPresets: agentPresetsService, sessionPersistence: sessionPersistenceService, commands: commandsService,
  typertGateway: typertGatewayService, workspaceController: workspaceControllerService
}
const services = {}

function makeCtx(name) {
  const ctx = {
    name,
    baseDir: PLUGIN_DIR,
    on,
    // Cordis emit reaches the plugin's own listeners (nothing in the app listens).
    emit: (name, ...args) => { if (typeof name === 'string') bus.emit(name, ...args) },
    get: (n) => {
      if (!services[n]) want(n)
      return services[n]
    },
    effect(fn) {
      try {
        const d = fn()
        if (typeof d === 'function') disposers.push(d)
      } catch (err) {
        log('error', 'effect failed', err)
      }
      return () => {}
    },
    // Cordis: publish a service other plugins (or the app) can look up.
    provide(name, value) {
      if (typeof name !== 'string' || !name) return () => {}
      services[name] = value
      return () => { if (services[name] === value) delete services[name] }
    },
    inject(names, cb) {
      const { required } = normalizeInject(names)
      const missing = required.filter((n) => !services[n])
      if (missing.length) {
        for (const n of missing) want(n)
        log('warn', `CoCode does not provide ${missing.join(', ')}; that part of the plugin stays off`)
        return () => {}
      }
      try { cb(proxy) } catch (err) { log('error', 'inject callback failed', err) }
      return () => {}
    },
    setTimeout: timer.setTimeout,
    setInterval: timer.setInterval,
    sleep: timer.sleep,
    ...services
  }
  ctx.timeout = ctx.setTimeout
  ctx.interval = ctx.setInterval
  // `ctx.tools.register(…)` on a service CoCode lacks: note it before the TypeError.
  const proxy = new Proxy(ctx, {
    get(target, key, receiver) {
      if (typeof key === 'string' && !(key in target) && known.has(key)) want(key)
      return Reflect.get(target, key, receiver)
    }
  })
  return proxy
}

// ---- messages from the app ----------------------------------------------------

async function start(m) {
  // Before the plugin's own code runs: its module scope may already connect.
  if (m.network) await auditNetwork()
  const mod = await import(pathToFileURL(path.join(PLUGIN_DIR, ENTRY)).href)
  const plugin = typeof mod.apply === 'function' ? mod : mod.default && typeof mod.default.apply === 'function' ? mod.default : null
  if (!plugin) throw new Error('后台代码没有 apply()')
  // Without a list (an older app), everything the runner implements is on.
  provided = new Set(Array.isArray(m.services) ? m.services : Object.keys(allServices))
  known = new Set(Array.isArray(m.known) ? m.known : [])
  if (m.models && typeof m.models === 'object') models = { ...models, ...m.models }
  if (Array.isArray(m.workspaces)) workspaces = m.workspaces
  for (const [k, v] of Object.entries(allServices)) if (provided.has(k)) services[k] = v
  const inject = normalizeInject(plugin.inject)
  const missing = inject.required.filter((n) => !services[n])
  if (missing.length) {
    // Cordis does not apply a plugin before its required services exist.
    send({ t: 'missing', required: missing, optional: inject.optional.filter((n) => !services[n]) })
    setTimeout(() => process.exit(0), 100)
    return
  }
  for (const n of inject.optional) if (!services[n]) want(n)
  const ctx = makeCtx(String(plugin.name || m.name || 'plugin'))
  await plugin.apply(ctx, m.config || {})
  send({ t: 'ready' })
}

function stop() {
  for (const { res } of [...requests.values()]) res.destroy()
  while (disposers.length) {
    try { disposers.pop()() } catch (err) { log('warn', 'dispose failed', err) }
  }
  setTimeout(() => process.exit(0), 300).unref()
}

createInterface({ input: process.stdin }).on('line', (line) => {
  let m
  try { m = JSON.parse(line) } catch { return }
  switch (m.t) {
    case 'init':
      start(m).catch((err) => {
        send({ t: 'fatal', msg: String((err && err.message) || err).slice(0, 500) })
        setTimeout(() => process.exit(1), 100)
      })
      break
    case 'event': {
      const s = sessionOf(m.session.id, m.session.header)
      s.events.push(m.event)
      if (s.events.length > MAX_EVENTS) s.events.splice(0, s.events.length - MAX_EVENTS)
      const { agent } = agentOf(s.id)
      bus.emit('session/event', s, m.event)
      if (m.event.type === 'turn/end') agent.emitter.emit('agent/turn-stopping', { turn: m.event.data && m.event.data.turn, reason: m.event.data && m.event.data.reason })
      break
    }
    case 'disposed': {
      const s = sessions.get(m.id) || { id: m.id, header: { id: m.id } }
      sessions.delete(m.id)
      dropAgent(m.id)
      bus.emit('session/disposed', s)
      break
    }
    case 'req':
      handleRequest(m)
      break
    case 'close': {
      const r = requests.get(m.id)
      if (r) {
        requests.delete(m.id)
        r.req.emit('close')
        r.res.destroy()
      }
      break
    }
    case 'stop':
      stop()
      break
    case 'result':
      settle(m)
      break
    case 'invoke':
      onInvoke(m)
      break
    default:
      // child-process replies: shims/child_process.mjs listens for these
      globalThis.__cocodeHostReply && globalThis.__cocodeHostReply(m)
  }
})
process.stdin.on('end', stop)
