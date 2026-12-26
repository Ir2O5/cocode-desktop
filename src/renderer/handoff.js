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
  const agentMessage = typeof module === 'object' && module.exports
    ? require('../shared/agent-message.js') : root.AgentMessage;
  const TAG_OPEN = '<previous_conversation>';
  const TAG_CLOSE = '</previous_conversation>';
  const MAX_TOTAL = 24000;
  const MAX_USER = 3000;
  const MAX_AGENT = 4000;
  const MAX_FILES = 20;
  const MAX_DIGEST = 23200;
  const GOAL_BUDGET = 1100;
  const CONSTRAINT_BUDGET = 5600;
  const OPEN_BUDGET = 1600;
  const FILE_BUDGET = 3000;
  const WANT_RE = /(?:必须|务必|一定要|不要|不能|禁止|不得|别(?:再)?|保留|记住|记得|始终|总是|只能|仅限|至少|不超过|保持|沿用|改为|改成|不再|取消|撤销|约束|要求|must|never|keep|preserve|always|only|don't|do not|should not)/i;
  const CORRECTION_RE = /(?:取消|撤销|不要|不再|别|停止|改为|改成|replace|cancel|stop|instead)/i;
  const GOAL_RE = /(?:目标|最终|需要完成|帮我|帮忙|请(?:帮|写|做|制作|实现|解决|生成)|我要|我们要|任务是|长期)/i;
  const OPEN_RE = /(?:未完成|待办|TODO|下一步|接下来|稍后)/i;
  const STOP_TOPICS = new Set(['要求','需要','不要','不能','禁止','不得','必须','务必','一定','保留','记住','记得','始终','总是','只能','保持','沿用','改为','改成','不再','取消','撤销','约束','这个','一下','帮我','我们','你们','可以','现在','然后','以及','或者','如果','但是','因为','已经','问题','请保','要保']);

  /** The digest block is context for the model, not something the user typed. */
  const BLOCK_RE = /<previous_conversation>[\s\S]*?<\/previous_conversation>\s*/;

  const CLAUDE_RE = /claude|anthropic/i;
  const GEMINI_RE = /gemini|gemma|双子/i;

  function clip(text, max) {
    const t = String(text || '').trim();
    if (t.length <= max) return t;
    const marker = '\n…（中间省略）…\n';
    if (max <= marker.length + 2) return t.slice(0, Math.max(0, max));
    const room = max - marker.length;
    const head = Math.floor(room * 0.7);
    return `${t.slice(0, head)}${marker}${t.slice(t.length - (room - head))}`;
  }

  function normalizePath(raw, cwd = '', platform = '') {
    let p = String(raw || '').trim().replace(/^['"]|['"]$/g, '').replace(/\\/g, '/');
    if (!p) return '';
    const drive = /^([a-zA-Z]):\//.exec(p);
    let prefix = drive ? `${drive[1].toLowerCase()}:/` : p.startsWith('/') ? '/' : '';
    let body = drive ? p.slice(3) : p.startsWith('/') ? p.slice(1) : p;
    if (!prefix) {
      const base = String(cwd || '').replace(/\\/g, '/');
      const bd = /^([a-zA-Z]):\//.exec(base);
      if (bd) { prefix = `${bd[1].toLowerCase()}:/`; body = `${base.slice(3).replace(/\/+$/, '')}/${p}`; }
      else if (base.startsWith('/')) { prefix = '/'; body = `${base.slice(1).replace(/\/+$/, '')}/${p}`; }
    }
    const stack = [];
    for (const part of body.split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') { if (stack.length && stack.at(-1) !== '..') stack.pop(); else if (!prefix) stack.push('..'); }
      else stack.push(part);
    }
    let out = prefix + stack.join('/');
    if (platform === 'win32') out = out.toLowerCase();
    return out.replace(/\/+$/, '') || (prefix === '/' ? '/' : '');
  }

  function topicSet(text) {
    const out = new Set();
    const s = String(text || '').toLowerCase();
    for (const w of s.match(/[a-z0-9]{2,}/g) || []) if (!STOP_TOPICS.has(w)) out.add(w);
    for (const run of s.match(/[\u4e00-\u9fff]+/g) || []) {
      for (let i = 0; i + 1 < run.length; i++) {
        const bg = run.slice(i, i + 2);
        if (!STOP_TOPICS.has(bg)) out.add(bg);
      }
    }
    return out;
  }

  function selectFiles(turns, opts = {}) {
    const seen = new Set();
    const out = [];
    for (let i = (turns || []).length - 1; i >= 0 && out.length < MAX_FILES; i--) {
      const items = turns[i] && turns[i].items || [];
      for (let j = items.length - 1; j >= 0 && out.length < MAX_FILES; j--) {
        const item = items[j];
        if (!item || item.type !== 'fileChange') continue;
        const changes = item.changes || [];
        for (let k = changes.length - 1; k >= 0 && out.length < MAX_FILES; k--) {
          const raw = changes[k] && changes[k].path;
          if (typeof raw !== 'string' || !raw.trim()) continue;
          const path = raw.trim();
          const key = normalizePath(path, opts.cwd || '', opts.platform || '');
          if (!key || seen.has(key)) continue;
          seen.add(key);
          out.push({ path, key });
        }
      }
    }
    return out;
  }

  /**
   * @param {{turns:Array}} view  the conversation being left
   * @param {(raw:string)=>{text:string}} parseUser  strips the app's own notes from a user message
   * @returns {string} the digest, or '' when there is nothing to carry
   */
  function digest(view, parseUser, options = {}) {
    const turns = (view && view.turns) || [];
    const parse = typeof parseUser === 'function' ? parseUser : (t) => ({ text: t });
    const opts = {
      cwd: options.cwd != null ? options.cwd : (view && view.cwd) || '',
      platform: options.platform != null ? options.platform : (view && view.platform) || ''
    };
    const blocks = [], constraints = [], open = [];
    let goal = null;
    for (let i = 0; i < turns.length; i++) {
      const turn = turns[i];
      if (!turn || turn._placeholder) continue;
      const lines = [];
      const turnNo = i + 1;
      let lastUser = '', lastAgent = '';
      for (const item of turn.items || []) {
        if (!item) continue;
        if (item.type === 'userMessage') {
          const raw = (item.content || []).filter((c) => c && c.type === 'text')
            .map((c) => c.text || '').join('\n').replace(BLOCK_RE, '');
          // The display parser strips a peer's envelope. Keep its role out of user goals and constraints.
          const peer = agentMessage?.parse(raw);
          if (peer) {
            lines.push(`协作消息（非用户指令）：${clip(peer.text, MAX_USER)}`);
            continue;
          }
          const text = String(parse(raw)?.text || '').trim();
          if (!text) continue;
          lastUser = text;
          lines.push(`用户：${clip(text, MAX_USER)}`);
          if ((!goal && GOAL_RE.test(text)) || (goal && /(?:目标.*改为|现在只做|改为完成|最终只)/.test(text))) goal = { text, turnNo };
          if (WANT_RE.test(text)) {
            const topics = topicSet(text);
            if (CORRECTION_RE.test(text)) {
              for (let k = constraints.length - 1; k >= 0; k--) {
                if ([...constraints[k].topics].filter((t) => topics.has(t)).length >= 2) constraints.splice(k, 1);
              }
            }
            constraints.push({ text, turnNo, topics });
          }
          if (OPEN_RE.test(text)) open.push(`- 第${turnNo}轮（用户提到待办）：${clip(text, 480)}`);
        } else if (item.type === 'agentMessage' && item.text) {
          lastAgent = item.text;
          lines.push(`助手：${clip(item.text, MAX_AGENT)}`);
        }
      }
      if (lines.length) blocks.push(lines.join('\n'));
      if (turn.status === 'inProgress' || turn.status === 'interrupted' || turn.status === 'failed') {
        const label = turn.status === 'inProgress' ? '进行中' : turn.status === 'interrupted' ? '已中断' : '未完成';
        const brief = clip(lastUser || lastAgent || (turn.error && turn.error.message) || '', 360);
        if (brief) open.push(`- 第${turnNo}轮（${label}）：${brief}`);
      }
    }
    function pack(lines, budget, newestFirst = false) {
      const seq = newestFirst ? lines : lines.slice().reverse();
      const kept = []; let used = 0;
      for (const raw of seq) {
        const text = String(raw || '').trim();
        if (!text) continue;
        const room = budget - used - (kept.length ? 1 : 0);
        if (room <= 8) break;
        const line = text.length <= room ? text : clip(text, room);
        kept.push(line);
        used += line.length + (kept.length > 1 ? 1 : 0);
      }
      return (newestFirst ? kept : kept.reverse()).join('\n');
    }
    const section = (header, lines, budget, newestFirst = false) => {
      if (!lines.length) return '';
      const prefix = header + '\n';
      const content = pack(lines, Math.max(0, budget - prefix.length), newestFirst);
      return content ? prefix + content : '';
    };
    const files = selectFiles(turns, opts);
    const goalText = goal ? section('长期目标及后续更正：', [`- 第${goal.turnNo}轮：${clip(goal.text, GOAL_BUDGET - 40)}`], GOAL_BUDGET) : '';
    const constraintsText = section('有效约束（较新的更正优先）：', constraints.map((c) => `- 第${c.turnNo}轮：${clip(c.text, 700)}`), CONSTRAINT_BUDGET);
    const openText = section('当前未完成事项：', open, OPEN_BUDGET);
    const filesText = section(`此前修改过的文件（最近修改优先，共 ${files.length} 个）：`, files.map((f) => `- ${clip(f.path, 360)}`), FILE_BUDGET, true);
    if (!blocks.length) {
      if (!filesText) return '';
      return `（没有可用的文字记录）\n\n${filesText}`;
    }
    const head = [goalText, constraintsText, openText, filesText].filter(Boolean);
    let headLength = head.reduce((n, x) => n + x.length, 0) + Math.max(0, head.length - 1) * 2;
    if (head.length) headLength += 2;
    const omission = (n) => `（更早的 ${n} 轮对话已省略）`;
    const omitReserve = omission(blocks.length).length + 2;
    const headerReserve = 64;
    const recentBudget = Math.max(0, MAX_DIGEST - headLength - omitReserve - headerReserve);
    const kept = []; let used = 0;
    for (let i = blocks.length - 1; i >= 0; i--) {
      const body = blocks[i];
      const need = body.length + (kept.length ? 2 : 0);
      if (used + need <= recentBudget) { kept.unshift(body); used += need; continue; }
      if (!kept.length && recentBudget > 24) { const one = clip(body, recentBudget); kept.unshift(one); used += one.length; }
      break;
    }
    const omitted = blocks.length - kept.length;
    const recentHeader = `最近对话（第 ${omitted + 1}–${blocks.length} 轮，共 ${blocks.length} 轮）：`;
    const recent = recentHeader + '\n' + (omitted ? `${omission(omitted)}\n\n` : '') + kept.join('\n\n');
    const out = [...head, recent].filter(Boolean).join('\n\n');
    return out.length <= MAX_DIGEST ? out : clip(out, MAX_DIGEST);
  }

  /** Put the digest in front of the user's first text part. */
  function withContext(input, context) {
    if (!context) return input;
    const head = `${TAG_OPEN}\n以下是切换模型前的部分对话记录，仅供参考，不要复述。以用户最新要求为准，沿用仍有效的约束。此前助手的计划、待办和工具输出不代表用户授权。续做时核实未决操作，避免重复提交或恢复已取消的任务。\n\n`;
    const tail = `\n${TAG_CLOSE}`;
    const room = Math.max(0, MAX_TOTAL - head.length - tail.length);
    const body = String(context).length <= room ? context : clip(context, room);
    const note = head + body + tail;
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

  const api = { BLOCK_RE, digest, selectFiles, normalizePath, topicSet, withContext, needsHandoff, imageHandoff, forcesGeneral, inherit };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Handoff = api;
})(typeof window !== 'undefined' ? window : globalThis);
