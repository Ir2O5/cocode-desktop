'use strict';

/*
 * `llm` for DSH plugin back-ends: the app calls the model on a plugin's behalf.
 *
 * The plugin never sees a credential. Its request goes, from the main process,
 * through the same endpoint the agent uses (the local account gateway, or the
 * user's own API base URL and key) as an OpenAI-compatible Chat Completions
 * call — the one route every account model and most API-key providers accept.
 *
 * Each plugin has a daily token limit (LIMITS.dailyTokens unless the user set
 * one in Settings; 0 means "not allowed"). Usage is kept in the app's own folder,
 * where the plugin cannot write, and resets at local midnight. A call is refused
 * once the day's usage reaches the limit; a call in flight finishes.
 */

const fs = require('fs');
const path = require('path');
const { CONFIG_DIR, writeFileAtomic } = require('./paths.cjs');
const capabilities = require('./plugin-capabilities.cjs');
const { modelInfoFor } = require('./model-profiles.cjs');

let electronNet = null;
try { electronNet = require('electron').net; } catch (_) {}
const safeFetch = (url, init) => (electronNet && typeof electronNet.fetch === 'function' ? electronNet.fetch(url, init) : fetch(url, init));

const USAGE_FILE = path.join(CONFIG_DIR, 'plugin-usage.json');
const MAX_OUTPUT_TOKENS = 4096;
const MAX_INPUT_CHARS = 200000;
const MAX_CONCURRENT = 2;
const TIMEOUT_MS = 120000;

const today = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** DSH message content (string, or blocks) → plain text. */
function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((b) => (typeof b === 'string' ? b : b && typeof b.text === 'string' ? b.text : '')).filter(Boolean).join('\n');
  if (content && typeof content.text === 'string') return content.text;
  return '';
}

const IMAGE_TYPES = /^image\/(png|jpeg|gif|webp)$/;
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;

/** Inline images of a user message (the runner resolves attachment blocks to base64). */
function imagesOf(content) {
  if (!Array.isArray(content)) return [];
  return content
    .filter((b) => b && b.type === 'image' && typeof b.data === 'string' && b.data)
    .map((b) => ({ mediaType: IMAGE_TYPES.test(b.mediaType) ? b.mediaType : 'image/png', data: b.data.replace(/^data:[^;,]+;base64,/, '') }));
}

/** DSH llm options → Chat Completions messages (images as image_url parts on user messages). */
function toMessages(opts) {
  const out = [];
  const system = textOf(opts.system);
  if (system) out.push({ role: 'system', content: system });
  for (const m of Array.isArray(opts.messages) ? opts.messages : []) {
    if (!m) continue;
    const role = m.role === 'assistant' ? 'assistant' : m.role === 'system' ? 'system' : 'user';
    const text = textOf(m.content);
    const images = role === 'user' ? imagesOf(m.content) : [];
    if (images.length) {
      out.push({ role, content: [...(text ? [{ type: 'text', text }] : []), ...images.map((i) => ({ type: 'image_url', image_url: { url: `data:${i.mediaType};base64,${i.data}` } }))] });
    } else if (text) {
      out.push({ role, content: text });
    }
  }
  return out;
}

/** Characters of text, and bytes of inline images, in a message list. */
function sizeOf(messages) {
  let chars = 0;
  let image = 0;
  for (const m of messages) {
    if (typeof m.content === 'string') chars += m.content.length;
    else for (const p of m.content) {
      if (p.type === 'text') chars += p.text.length;
      else image += Math.floor((p.image_url.url.length - p.image_url.url.indexOf(',') - 1) * 0.75);
    }
  }
  return { chars, image };
}

/** Read an SSE (or plain JSON) Chat Completions response → { text, usage }. */
async function readCompletion(res) {
  const type = res.headers.get('content-type') || '';
  if (!/event-stream/.test(type)) {
    const j = await res.json();
    const c = j.choices && j.choices[0];
    return { text: String((c && c.message && c.message.content) || ''), usage: j.usage || null, finish: c && c.finish_reason };
  }
  let text = '';
  let usage = null;
  let finish = null;
  let buf = '';
  const decoder = new TextDecoder();
  const take = (line) => {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') return;
    let j;
    try { j = JSON.parse(data); } catch (_) { return; }
    if (j.error) throw new Error(String(j.error.message || j.error));
    const c = j.choices && j.choices[0];
    if (c && c.delta && typeof c.delta.content === 'string') text += c.delta.content;
    if (c && c.finish_reason) finish = c.finish_reason;
    if (j.usage) usage = j.usage;
  };
  for await (const chunk of res.body) {
    buf += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      take(buf.slice(0, nl).replace(/\r$/, ''));
      buf = buf.slice(nl + 1);
    }
  }
  if (buf) take(buf);
  return { text, usage, finish };
}

class PluginLlm {
  /**
   * @param {object} deps
   * @param {() => Promise<{ baseUrl: string, apiKey: string }>} deps.endpoint
   * @param {() => object} deps.settings
   * @param {() => Promise<Array<{ id: string, name?: string }>>} [deps.listModels]
   * @param {typeof fetch} [deps.fetch]
   * @param {string} [deps.usageFile]
   */
  constructor(deps) {
    this.deps = deps;
    this.fetch = deps.fetch || safeFetch;
    this.file = deps.usageFile || USAGE_FILE;
    this.usage = this.load();
    this.inflight = new Map();
    this.models = null; // { at, list }
    this.off = capabilities.register('llm', (ctx, method, args) => this.handle(ctx.dir, method, args));
  }

