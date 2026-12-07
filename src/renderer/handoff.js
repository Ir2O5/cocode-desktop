'use strict';

/*
 * Carrying a conversation over between the general and the Claude-native engine.
 *
 * A conversation that runs on the general (Codex) engine cannot call a Claude
 * model: the gateway forwards its OpenAI-style request untouched and Claude only
 * understands /v1/messages ("tool_choice: Input should be an object"). The
 * Claude engine, in turn, only knows Claude models. So when the user picks a
 * model the open conversation's engine cannot run, the app starts a conversation
 * on the right engine in the same folder and hands it a digest of what was said.
 *
 * Pure functions, no DOM: the same file runs in the page and in the tests.
 */
(function (root) {
  const TAG_OPEN = '<previous_conversation>';
  const TAG_CLOSE = '</previous_conversation>';
  const MAX_TOTAL = 24000;
  const MAX_USER = 3000;
  const MAX_AGENT = 4000;
  const MAX_FILES = 20;

  /** The digest block is context for the model, not something the user typed. */
  const BLOCK_RE = /<previous_conversation>[\s\S]*?<\/previous_conversation>\s*/;

  const CLAUDE_RE = /claude|anthropic/i;
  const GEMINI_RE = /gemini|gemma|双子/i;

  function clip(text, max) {
    const t = String(text || '').trim();
    if (t.length <= max) return t;
    const head = Math.floor(max * 0.7);
    return `${t.slice(0, head)}\n…（中间省略）…\n${t.slice(t.length - (max - head))}`;
  }

  /**
   * @param {{turns:Array}} view  the conversation being left
   * @param {(raw:string)=>{text:string}} parseUser  strips the app's own notes from a user message
   * @returns {string} the digest, or '' when there is nothing to carry
   */
  function digest(view, parseUser) {
    const parse = typeof parseUser === 'function' ? parseUser : (t) => ({ text: t });
    const blocks = [];
    const files = new Set();
    for (const turn of (view && view.turns) || []) {
      if (!turn || turn._placeholder) continue;
      const lines = [];
      for (const item of turn.items || []) {
        if (item.type === 'userMessage') {
          const raw = (item.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
          const text = parse(raw.replace(BLOCK_RE, '')).text;
          if (text) lines.push(`用户：${clip(text, MAX_USER)}`);
        } else if (item.type === 'agentMessage' && item.text) {
          lines.push(`助手：${clip(item.text, MAX_AGENT)}`);
        } else if (item.type === 'fileChange') {
          for (const c of item.changes || []) if (c && c.path) files.add(c.path);
        }
      }
      if (lines.length) blocks.push(lines.join('\n'));
    }
    if (!blocks.length) return '';
    // Newest first until the budget runs out, then back to reading order.
    const kept = [];
    let used = 0;
    for (let i = blocks.length - 1; i >= 0; i--) {
      if (used + blocks[i].length > MAX_TOTAL && kept.length) break;
      kept.unshift(blocks[i]);
      used += blocks[i].length;
    }
    const omitted = blocks.length - kept.length;
    const parts = [];
    if (omitted > 0) parts.push(`（更早的 ${omitted} 轮对话已省略）`);
    parts.push(kept.join('\n\n'));
    if (files.size) parts.push(`此前修改过的文件：\n${[...files].slice(0, MAX_FILES).map((f) => `- ${f}`).join('\n')}`);
    return parts.join('\n\n');
  }

  /** Put the digest in front of the user's first text part. */
  function withContext(input, context) {
    if (!context) return input;
    const note = `${TAG_OPEN}\n以下是用户此前与另一个模型的对话摘要，用户现在切换到你继续。仅作背景参考，不要复述；直接回答用户接下来的消息。\n\n${context}\n${TAG_CLOSE}`;
    const list = (input || []).map((c) => ({ ...c }));
    const at = list.findIndex((c) => c.type === 'text');
    if (at >= 0) list[at].text = `${note}\n\n${list[at].text}`;
    else list.push({ type: 'text', text: note, text_elements: [] });
    return list;
  }

  /**
   * Should this send continue in a new conversation on the other engine?
   *
   * Only when the open conversation's engine cannot run the model: a Claude
   * model cannot run on the general engine, and the native engines only know
   * their own vendor's models (picking Gemini on the Claude engine used to fail
   * with "model not found: anthropic/gemini-…").
   *
   * The Gemini native setting is not a reason to move: the general engine runs
   * Gemini fine, so an existing conversation keeps the engine it was created
   * on, and the setting only decides how new conversations start. Turning it
   * off likewise leaves conversations already on the native engine there.
   *
   * @param {{engine?:string}|null} meta   the open conversation's metadata
   * @param {string} model                 the model about to be used
   * @param {boolean} claudeNative         the "Claude engine" setting is on
   * @returns {false|'toClaude'|'toGeneral'}
   */
  function imageHandoff(meta) {
    return meta?.engine === 'claude' || meta?.engine === 'gemini' ? 'toGeneral' : false;
  }

  function needsHandoff(meta, model, claudeNative) {
    if (!meta || !model) return false;
    const wantsClaude = CLAUDE_RE.test(String(model));
    const wantsGemini = GEMINI_RE.test(String(model));
    if (meta.engine === 'claude') return wantsClaude ? false : 'toGeneral';
    // Claude only runs on its own engine, wherever the conversation came from.
    if (claudeNative !== false && wantsClaude) return 'toClaude';
    // Leaving the Gemini engine lands on the general one (see `forcesGeneral`).
    if (meta.engine === 'gemini') return wantsGemini ? false : 'toGeneral';
    return false;
  }

  /**
   * A handoff to the general engine must stay there: picking Gemini in a
   * Claude-native conversation used to open a Gemini-native one instead.
   */
  function forcesGeneral(direction) {
    return direction === 'toGeneral';
  }

  /**
   * The earlier conversation's turns, shown read-only at the top of the one it
   * continues in, so switching models no longer looks like the chat was cut
   * off. Copies: the old conversation keeps its own objects.
   *
   * Runtime-only keys stay behind. A pacer (`_pace`, `_rpace`) holds its item and
   * the item holds the pacer, so copying one through JSON threw "Converting
   * circular structure to JSON" the moment a conversation switched engines
   * while a reply or a thinking trace was on screen (Claude → DeepSeek).
   * `_model` and `_localStart` are not runtime state: the carried turns draw
   * their model divider and clock from them.
   */
  const KEEP_UNDERSCORE = new Set(['_model', '_localStart']);

  function inherit(turns) {
    const out = [];
    for (const turn of turns || []) {
      if (!turn || turn._placeholder) continue;
      const copy = JSON.parse(JSON.stringify(turn, (k, v) => (
        k && k.charAt(0) === '_' && !KEEP_UNDERSCORE.has(k) ? undefined : v
      )));
      if (copy.status === 'inProgress') copy.status = 'interrupted';
      copy._inherited = true;
      out.push(copy);
    }
    return out;
  }

  const api = { BLOCK_RE, digest, withContext, needsHandoff, imageHandoff, forcesGeneral, inherit };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Handoff = api;
})(typeof window !== 'undefined' ? window : globalThis);
