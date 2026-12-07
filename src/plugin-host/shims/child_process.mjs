// `child_process` as seen by a plugin's back-end code.
//
// The back-end runs in codex's sandbox, which also keeps the programs it starts
// away from the window server, so a desktop-pet helper could never open its
// window. Programs that ship inside the plugin's own folder are therefore
// started by the app, outside the sandbox, if the user allowed that when
// switching the back-end on; their stdin/stdout/stderr are piped back here.
// Everything else (python3, sh, …) starts normally, inside the sandbox.

import * as real from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import fs from 'node:fs'
import path from 'node:path'

const PLUGIN_DIR = fs.realpathSync(process.env.COCODE_PLUGIN_DIR)
const host = globalThis.__cocodeHost
const children = new Map()
let next = 1

globalThis.__cocodeHostReply = (m) => {
  const c = children.get(m.id)
  if (!c) return
  switch (m.t) {
    case 'spawned':
      c.pid = m.pid
      c.emit('spawn')
      break
    case 'stdout':
      c.stdout.write(Buffer.from(m.data, 'base64'))
      break
    case 'stderr':
      c.stderr.write(Buffer.from(m.data, 'base64'))
      break
    case 'spawnError': {
      const err = Object.assign(new Error(m.msg), { code: m.code || 'EACCES' })
      c.exitCode = -1
      children.delete(m.id)
      c.emit('error', err)
      c.stdout.end()
      c.stderr.end()
      break
    }
    case 'exit':
      c.exitCode = m.code
      c.signalCode = m.signal || null
      children.delete(m.id)
      c.stdout.end()
      c.stderr.end()
      c.emit('exit', m.code, m.signal || null)
      setImmediate(() => c.emit('close', m.code, m.signal || null))
      break
    default:
      break
  }
}

/** A path to a program inside the plugin's folder, or null. */
function ownProgram(command, cwd) {
  try {
    const p = fs.realpathSync(path.resolve(cwd || process.cwd(), String(command)))
    const rel = path.relative(PLUGIN_DIR, p)
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? p : null
  } catch {
    return null
  }
}

function proxied(command, args, options) {
  const id = next++
  const c = new EventEmitter()
  c.stdout = new PassThrough()
  c.stderr = new PassThrough()
  c.stdin = new Writable({
    write(chunk, _enc, cb) {
      host.send({ t: 'stdin', id, data: Buffer.from(chunk).toString('base64') })
      cb()
    },
    final(cb) {
      host.send({ t: 'stdin', id, end: true })
      cb()
    }
  })
  c.pid = undefined
  c.exitCode = null
  c.signalCode = null
  c.killed = false
  c.kill = (signal = 'SIGTERM') => {
    if (c.exitCode !== null) return false
    c.killed = true
    host.send({ t: 'kill', id, signal: String(signal) })
    return true
  }
  c.ref = () => c
  c.unref = () => c
  children.set(id, c)
  const env = {}
  for (const [k, v] of Object.entries((options && options.env) || {})) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && typeof v === 'string' && v.length < 4096) env[k] = v
  }
  host.send({ t: 'spawn', id, command, args: (args || []).map(String).slice(0, 64), env })
  return c
}

export function spawn(command, args, options) {
  if (!Array.isArray(args)) { options = args; args = [] }
  const prog = ownProgram(command, options && options.cwd)
  return prog ? proxied(prog, args, options) : real.spawn(command, args, options)
}

export function execFile(file, args, options, cb) {
  if (typeof args === 'function') { cb = args; args = []; options = {} }
  else if (typeof options === 'function') { cb = options; options = {} }
  if (!Array.isArray(args)) { options = args || {}; args = [] }
  const prog = ownProgram(file, options && options.cwd)
  if (!prog) return real.execFile(file, args, options, cb)
  const c = proxied(prog, args, options)
  const out = []
  const err = []
  c.stdout.on('data', (d) => out.push(d))
  c.stderr.on('data', (d) => err.push(d))
  c.once('error', (e) => cb && cb(e, '', ''))
  c.once('close', (code) => cb && cb(code ? Object.assign(new Error(`exit ${code}`), { code }) : null, Buffer.concat(out).toString(), Buffer.concat(err).toString()))
  return c
}

export const exec = real.exec
export const execSync = real.execSync
export const execFileSync = real.execFileSync
export const spawnSync = real.spawnSync
export const fork = real.fork
export const ChildProcess = real.ChildProcess
export default { ...real, spawn, execFile }
