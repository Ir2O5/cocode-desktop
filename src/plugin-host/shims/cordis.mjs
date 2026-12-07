// Stand-in for @deepseek-ai/cordis when a plugin imports it without shipping it.
// Plugins mostly use it for Schema (config declarations) and the Context type;
// CoCode passes a plain ctx to apply(), so these only need to exist.

const chain = () => {
  const fn = (value) => value
  return new Proxy(fn, {
    get: (_t, k) => (k === 'dict' ? {} : k === Symbol.toPrimitive ? undefined : () => chain()),
    apply: (_t, _this, args) => args[0]
  })
}

export const Schema = chain()
export class Context {}
export class Service {
  constructor(ctx) { this.ctx = ctx }
}
export const z = chain()
export default { Schema, Context, Service }
