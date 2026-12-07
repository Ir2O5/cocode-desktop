'use strict';

const fs = require('node:fs');
const path = require('node:path');

const MARK = '/* cocode-subagent-limit-v1 */';
const HEAD = 'var DelegateInvocation = class extends BaseToolInvocation {';
const WRAPPER = `
${MARK}
const cocodeSubagentCalls = new WeakMap();
const cocodeDelegateExecute = DelegateInvocation.prototype.execute;
DelegateInvocation.prototype.execute = async function(options) {
  const limit = Number(process.env.COCODE_SUBAGENT_LIMIT);
  if (!Number.isSafeInteger(limit) || limit <= 0) return cocodeDelegateExecute.call(this, options);
  options?.abortSignal?.throwIfAborted();
  // Local and remote delegates inherit this conversation's config. Different
  // ACP sessions have different configs and must not consume each other's slots.
  const root = this.context.config;
  const running = cocodeSubagentCalls.get(root) || 0;
  if (running >= limit) {
    throw new Error(\`Sub-agent concurrency limit reached (\${limit} running children). Wait for a child to finish before starting another.\`);
  }
  cocodeSubagentCalls.set(root, running + 1);
  try {
    return await cocodeDelegateExecute.call(this, options);
  } finally {
    const remaining = cocodeSubagentCalls.get(root) - 1;
    if (remaining) cocodeSubagentCalls.set(root, remaining);
    else cocodeSubagentCalls.delete(root);
  }
};
`;

function patchSubagentLimit(dir, { required = true } = {}) {
  let seen = 0;
  let changed = 0;
  for (const name of fs.readdirSync(dir).filter((file) => /^(chunk-|gemini-).*\.js$/.test(file))) {
    const file = path.join(dir, name);
    const source = fs.readFileSync(file, 'utf-8');
    const start = source.indexOf(HEAD);
    if (start === -1) continue;
    seen++;
    if (source.includes(MARK)) continue;
    const end = source.indexOf('\n};', start);
    if (end === -1 || !source.slice(start, end).includes('async execute(options) {')) {
      throw new Error(`${name}: Gemini sub-agent execute anchor not found`);
    }
    const at = end + '\n};'.length;
    fs.writeFileSync(file, source.slice(0, at) + '\n' + WRAPPER + source.slice(at));
    changed++;
  }
  if (required && !seen) throw new Error('Gemini 子智能体上限无法生效：未找到兼容的子智能体执行入口，请更新内置引擎。');
  return changed;
}

module.exports = { patchSubagentLimit, MARK };
