// Module resolution for plugin back-end code (registered by runner.mjs).
//
// - Modules DSH itself provides (@deepseek-ai/cordis, @deepseek-ai/dsh-*) are
//   answered with CoCode's stand-ins when the plugin does not ship them.
// - `child_process` imported from the plugin's own files goes through a shim
//   that hands the plugin's own programs to the app (see shims/child_process.mjs).

import { pathToFileURL } from 'node:url'
import path from 'node:path'

let pluginUrl = ''
let shimDir = ''

export function initialize(data) {
  pluginUrl = pathToFileURL(data.pluginDir).href + '/'
  shimDir = data.shimDir
}

const shim = (name) => ({ url: pathToFileURL(path.join(shimDir, name)).href, shortCircuit: true })

export async function resolve(specifier, context, next) {
  const fromPlugin = Boolean(context.parentURL && context.parentURL.startsWith(pluginUrl))
  if (fromPlugin && (specifier === 'child_process' || specifier === 'node:child_process')) return shim('child_process.mjs')
  try {
    return await next(specifier, context)
  } catch (err) {
    if (specifier === '@deepseek-ai/cordis' || specifier.startsWith('@deepseek-ai/cordis/')) return shim('cordis.mjs')
    // A pet's host code imports message factories and BlockAssembler at module
    // scope; without this shim the whole back-end fails to link, not just the
    // chatter that needs a model.
    if (specifier === '@deepseek-ai/dsh-llm') return shim('dsh-llm.mjs')
    if (specifier === '@deepseek-ai/dsh-home-paths') return shim('dsh-home-paths.mjs')
    if (specifier === '@deepseek-ai/dsh-credentials') return shim('dsh-credentials.mjs')
    if (specifier === '@deepseek-ai/dsh-tools') return shim('dsh-tools.mjs')
    if (specifier === '@deepseek-ai/dsh-session') return shim('dsh-session.mjs')
    if (specifier === '@deepseek-ai/dsh-session/fork') return shim('dsh-session-fork.mjs')
    if (/^@deepseek-ai\/dsh-/.test(specifier)) return { url: `cocode-missing:${specifier}`, shortCircuit: true }
    throw err
  }
}

export async function load(url, context, next) {
  if (url.startsWith('cocode-missing:')) {
    const name = url.slice('cocode-missing:'.length)
    // Named imports from it fail at link time with Node's own message, which names the module.
    return {
      format: 'module',
      shortCircuit: true,
      source: `export default new Proxy({}, { get(_t, k) { throw new Error(${JSON.stringify(`CoCode 没有提供 DSH 模块 ${name}`)} + ' (' + String(k) + ')') } })`
    }
  }
  return next(url, context)
}
