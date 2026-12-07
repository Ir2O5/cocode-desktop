// A DSH tool's `parameters` → the JSON Schema an MCP client expects as inputSchema.
//
// DSH's defineTool accepts two shapes, and plugins use both:
//   - JSON Schema: { type: 'object', properties: {...}, required: [...] }
//   - a property map: { text: { type: 'string', required: true, description }, tags: {...} }
//     where `required` sits on each property (the host converts it).
// Anything else (a zod / schemastery object CoCode cannot introspect) becomes an
// open object, so the tool stays callable and the plugin validates its own input.

const OPEN = { type: 'object', properties: {}, additionalProperties: true }

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype
}

/** One property: drop the map-style `required: true` flag, recurse into items / nested maps. */
function property(spec) {
  if (!isPlainObject(spec)) return {}
  const out = {}
  for (const [k, v] of Object.entries(spec)) {
    if (k === 'required' && typeof v === 'boolean') continue
    if (typeof v === 'function') continue
    out[k] = v
  }
  if (isPlainObject(out.items)) out.items = property(out.items)
  if (out.type === 'object' && isPlainObject(out.properties)) {
    const nested = toJsonSchema(out.properties)
    out.properties = nested.properties
    if (nested.required && nested.required.length && !Array.isArray(spec.required)) out.required = nested.required
  }
  return out
}

export function toJsonSchema(parameters) {
  if (parameters == null) return { type: 'object', properties: {} }
  if (!isPlainObject(parameters)) {
    for (const fn of ['toJSONSchema', 'toJSON']) {
      try {
        if (typeof parameters[fn] === 'function') {
          const s = parameters[fn]()
          if (isPlainObject(s) && (s.type === 'object' || s.properties)) return { type: 'object', ...s }
        }
      } catch {}
    }
    return { ...OPEN }
  }
  if (parameters.type === 'object' || (isPlainObject(parameters.properties) && !('type' in parameters.properties))) {
    const props = {}
    for (const [k, v] of Object.entries(parameters.properties || {})) props[k] = property(v)
    const out = { ...parameters, type: 'object', properties: props }
    if (!Array.isArray(out.required)) delete out.required
    return out
  }
  const properties = {}
  const required = []
  for (const [k, v] of Object.entries(parameters)) {
    if (!isPlainObject(v)) continue
    properties[k] = property(v)
    if (v.required === true) required.push(k)
  }
  return required.length ? { type: 'object', properties, required } : { type: 'object', properties }
}

/** What execute() returned → text for the model. */
export function resultText(value) {
  if (value == null) return ''
  if (typeof value === 'string') return value
  if (Array.isArray(value) && value.every((b) => b && b.type === 'text' && typeof b.text === 'string')) return value.map((b) => b.text).join('\n')
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}
