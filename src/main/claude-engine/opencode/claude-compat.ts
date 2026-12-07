import type { JSONSchema7 } from "@ai-sdk/provider"

/**
 * Claude models are trained against snake_case tool arguments
 * (`file_path`, `old_string`, `replace_all`). opencode's own tools use
 * camelCase, which forces the model to translate on every call and produces
 * avoidable rejected calls. This adapter renames only the arguments the model
 * sees; tool ids, permission keys and plugin hooks keep their internal names.
 *
 * Enabled by the CoCode Claude channel with COCODE_CLAUDE_COMPAT=1.
 */
const PARAMS: Record<string, Record<string, string>> = {
  read: { filePath: "file_path" },
  write: { filePath: "file_path" },
  edit: {
    filePath: "file_path",
    oldString: "old_string",
    newString: "new_string",
    replaceAll: "replace_all",
  },
  websearch: { numResults: "num_results" },
}

export type Surface = {
  schema: JSONSchema7
  /** external (snake_case) key -> internal (camelCase) key */
  reverse: Record<string, string>
}

export function enabled() {
  return process.env.COCODE_CLAUDE_COMPAT === "1"
}

/**
 * Rename a tool's top-level JSON Schema properties to Claude's native spelling.
 * Nested object shapes (todos, etc.) are left alone: they already match.
 */
export function surface(id: string, schema: JSONSchema7): Surface {
  const params = PARAMS[id]
  if (!params) return { schema, reverse: {} }
  const reverse: Record<string, string> = {}
  const properties: NonNullable<JSONSchema7["properties"]> = {}
  for (const [key, value] of Object.entries(schema.properties || {})) {
    const external = params[key] || key
    properties[external] = value
    reverse[external] = key
  }
  const required = Array.isArray(schema.required) ? schema.required.map((key) => params[key] || key) : schema.required
  return { schema: { ...schema, properties, ...(required ? { required } : {}) }, reverse }
}

/**
 * Turn the arguments the model sent back into the internal spelling. Unknown
 * keys are preserved so a model that still uses camelCase keeps working.
 */
export function internal(args: unknown, reverse: Record<string, string>): unknown {
  if (!args || typeof args !== "object" || Array.isArray(args)) return args
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
    out[reverse[key] || key] = value
  }
  // Claude Code's TodoWrite includes activeForm; opencode's todo model does
  // not. Drop the extra key instead of failing the whole call.
  if (Array.isArray(out.todos)) {
    out.todos = out.todos.map((todo) => {
      if (!todo || typeof todo !== "object" || Array.isArray(todo)) return todo
      const { activeForm: _activeForm, ...rest } = todo as Record<string, unknown>
      return rest
    })
  }
  return out
}
