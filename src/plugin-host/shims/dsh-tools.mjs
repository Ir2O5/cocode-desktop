// Stand-in for @deepseek-ai/dsh-tools when a plugin imports it without shipping
// its own copy. DSH's defineTool converts and validates the spec; CoCode does
// the schema conversion when the tool is registered (tool-schema.mjs), so here
// the definition passes through unchanged.

export function defineTool(options) {
  if (!options || typeof options.name !== 'string' || typeof options.execute !== 'function') {
    throw new TypeError('defineTool needs { name, execute }')
  }
  return options
}

export default { defineTool }