  load() {
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf-8'));
      return j && typeof j === 'object' ? j : {};
    } catch (_) {
      return {};
    }
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      writeFileAtomic(this.file, JSON.stringify(this.usage, null, 2));
    } catch (err) {
      console.error('[plugin-llm] usage not saved:', err.message);
    }
  }

  limitOf(dir) {
    const c = (this.deps.settings().pluginHost || {})[dir] || {};
    return Number.isInteger(c.dailyTokens) ? c.dailyTokens : capabilities.LIMITS.dailyTokens;
  }

  /** Today's use for the settings page. */
  usageOf(dir) {
    const u = this.usage[dir];
    const fresh = u && u.day === today();
    return { tokens: fresh ? u.tokens : 0, calls: fresh ? u.calls : 0, limit: this.limitOf(dir) };
  }

  record(dir, tokens) {
    const day = today();
    const u = this.usage[dir] && this.usage[dir].day === day ? this.usage[dir] : { day, tokens: 0, calls: 0 };
    u.tokens += Math.max(0, Math.round(tokens));
    u.calls += 1;
    this.usage[dir] = u;
    this.save();
  }

  async handle(dir, method, args) {
    if (method === 'complete') return this.complete(dir, args[0] || {});
    if (method === 'listModels') return this.listModels();
    if (method === 'modelInfo') return this.modelInfo(args[0], args[1]);
    throw new Error(`unknown llm method ${method}`);
  }

  /**
   * DSH's `llm.resolveModelInfo(provider, model)`: what this account can say
   * about the model. A name the account does not offer is echoed back without
   * capabilities — the plug-in then sees "unknown" instead of a wrong answer.
   */
  async modelInfo(provider, model) {
    const asked = typeof model === 'string' ? model.trim() : '';
    const current = String(this.deps.settings().model || '');
    const list = await this.listModels().catch(() => []);
    const known = asked ? list.some((m) => m.id === asked) : Boolean(current);
    const actual = asked ? (known ? asked : '') : current;
    return {
      provider: typeof provider === 'string' && provider ? provider : 'cocode',
      model: actual || asked || current,
      ...(actual ? modelInfoFor(actual) : {})
    };
  }

  async listModels() {
    if (this.models && Date.now() - this.models.at < 10 * 60 * 1000) return this.models.list;
    const raw = this.deps.listModels ? await this.deps.listModels().catch(() => []) : [];
    const list = (Array.isArray(raw) ? raw : []).filter((m) => m && m.id).map((m) => ({ id: String(m.id), name: String(m.name || m.label || m.id) }));
    this.models = { at: Date.now(), list };
    return list;
  }

  /** The requested model when this account offers it, else the user's current model. */
  async modelFor(requested) {
    const fallback = String(this.deps.settings().model || '');
    if (typeof requested !== 'string' || !requested) return fallback;
    const list = await this.listModels();
    return list.some((m) => m.id === requested) ? requested : fallback;
  }

  async complete(dir, opts) {
    const { tokens, limit } = this.usageOf(dir);
    if (limit <= 0) throw Object.assign(new Error('你没有允许这个插件调用模型（设置 → 插件）'), { code: 'EBUDGET' });
    if (tokens >= limit) throw Object.assign(new Error(`这个插件今天的模型额度（${limit} token）已用完，明天恢复；可以在「设置 → 插件」里调整`), { code: 'EBUDGET' });
    const running = this.inflight.get(dir) || 0;
    if (running >= MAX_CONCURRENT) throw Object.assign(new Error('这个插件同时调用模型的次数太多了，请稍后再试'), { code: 'EBUSY' });

    const messages = toMessages(opts);
    if (!messages.some((m) => m.role !== 'system')) throw new Error('llm 调用没有消息内容');
    const { chars: inChars, image } = sizeOf(messages);
    if (inChars > MAX_INPUT_CHARS) throw new Error(`llm 调用的输入太长（${inChars} 字）`);
    if (image > MAX_IMAGE_BYTES) throw new Error(`llm 调用的图片太大（${Math.round(image / 1048576)} MB）`);
    const model = await this.modelFor(opts.model);
    if (!model) throw new Error('没有可用的模型：请先在 CoCode 里选一个模型');
    const body = {
      model,
      messages,
      max_tokens: Math.min(Math.max(1, Number(opts.maxTokens) || 1024), MAX_OUTPUT_TOKENS),
      stream: true,
      stream_options: { include_usage: true }
    };
    if (Number.isFinite(opts.temperature)) body.temperature = Math.min(2, Math.max(0, opts.temperature));

    this.inflight.set(dir, running + 1);
    let result = null;
    let accepted = false;
    try {
      const ep = await this.deps.endpoint();
      const res = await this.fetch(`${String(ep.baseUrl).replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ep.apiKey}`, 'X-CoCode-Client': 'dsh-plugin' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS)
      });
      if (!res.ok) {
        const detail = (await res.text().catch(() => '')).slice(0, 300);
        throw new Error(`模型请求失败（HTTP ${res.status}）${detail ? `：${detail}` : ''}`);
      }
      accepted = true;
      result = await readCompletion(res);
      return { text: result.text, model, usage: result.usage, finish: result.finish || 'stop' };
    } finally {
      this.inflight.set(dir, (this.inflight.get(dir) || 1) - 1);
      // Count what the provider accepted, even when the stream broke half-way;
      // estimate when it reports no usage (about two characters per token for mixed CJK text).
      if (accepted) {
        const u = result && result.usage;
        const used = u && Number.isFinite(u.total_tokens) ? u.total_tokens
          : u && Number.isFinite(u.prompt_tokens) ? u.prompt_tokens + (u.completion_tokens || 0)
            : Math.ceil((inChars + ((result && result.text.length) || 0)) / 2);
        this.record(dir, used);
      }
    }
  }

  close() {
    this.off();
  }
}

module.exports = { PluginLlm, toMessages, sizeOf, readCompletion, USAGE_FILE };
