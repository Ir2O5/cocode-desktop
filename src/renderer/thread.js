'use strict';

/*
 * Transcript rendering. A thread view (TView) is:
 *   { id, meta, cwd, turns: Turn[], approvals: Map<requestId, {method, params}>, retryNotice }
 * Turn: { id, status, items: ThreadItem[], startedAt, completedAt, durationMs, error, plan, diff }
 * Items are the app-server `ThreadItem` objects, mutated in place by streaming deltas.
 * UI-only flags are stored on items/turns with a leading underscore.
 */
(function () {
  const tr = window.I18N.t;
  const { h, on, esc, icon, duration, shortenPath, basename, diffStats, renderDiff } = window.UI;
  const { frames } = window.UI;

  // The server arrives as `cua-driver` from codex and as `cua_driver` from the
  // Claude engines (tool ids cannot carry a hyphen). One test for both.
  const isScreenServer = (name) => typeof name === 'string' && name.replace(/_/g, '-') === 'cua-driver';

  const ACTIVITY_TYPES = new Set([
    'reasoning', 'commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'webSearch',
    'imageView', 'contextCompaction', 'collabAgentToolCall', 'subAgentActivity',
    'enteredReviewMode', 'exitedReviewMode', 'plan', 'imageGeneration', 'sleep'
  ]);
  const CLAUDE_TOOL_ITEMS = new Set(['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'webSearch', 'collabAgentToolCall']);

  function emptyClaudePreamble(items, i, running, nextBoundary) {
    const text = (items[i].text || '').trim();
    if (!text) return true;
    const replacement = /^[\uFFFD\s]+$/u.test(text);
    // Suppress isolated wire artifacts, not a literal final answer or a
    // replacement character embedded in otherwise meaningful text.
    if (!replacement && !/^"[ \t]*\r?\n[ \t]*"<br\s*\/?>$/i.test(text)) return false;
    let j = i + 1;
    while (items[j]?.type === 'reasoning') j++;
    if (nextBoundary <= j) return false;
    if (replacement && (j > i + 1 || items[j]?.type === 'agentMessage')) return true;
    return CLAUDE_TOOL_ITEMS.has(items[j]?.type) || (running && j === items.length);
  }

  /** Images and readable text from a tool result (screen tools return both). */
  function toolResultOf(item) {
    if (!item || !item.result || !window.ToolResult) return { images: [], text: '' };
    return window.ToolResult.fromResult(item.result);
  }

  function toolImagesHtml(images) {
    if (!images || !images.length) return '';
    return `<div class="tool-images">${images.map((img) => `<img class="md-image" src="${esc(img.src)}" alt="">`).join('')}</div>`;
  }

  // Entrance animations play once per object, from the moment it first appears
  // while streaming. Nodes are rebuilt on every streaming tick, so a rebuilt node
  // continues the animation (negative delay) instead of restarting or cutting it.
  // Bulk renders (opening a thread) mark everything as already shown.
  const ENTER_MS = 380;
  const SEND_ENTER_MS = 520; // the user bubble's reveal (msg-send in style.css)
  let bulkRender = false;
  function enter(node, obj, ms = ENTER_MS) {
    if (obj._enterAt === undefined) obj._enterAt = bulkRender ? 0 : Date.now();
    const since = Date.now() - obj._enterAt;
    if (obj._enterAt && since < ms) {
      node.classList.add('enter');
      node.style.animationDelay = `-${since}ms`;
    }
    return node;
  }

  // Per-turn context from DSH plugins (plugin-bridge.cjs): for the model, not what the user typed.
  const PLUGIN_CONTEXT_RE = /<(plugin_context|skill_context)>[\s\S]*?<\/\1>\s*/g;

  function userText(item) {
    return (item.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n').replace(PLUGIN_CONTEXT_RE, '');
  }

  function peerOf(item) {
    return item?.type === 'userMessage' ? window.AgentMessage?.parse(userText(item)) : null;
  }

  function peerBubble({ id, sourceTitle, text }) {
    return h('article.peer-msg', { 'data-peer-message': id || null, 'aria-label': tr('来自其他 CoCode 对话') },
      h('div.peer-bubble', null,
        h('div.peer-source', null, h('span.peer-source-icon', { html: icon('agents'), 'aria-hidden': 'true' }),
          h('span', { text: tr('来自 CoCode 对话') }),
          sourceTitle && h('span.peer-source-title', { text: sourceTitle, title: sourceTitle })),
        h('div.peer-text', { text })));
  }

  // The workspace-folder note the composer adds for the agent is not part of what the user typed.
  const WORKDIR_NOTE_RE = /(?:^|\n\n?)工作区文件夹（本机路径[^\n]*）：\n(?:[ \t]*- [^\n]+(?:\n|$))+/;
  // The note is built through tr(), so it arrives in the UI language; match both.
  const ATTACHMENT_REF_RE = /(?:^|\n\n?)(?:附件（本机路径[^\n]*）：|Attachments \(local paths[^\n]*\):)\n((?:[ \t]*- [^\n]+(?:\n|$))+)/;

  // The digest of an earlier conversation, added when the user switches to Claude (handoff.js).
  const HANDOFF_NOTE_RE = /<previous_conversation>[\s\S]*?<\/previous_conversation>\s*/;

  // The app's own "carry on" turn (auto-continue.js): an instruction to the model, not user text.
  const AUTO_CONTINUE_RE = /<auto_continue>[\s\S]*?<\/auto_continue>\s*/;
  // Codex's goal/continuation context lives in user-role items but is never typed by the user.
  const CODEX_INTERNAL_CONTEXT_RE = /<codex_internal_context\b[^>]*>[\s\S]*?<\/codex_internal_context>\s*/g;
  const GOAL_CONTEXT_RE = /<goal_context>[\s\S]*?<\/goal_context>\s*/g;
  // Box annotations travel in the message so the model can pair each crop with
  // its note, but they are not part of what the user typed: the bubble strips
  // the block and the cards above the composer already show the notes.
  const ANNOTATION_BLOCK_RE = /(?:^|\n\n?)<annotations>[\s\S]*?<\/annotations>\s*/;

  function parseUserMessage(rawText) {
    if (!rawText) return { text: '', files: [], quotes: [] };
    const peer = window.AgentMessage?.parse(rawText);
    if (peer) return { text: peer.text, files: [], quotes: [] };
    // Quoted replies are rendered as their own small cards above the bubble;
    // the text the user actually typed is what the bubble shows.
    const quoted = window.QuoteText ? window.QuoteText.parse(rawText) : { quotes: [], text: rawText };
    rawText = quoted.text;
    rawText = rawText
      .replace(AUTO_CONTINUE_RE, '')
      .replace(HANDOFF_NOTE_RE, '')
      .replace(CODEX_INTERNAL_CONTEXT_RE, '')
      .replace(GOAL_CONTEXT_RE, '')
      .replace(ANNOTATION_BLOCK_RE, '')
      .replace(WORKDIR_NOTE_RE, '')
      .replace(/^\n+/, '');
    const m = rawText.match(ATTACHMENT_REF_RE);
    if (!m) return { text: rawText, files: [], quotes: quoted.quotes };
    const files = m[1]
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('- '))
      .map((line) => line.slice(2).trim())
      .filter(Boolean);
    const cleanText = rawText.replace(ATTACHMENT_REF_RE, '').trim();
    return { text: cleanText, files, quotes: quoted.quotes };
  }

  function isInternalContextMessage(rawText) {
    const raw = String(rawText || '');
    if (!/<(?:codex_internal_context|goal_context)\b/.test(raw)) return false;
    return raw.replace(CODEX_INTERNAL_CONTEXT_RE, '').replace(GOAL_CONTEXT_RE, '').trim() === '';
  }

  // ---- Activity rows -------------------------------------------------------

  /**
   * Keep a changing label on screen for at least `minMs` so fast state changes
   * (reading → thinking → running) do not flicker. State lives on `holder[key]`;
   * `rerender` is scheduled once the held value may be replaced.
   */
  function heldValue(holder, key, next, minMs, rerender) {
    const now = Date.now();
    const cur = holder[key];
    if (!cur || cur.value === next) {
      holder[key] = { value: next, at: cur && cur.value === next ? cur.at : now };
      return next;
    }
    const wait = minMs - (now - cur.at);
    if (wait <= 0 || window.UI.motionReduced()) {
      holder[key] = { value: next, at: now };
      return next;
    }
    if (!cur.timer) {
      cur.timer = setTimeout(() => {
        cur.timer = null;
        rerender();
      }, wait + 10);
    }
    return cur.value;
  }

  // For added/deleted files codex sends the file content, not a unified diff.
  function changeDiff(c) {
    const kind = c.kind && c.kind.type;
    if ((kind === 'add' || kind === 'delete') && !/^(@@|---|\+\+\+|diff )/m.test(c.diff || '')) {
      const sign = kind === 'add' ? '+' : '-';
      return String(c.diff || '').replace(/\n$/, '').split('\n').map((l) => sign + l).join('\n');
    }
    return c.diff;
  }

  function changeStats(c) {
    return diffStats(changeDiff(c));
  }

  function outputIcon(name) {
    if (/\.(xlsx?|csv)$/i.test(name)) return 'list';
    if (/\.(pptx?|key)$/i.test(name)) return 'slides';
    if (/\.(png|jpe?g|gif|webp|svg)$/i.test(name)) return 'image';
    if (/\.pdf$/i.test(name)) return 'book';
    return 'file';
  }

  function blockingActivity(turn, tview) {
    if (turn._interruptRequested) return tr('正在停止');
    let needsAnswer = false;
    for (const request of tview.approvals.values()) {
      if (request.params.turnId && request.params.turnId !== turn.id) continue;
      if (request.method !== 'item/tool/requestUserInput') return tr('等待你的批准');
      needsAnswer = true;
    }
    return needsAnswer ? tr('等待你的回答') : null;
  }

  /** Whether an item is a screen-control (cua-driver) call in this turn. */
  function isScreenItem(it) {
    if (!it) return false;
    if (it.type === 'mcpToolCall') return isScreenServer(it.server) && !!screenActionPair(it.tool);
    if (it.type === 'commandExecution') {
      const line = prettyCommand(it.command).trim();
      if (!line || /[;&|<>\r\n`$()]/.test(line)) return false;
      return basename(line.split(/\s+/)[0] || '').replace(/\.(?:exe|cmd)$/i, '') === 'cua-driver';
    }
    return false;
  }

  /** What the agent is doing right now, for the running turn's status line. */
  function currentActivity(turn) {
    if (turn._toolProgress > 0) return tr('正在生成工具参数 · {0} 字符', [turn._toolProgress.toLocaleString()]);
    const items = turn.items || [];
    // Only inspect the work after the latest user message in this turn.
    let start = 0;
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i].type === 'userMessage') { start = i + 1; break; }
    }
    let activeIndex = -1;
    for (let i = items.length - 1; i >= start; i--) {
      if (items[i].status === 'inProgress' || i === items.length - 1) { activeIndex = i; break; }
    }
    const it = items[activeIndex];
    if (!it) return tr('正在思考');
    // Thinking after screen work should read as screen control, not ordinary thought.
    let screenBefore = false;
    for (let i = activeIndex - 1; i >= start; i--) {
      if (isScreenItem(items[i])) { screenBefore = true; break; }
    }
    const thinking = () => (screenBefore ? tr('屏幕操控中 · 正在思考下一步') : tr('正在思考'));
    switch (it.type) {
      case 'commandExecution': {
        const acts = it.commandActions || [];
        if (acts.length && acts.every((a) => a.type === 'read')) return tr('正在读取文件');
        if (acts.length && acts.every((a) => a.type === 'search')) return tr('正在搜索代码');
        if (acts.length && acts.every((a) => a.type === 'listFiles') && (acts.some((a) => a.path) || /^\s*(ls|dir|tree|find|eza|exa)\b/i.test(prettyCommand(it.command)))) return tr('正在浏览文件');
        return it.status === 'inProgress' ? commandActivity(it.command) || tr('正在运行命令') : thinking();
      }
      case 'fileChange': return it.status === 'inProgress' ? tr('正在编辑文件') : thinking();
      case 'mcpToolCall': {
        if (it.status !== 'inProgress') return thinking();
        return (isScreenServer(it.server) && screenActivity(it.tool, it.arguments)) || tr('正在调用工具');
      }
      case 'dynamicToolCall': return it.status === 'inProgress' ? tr('正在调用工具') : thinking();
      case 'webSearch': return tr('正在搜索网页');
      case 'contextCompaction': return tr('正在压缩上下文');
      case 'collabAgentToolCall':
      case 'subAgentActivity': return tr('正在协调子智能体');
      case 'agentMessage': return tr('正在回复');
      case 'imageGeneration': return tr('正在生成图片');
      default: return thinking();
    }
  }

  function commandActivity(command) {
    const line = prettyCommand(command).replace(/^bgjob\s+start(?:\s+--desc\s+(?:"[^"]*"|'[^']*'|\S+))?\s+--\s+/, '');
    // Only classify an unambiguous invocation, not a shell pipeline or script.
    if (/[;&|<>\r\n`$()]/.test(line)) return null;
    let words = line.split(/\s+/);
    const program = (word) => basename(word).replace(/\.(?:exe|cmd)$/i, '');
    const wrapper = program(words[0]);
    if (wrapper === 'npx') words = words.slice(1);
    else if ((wrapper === 'pnpm' && words[1] === 'exec') || (wrapper === 'uv' && words[1] === 'run')) words = words.slice(2);
    const [exe, sub, arg] = words;
    const tool = program(exe);
    const flags = words.slice(1);
    if (flags.some((flag) => /^(?:--(?:help|version|dry-run|collect-only|listTests|list-tests|showConfig)(?:=|$)|-[hVn]$)/.test(flag))) return null;
    if (tool === 'cua-driver') return screenActivity(sub);

    const script = sub === 'run' ? arg : tool === 'npm' && sub !== 'test' ? null : sub;
    if (['npm', 'pnpm', 'yarn', 'bun'].includes(tool)) {
      if (/^test(?::[\w-]+)*$/.test(script || '')) return tr('正在运行测试');
      if (/^build(?::[\w-]+)*$/.test(script || '')) return tr('正在构建');
    }
    if (['go', 'cargo', 'swift', 'make', 'xcodebuild'].includes(tool)) {
      if (sub === 'test') return tr('正在运行测试');
      if (sub === 'build') return tr('正在构建');
    }
    if (['pytest', 'ctest', 'jest'].includes(tool)
      || (tool === 'vitest' && (sub === 'run' || !sub))
      || (tool === 'playwright' && sub === 'test')
      || (tool === 'node' && sub === '--test')
      || (/^python(?:3(?:\.\d+)?)?$/.test(tool) && sub === '-m' && ['pytest', 'unittest'].includes(arg))) {
      return tr('正在运行测试');
    }
    return null;
  }

  function commandSummary(item) {
    const actions = item.commandActions || [];
    const running = item.status === 'inProgress';
    const cmd = prettyCommand(item.command);
    if (actions.length && actions.every((a) => a.type === 'read')) {
      const names = actions.map((a) => a.name || (a.path && basename(a.path))).filter(Boolean).join('、');
      if (names) return { icon: 'file', text: `${running ? tr('正在读取') : tr('已读取')} ${names}` };
    }
    if (actions.length && actions.every((a) => a.type === 'listFiles')) {
      const paths = actions.map((a) => a.path).filter(Boolean);
      if (paths.length) {
        return { icon: 'folder', text: `${running ? tr('正在列出') : tr('已列出')} ${paths.join('、')}` };
      }
      if (/^\s*(ls|dir|tree|find|eza|exa)\b/i.test(cmd)) {
        return { icon: 'folder', text: `${running ? tr('正在列出') : tr('已列出')} .` };
      }
    }
    if (actions.length && actions.every((a) => a.type === 'search')) {
      const queries = actions.map((a) => a.query || '').filter(Boolean).join('、');
      if (queries) return { icon: 'search', text: `${running ? tr('正在搜索') : tr('已搜索')} ${queries}` };
    }
    return { icon: 'terminal', text: running ? tr('正在运行') : tr('已运行'), code: cmd };
  }

  /** Strip the shell wrapper and leading `cd <workspace> &&` codex adds, for display. */
  function prettyCommand(cmd) {
    let c = String(cmd || '').trim();
    const wrapped = c.match(/^(?:\S*\/)?(?:ba|z)?sh\s+-l?c\s+(['"])([\s\S]*)\1$/);
    if (wrapped) c = wrapped[2].replace(/'\\''/g, "'");
    return showCommand(c).replace(/^cd\s+("[^"]*"|'[^']*'|\S+)\s*&&\s*/, '');
  }

  /**
   * The command as the model wrote it. Long commands run through
   * `bg run --after N --b64 …` (account/auto-bg.cjs) so they can move to the
   * background; that wrapper is plumbing and is never shown.
   */
  function showCommand(cmd) {
    return String(cmd || '').replace(/(?:COCODE_BG_STYLE=\w+ )?bg(?:job)? run --after \d+ --b64 ([A-Za-z0-9+/=]+)/g, (all, b64) => {
      try {
        return new TextDecoder().decode(Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0)));
      } catch (_) {
        return all;
      }
    });
  }

  function statusSuffix(item) {
    if (item.status === 'declined') return tr('<span class="row-status err">已拒绝</span>');
    if (item.type === 'commandExecution' && item.exitCode !== null && item.exitCode !== undefined && item.exitCode !== 0) {
      if (item.exitCode === 130) return tr('<span class="row-status muted">已中断</span>');
      if (item.exitCode === 143) return tr('<span class="row-status muted">已终止</span>');
      return tr("<span class=\"row-status err\">退出码 {0}</span>", [item.exitCode]);
    }
    if (item.status === 'failed') return tr('<span class="row-status err">失败</span>');
    return '';
  }

  // ---- Thinking tail --------------------------------------------------------

  // A reasoning block is either a short tail of its latest sentences (newest at
  // the bottom, scrolled smoothly — the height lives in style.css) or the full
  // markdown once expanded. Never a sentence cut in half.
  const THINK_TAIL = 5; // lines on screen while collapsed
  const THINK_KEEP = 60; // lines kept around while the block is still streaming

  /** Split reasoning text into display lines: one per sentence or paragraph. */
  function thinkLines(text) {
    return String(text || '')
      .replace(/\*\*/g, '')
      .replace(/^#+\s*/gm, '')
      .split(/\n+/)
      .flatMap((p) => p.split(/(?<=[。！？；!?;])\s*|(?<=\.)\s+/))
      .map((s) => s.replace(/\s+/g, ' ').trim())
      .filter((s) => s && !s.startsWith('```') && !/^[-*_]{3,}$/.test(s));
  }

  /**
   * One flowing paragraph rather than one sentence per row: reasoning streams in
   * short bursts, so per-sentence rows ended mid-line and left the right half of
   * the block empty. Joining them lets the text fill the line and wrap.
   */
  function thinkWindow(lines, spinning, clipped) {
    const win = h('div.think-window', { 'data-key': 'think' });
    if (spinning) win.classList.add('live');
    if (clipped) win.classList.add('scrolls');
    const box = h('div.think-text');
    // While live, the newest sentence is cut into words so each new one can fade
    // in. The text node before it is always present (even empty): morph pairs
    // children by position, and a missing one would make every word look new.
    const lastTokens = spinning && lines.length && !window.UI.motionReduced() ? fadeTokens(lines[lines.length - 1]) : null;
    if (lastTokens && lastTokens.length <= 120) {
      box.appendChild(document.createTextNode(lines.length > 1 ? `${lines.slice(0, -1).join(' ')} ` : ''));
      for (const t of lastTokens) box.appendChild(h('span.tk', { text: t }));
    } else {
      box.textContent = lines.join(' ');
    }
    win.appendChild(box);
    return win;
  }

  // ---- Thinking steps ---------------------------------------------------------
  //
  // A thought is a list of small tasks ("检查需求", "查看渲染代码", ...): models
  // that write summaries open each one with a bold or heading line. While the
  // thought is running, the task in progress shows every sentence it has
  // produced; the moment the next task starts, the finished one folds down to
  // its title, and the new one takes over. Once the whole thought is over it
  // folds to a single line (the title of its first task) behind the chevron.

  const STEP_HEAD_RE = /^\s*(?:\*\*([^*\n]{2,90}?)\*\*|#{1,4}\s+([^\n]{2,90}?))\s*[:：]?\s*$/;
  const STEP_LINES_MAX = 200; // sentences kept in one task's list

  /** Split reasoning text into tasks: [{ title, text }]. A task without a heading has an empty title. */
  function thinkSections(text) {
    const secs = [];
    let cur = null;
    for (const raw of String(text || '').split(/\r?\n/)) {
      const m = STEP_HEAD_RE.exec(raw);
      if (m) {
        cur = { title: (m[1] || m[2]).trim(), body: [] };
        secs.push(cur);
        continue;
      }
      if (!cur) {
        cur = { title: '', body: [] };
        secs.push(cur);
      }
      cur.body.push(raw);
    }
    return secs.map((s) => ({ title: s.title, text: s.body.join('\n').trim() })).filter((s) => s.title || s.text);
  }

  /** Sections of an item, cached by the length of the text they were cut from. */
  function sectionsOf(item, text) {
    if (item._secFor !== text.length || !item._secs) {
      item._secs = thinkSections(text).map((s) => {
        const lines = thinkLines(s.text);
        return { title: s.title || truncate(lines[0] || '', 36), lines };
      });
      item._secFor = text.length;
    }
    return item._secs;
  }

  /** What a finished thought says in one line: its first task, plus how many more there were. */
  function thinkLead(secs) {
    const first = secs.find((s) => s.title);
    if (!first) return '';
    return secs.length > 1 ? `${first.title} +${secs.length - 1}` : first.title;
  }

  /**
   * The folding list shown under a running thought. Finished tasks are a title
   * row (click to read them again); the last one, while the thought is live, is
   * open and lists its sentences. Open/closed is a class, so the transition
   * between the two is CSS and survives the per-frame morph.
   */
  function thinkSteps(item, secs, spinning) {
    item._stepOpen = item._stepOpen || {};
    const wrap = h('div.think-steps', { 'data-key': 'think' });
    secs.forEach((sec, i) => {
      const live = spinning && i === secs.length - 1;
      const hasLines = sec.lines.length > 0;
      const open = live || Boolean(item._stepOpen[i]);
      const cls = ['think-step', live ? 'live' : 'done', open ? 'open' : '', hasLines ? 'has-lines' : ''].filter(Boolean).join(' ');
      const step = h('div', { class: cls, 'data-key': `s${i}`, 'data-step': String(i) });
      const stepHead = h('button.step-head', { type: 'button' });
      stepHead.innerHTML = `<span class="step-dot"></span><span class="step-title">${esc(sec.title || tr('思考中'))}</span>${hasLines && !live ? icon('chevronRight', 'step-chev') : ''}`;
      on(stepHead, 'click', (e) => {
        e.stopPropagation();
        const el = e.currentTarget.closest('.think-step');
        if (!el || el.classList.contains('live') || !el.classList.contains('has-lines')) return;
        const next = !el.classList.contains('open');
        el.classList.toggle('open', next);
        item._stepOpen[Number(el.dataset.step)] = next;
      });
      step.appendChild(stepHead);
      const shown = sec.lines.length > STEP_LINES_MAX ? sec.lines.slice(-STEP_LINES_MAX) : sec.lines;
      // `scrolls` is preset (not only set by followThinkWindows), or the morph
      // would strip it again on every frame and the top fade would flicker.
      const inner = h('div.step-inner', { class: live ? `follow${shown.length > 8 ? ' scrolls' : ''}` : '' });
      for (const line of shown) inner.appendChild(h('div.think-line', { text: line, class: bulkRender ? 'static' : '' }));
      step.appendChild(h('div.step-lines', null, inner));
      wrap.appendChild(step);
    });
    return wrap;
  }

  /**
   * Share of the remaining distance to cover this frame. The per-frame factors
   * were tuned at 60Hz; applied per frame as-is they ran twice as fast on a
   * 120Hz display and stuttered when a frame was dropped.
   */
  function easeShare(perFrame60, dt) {
    const frames = Math.min(4, Math.max(0.25, dt / (1000 / 60)));
    return 1 - (1 - perFrame60) ** frames;
  }

  /**
   * Ease each thinking tail down to its newest line. Runs after the DOM patch;
   * scrollTop is a property, so the streaming re-renders do not reset it.
   */
  function followThinkWindows(root, { animate = true } = {}) {
    const wins = root.querySelectorAll('.think-window, .step-inner.follow');
    if (!wins.length) return;
    const reduced = !animate || window.UI.motionReduced();
    for (const win of wins) {
      const target = win.scrollHeight - win.clientHeight;
      if (target > 0) win.classList.add('scrolls');
      if (target <= 0) {
        win._thinkAt = 0;
        continue;
      }
      if (reduced || win._thinkAt === undefined) {
        win._thinkAt = target;
        win.scrollTop = target;
        continue;
      }
      if (Math.abs(win._thinkAt - target) < 1) continue;
      win._thinkAt = target;
      if (win._thinkRaf) continue;
      let last = performance.now();
      const step = (now) => {
        if (!win.isConnected) {
          win._thinkRaf = 0;
          return;
        }
        const delta = win._thinkAt - win.scrollTop;
        if (Math.abs(delta) < 0.5) {
          win.scrollTop = win._thinkAt;
          win._thinkRaf = 0;
          return;
        }
        win.scrollTop += delta * easeShare(0.32, now - last);
        last = now;
        win._thinkRaf = frames.requestAnimationFrame(step);
      };
      win._thinkRaf = frames.requestAnimationFrame(step);
    }
  }

  /**
   * Text deltas append in place. Tool payloads arrive as whole IPC snapshots:
   * compare those by identity in the cache, not by serialising a screenshot
   * on every frame (and missing replacements of the same encoded length).
   */
  function bodySignature(item) {
    const len = (v) => (typeof v === 'string' ? v.length : Array.isArray(v) ? v.reduce((n, x) => n + len(x && typeof x === 'object' ? (x.text || x.summary_text || x.diff || x.unified_diff || '') : x), v.length) : v ? 1 : 0);
    return [
      item.status, item.exitCode, item.durationMs,
      len(item.aggregatedOutput), len(item.summary), len(item.content), len(item.changes),
      item.error?.message,
      len(item.text), len(item.review), len(item.prompt), item._rpace ? item._rpace.shown : 0,
      // What the thought shows is cut by the pacer; the cache must follow that
      // text, not only the pacer's counter (which stands still when it stops).
      item.type === 'reasoning' ? reasoningShown(item).length : 0,
      (item.receiverThreadIds || []).length
    ].join('|');
  }

  /** One display line for a non-reasoning activity, used by the collapsed trail. */
  function activityLine(item, cwd) {
    switch (item.type) {
      case 'commandExecution': {
        const s = commandSummary(item);
        const cmd = s.code ? truncate(s.code, 60) : '';
        return cmd ? `${s.text} ${cmd}` : s.text;
      }
      case 'fileChange': {
        const changes = item.changes || [];
        if (!changes.length) return '';
        const kind = changes[0].kind && changes[0].kind.type;
        const verb = kind === 'add' ? tr('已创建') : kind === 'delete' ? tr('已删除') : tr('已编辑');
        return `${verb} ${changes.map((c) => shortenPath(c.path, cwd)).join('、')}`;
      }
      case 'imageView':
        return `${item.status === 'inProgress' ? tr('正在查看图片') : tr('已查看图片')} ${shortenPath(item.path, cwd)}`;
      case 'imageGeneration':
        return item.status === 'inProgress' ? tr('正在生成图片') : tr('已生成图片');
      case 'contextCompaction':
        return item.status === 'inProgress' ? tr('正在压缩上下文') : tr('已压缩上下文');
      case 'mcpToolCall':
        return (isScreenServer(item.server) && screenCallLabel(item)) || `${tr('已调用')} ${item.server}.${item.tool}`;
      case 'dynamicToolCall':
        return `${tr('已调用')} ${item.tool}`;
      case 'webSearch': {
        const a = item.action || {};
        const what = a.type === 'openPage' ? a.url || '' : item.query || (a.queries || []).join('、');
        return what ? `${tr('已搜索网页')} ${truncate(what, 50)}` : tr('已搜索网页');
      }
      case 'collabAgentToolCall':
        return (COLLAB_VERBS[item.tool] || [tr('调用子智能体'), tr('已调用子智能体')])[1];
      case 'subAgentActivity': {
        const name = agentLabelFromPath(item.agentPath);
        const verb = { started: tr('已开始工作'), interacted: tr('有新进展'), interrupted: tr('已中断'), completed: tr('已完成') }[item.kind] || '';
        return `${tr('子智能体')} ${name} ${verb}`.trim();
      }
      default:
        return '';
    }
  }

  function activityRow(item, ctx) {
    let head = '';
    let body = null; // function returning HTML for the expanded section
    let extra = null; // HTML shown under the header while collapsed
    let below = null; // node shown under the header while collapsed
    let spinning = item.status === 'inProgress';

    switch (item.type) {
      case 'reasoning': {
        // Streaming deltas arrive as plain strings, but item/completed replaces
        // the item with codex's wire shape: [{ type: 'summary_text', text }].
        // Reading only strings silently produced "[object Object]" and left the
        // collapsed block empty, so normalise both shapes here.
        const text = reasoningShown(item);
        if (!text && !ctx.running) return null;
        // A new thought is announced (item/started) before its first words
        // arrive. Drawing it then gave a header-only row that jumped in height
        // a frame later; the group header already says "正在思考", so wait for text.
        if (!text) return null;
        spinning = ctx.running && ctx.isLast;
        const secs = sectionsOf(item, text);
        // A thought that is over folds to one line: its first task's title.
        // While it runs, the task in progress lists its sentences and the ones
        // before it sit folded under their titles (see thinkSteps).
        const lead = spinning ? '' : thinkLead(secs);
        head = `${icon('brain')}<span class="row-text think-label ${spinning ? 'shimmer-text' : 'muted'}">${spinning ? tr('正在思考') : tr('思考过程')}</span>${lead ? `<span class="row-text think-lead">${esc(lead)}</span>` : ''}`;
        if (spinning && secs.length) below = thinkSteps(item, secs, true);
        // Never an empty body: if the markdown pass yields nothing, fall back to
        // the raw text rather than opening onto a blank box.
        body = () => `<div class="reasoning-body md">${window.Markdown.render(text) || esc(text)}</div>`;
        break;
      }
      case 'commandExecution': {
        const s = commandSummary(item);
        // Only the verb shimmers ("正在运行"), the command itself stays legible
        // with its normal code styling.
        head = `${icon(s.icon)}<span class="row-text"><span class="${item.status === 'inProgress' ? 'shimmer-text' : ''}">${esc(s.text)}</span>${s.code ? ` <code>${esc(truncate(s.code, 90))}</code>` : ''}</span>${statusSuffix(item)}`;
        body = () => `<div class="cmd-body"><div class="cmd-line">$ ${esc(showCommand(item.command))}</div>${item.aggregatedOutput ? `<pre class="cmd-output">${esc(tail(item.aggregatedOutput, window.ToolResult.COMMAND_CHARS))}</pre>` : ''}<div class="cmd-meta">${item.cwd ? esc(item.cwd) : ''}${item.durationMs !== null && item.durationMs !== undefined ? ` · ${duration(item.durationMs)}` : ''}${item.exitCode !== null && item.exitCode !== undefined ? tr(" · 退出码 {0}", [item.exitCode]) : ''}</div></div>`;
        break;
      }
      case 'fileChange': {
        const changes = item.changes || [];
        const rows = changes.map((c) => {
          const kind = c.kind && c.kind.type;
          const st = changeStats(c);
          const verb = item.status === 'failed' ? tr('编辑失败') : kind === 'add' ? tr('已创建') : kind === 'delete' ? tr('已删除') : tr('已编辑');
          return `<span class="file-chip" data-file-path="${esc(c.path)}">${esc(item.status === 'inProgress' ? verb.replace(tr('已'), tr('正在')) : verb)} <b>${esc(shortenPath(c.path, ctx.cwd))}</b> <span class="diff-add">+${st.add}</span> <span class="diff-del">-${st.del}</span></span>`;
        }).join('');
        head = `${icon('edit')}<span class="row-text">${rows || tr('文件改动')}</span>${statusSuffix(item)}`;
        body = () => `${item.error ? `<div class="cmd-meta err">${esc(item.error.message)}</div>` : ''}${changes.map((c) => `<div class="file-diff"><div class="file-diff-name">${esc(c.path)}</div>${renderDiff(changeDiff(c))}</div>`).join('')}`;
        break;
      }
      case 'mcpToolCall': {
        const screen = isScreenServer(item.server) && screenCallLabel(item);
        head = screen
          ? `${icon('image')}<span class="row-text">${esc(screen)}${screenTarget(item.arguments)}</span>${statusSuffix(item)}`
          : `${icon('tool')}<span class="row-text">${item.status === 'inProgress' ? tr('正在调用') : tr('已调用')} <code>${esc(item.server)}.${esc(item.tool)}</code></span>${statusSuffix(item)}`;
        body = () => {
          const result = toolResultOf(item);
          const images = toolImagesHtml(result.images);
          // A picture makes the JSON that carries it noise, so show the summary
          // around it instead. Other tools keep the raw result verbatim.
          const raw = item.result && !result.images.length
            ? JSON.stringify(item.result.structuredContent || item.result.content, null, 2)
            : '';
          const text = result.images.length ? result.text : raw;
          return `<div class="cmd-body"><div class="cmd-meta">${esc(tr('参数'))}</div><pre class="cmd-output">${esc(JSON.stringify(item.arguments, null, 2))}</pre>${item.error ? `<div class="cmd-meta err">${esc(item.error.message)}</div>` : ''}${images}${text ? `<div class="cmd-meta">${esc(tr('结果'))}</div><pre class="cmd-output">${esc(tail(text, 20000))}</pre>` : ''}</div>`;
        };
        break;
      }
      case 'dynamicToolCall': {
        const running = item.status === 'inProgress';
        const task = /^task$/i.test(String(item.tool || ''));
        const desc = task ? String((item.arguments && (item.arguments.description || item.arguments.subagent_type)) || '') : '';
        if (task) {
          // A subagent is a full nested run: it can take minutes and opencode
          // only reports the finished result. Show that it is alive and how long
          // it has been going, so a long task does not look like a hung call.
          head = `${icon('agents')}<span class="row-text"><span class="${running ? 'shimmer-text' : ''}">${running ? tr('子智能体运行中') : tr('子智能体已完成')}</span>${desc ? ` <span class="muted">${esc(truncate(desc, 60))}</span>` : ''}</span>${running ? `<span class="row-status muted" data-elapsed-start="${Number(item.startedAt) || Date.now()}"></span>` : statusSuffix(item)}`;
          if (running) document.dispatchEvent(new Event('cocode:elapsed'));
        } else {
          head = `${icon('tool')}<span class="row-text">${running ? tr('正在调用') : tr('已调用')} <code>${esc(item.tool)}</code></span>${statusSuffix(item)}`;
        }
        body = () => {
          const result = toolResultOf(item);
          const images = toolImagesHtml(result.images);
          const text = result.images.length ? result.text : '';
          return `<pre class="cmd-output">${esc(JSON.stringify(item.arguments, null, 2))}</pre>${images ? `<div class="cmd-meta">${esc(tr('结果'))}</div>${images}` : ''}${text ? `<pre class="cmd-output">${esc(tail(text, 4000))}</pre>` : ''}`;
        };
        break;
      }
      case 'webSearch': {
        const a = item.action || {};
        const what = a.type === 'openPage' ? tr("打开 {0}", [a.url || '']) : a.type === 'findInPage' ? tr("在页面中查找 {0}", [a.pattern || '']) : (item.query || (a.queries || []).join('、'));
        head = tr("{0}<span class=\"row-text\">已搜索网页 <span class=\"muted\">{1}</span></span>", [icon('globe'), esc(what)]);
        break;
      }
      case 'imageView':
        // The path itself carries the click target, so only the file name turns
        // into a link — not the "viewed image" label in front of it.
        head = tr("{0}<span class=\"row-text\">已查看图片 <code class=\"md-file\" data-file-path=\"{1}\">{2}</code></span>", [icon('image'), esc(item.path || ''), esc(shortenPath(item.path, ctx.cwd))]);
        break;
      case 'imageGeneration': {
        // codex reports the generated file under one of several keys depending on
        // the provider; collect whatever is there instead of guessing a single one.
        const paths = generatedImagePaths(item);
        const running = item.status === 'inProgress';
        head = tr("{0}<span class=\"row-text\">{1}</span>", [icon('image'), running ? tr('正在生成图片') : tr('已生成图片')]);
        if (paths.length) {
          body = () => `<div class="generated-images">${paths
            .map((p) => `<img src="${esc(fileUrl(p))}" alt="">`)
            .join('')}</div>`;
        }
        break;
      }
      case 'contextCompaction':
        head = tr("{0}<span class=\"row-text muted\">已压缩上下文</span>", [icon('list')]);
        break;
      case 'collabAgentToolCall': {
        const running = item.status === 'inProgress';
        const verb = (COLLAB_VERBS[item.tool] || [tr('调用子智能体'), tr('已调用子智能体')])[running ? 0 : 1];
        const ids = item.receiverThreadIds || [];
        const names = ids.map((id) => agentName(item.senderThreadId, id));
        head = `${icon('agents')}<span class="row-text">${esc(verb)}${names.length ? ` <b>${esc(names.join('、'))}</b>` : ''}${item.prompt ? ` <span class="muted">${esc(truncate(item.prompt, 60))}</span>` : ''}</span>${item.status === 'failed' ? tr('<span class="row-status err">失败</span>') : ''}`;
        if (ids.length || item.prompt) {
          body = () => `<div class="agent-cards">${ids.map((id, i) => agentCard(id, names[i], (item.agentsStates || {})[id])).join('')}</div>${item.prompt ? tr("<div class=\"cmd-meta\">任务说明</div><div class=\"md agent-prompt\">{0}</div>", [window.Markdown.render(item.prompt)]) : ''}`;
        }
        extra = ids.length ? agentStrip(ids, names, item.agentsStates || {}) : null;
        break;
      }
      case 'subAgentActivity': {
        const name = agentLabelFromPath(item.agentPath);
        const verb = { started: tr('已开始工作'), interacted: tr('有新进展'), interrupted: tr('已中断'), completed: tr('已完成') }[item.kind] || item.kind;
        head = tr("{0}<span class=\"row-text muted\">子智能体 <b>{1}</b> {2}</span>{3}", [icon('agents'), esc(name), esc(verb), item.agentThreadId ? `<button type="button" class="row-link" data-open-thread="${esc(item.agentThreadId)}">查看对话</button>` : '']);
        break;
      }
      case 'enteredReviewMode':
        head = tr("{0}<span class=\"row-text\">开始代码审查</span>", [icon('eye')]);
        break;
      case 'exitedReviewMode':
        head = tr("{0}<span class=\"row-text\">代码审查完成</span>", [icon('eye')]);
        if (item.review) body = () => `<div class="md">${window.Markdown.render(item.review)}</div>`;
        break;
      case 'plan':
        head = tr("{0}<span class=\"row-text\">计划</span>", [icon('list')]);
        body = () => `<div class="md">${window.Markdown.render(item.text || '')}</div>`;
        break;
      default:
        head = `${icon('tool')}<span class="row-text muted">${esc(item.type)}</span>`;
    }

    // Reasoning rows do not fade in. The shared entrance starts at opacity 0,
    // and a thought is already streaming text when its row appears, so the
    // fade read as the new block blinking (measured: opacity 0 → 0.93 over
    // ~160ms on every new thought). Its text arriving is the entrance.
    const row = item.type === 'reasoning'
      ? h('div.activity-row', { 'data-item': item.id })
      : enter(h('div.activity-row', { 'data-item': item.id }), item);
    // An open row is rebuilt on every streaming frame. Building its body means
    // escaping up to 20k characters of command output or re-parsing a long
    // thought as markdown, and doing that per frame for every open row is what
    // made expanding and collapsing lag by seconds. Rebuild only when the item
    // itself changed; `__sig` lets morph skip the unchanged subtree too.
    if (body) {
      const build = body;
      body = () => {
        const sig = bodySignature(item);
        const cached = activityBodies.get(item);
        if (cached && item._bodySig === sig && cached.result === item.result &&
            cached.args === item.arguments && cached.states === item.agentsStates) return cached.html;
        const html = build();
        activityBodies.set(item, { html, result: item.result, args: item.arguments, states: item.agentsStates });
        item._bodySig = sig;
        return html;
      };
    }
    on(row, 'click', (e) => {
      const target = e.target.closest('[data-open-thread]');
      if (target) {
        e.stopPropagation();
        window.App.openThreadAnywhere(target.dataset.openThread);
      }
    });
    const expandable = Boolean(body);
    const header = h('div.activity-head', { class: expandable ? 'expandable' : '' });
    header.innerHTML = `${head}${spinning ? window.UI.spinnerHtml() : ''}${expandable ? icon('chevronRight', `row-chev${item._open ? ' open' : ''}`) : ''}`;
    row.appendChild(header);
    const row0 = row;
    const header0 = header;
    const folded = !item._open && !item._closing;
    if (below && folded) row.appendChild(below);
    if (extra && folded) row.appendChild(h('div.agent-strip', { html: extra }));
    // While a command runs, show the last lines of its output without expanding.
    if (folded) {
      const tailEl = cmdTailEl(item);
      if (tailEl) row.appendChild(tailEl);
    }
    if (expandable) {
      // The nodes are resolved from the event, never from this closure. `morph`
      // keeps the node already on screen and copies `__onclick` onto it, so after
      // one streaming re-render `row`/`header` here are a detached copy: the
      // click edited that copy, nothing visible changed, and the body only
      // showed up on the next re-render — the "takes ages to expand" lag.
      // Same root cause as the work-group fold fix.
      on(header, 'click', (e) => {
        const header = (e && e.currentTarget) || header0;
        const row = header.closest('.activity-row') || row0;
        item._open = !item._open;
        const chev = header.querySelector('.row-chev');
        if (chev) chev.classList.toggle('open', item._open);
        if (item._open) openActivity(row, item, body, ctx);
        else closeActivity(row, item, below, extra);
      });
      // `_closing` keeps the body mounted while it folds, so a streaming
      // re-render in the middle of the fold cannot cut the animation short.
      if (item._open || item._closing) {
        // Unchanged bodies need no throwaway DOM. morph/fillShells also
        // materialise a shell if the old row was removed or replaced.
        const previous = activityBodies.get(item);
        const html = body();
        const bodyEl = h('div.activity-body');
        bodyEl.__sig = html;
        if (previous?.html === html) bodyEl.__shell = true;
        else bodyEl.innerHTML = html;
        row.appendChild(bodyEl);
      }
    }
    return row;
  }

  // Rows whose body can be tens of thousands of characters (command output, tool
  // results, diffs). Everything else is cheap enough to build inside the click.
  const HEAVY_BODY = new Set(['commandExecution', 'mcpToolCall', 'dynamicToolCall', 'fileChange']);
  const PREVIEW_SEL = ':scope > .think-steps, :scope > .think-window, :scope > .cmd-tail';

  /** The last lines of a running command's output, shown under its header while folded. */
  function cmdTailEl(item) {
    if (item.type !== 'commandExecution' || item.status !== 'inProgress' || !item.aggregatedOutput) return null;
    const lines = window.ToolResult.commandPreview(item.aggregatedOutput);
    return lines ? h('pre.cmd-tail', { text: lines }) : null;
  }
  const REVEAL_MS = 320;
  const FOLD_MS = 240;
  const REVEAL_EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';

  /**
   * Grow `el` from `fromH` to its natural height. The animation is applied in
   * the same task that mounted the content, so the first painted frame is
   * already the start of the animation. (Mounting first and animating from a
   * later tick painted the finished box for one frame, collapsed it to zero and
   * grew it again: the flash on small thoughts.) Web Animations rather than a
   * class: a live thought is re-morphed every frame and cannot reset it.
   */
  function revealBody(el, fromH = 0, fromMargin = null) {
    if (window.UI.motionReduced() || !el.animate) return;
    const to = el.offsetHeight;
    if (to < 4) return;
    // Same height as what it replaces (a short thought: preview and full text are
    // the same few lines). There is no height to grow, but the click still has to
    // show something happened, so fade the new content in instead of skipping —
    // the skip is why expanding a thought "sometimes" did not animate.
    if (Math.abs(to - fromH) < 2) {
      el.animate([{ opacity: 0, transform: 'translateY(-3px)' }, { opacity: 1, transform: 'none' }], { duration: 220, easing: REVEAL_EASE });
      return;
    }
    // The margins move too: the preview and the body are spaced differently, and
    // swapping one for the other would otherwise shift the row by their difference.
    const [mt, mb] = marginsOf(el);
    const [ft, fb] = fromMargin || [mt, mb];
    el.animate(
      [
        { height: `${fromH}px`, marginTop: `${ft}px`, marginBottom: `${fb}px`, opacity: 0, overflow: 'hidden' },
        { height: `${to}px`, marginTop: `${mt}px`, marginBottom: `${mb}px`, opacity: 1, overflow: 'hidden' }
      ],
      { duration: REVEAL_MS, easing: REVEAL_EASE }
    );
  }

  function marginsOf(el) {
    const cs = getComputedStyle(el);
    return [parseFloat(cs.marginTop) || 0, parseFloat(cs.marginBottom) || 0];
  }

  // Keep derived HTML out of the conversation history. Even a still-loaded
  // thread releases its expanded tool bodies when it leaves the screen.
  let activityBodies = new WeakMap();
  function forgetBodies(items) {
    for (const item of items) {
      if (item._open || item._closing) activityBodies.delete(item);
    }
  }

  function fillBody(bodyEl, item, body) {
    bodyEl.__sig = body();
    bodyEl.innerHTML = bodyEl.__sig;
  }

  /** Expand a row in place (never through a full re-render: that can race with streaming and drop the body). */
  function openActivity(row, item, body, ctx) {
    const stale = row.querySelector(':scope > .activity-body');
    if (stale) stale.remove();
    // The preview under the header gives way to the body. The body starts at the
    // preview's height, so the row does not jump while one replaces the other.
    const preview = row.querySelector(PREVIEW_SEL);
    const fromH = preview ? preview.offsetHeight : 0;
    const fromMargin = preview ? marginsOf(preview) : null;
    if (preview) preview.remove();
    const strip = row.querySelector(':scope > .agent-strip');
    if (strip) strip.remove();
    const bodyEl = h('div.activity-body');
    row.appendChild(bodyEl);
    if (!HEAVY_BODY.has(item.type)) {
      fillBody(bodyEl, item, body);
      revealBody(bodyEl, fromH, fromMargin);
      return;
    }
    // A command can carry 20k characters of output. Building that HTML and laying
    // it out is slow enough to freeze the click: the row looks dead, people click
    // again, and the second click collapses it before the body ever appears. So
    // paint a placeholder first and fill it next tick, growing from its height.
    bodyEl.appendChild(h('div.activity-pending', { text: tr('展开中…') }));
    requestAnimationFrame(() => {
      setTimeout(() => {
        if (!item._open) return; // collapsed again before we got here
        if (!bodyEl.isConnected) {
          // A re-render replaced the placeholder; it draws the open body itself.
          if (ctx && ctx.rerender) ctx.rerender();
          return;
        }
        const from = bodyEl.offsetHeight;
        fillBody(bodyEl, item, body);
        revealBody(bodyEl, from);
      }, 0);
    });
  }

  /** Fold a row: the body shrinks to what replaces it (the preview, if any), then goes. */
  function closeActivity(row, item, below, extra) {
    const bodyEl = row.querySelector(':scope > .activity-body');
    let sealed = false;
    const finish = () => {
      if (sealed) return;
      sealed = true;
      item._closing = false;
      // Opened again in the middle of the fold: that click already built the
      // new body and took the preview away; putting it back would show both.
      if (item._open) return;
      activityBodies.delete(item);
      if (bodyEl) bodyEl.remove();
      // Put back what the body replaced, without a full re-render: on a long
      // thread that rebuild walks every row.
      if (below) {
        if (!below.isConnected) row.appendChild(below);
        below.style.display = '';
      }
      if (extra && !row.querySelector(':scope > .agent-strip')) row.appendChild(h('div.agent-strip', { html: extra }));
      const tailEl = cmdTailEl(item);
      if (tailEl && !row.querySelector(':scope > .cmd-tail')) row.appendChild(tailEl);
    };
    if (!bodyEl || window.UI.motionReduced() || !bodyEl.animate) {
      finish();
      return;
    }
    const fromH = bodyEl.offsetHeight;
    const [ft, fb] = marginsOf(bodyEl);
    // Measure the preview in place, then hide it until the fold lands.
    let toH = 0;
    let [tt, tb] = [0, 0];
    if (below && !row.querySelector(PREVIEW_SEL)) {
      row.appendChild(below);
      toH = below.offsetHeight;
      [tt, tb] = marginsOf(below);
      below.style.display = 'none';
    }
    item._closing = true;
    const anim = bodyEl.animate(
      [
        { height: `${fromH}px`, marginTop: `${ft}px`, marginBottom: `${fb}px`, opacity: 1, overflow: 'hidden' },
        { height: `${toH}px`, marginTop: `${tt}px`, marginBottom: `${tb}px`, opacity: 0, overflow: 'hidden' }
      ],
      { duration: FOLD_MS, easing: 'cubic-bezier(0.4, 0, 0.6, 1)', fill: 'forwards' }
    );
    anim.onfinish = finish;
    anim.oncancel = finish;
  }

  // ---- Screen control (cua-driver MCP tools) ---------------------------------

  const SCREEN_ACTIONS = {
    get_window_state: [tr('正在查看窗口'), tr('已查看窗口')],
    verify_state: [tr('正在核对窗口状态'), tr('已检查窗口状态')],
    get_desktop_state: [tr('正在截取屏幕'), tr('已截取屏幕')],
    get_accessibility_tree: [tr('正在读取桌面'), tr('已读取桌面')],
    list_apps: [tr('正在列出应用'), tr('已列出应用')],
    list_windows: [tr('正在列出窗口'), tr('已列出窗口')],
    launch_app: [tr('正在打开应用'), tr('已打开应用')],
    bring_to_front: [tr('正在切换应用'), tr('已切换应用')],
    click: [tr('正在点击'), tr('已点击')],
    double_click: [tr('正在双击'), tr('已双击')],
    right_click: [tr('正在右键点击'), tr('已右键点击')],
    drag: [tr('正在拖动'), tr('已拖动')],
    scroll: [tr('正在滚动'), tr('已滚动')],
    move_cursor: [tr('正在移动鼠标'), tr('已移动鼠标')],
    type_text: [tr('正在输入文字'), tr('已输入文字')],
    set_value: [tr('正在填写'), tr('已填写')],
    paste: [tr('正在粘贴'), tr('已粘贴')],
    select_text: [tr('正在选择文本'), tr('已选择文本')],
    press_key: [tr('正在按键'), tr('已按键')],
    hotkey: [tr('正在按快捷键'), tr('已按快捷键')],
    invoke_menu: [tr('正在使用菜单'), tr('已使用菜单')],
    run_steps: [tr('正在执行一组屏幕操作'), tr('已执行一组屏幕操作')],
    run_script: [tr('正在运行屏幕脚本'), tr('已运行屏幕脚本')],
    set_window_frame: [tr('正在调整窗口'), tr('已调整窗口')],
    clipboard_write: [tr('正在写入剪贴板'), tr('已写入剪贴板')],
    zoom: [tr('正在放大查看'), tr('已放大查看')],
    agent_display: [tr('正在调整虚拟显示器'), tr('已调整虚拟显示器')],
    parse_visual_regions: [tr('正在解析画面区域'), tr('已解析画面区域')],
    start_session: [tr('正在启动屏幕会话'), tr('已启动屏幕会话')],
    end_session: [tr('正在结束屏幕会话'), tr('已结束屏幕会话')],
    set_agent_cursor_enabled: [tr('正在启用光标提示'), tr('已启用光标提示')],
    set_agent_cursor_theme: [tr('正在设置光标样式'), tr('已设置光标样式')],
    set_agent_cursor_motion: [tr('正在设置光标动效'), tr('已设置光标动效')],
    set_agent_cursor_badge: [tr('正在设置光标徽标'), tr('已设置光标徽标')],
    get_agent_cursor_state: [tr('正在读取光标状态'), tr('已读取光标状态')],
    browser_navigate: [tr('正在打开网页'), tr('已打开网页')],
    browser_click: [tr('正在点击网页'), tr('已点击网页')],
    browser_type: [tr('正在网页中输入'), tr('已在网页中输入')],
    get_browser_state: [tr('正在查看网页'), tr('已查看网页')],
    get_guide: [tr('正在阅读屏幕操控说明'), tr('已阅读屏幕操控说明')],
    check_permissions: [tr('正在检查屏幕权限'), tr('已检查屏幕权限')],
    get_cursor_position: [tr('正在读取鼠标位置'), tr('已读取鼠标位置')],
    get_screen_size: [tr('正在读取屏幕尺寸'), tr('已读取屏幕尺寸')],
    browser_prepare: [tr('正在连接浏览器'), tr('已连接浏览器')],
    browser_pointer: [tr('正在操作网页'), tr('已操作网页')],
    browser_select: [tr('正在选择网页选项'), tr('已选择网页选项')],
    browser_dialog: [tr('正在处理网页弹窗'), tr('已处理网页弹窗')]
  };

  const SCREEN_HISTORY_ACTION = [tr('正在查看屏幕历史'), tr('已查看屏幕历史')];

  // Tools that configure or inspect the driver rather than one desktop/browser surface.
  const SCREEN_CONTROL_TOOLS = new Set([
    'run_steps', 'run_script', 'agent_display', 'get_guide', 'check_permissions',
    'get_cursor_position', 'get_screen_size', 'start_session', 'end_session',
    'set_agent_cursor_enabled', 'set_agent_cursor_theme', 'set_agent_cursor_motion',
    'set_agent_cursor_badge', 'get_agent_cursor_state'
  ]);
  const SCREEN_OBSERVE_TOOLS = new Set([
    'get_window_state', 'verify_state', 'get_desktop_state', 'get_accessibility_tree',
    'list_apps', 'list_windows', 'zoom', 'parse_visual_regions'
  ]);

  function screenActionPair(tool) {
    if (typeof tool !== 'string') return null;
    if (Object.hasOwn(SCREEN_ACTIONS, tool)) return SCREEN_ACTIONS[tool];
    return tool.startsWith('history_') ? SCREEN_HISTORY_ACTION : null;
  }

  /** "正在点击" / "已点击" for a screen-control tool, or null for any other tool. */
  function screenActionLabel(tool, running = true) {
    const pair = screenActionPair(tool);
    return pair ? pair[running ? 0 : 1] : null;
  }

  function screenCallLabel(item) {
    if (!screenActionPair(item.tool)) return null;
    const state = item.result?.structuredContent;
    if (item.status === 'failed' || item.status === 'declined' || item.error || item.result?.isError ||
        (item.tool === 'run_steps' && state?.ok === false)) {
      return tr('屏幕操作未完成');
    }
    if (item.tool === 'verify_state' && item.status === 'completed') {
      if (state?.status === 'satisfied') return tr('窗口状态符合预期');
      if (state?.status === 'unsatisfied') return tr('窗口状态不符合预期');
      if (state?.status === 'unknown') return tr('尚不能确认窗口状态');
    }
    return screenActionLabel(item.tool, item.status === 'inProgress');
  }

  function screenSurface(tool) {
    if (!screenActionPair(tool) || SCREEN_CONTROL_TOOLS.has(tool) || tool.startsWith('history_')) return null;
    return tool.startsWith('browser_') || tool === 'get_browser_state' ? 'browser' : 'desktop';
  }

  function screenArgsObject(args) {
    if (typeof args === 'string') {
      try { return JSON.parse(args); } catch (_) { return null; }
    }
    return args && typeof args === 'object' ? args : {};
  }

  /** A run_steps entry is either {tool, args} or the shorthand {click: {...}}. */
  function screenStepObject(step) {
    if (!step || typeof step !== 'object') return null;
    if (typeof step.tool === 'string') {
      return step.args && typeof step.args === 'object' ? { ...step, ...step.args } : step;
    }
    const shorthand = Object.keys(step).find((k) => step[k] && typeof step[k] === 'object'
      && !['args', 'expect', 'wait_for'].includes(k));
    return shorthand ? { ...step[shorthand], tool: shorthand } : null;
  }

  function shortUrl(url) {
    const raw = String(url || '').trim();
    return raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split(/[?#]/)[0].replace(/\/+$/, '') || raw;
  }

  function rawScreenTarget(a, compact, includeTool = true) {
    if (!a || typeof a !== 'object') return '';
    const str = (v) => (typeof v === 'string' ? v.trim() : '');
    const app = str(a.app) || str(a.app_name) || str(a.window) || str(a.name) || str(a.bundle_id);
    if (app) return app;
    if (str(a.url)) return compact ? shortUrl(a.url) : str(a.url);
    if (Array.isArray(a.keys) && a.keys.length) return a.keys.join('+');
    if (str(a.keys)) return str(a.keys);
    if (str(a.key)) return str(a.key);
    if (str(a.text)) return `“${truncate(str(a.text), compact ? 14 : 30)}”`;
    if (a.menu_path) {
      const menu = Array.isArray(a.menu_path) ? a.menu_path.join(' › ') : String(a.menu_path);
      if (menu.trim()) return menu.trim();
    }
    if (a.display_id !== undefined && a.display_id !== null) return tr('显示器 #{0}', [a.display_id]);
    if (a.window_id !== undefined && a.window_id !== null) return tr('窗口 #{0}', [a.window_id]);
    if (a.pid !== undefined && a.pid !== null) return tr('PID {0}', [a.pid]);
    if (typeof a.script === 'string') {
      const m = a.script.match(/(?:getApp|launch)\(\s*["'`]([^"'`]+)["'`]/);
      if (m) return m[1];
    }
    if (str(a.session)) return str(a.session);
    if (includeTool && str(a.tool)) return str(a.tool);
    return '';
  }

  function screenTargetHint(a, compact) {
    let hint = rawScreenTarget(a, compact);
    if (!hint && Array.isArray(a.steps)) {
      for (const raw of a.steps) {
        hint = rawScreenTarget(screenStepObject(raw), compact, false);
        if (hint) break;
      }
    }
    return hint;
  }

  function screenTargetText(a) {
    const hint = screenTargetHint(a, true);
    return hint ? truncate(hint, 20) : '';
  }

  /** A short hint of what the action targets: an app, a key, a URL or typed text. */
  function screenTarget(args) {
    const a = screenArgsObject(args);
    if (!a) return '';
    const hint = screenTargetHint(a, false);
    return hint ? ` <span class="muted">${esc(truncate(String(hint), 60))}</span>` : '';
  }

  function screenActivity(tool, args) {
    const pair = screenActionPair(tool);
    if (!pair) return null;
    const a = screenArgsObject(args);
    if (!a) return null;
    const target = screenTargetText(a);
    const withTarget = (text) => (target ? tr('{0}（{1}）', [text, target]) : text);

    if (tool === 'run_steps') {
      if (!Array.isArray(a.steps) || !a.steps.length) return null;
      let surface = null;
      let count = 0;
      const names = new Set();
      for (const raw of a.steps) {
        const step = screenStepObject(raw);
        if (!step || !step.tool) continue; // a check-only step does not choose a surface
        if (!screenActionPair(step.tool)) return null;
        const s = screenSurface(step.tool);
        if (!s) continue;
        if (surface && surface !== s) return null;
        surface = s;
        count += 1;
        names.add(step.tool);
      }
      if (!surface) return null;
      const prefix = surface === 'browser' ? tr('正在操作浏览器') : tr('正在操作桌面');
      const action = names.size === 1 ? screenActionPair([...names][0])[0] : tr('正在执行 {0} 步', [count]);
      return `${prefix} · ${withTarget(action)}`;
    }

    if (tool === 'run_script') {
      return `${tr('正在操作桌面')} · ${withTarget(pair[0])}`;
    }

    const surface = screenSurface(tool);
    if (!surface) return withTarget(pair[0]);
    const prefix = surface === 'browser' ? tr('正在操作浏览器') : tr('正在操作桌面');
    if (surface === 'browser' || SCREEN_OBSERVE_TOOLS.has(tool)) {
      return `${prefix} · ${withTarget(pair[0])}`;
    }
    return withTarget(pair[0]);
  }

  // ---- Sub-agents -------------------------------------------------------------

  const COLLAB_VERBS = {
    spawnAgent: [tr('正在派出子智能体'), tr('已派出子智能体')],
    sendInput: [tr('正在给子智能体发送任务'), tr('已给子智能体发送任务')],
    sendMessage: [tr('正在给子智能体发消息'), tr('已给子智能体发消息')],
    followupTask: [tr('正在追加任务给'), tr('已追加任务给')],
    resumeAgent: [tr('正在唤醒子智能体'), tr('已唤醒子智能体')],
    wait: [tr('正在等待子智能体'), tr('子智能体已回复')],
    closeAgent: [tr('正在结束子智能体'), tr('已结束子智能体')],
    interruptAgent: [tr('正在中断子智能体'), tr('已中断子智能体')],
    listAgents: [tr('正在查看子智能体'), tr('已查看子智能体')]
  };
  const AGENT_STATUS = {
    pendingInit: ['wait', tr('准备中')],
    running: ['run', tr('工作中')],
    interrupted: ['err', tr('已中断')],
    completed: ['ok', tr('已完成')],
    errored: ['err', tr('出错')],
    shutdown: ['done', tr('已结束')],
    notFound: ['err', tr('找不到')]
  };

  // Stable short names per conversation: 助手 1, 助手 2…
  const agentNames = new Map();
  function agentName(parentId, childId) {
    const key = `${parentId}|${childId}`;
    if (!agentNames.has(key)) {
      const n = [...agentNames.keys()].filter((k) => k.startsWith(`${parentId}|`)).length + 1;
      agentNames.set(key, tr("助手 {0}", [n]));
    }
    return agentNames.get(key);
  }

  function agentLabelFromPath(p) {
    const last = String(p || '').split('/').filter(Boolean).pop() || '';
    return last.replace(/[_-]+/g, ' ') || tr('子智能体');
  }

  function agentStrip(ids, names, states) {
    return ids.map((id, i) => {
      const [kind, text] = AGENT_STATUS[(states[id] || {}).status] || ['wait', tr('已派出')];
      return tr("<button type=\"button\" class=\"agent-chip {0}\" data-open-thread=\"{1}\" title=\"查看{2}的对话\"><span class=\"agent-dot\" style=\"animation-delay:-{3}ms\"></span>{4}<span class=\"muted\">{5}</span></button>", [kind, esc(id), esc(names[i]), Date.now() % 1400, esc(names[i]), esc(text)]);
    }).join('');
  }

  function agentCard(id, name, st) {
    const [kind, text] = AGENT_STATUS[(st || {}).status] || ['wait', tr('已派出')];
    return tr("<div class=\"agent-card\"><div class=\"agent-card-head\"><span class=\"agent-chip {0}\"><span class=\"agent-dot\" style=\"animation-delay:-{1}ms\"></span>{2}<span class=\"muted\">{3}</span></span><button type=\"button\" class=\"btn small\" data-open-thread=\"{4}\">查看对话</button></div>{5}</div>", [kind, Date.now() % 1400, esc(name), esc(text), esc(id), st && st.message ? `<div class="md">${window.Markdown.render(st.message)}</div>` : '']);
  }

  // ---- 记忆候选 ----------------------------------------------------------
  const MEMORY_SUGGEST_RE = /<memory-suggest(\s[^>]*)?>([\s\S]*?)<\/memory-suggest>/i;
  const MEMORY_REPLACES_RE = /\breplaces\s*=\s*"([^"]*)"/i;
  const STRIP_TAG_RE = /<\/?memory-suggest(?:\s[^>]*)?>/gi;

  /**
   * The agent marks a durable preference with <memory-suggest>…</memory-suggest>.
   * Pull it out of the body so the prose stays clean, and strip any stray tags a
   * partial stream may have left behind. A correction may carry replaces="<id>".
   */
  function splitMemorySuggest(text) {
    const m = MEMORY_SUGGEST_RE.exec(text);
    if (!m) {
      return { text: text.replace(STRIP_TAG_RE, ''), suggest: '', replaces: '' };
    }
    const suggest = m[2].trim();
    const replaces = (MEMORY_REPLACES_RE.exec(m[1] || '') || [])[1] || '';
    const cleaned = (text.slice(0, m.index) + text.slice(m.index + m[0].length))
      .replace(STRIP_TAG_RE, '')
      .trim();
    return { text: cleaned, suggest, replaces };
  }

  /** One card per suggestion: accept writes a dated line, dismiss removes it. */
  /**
   * codex reports a generated image under one of several keys depending on the
   * provider. Collect every shape instead of guessing one, so an image that was
   * actually produced is never silently dropped from the transcript.
   */
  function generatedImagePaths(item) {
    const out = [];
    const push = (v) => {
      if (typeof v === 'string' && v.trim()) out.push(v.trim());
      else if (v && typeof v === 'object' && typeof v.path === 'string') out.push(v.path.trim());
    };
    for (const k of ['path', 'imagePath', 'image_path', 'filePath', 'file_path']) push(item[k]);
    for (const k of ['images', 'imagePaths', 'outputs']) {
      const arr = item[k];
      if (Array.isArray(arr)) arr.forEach(push);
    }
    const r = item.result;
    if (r && typeof r === 'object') {
      for (const k of ['path', 'imagePath', 'filePath']) push(r[k]);
      if (Array.isArray(r.images)) r.images.forEach(push);
    }
    return [...new Set(out)];
  }

  /**
   * Last known decision for a suggestion, keyed by its exact text.
   *
   * Rendering is synchronous and runs again on every turn update, so this state
   * has to be available while the card is built: asking the main process after
   * the fact let a fresh, live card replace the settled one on the next morph,
   * and the card the user had dismissed came straight back.
   */
  const memoryStatus = new Map(); // suggestion -> 'accepted' | 'dismissed' | 'new'
  const memoryStatusPending = new Map();
  document.addEventListener('memory-library-changed', () => memoryStatus.clear());

  const cardKey = (suggest, project) => JSON.stringify([project || '', suggest]);
  function memoryStatusOf(suggest, project) {
    const key = cardKey(suggest, project);
    if (memoryStatus.has(key)) return Promise.resolve(memoryStatus.get(key));
    if (memoryStatusPending.has(key)) return memoryStatusPending.get(key);
    const api = window.agent.memory;
    // `status` is the current API. The fallback keeps an older preload usable,
    // though it cannot know about dismissed cards.
    const ask = typeof api.status === 'function'
      ? api.status([suggest], project).then((list) => (Array.isArray(list) ? list[0] : 'new'))
      : api.check([suggest]).then(([known]) => (known ? 'accepted' : 'new'));
    const pending = Promise.resolve(ask).then((value) => {
      const status = value === 'accepted' || value === 'dismissed' ? value : 'new';
      memoryStatus.set(key, status);
      return status;
    }).finally(() => memoryStatusPending.delete(key));
    memoryStatusPending.set(key, pending);
    return pending;
  }

  function memoryCard(suggest, status, project, replaces) {
    const card = h('div.memory-suggest', { 'data-memory-text': suggest, 'data-memory-project': project || '', 'data-memory-replaces': replaces || '' });
    card.appendChild(h('div.memory-suggest-head', { text: replaces ? tr('要更新这条记忆吗？') : tr('要记住这条吗？') }));
    card.appendChild(h('div.memory-suggest-body', { text: suggest }));
    if (replaces) card.appendChild(h('div.memory-suggest-note', { text: tr('确认后会替换一条旧记忆，旧内容仍可在记忆库查看。') }));
    const actions = h('div.memory-suggest-actions');
    actions.appendChild(h('button.btn.small.primary', { type: 'button', 'data-memory-add': '', text: project ? tr('跨项目记住') : tr('记住') }));
    if (project) actions.appendChild(h('button.btn.small', { type: 'button', 'data-memory-add': 'project', text: tr('仅本项目') }));
    actions.appendChild(h('button.btn.small', { type: 'button', 'data-memory-skip': '', text: tr('不用') }));
    card.appendChild(actions);
    if (status === 'accepted') settleCard(card, true);
    return card;
  }

  /**
   * Append the card only after its decision is known: an empty slot keeps the
   * layout unchanged, and a dismissed card is never painted at all.
   */
  function appendMemoryCard(node, suggest, replaces) {
    const project = window.App?.memoryProject?.();
    const known = memoryStatus.get(cardKey(suggest, project));
    if (known === 'dismissed') return;
    if (known) {
      node.appendChild(memoryCard(suggest, known, project, replaces));
      return;
    }
    const slot = h('div.memory-suggest-slot');
    node.appendChild(slot);
    memoryStatusOf(suggest, project).then((status) => {
      if (!slot.isConnected) return;
      if (status === 'dismissed') {
        slot.remove();
        return;
      }
      slot.replaceWith(memoryCard(suggest, status, project, replaces));
    }).catch(() => {
      // A failed status read must not hide a genuinely new suggestion.
      if (slot.isConnected) slot.replaceWith(memoryCard(suggest, 'new', project, replaces));
    });
  }

  /** Freeze a memory card into its final state (just accepted, or already known). */
  function settleCard(card, alreadyKnown) {
    if (!card || card.classList.contains('settled')) return;
    card.classList.add('settled');
    const head = card.querySelector('.memory-suggest-head');
    if (head) head.textContent = alreadyKnown ? tr('这条已经记过了') : tr('已记住，下次会话会带上');
    const skip = card.querySelector('[data-memory-skip]');
    if (skip) skip.remove();
    card.querySelectorAll('[data-memory-add]').forEach((add) => add.remove());
  }

  /** Codex appends diagnostics such as ", url: …, cf-ray: …" to provider errors. */
  function stripErrorDiagnostics(text) {
    return String(text || '').replace(/(?:,\s*(?:url|cf-ray):\s*[^,\s]+)+\s*$/i, '').trim();
  }

  /** codex wraps provider errors as "unexpected status 402 Payment Required: <message>, url: <url>". */
  /**
   * Turn a provider error into something a person can act on.
   *
   * Everything used to surface as "connection failed", whether the real cause was
   * a timeout, a dropped stream, or a conversation that had outgrown the model's
   * context window — the last one being permanent, so retrying was pointless and
   * the message actively misled. Match the known classes first, then fall back to
   * the raw provider text.
   */
  function friendlyError(message) {
    const text = friendlyErrorRaw(message);
    // Last line of defence: never show an internal model id or engine prefix.
    return window.PublicText ? tr(window.PublicText.scrub(text, (window.AppState && window.AppState.models) || [])) : text;
  }

  function friendlyErrorRaw(message) {
    const raw = String(message || '').trim();

    // The gateway uses 429 for an exhausted pool too; handle its explicit
    // recovery estimate before the generic rate-limit and timeout classifiers.
    const pool = /\b(?:Claude|GPT|Gemini|WorkBuddy|AMD|OpenCode(?: Go)?|Grok|OpenDesign) (?:额度暂时不可用|暂不可用)(?:，预计\s*(不到\s*1\s*分钟|(?:\d+\s*天)?\s*(?:\d+\s*小时)?\s*(?:\d+\s*分钟)?)后恢复)?/.exec(raw);
    if (pool) {
      const estimate = (pool[1] || '').trim();
      if (estimate) {
        const days = Number((/(\d+)\s*天/.exec(estimate) || [])[1] || 0);
        const hours = Number((/(\d+)\s*小时/.exec(estimate) || [])[1] || 0);
        const minutes = Number((/(\d+)\s*分钟/.exec(estimate) || [])[1] || 0);
        return tr('当前该模型算力紧张，请等待约 {0} 分钟后再试。', [days * 1440 + hours * 60 + minutes]);
      }
      return tr('当前该模型算力紧张，请稍后再试。');
    }
    if (/所有渠道均不可用|model_unavailable/i.test(raw)) {
      return tr('当前模型暂时不可用，请稍后重试。');
    }
    if (/safety_limit_exceeded|对话涉及敏感内容|finish_reason:\s*SAFETY/i.test(raw)) {
      return tr('对话涉及敏感内容，建议更换话题');
    }
    // codex's own wording for contextWindowExceeded; the local gateway turns every
    // provider's overflow into it, and CoCode then compacts and re-sends once.
    if (/ran out of room in the model's context window|context_length_exceeded/i.test(raw)) {
      return tr('对话超出了模型的上下文上限。CoCode 会自动压缩较早的对话并重试一次；如果仍然失败，请新建会话继续。');
    }
    if (/context_too_long|prompt_too_long|prompt is too long/i.test(raw)) {
      return tr('这个会话已经超出模型的上下文上限，请新建一个会话继续。');
    }
    if (/timed out|timeout|ETIMEDOUT/i.test(raw)) {
      return tr('等待响应超时了。可以重试一次；如果反复超时，试试新建会话。');
    }
    if (/ECONNRESET|EPIPE|ECONNABORTED|socket hang up|connection (was )?(reset|closed|aborted)/i.test(raw)) {
      return tr('连接中断了，重试通常会恢复。');
    }
    if (/rate limit|429|too many requests/i.test(raw)) {
      return tr('请求太频繁被限流了，稍等一会儿再试。');
    }

    const m = /^unexpected status (\d+)[^:]*:\s*([\s\S]*)$/.exec(raw);
    if (!m) return stripErrorDiagnostics(raw);
    let text = stripErrorDiagnostics(m[2].trim());
    try {
      const j = JSON.parse(text);
      text = (j.error && (j.error.message || j.error.code)) || j.message || text;
    } catch (_) {}
    return stripErrorDiagnostics(text) || tr("服务返回错误（{0}）", [m[1]]);
  }

  function truncate(s, n) {
    s = String(s || '').replace(/\s+/g, ' ');
    return s.length > n ? `${s.slice(0, n)}…` : s;
  }

  function tail(s, n) {
    s = String(s || '');
    return s.length > n ? `…\n${s.slice(-n)}` : s;
  }

  // ---- Messages -------------------------------------------------------------

  /** Short clock time for the row under a message (date added when it is not today). */
  function msgTimeEl(ts, formats) {
    if (!ts) return null;
    const d = new Date(ts < 1e12 ? ts * 1000 : ts);
    if (Number.isNaN(d.getTime())) return null;
    const locale = window.I18N.locale();
    const clockFormat = formats.clock ??= new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hour12: false });
    const clock = clockFormat.format(d);
    const now = new Date();
    const today = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
    const label = today ? clock : `${d.getMonth() + 1}/${d.getDate()} ${clock}`;
    return h('span.msg-time', { text: label, title: d.toLocaleString(locale) });
  }

  function replyDuration(turn) {
    if (!turn || !['completed', 'interrupted', 'failed'].includes(turn.status)) return '';
    const { durationMs, startedAt, completedAt } = turn;
    const ms = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs
      : Number.isFinite(startedAt) && Number.isFinite(completedAt) ? (completedAt - startedAt) * 1000 : null;
    if (ms === null || ms < 0) return '';
    const seconds = Math.round(ms / 1000);
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor(seconds / 60) % 60;
    return `${hours ? `${hours}h` : ''}${hours || minutes ? `${minutes}m` : ''}${seconds % 60}s`;
  }

  /** Quoted passages above a user bubble: smaller and quieter than the message. */
  function userQuotes(quotes) {
    const box = h('div.user-quotes');
    for (const quote of quotes) {
      const { text, file } = typeof quote === 'string' ? { text: quote } : quote;
      box.appendChild(h('div.user-quote', { title: [file, text].filter(Boolean).join('\n') },
        file && h('span.quote-source-path', { text: file }), h('span.user-quote-text', { text })));
    }
    return box;
  }

  function userBubble(item, turn, hooks, formats) {
    const peer = peerOf(item);
    if (peer) return peerBubble(peer);
    const rawText = userText(item);
    if (AUTO_CONTINUE_RE.test(rawText)) {
      const truncated = window.AutoContinue && window.AutoContinue.isTruncatedRecovery(rawText);
      const repeat = window.AutoContinue && window.AutoContinue.isRepeatRecovery(rawText);
      return h('div.auto-continue-note', { 'data-item': item.clientId || item.id, text: truncated ? tr('回复被网络中断截断，已自动续写') : repeat ? tr('检测到输出复读，已中断并自动继续（仅一次）') : tr('已自动继续') });
    }
    const { text: displayText, files, quotes } = parseUserMessage(rawText);
    const images = (item.content || []).filter((c) => c.type === 'localImage' || c.type === 'image');
    // Keyed by the client id when there is one, so the engine's copy of a sent
    // message morphs into the optimistic bubble instead of replacing it.
    const wrap = enter(h('div.user-msg', { 'data-item': item.clientId || item.id }), item, SEND_ENTER_MS);
    if (turn && turn._placeholder) wrap.classList.add('sending');
    if (item._editing) return editBox(wrap, item, displayText, turn, hooks);
    if (quotes.length) wrap.appendChild(userQuotes(quotes));
    const bubble = h('div.user-bubble');
    if (images.length) {
      bubble.appendChild(h('div.user-images', null, images.map((img) => h('img', { src: img.type === 'localImage' ? fileUrl(img.path) : img.url, alt: '' }))));
    }
    if (files.length) {
      const filesBox = h('div.user-files');
      for (const p of files) {
        const name = basename(p);
        const folder = p.endsWith('/') || (window.AppState && window.AppState.attachmentDirs && window.AppState.attachmentDirs.has(p));
        const chip = h('div.user-file-chip', {
          title: tr('点击打开文件：') + p,
          onclick: (e) => {
            e.stopPropagation();
            if (window.agent) {
              if (window.agent.openPath) {
                window.agent.openPath(p).catch(() => {
                  if (window.agent.showInFolder) window.agent.showInFolder(p);
                });
              } else if (window.agent.showInFolder) {
                window.agent.showInFolder(p);
              }
            }
          }
        },
          h('span.user-file-icon', { html: icon(folder ? 'folder' : 'file') }),
          h('div.user-file-info', null, h('span.user-file-name', { text: name }))
        );
        filesBox.appendChild(chip);
      }
      bubble.appendChild(filesBox);
    }
    if (displayText) bubble.appendChild(h('div.user-text', { text: displayText }));
    wrap.appendChild(bubble);
    const actions = h('div.msg-actions');
    actions.appendChild(copyButton(() => displayText || rawText));
    // Real turns can be edited or branched from; actions are responsive without dead disabled states.
    if (turn && hooks && hooks.editMessage && !turn._placeholder && !turn._inherited && item.type === 'userMessage' && (!hooks.canEdit || hooks.canEdit())) {
      actions.appendChild(h('button.mini-btn', {
        type: 'button',
        title: tr('编辑并重新发送'),
        html: icon('pencil'),
        onclick: () => {
          item._editing = true;
          hooks.rerenderTurn(turn.id);
        }
      }));
      actions.appendChild(h('button.mini-btn', {
        type: 'button',
        title: tr('从这条消息之前分出新会话'),
        html: icon('branch'),
        onclick: () => hooks.branch(turn, { beforeTurn: true, text: displayText || rawText })
      }));
    }
    const sentAt = msgTimeEl(turn && (turn.startedAt || turn._localStart), formats);
    if (sentAt) actions.appendChild(sentAt);
    wrap.appendChild(actions);
    return wrap;
  }

  function editBox(wrap, item, text, turn, hooks) {
    const area = h('textarea.text-input.edit-input', { rows: '3' });
    area.value = text;
    const cancel = () => {
      item._editing = false;
      hooks.rerenderTurn(turn.id);
    };
    const send = () => {
      const next = area.value.trim();
      if (!next) return;
      item._editing = false;
      hooks.editMessage(turn, item, next);
    };
    on(area, 'keydown', (e) => {
      if (e.isComposing) return;
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        send();
      } else if (e.key === 'Escape') cancel();
    });
    const box = h('div.edit-box', null, area,
      h('div.edit-actions', null,
        h('span.edit-hint', { text: tr('之后的对话会被替换，已改动的文件不会自动还原') }),
        h('button.btn.small', { type: 'button', text: tr('取消'), onclick: cancel }),
        h('button.btn.small.primary', { type: 'button', text: tr('发送'), onclick: send })));
    wrap.appendChild(box);
    requestAnimationFrame(() => {
      area.focus();
      area.setSelectionRange(area.value.length, area.value.length);
      area.style.height = `${Math.min(area.scrollHeight + 2, 320)}px`;
    });
    on(area, 'input', () => {
      area.style.height = 'auto';
      area.style.height = `${Math.min(area.scrollHeight + 2, 320)}px`;
    });
    return wrap;
  }

  function fileUrl(p) {
    const norm = String(p).replace(/\\/g, '/');
    return encodeURI(`file://${norm.startsWith('/') ? '' : '/'}${norm}`).replace(/#/g, '%23').replace(/\?/g, '%3F');
  }

  /**
   * A text reply. Every agent message is a reply — never small print inside the
   * work log. That distinction used to be guessed from position ("not the last
   * item, so it must be a progress note"), which demoted real answers to grey
   * 13px text whenever the model kept working after writing them. Position says
   * nothing about whether text is an answer, so the timeline treats them all as
   * answers and lets a following work group continue underneath.
   */
  function agentMessage(item, { final, streaming, turn, hooks, formats = {}, previousHtml, showMemory = final, actions: withActions = final }) {
    const node = enter(h(`div.agent-msg${streaming ? '.streaming' : ''}${final && !withActions ? '.interim' : ''}`, { 'data-item': item.id }), item);
    const parsed = splitMemorySuggest(shownText(item));
    node.appendChild(markdownNode(parsed.text, { itemId: item.id, streaming, previousHtml, fade: streaming && !window.UI.motionReduced() }));
    if (parsed.suggest && showMemory) appendMemoryCard(node, parsed.suggest, parsed.replaces);
    if (withActions) {
      const actions = h('div.msg-actions.left');
      actions.appendChild(copyButton(() => stripCitations(item.text || '')));
      if (turn && hooks && hooks.branch && !turn._placeholder && !turn._inherited) {
        actions.appendChild(h('button.mini-btn', { type: 'button', title: tr('从这里分出新会话'), html: icon('branch'), onclick: () => hooks.branch(turn, { beforeTurn: false }) }));
      }
      const doneAt = msgTimeEl(turn && (turn.completedAt || turn.startedAt), formats);
      if (doneAt) actions.appendChild(doneAt);
      const costEntry = turn?.status === 'completed' ? hooks?.turnCost?.(turn) : null;
      const cost = costEntry && typeof costEntry === 'object' ? costEntry.cost : costEntry;
      const costPartial = Boolean(costEntry && typeof costEntry === 'object' && costEntry.partial);
      let costLabel;
      if (Number.isFinite(cost) && cost >= 0) {
        const currency = formats.currency ??= new Intl.NumberFormat(window.I18N.locale(), {
          style: 'currency', currency: 'CNY', minimumFractionDigits: 2, maximumFractionDigits: 6
        });
        const amount = currency.format(cost);
        costLabel = costPartial ? tr('本轮花销约 {0}', [amount]) : tr('本轮花销 {0}', [amount]);
      } else if (cost === 'pending' || cost === 'unavailable') {
        costLabel = cost === 'pending' ? tr('本轮花销结算中') : tr('本轮花销暂无法核对');
      }
      if (costLabel) actions.appendChild(h('span.msg-time.msg-cost', { text: `· ${costLabel}` }));
      const elapsed = replyDuration(turn);
      if (elapsed) actions.appendChild(h('span.msg-time.msg-duration', { text: `${doneAt || costLabel ? '· ' : ''}${elapsed}` }));
      node.appendChild(actions);
    }
    return node;
  }

  document.addEventListener('cocode:active-thread', ({ detail }) => {
    activityBodies = new WeakMap();
    window.Markdown.transcript.select(detail.id);
  });

  function liveReplySignatures(previous) {
    const signatures = new Map();
    // Only inspect the turn's immediate rows, not the rendered Markdown trees.
    for (const row of previous.children) {
      if (row.classList.contains('agent-msg') && row.dataset.item !== undefined) {
        signatures.set(row.dataset.item, row.firstElementChild?.__sig);
      }
    }
    return signatures;
  }

  function markdownNode(text, { itemId, streaming = false, fade = false, previousHtml } = {}) {
    const progress = streaming ? {} : null;
    const html = window.Markdown.transcript.get(text || '', streaming, itemId, progress);
    if (!streaming && previousHtml === html) {
      const shell = h('div.md');
      shell.__sig = html;
      shell.__shell = true;
      return shell;
    }
    const prefix = previousHtml !== undefined && progress?.reuse;
    const node = h('div.md', { html: prefix ? html.slice(prefix.html.length) : html });
    if (prefix) node.__prefix = prefix;
    if (progress?.prefix) node.__stable = progress.prefix;
    // A faded copy has a different shape from a plain one, so it needs its own
    // signature: otherwise morph would skip the swap and leave the spans behind
    // once the reply is final.
    node.__sig = fade && fadeTail(node) ? html + FADE_SIG : html;
    return node;
  }

  /*
   * Even out the pace of a streaming reply.
   *
   * Deltas arrive in bursts: silence, then a paragraph at once. The reply is
   * still drawn from `item.text`, but only up to `item._pace.shown`, which a
   * ~30Hz loop moves towards the end of the text. The farther behind it is, the
   * faster it moves (PACE_CATCHUP), so a stall never turns into a long lag.
   * `item.text` itself is never cut: copy, notifications and history read it whole.
   */
  const PACE_TICK_MS = 33;
  const PACE_MIN_CPS = 18;
  const PACE_CATCHUP = 2.5;
  const pacing = new Set();
  let paceFrame = 0;
  let paceLast = 0;

  const textTotal = (p) => (p.item.text || '').length;

  // ChatGPT's web backend tags replies with private-use citation markers
  // (U+E200 "cite" … U+E201). Older history can still carry them, so every
  // render and every copy goes through the same strip.
  const CITE_MARKER = /\ue200[\s\S]*?\ue201/g;
  function stripCitations(text) {
    return String(text == null ? '' : text).replace(CITE_MARKER, '');
  }

  function shownText(item) {
    const text = item.text || '';
    const p = item._pace;
    const shown = p && p.active && p.shown < text.length ? text.slice(0, p.shown) : text;
    return stripCitations(shown);
  }

  /** Text the engine has already delivered is still being written out. */
  function isDraining(item) {
    const p = item._pace;
    return Boolean(p && p.active && p.shown < (item.text || '').length);
  }

  /**
   * A thought is its summary and content pieces joined. Thoughts arrive in even
   * bigger bursts than replies (a long stall, then a page at once), so they go
   * through the same pacer, a little faster.
   */
  function reasoningFull(it) {
    return [...(it.summary || []), ...(it.content || [])]
      .map((x) => (typeof x === 'string' ? x : x && (x.text || x.summary_text)) || '')
      .filter(Boolean)
      .join('\n\n')
      .trim();
  }
  const reasoningTotal = (p) => reasoningFull(p.item).length;
  const reasoningLength = (it) => reasoningFull(it).length;

  function reasoningShown(it) {
    const full = reasoningFull(it);
    const p = it._rpace;
    // Only cut the text while the pacer is really writing it out. A pacer that
    // has stopped (it was left holding an older copy of the item, or the thread
    // left the screen) must not leave the thought frozen at a few characters.
    return p && p.active && pacing.has(p) && p.shown < full.length ? full.slice(0, p.shown).trim() : full;
  }

  /** (Re)attach the loop to `item`; also called when the engine swaps in a completed copy of it. */
  function paceKick(item) {
    let any = false;
    for (const key of ['_pace', '_rpace']) {
      const p = item[key];
      if (!p || !p.active) continue;
      if (frames.hidden || document.hidden) {
        p.active = false;
        pacing.delete(p);
        continue;
      }
      p.item = item;
      pacing.add(p);
      any = true;
    }
    if (any && !paceFrame) {
      paceLast = 0;
      paceFrame = frames.requestAnimationFrame(paceStep);
    }
  }

  function startPace(item, key, before, tick, opts) {
    if (frames.hidden || document.hidden || window.UI.motionReduced()) {
      if (item[key]) {
        item[key].active = false;
        pacing.delete(item[key]);
      }
      return;
    }
    if (!item[key] || !item[key].active) item[key] = { active: true, shown: before, acc: 0, item, tick, ...opts };
    item[key].tick = tick;
    paceKick(item);
  }

  /**
   * Call with every agentMessage delta. `before` is the text length ahead of the
   * delta; `tick` redraws the turn and returns false once the thread is no longer on screen.
   */
  function pace(item, before, tick, { immediateFirst = false } = {}) {
    startPace(item, '_pace', before, tick, { total: textTotal, min: PACE_MIN_CPS, catchup: PACE_CATCHUP });
    const p = item._pace;
    if (!immediateFirst || !p?.active || p.hasFirstGlyph) return;
    const first = /[^\s\uFFFD]/u.exec(item.text || '');
    if (!first) return;
    // Paint the first glyph on the next render, not after the pacing loop earns
    // its first tick. A UTF-16 surrogate pair (e.g. an emoji) stays intact.
    p.shown = Math.max(p.shown, first.index + first[0].length);
    p.hasFirstGlyph = true;
  }

  function paceReasoning(item, before, tick) {
    startPace(item, '_rpace', before, tick, { total: reasoningTotal, min: 40, catchup: 3.2 });
  }

  /** True while any reply or thought is still being written out. */
  function paceBusy() {
    return pacing.size > 0;
  }

  function finishPacing() {
    if (paceFrame) frames.cancelAnimationFrame(paceFrame);
    paceFrame = 0;
    for (const p of pacing) {
      p.active = false;
      p.tick();
    }
    pacing.clear();
  }

  /** Show everything at once: a turn that was stopped or failed should not keep typing. */
  function paceFlush(turn) {
    for (const item of turn.items) {
      if (item._pace) item._pace.shown = (item.text || '').length;
      if (item._rpace) item._rpace.shown = reasoningLength(item);
    }
  }

  function paceStep(now) {
    paceFrame = 0;
    if (!paceLast) paceLast = now;
    const dt = now - paceLast;
    if (dt < PACE_TICK_MS) {
      paceFrame = frames.requestAnimationFrame(paceStep);
      return;
    }
    paceLast = now;
    // A hidden window pauses rAF; cap the gap and let the backlog speed carry the catch-up.
    const sec = Math.min(dt, 250) / 1000;
    for (const p of [...pacing]) {
      const total = p.total(p);
      if (!p.active || p.shown >= total) {
        pacing.delete(p);
        continue;
      }
      p.acc += Math.max(p.min, (total - p.shown) * p.catchup) * sec;
      const n = Math.floor(p.acc);
      if (n < 1) continue;
      p.acc -= n;
      let end = Math.min(total, p.shown + n);
      if (p.item.text !== undefined && p === p.item._pace) {
        const code = p.item.text.charCodeAt(end - 1);
        if (end < total && code >= 0xd800 && code <= 0xdbff) end += 1; // never split a surrogate pair
      }
      p.shown = end;
      if (p.tick() === false) {
        p.active = false; // thread left the screen: it renders whole when it comes back
        pacing.delete(p);
      } else if (p.shown >= total) {
        pacing.delete(p);
      }
    }
    if (pacing.size) paceFrame = frames.requestAnimationFrame(paceStep);
  }

  /*
   * Words fade in as they arrive.
   *
   * Only the last block of the reply is touched, and each text node in it is cut
   * into spans (a token owns the whitespace before it). Formatted blocks are
   * paired by morph; plain paragraphs can update their live spans directly.
   * Only a newly appended span plays the entrance.
   */
  const FADE_SIG = '\u0001fade';
  const FADE_SKIP = '.code-block, .md-table-wrap, .md-diagram, pre, img, svg, hr';
  const FADE_MAX_SPANS = 800; // past this the per-frame morph costs more than the effect is worth
  const FADE_TOKEN_RE = /\s*(?:[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]|[A-Za-z0-9_.'\-\/]+|\S)/gu;

  function fadeTokens(text) {
    const out = text.match(FADE_TOKEN_RE) || [];
    const used = out.reduce((n, t) => n + t.length, 0);
    if (used < text.length) {
      if (out.length) out[out.length - 1] += text.slice(used);
      else out.push(text);
    }
    return out;
  }

  /** Returns whether `root` was changed. */
  function fadeTail(root) {
    const block = root.lastElementChild;
    if (!block || block.matches(FADE_SKIP)) return false;
    const cuts = [];
    let count = 0;
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!n.nodeValue.trim() || n.parentElement.closest(FADE_SKIP)) continue;
      const tokens = fadeTokens(n.nodeValue);
      count += tokens.length;
      if (count > FADE_MAX_SPANS) return false;
      cuts.push([n, tokens]);
    }
    if (block.localName === 'p' && cuts.length === 1 && block.firstChild === cuts[0][0] && !block.firstChild.nextSibling) {
      block.__fadeTokens = cuts[0][1];
      return true;
    }
    for (const [n, tokens] of cuts) {
      const frag = document.createDocumentFragment();
      for (const t of tokens) frag.appendChild(h('span.tok', { text: t }));
      n.replaceWith(frag);
    }
    return cuts.length > 0;
  }

  /*
   * Copy, then the check draws itself in. The class is dropped and re-added on
   * every click so a double click replays the animation instead of sitting on a
   * finished one; both icons stay in the DOM so the swap can cross-fade.
   */
  function copyButton(getText) {
    const btn = h('button.mini-btn.copy-btn', {
      type: 'button',
      title: tr('复制'),
      html: `${icon('copy', 'ic-copy')}<svg class="ic ic-check" viewBox="0 0 24 24"><path pathLength="1" d="M5 12.5 10 17 19 7"/></svg>`
    });
    let back = 0;
    on(btn, 'click', async () => {
      await window.agent.copy(getText());
      clearTimeout(back);
      btn.classList.remove('copied');
      void btn.offsetWidth;
      btn.classList.add('copied');
      btn.title = tr('已复制');
      back = setTimeout(() => {
        btn.classList.remove('copied');
        btn.title = tr('复制');
      }, 1200);
    });
    return btn;
  }

  function planCard(plan) {
    if (!plan || !plan.plan || !plan.plan.length) return null;
    const done = plan.plan.filter((s) => s.status === 'completed').length;
    const card = h('div.plan-card', { 'data-key': 'plan' });
    card.innerHTML = tr("<div class=\"plan-head\">{0}<span>计划 · {1}/{2}</span></div>{3}<ul>{4}</ul>", [icon('list'), done, plan.plan.length, plan.explanation ? `<div class="plan-expl">${esc(plan.explanation)}</div>` : '', plan.plan.map((s) => `<li class="${s.status}"><span class="plan-dot"></span>${esc(s.step)}</li>`).join('')]);
    return card;
  }

  // ---- Approvals ------------------------------------------------------------

  function mcpFormRequestsCredentials(schema, message) {
    const secret = /(?:pass(?:word|phrase|code|wd)|\b(?:pwd|pin|otp|token|secret|cvv)\b|(?:api|private|secret) ?key|(?:verification|security|one ?time|recovery|authorization) ?code|card number|密码|口令|密钥|令牌|授权码|验证码|支付凭证|银行卡号)/i;
    const normal = (value) => value.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]/g, ' ');
    return Object.entries(schema?.properties || {}).some(([name, field]) => {
      if (field?.writeOnly === true || field?.format === 'password') return true;
      const labels = [name, field?.title].filter((value) => typeof value === 'string');
      if (!field?.enum && !field?.oneOf && ['string', 'integer', 'number'].includes(field?.type)) {
        if (typeof field.description === 'string') labels.push(field.description);
        if (typeof message === 'string') labels.push(...(message.match(/(?:\b(?:enter|type|paste|provide|input|supply)\b|输入|填写|粘贴|提供)[^。\n.!?]{0,65}/gi) || []));
      }
      return labels.some((label) => secret.test(normal(label)));
    });
  }

  function mcpChoices(schema, titledKey) {
    if (Object.hasOwn(schema, titledKey) && Object.hasOwn(schema, 'enum')) return null;
    const values = schema[titledKey] ?? (Array.isArray(schema.enum)
      ? schema.enum.map((value, i) => ({ const: value, title: schema.enumNames?.[i] })) : null);
    if (!Array.isArray(values) || !values.length || !values.every((option) =>
      typeof option?.const === 'string' && Object.keys(option).every((key) => key === 'const' || key === 'title'))) return null;
    if (new Set(values.map((option) => option.const)).size !== values.length) return null;
    return values.map((option) => ({
      value: option.const,
      label: typeof option.title === 'string' ? option.title : option.const
    }));
  }

  function mcpFormFields(schema) {
    if (schema == null) return [];
    const properties = schema.properties;
    const required = schema.required ?? [];
    if (schema.type !== 'object' || !properties || typeof properties !== 'object' || Array.isArray(properties)
      || !Array.isArray(required) || !required.every((key) => typeof key === 'string' && Object.hasOwn(properties, key))) return null;
    if (Object.keys(schema).some((key) => !['$schema', 'type', 'title', 'description', 'properties', 'required', 'additionalProperties'].includes(key))) return null;
    const fields = [];
    for (const [key, spec] of Object.entries(properties)) {
      const type = spec?.type;
      if (!['string', 'number', 'integer', 'boolean', 'array'].includes(type)) return null;
      // This is the flat MCP subset, not a general JSON Schema validator. Do
      // not silently ignore constraints (including server-supplied regexes).
      const allowed = {
        string: ['enum', 'enumNames', 'oneOf', 'minLength', 'maxLength', 'format'],
        number: ['minimum', 'maximum'],
        integer: ['minimum', 'maximum'],
        boolean: [],
        array: ['items', 'minItems', 'maxItems', 'uniqueItems']
      }[type];
      if (Object.keys(spec).some((k) => !['type', 'title', 'description', 'default', ...allowed].includes(k))) return null;
      if (['minLength', 'maxLength', 'minItems', 'maxItems'].some((k) => Object.hasOwn(spec, k) && !(Number.isSafeInteger(spec[k]) && spec[k] >= 0))
        || ['minimum', 'maximum'].some((k) => Object.hasOwn(spec, k) && !Number.isFinite(spec[k]))) return null;
      let choices = null;
      if (type === 'array') {
        if (!spec.items || Object.keys(spec.items).some((k) => !['type', 'enum', 'enumNames', 'anyOf'].includes(k))
          || (spec.items.type !== undefined && spec.items.type !== 'string')) return null;
        choices = mcpChoices(spec.items, 'anyOf');
        if (!choices) return null;
      } else if (type === 'string' && (Object.hasOwn(spec, 'enum') || Object.hasOwn(spec, 'oneOf'))) {
        choices = mcpChoices(spec, 'oneOf');
        if (!choices) return null;
      }
      if (spec.format !== undefined && !['email', 'uri', 'date', 'date-time'].includes(spec.format)) return null;
      fields.push({ key, spec, choices, required: required.includes(key) });
    }
    return fields;
  }

  function validMcpString(value, spec) {
    const length = [...value].length;
    if (length < (spec.minLength ?? 0) || length > (spec.maxLength ?? Infinity)) return false;
    if (spec.format === 'uri') {
      try { return Boolean(new URL(value).protocol); } catch { return false; }
    }
    if (spec.format === 'email') return /^[^\s@]+@[^\s@]+$/.test(value);
    if (spec.format === 'date' || spec.format === 'date-time') {
      const date = /^\d{4}-\d{2}-\d{2}/.exec(value)?.[0];
      const time = date && Date.parse(date);
      if (!Number.isFinite(time) || !new Date(time).toISOString().startsWith(date)) return false;
      if (spec.format === 'date') return date === value;
      return /^T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i.test(value.slice(date.length));
    }
    return true;
  }

  function mcpFormField(requestId, field, index) {
    const { key, spec, choices, required } = field;
    const id = `mcp-${requestId}-${index}`;
    const title = typeof spec.title === 'string' && spec.title ? spec.title : key;
    const label = required ? `${title} *` : title;
    const desc = typeof spec.description === 'string' && spec.description
      ? h('div.ask-desc', { id: `${id}-desc`, text: spec.description }) : null;
    const attrs = { id, autocomplete: 'off', 'aria-describedby': desc ? desc.id : null, 'aria-required': required ? 'true' : null };
    const { type, default: initial } = spec;
    let control;
    if (type === 'array') {
      control = h('div.ask-options', { ...attrs, role: 'group', 'aria-labelledby': `${id}-label` },
        choices.map(({ value, label }, i) => h('label.ask-opt', null,
          h('input', { type: 'checkbox', value: i, checked: Array.isArray(initial) && initial.includes(value) }),
          h('span.ask-mark', { 'aria-hidden': 'true' }),
          h('span.ask-label', { text: label }))));
    } else if (choices || type === 'boolean') {
      const items = choices || [{ value: true, label: tr('是') }, { value: false, label: tr('否') }];
      const selected = items.findIndex((option) => option.value === initial);
      control = h('select.text-input', attrs,
        h('option', { value: '', text: tr('请选择'), selected: selected === -1 }),
        items.map((option, i) => h('option', { value: i, text: option.label, selected: i === selected })));
    } else {
      const numeric = type === 'number' || type === 'integer';
      control = h('input.text-input', {
        ...attrs, type: numeric ? 'number' : spec.format === 'date' ? 'date' : 'text',
        step: numeric ? 'any' : null, min: spec.minimum, max: spec.maximum,
        value: typeof initial === (numeric ? 'number' : 'string') ? initial : null
      });
    }
    return h('div.ask-q', { 'data-mcp-field': index },
      type === 'array' ? h('div.ask-q-text', { id: `${id}-label`, text: label }) : h('label.ask-q-text', { for: id, text: label }),
      desc, control);
  }

  function mcpFormValue(block, { spec, required, choices }) {
    if (spec.type === 'array') {
      const picked = [...block.querySelectorAll('input:checked')].map((input) => choices[Number(input.value)].value);
      if (!picked.length && !required) return {};
      const valid = picked.length >= (spec.minItems ?? 0) && picked.length <= (spec.maxItems ?? Infinity);
      return valid ? { value: picked } : { error: true };
    }
    const input = block.querySelector('input, select');
    if (input.validity.badInput) return { error: true };
    if (!input.value) return required ? { error: true } : {};
    if (choices) {
      const value = choices[Number(input.value)]?.value;
      return value !== undefined && validMcpString(value, spec) ? { value } : { error: true };
    }
    if (spec.type === 'boolean') return { value: input.value === '0' };
    if (spec.type === 'string') return validMcpString(input.value, spec) ? { value: input.value } : { error: true };
    const value = input.valueAsNumber;
    const valid = Number.isFinite(value) && (spec.type !== 'integer' || Number.isInteger(value)) && input.validity.valid;
    return valid ? { value } : { error: true };
  }

  function mcpElicitationForm(requestId, fields, onDecide) {
    return h('form', {
      // Ignore browser form submission entirely; answers only go to this MCP request.
      novalidate: true,
      onsubmit: (event) => {
        event.preventDefault();
        const form = event.currentTarget;
        const entries = [];
        // Read from the live controls: streaming updates morph the card in place.
        for (const block of form.querySelectorAll('[data-mcp-field]')) {
          const field = fields[Number(block.dataset.mcpField)];
          const result = mcpFormValue(block, field);
          if (result.error) {
            form.querySelector('[role="status"]').textContent = tr('请检查字段「{0}」的填写。', [field.spec.title || field.key]);
            block.querySelector('input, select')?.focus();
            return;
          }
          if (Object.hasOwn(result, 'value')) entries.push([field.key, result.value]);
        }
        onDecide(requestId, { action: 'accept', content: Object.fromEntries(entries), _meta: null });
      },
      oninput: ({ currentTarget }) => { currentTarget.querySelector('[role="status"]').textContent = ''; }
    },
    fields.map((field, i) => mcpFormField(requestId, field, i)),
    h('div.ask-desc', { role: 'status' }));
  }

  function approvalCard(requestId, req, onDecide) {
    const p = req.params || {};
    const card = h('div.approval-card', { 'data-key': `approval-${requestId}` });
    let title = '';
    let detail = '';
    let buttons = [];
    let form = null;

    if (req.method === 'item/commandExecution/requestApproval') {
      title = p.reason ? tr("需要你的批准：{0}", [p.reason]) : tr('是否允许运行此命令？');
      detail = p.command ? `<pre class="cmd-output">$ ${esc(showCommand(p.command))}</pre>${p.cwd ? `<div class="cmd-meta">${esc(p.cwd)}</div>` : ''}` : '';
      if (p.networkApprovalContext) detail += tr("<div class=\"cmd-meta\">网络访问：{0}</div>", [esc(JSON.stringify(p.networkApprovalContext))]);
      buttons = [
        [tr('运行'), 'primary', { decision: 'accept' }],
        [tr('本会话内总是允许'), '', { decision: 'acceptForSession' }],
        [tr('拒绝'), '', { decision: 'decline' }],
        [tr('拒绝并停止'), 'danger', { decision: 'cancel' }]
      ];
    } else if (req.method === 'item/fileChange/requestApproval') {
      title = p.reason ? tr("需要你的批准：{0}", [p.reason]) : tr('是否允许修改文件？');
      if (p.grantRoot) detail = tr("<div class=\"cmd-meta\">申请写入目录：{0}</div>", [esc(p.grantRoot)]);
      buttons = [
        [tr('允许修改'), 'primary', { decision: 'accept' }],
        [tr('本会话内总是允许'), '', { decision: 'acceptForSession' }],
        [tr('拒绝'), '', { decision: 'decline' }],
        [tr('拒绝并停止'), 'danger', { decision: 'cancel' }]
      ];
    } else if (req.method === 'item/permissions/requestApproval') {
      title = p.reason ? tr("申请额外权限：{0}", [p.reason]) : tr('申请额外权限');
      detail = `<pre class="cmd-output">${esc(JSON.stringify(p.permissions, null, 2))}</pre>`;
      const granted = {};
      if (p.permissions && p.permissions.network) granted.network = p.permissions.network;
      if (p.permissions && p.permissions.fileSystem) granted.fileSystem = p.permissions.fileSystem;
      buttons = [
        [tr('仅本轮允许'), 'primary', { permissions: granted, scope: 'turn' }],
        [tr('本会话内允许'), '', { permissions: granted, scope: 'session' }],
        [tr('拒绝'), 'danger', { permissions: {}, scope: 'turn' }]
      ];
    } else if (req.method === 'mcpServer/elicitation/request') {
      title = `${p.serverName || 'MCP'}：${p.message || tr('请求确认')}`;
      const meta = p._meta || {};
      if (meta.codex_approval_kind === 'mcp_tool_call') {
        // codex asks before an MCP tool call through an empty form.
        const tool = ((p.message || '').match(/tool "([^"]+)"/) || [])[1] || '';
        const screen = isScreenServer(p.serverName) && screenActionPair(tool);
        title = screen ? tr("屏幕操控：是否允许{0}？", [screen[0].replace(/^正在/, '')]) : tr("是否允许「{0}」使用工具 {1}？", [p.serverName, tool]);
        const params = (meta.tool_params_display || []).map((x) => `${x.display_name || x.name} = ${typeof x.value === 'string' ? x.value : JSON.stringify(x.value)}`);
        detail = params.length ? `<pre class="cmd-output">${esc(params.join('\n').slice(0, 600))}</pre>` : '';
        buttons = [
          [tr('允许'), 'primary', { action: 'accept', content: {}, _meta: null }],
          [tr('拒绝'), 'danger', { action: 'decline', content: null, _meta: null }]
        ];
      } else if (p.mode === 'url') {
        detail = `<div class="cmd-meta">${esc(p.url)}</div>`;
        let safeUrl = null;
        try {
          const url = new URL(p.url);
          if (url.protocol === 'https:' && !url.username && !url.password) safeUrl = url.href;
        } catch {}
        buttons = [
          ...(safeUrl ? [[tr('打开链接并继续'), 'primary', { action: 'accept', content: null, _meta: null }, () => window.agent.openExternal(safeUrl)]] : []),
          [tr('拒绝'), '', { action: 'decline', content: null, _meta: null }],
          [tr('取消'), 'danger', { action: 'cancel', content: null, _meta: null }]
        ];
      } else {
        const credentials = mcpFormRequestsCredentials(p.requestedSchema, p.message);
        const fields = !credentials && (p.mode === 'form' || p.mode == null) ? mcpFormFields(p.requestedSchema) : null;
        if (fields && !fields.length) {
          buttons = [
            [tr('确认'), 'primary', { action: 'accept', content: {}, _meta: null }],
            [tr('拒绝'), 'danger', { action: 'decline', content: null, _meta: null }]
          ];
        } else {
          if (fields) form = mcpElicitationForm(requestId, fields, onDecide);
          else detail = credentials
            ? `<div class="cmd-meta">${esc(tr('已阻止索取密码、令牌或验证码的表单。请在服务的官方网站完成登录。'))}</div>`
            : tr('<div class="cmd-meta">此表单类型暂不支持在应用内填写。</div>');
          buttons = [
            [tr('拒绝'), '', { action: 'decline', content: null, _meta: null }],
            [tr('取消'), 'danger', { action: 'cancel', content: null, _meta: null }]
          ];
        }
      }
    } else if (req.method === 'item/tool/requestUserInput') {
      return userInputCard(requestId, p, onDecide);
    }

    const subagent = p.subagentOrigin
      ? `<div class="muted">${esc(tr('子智能体申请：{0}；需要你确认。', [String(p.subagentOrigin).slice(0, 120)]))}</div>` : '';
    card.innerHTML = `<div class="approval-title">${icon('alert')}<span>${esc(title)}</span></div>${subagent}${detail}`;
    const actions = h('div.approval-actions');
    if (form) actions.appendChild(h('button.btn.primary', { type: 'submit', text: tr('提交') }));
    for (const [label, kind, result, before] of buttons) {
      actions.appendChild(h(`button.btn${kind ? `.${kind}` : ''}`, {
        type: 'button',
        text: label,
        onclick: () => {
          if (before) before();
          onDecide(requestId, result);
        }
      }));
    }
    if (form) form.appendChild(actions);
    card.appendChild(form || actions);
    return card;
  }

  /** Grow a textarea with its content, up to a readable cap. */
  function autosizeTextarea(el) {
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }

  /** The same questions once answered: what the user picked stays visible. */
  function answeredCard(requestId, entry) {
    const card = h('div.ask-card.answered', { 'data-key': `answered-${requestId}` });
    card.appendChild(h('div.ask-head', { html: `${icon('check')}<span>${esc(tr('已回答'))}</span>` }));
    for (const q of entry.params.questions || []) {
      const block = h('div.ask-q');
      block.appendChild(h('div.ask-q-text', { text: q.question }));
      const picked = ((entry.answers || {})[q.id] || {}).answers || [];
      const list = h('div.ask-answers');
      for (const value of picked) list.appendChild(h('span.ask-answer', { text: value }));
      if (!picked.length) list.appendChild(h('span.ask-answer.muted', { text: tr('（未填写）') }));
      block.appendChild(list);
      card.appendChild(block);
    }
    return card;
  }

  function userInputCard(requestId, p, onDecide) {
    const card = h('div.ask-card', { 'data-key': `approval-${requestId}` });
    card.appendChild(h('div.ask-head', { html: `${icon('user')}<span>${esc(tr('需要你的输入'))}</span>` }));
    for (const q of p.questions || []) {
      const block = h('div.ask-q', { 'data-question-id': q.id });
      if (q.header) block.appendChild(h('div.ask-q-head', { text: q.header }));
      block.appendChild(h('div.ask-q-text', { text: q.question }));
      if (q.options && q.options.length) {
        // codex's schema has no multiSelect flag, so the wording carries the
        // signal: a model that wants several answers writes 多选 in the header
        // (or the question). The reply is an array either way, so the only
        // difference is radio vs checkbox.
        const headerText = String(q.header || '');
        const questionText = String(q.question || '');
        const textMulti = /多选|multi-?select/i.test(`${headerText} ${questionText}`);
        const multi = q.multiSelect === true || textMulti;
        const name = `q_${requestId}_${q.id}`;
        const list = h('div.ask-options');
        q.options.forEach((o, idx) => {
          // Convention: the first option is the recommended one. Models often
          // write "（推荐）" into the label as well — strip it and show a chip so
          // the row does not read twice.
          const recommended = idx === 0 && q.options.length > 1;
          const raw = String(o.label || '');
          const label = recommended ? raw.replace(/[\s（(]*(推荐|recommended)[）)]?\s*$/i, '') : raw;
          const input = h('input', {
            type: multi ? 'checkbox' : 'radio',
            ...(multi ? {} : { name }),
            value: label,
            checked: !multi && idx === 0
          });
          list.appendChild(h('label.ask-opt', null,
            input,
            h('span.ask-mark', { 'aria-hidden': 'true' }),
            h('span.ask-body', null,
              h('span.ask-label', null,
                h('span', { text: label }),
                recommended ? h('span.ask-badge', { text: tr('推荐') }) : null),
              o.description ? h('span.ask-desc', { text: o.description }) : null)));
        });
        block.appendChild(list);
        // Only when the card itself decided it is multi-select (an explicit flag
        // no model sets today). If the wording already said 多选, saying it again
        // under the list reads as a third copy of the same instruction.
        if (multi && !textMulti) block.appendChild(h('div.ask-hint', { text: tr('可多选') }));
        if (q.isOther) {
          // "Other" is an answer too, so it gets its own indicator: a radio in a
          // single-select question (picking it clears the AI options) and a
          // checkbox in a multi-select one. Typing selects it, and selecting it
          // moves the cursor into the box, so the two never disagree.
          const otherInput = h('textarea.text-input.ask-other', {
            rows: 1,
            placeholder: tr('其他…'),
            'aria-label': tr('其他'),
            onfocus: ({ currentTarget }) => {
              currentTarget.closest('.ask-opt-other').querySelector('input').checked = true;
            },
            oninput: ({ currentTarget }) => {
              if (currentTarget.value.trim()) currentTarget.closest('.ask-opt-other').querySelector('input').checked = true;
              autosizeTextarea(currentTarget);
            }
          });
          const other = h('input', {
            type: multi ? 'checkbox' : 'radio',
            ...(multi ? {} : { name }),
            value: ''
          });
          block.appendChild(h('div.ask-opt.ask-opt-other', {
            onclick: ({ target, currentTarget }) => {
              const field = currentTarget.querySelector('textarea');
              if (target === field) return;
              currentTarget.querySelector('input').checked = true;
              field.focus();
            }
          },
            other,
            h('span.ask-mark', { 'aria-hidden': 'true' }),
            h('span.ask-body', null, otherInput)));
        }
      } else {
        block.appendChild(h('input.text-input', { type: q.isSecret ? 'password' : 'text' }));
      }
      card.appendChild(block);
    }
    const actions = h('div.ask-actions');
    actions.appendChild(h('button.btn.primary', {
      type: 'button',
      text: tr('提交'),
      onclick: ({ currentTarget }) => {
        // Morph copies handlers from a newly rendered card, not its input state.
        const blocks = currentTarget.closest('.ask-card').querySelectorAll('[data-question-id]');
        const answers = Object.fromEntries(Array.from(blocks, (block) => {
          const text = block.querySelector('input.text-input');
          const picked = text ? [text.value] : Array.from(block.querySelectorAll('.ask-options input:checked'), (input) => input.value);
          const typed = block.querySelector('.ask-opt-other input:checked') && block.querySelector('textarea.ask-other').value.trim();
          return [block.dataset.questionId, { answers: typed ? picked.concat([typed]) : picked }];
        }));
        onDecide(requestId, { answers });
      }
    }));
    card.appendChild(actions);
    return card;
  }

  /**
   * One stretch of work: everything the model did between two messages.
   *
   * A turn can now hold several of these (think → reply → think again), so the
   * fold state and the five-line trail live on the group rather than the turn.
   * `live` marks the group that is still growing; it opens by default so the
   * user watches progress, and folds away once the reply arrives.
   */
  function workGroupSummary(items) {
    if (!items || !items.length) return tr('思考过程');
    const cmds = items.filter((it) => it.type === 'commandExecution');
    if (cmds.length) {
      const allRead = cmds.every((c) => (c.commandActions || []).length && (c.commandActions || []).every((a) => a.type === 'read'));
      if (allRead) return tr('读取文件');
      const allSearch = cmds.every((c) => (c.commandActions || []).length && (c.commandActions || []).every((a) => a.type === 'search'));
      if (allSearch) return tr('搜索代码');
      return tr('运行命令');
    }
    if (items.some((it) => it.type === 'fileChange')) return tr('编辑文件');
    if (items.some((it) => it.type === 'webSearch')) return tr('搜索网页');
    if (items.some((it) => it.type === 'mcpToolCall' || it.type === 'dynamicToolCall')) return tr('调用工具');
    if (items.some((it) => it.type === 'imageGeneration')) return tr('生成图片');
    if (items.some((it) => it.type === 'collabAgentToolCall' || it.type === 'subAgentActivity')) return tr('协调子智能体');
    return tr('思考过程');
  }

  function workGroup(turn, tview, items, { hooks, rerender, live, blocking, index, plan, allowEmpty = false, finishedTail = false, expandedProcess = false }) {
    if (!items.length && !plan && !(live && allowEmpty)) return null;
    // A stable key, not the group's position: a steered message or an answered
    // question can insert a section above this group, and morph matches by key.
    // Position keys let the old block be patched with the new block's content,
    // leaving a finished reply below work it no longer belonged to.
    const key = items.length && items[0].id ? `w${items[0].id}` : `w${index}`;
    turn._fold = turn._fold || {};
    // Precedence: a group the user clicked keeps that choice; otherwise the bulk
    // toggle (⌘⇧T) decides; otherwise live work is open and finished work is
    // folded, so a running turn reads without any clicks.
    const stored = turn._fold[key] ?? (expandedProcess ? true : turn._foldAll);
    const open = live || expandedProcess ? stored !== false : stored === true;
    const group = h('div.work-group', { class: open ? 'open' : '', 'data-key': key });
    const head = h('button.work-head', { type: 'button', class: live ? 'running' : '', 'data-key': `${key}-head` });
    if (live) head.insertAdjacentHTML('beforeend', window.UI.dotsHtml());
    const statusText = live
      ? (blocking || heldValue(turn, `_status${index}`, currentActivity(turn), 1200, rerender))
      : (finishedTail
          ? (turn.status === 'interrupted' ? tr('已中断') : turn.status === 'failed' ? tr('已失败') : tr('已完成'))
          : workGroupSummary(items));
    head.appendChild(h('span.work-status', { text: statusText, style: live ? `animation-delay:-${Date.now() % 2400}ms` : null }));
    const elapsed = live
      ? Date.now() - (turn.startedAt ? turn.startedAt * 1000 : turn._localStart || Date.now())
      : (finishedTail ? turn.durationMs : null);
    const time = h('span.work-time', { text: elapsed !== null && elapsed !== undefined ? (live ? duration(elapsed) : tr("用时 {0}", [duration(elapsed)])) : '' });
    if (live && turn.startedAt) {
      time.dataset.elapsedStart = String(turn.startedAt * 1000);
      // The ticker in app.js sleeps when no label exists; tell it one does now.
      // (It wakes on the next task, by which time this node is in the document.)
      document.dispatchEvent(new Event('cocode:elapsed'));
    }
    head.appendChild(time);
    head.insertAdjacentHTML('beforeend', icon('chevron', 'work-chev'));
    group.appendChild(head);

    const buildBody = () => {
      const body = h('div.work-body', { 'data-key': `${key}-body` });
      if (plan) body.appendChild(plan);
      items.forEach((item, i) => {
        const row = activityRow(item, { running: live, isLast: i === items.length - 1, cwd: tview.cwd, rerender });
        if (row) body.appendChild(row);
      });
      return body;
    };

    // Collapsed: a fixed-height thought window plus the latest activity. Keeping
    // them in one paragraph made a running command read as the last sentence of
    // the thought ("... Maybe 正在运行 ..."), which is what looked stacked.
    const buildTrail = () => {
      forgetBodies(items);
      // A finished turn whose last section is work ends on a status line, not
      // on a place to read thoughts: leaving its tail on screen put a block of
      // reasoning under the final reply. Clicking still opens the full record.
      if (finishedTail) return null;
      const thought = [];
      const activity = [];
      for (const it of items) {
        if (it.type === 'reasoning') {
          const text = reasoningShown(it);
          if (text) {
            // Only the last few sentences are ever shown; splitting a 30k-char
            // thought on every frame was wasted work. Cache per item.
            if (it._trailFor !== text.length) {
              const cut = text.length > 4000;
              const parts = thinkLines(cut ? text.slice(-4000) : text);
              // The cut lands mid-sentence; never show half a sentence.
              it._trail = (cut ? parts.slice(1) : parts).slice(-THINK_KEEP);
              it._trailFor = text.length;
            }
            thought.push(...it._trail);
          }
        } else {
          const line = activityLine(it, tview.cwd);
          if (line) activity.push(line);
        }
      }
      const uniq = (lines) => lines.filter((line, i) => line !== lines[i - 1]);
      const next = h('div.work-trail', { 'data-key': 'trail' });
      const lines = uniq(thought);
      if (lines.length) next.appendChild(thinkWindow(lines.slice(-THINK_TAIL), live, lines.length > THINK_TAIL));
      // The header already names the current activity; repeat only the most
      // recent one or two as separate rows, never inside the thought text.
      for (const line of uniq(activity).slice(-2)) next.appendChild(h('div.work-trail-row', { text: line }));
      return next.children.length ? next : null;
    };

    const paint = (group, isOpen) => {
      group.classList.toggle('open', isOpen);
      const liveHead = group.querySelector(':scope > .work-head');
      // What is there now (preview or body): the new content grows or shrinks
      // from its height. Swapping without this was an instant jump, with no
      // animation at all for the whole work group.
      let fromH = 0;
      let fromMargin = null;
      for (const child of [...group.children]) {
        if (child === liveHead) continue;
        if (child.classList.contains('work-body') || child.classList.contains('think-window') || child.classList.contains('work-trail')) {
          fromH += child.offsetHeight;
          if (!fromMargin) fromMargin = marginsOf(child);
          child.getAnimations && child.getAnimations().forEach((a) => a.cancel());
          child.remove();
        }
      }
      const next = isOpen ? buildBody() : buildTrail();
      if (next) {
        window.UI.fillShells(next);
        group.appendChild(next);
        revealBody(next, fromH, fromMargin);
      }
    };

    // Toggling repaints this group directly instead of asking for a full turn
    // re-render. The old handler captured `open` from the render that created it
    // and then called rerender(); two clicks inside the 190ms fold animation
    // landed on a stale node, so the group could stop responding altogether
    // ("折叠不了也展开不了"). Writing the state and the DOM in one step removes
    // that race: whatever else re-renders later reads the same `_fold` value.
    //
    // Everything is resolved from the event, never from this closure: `morph`
    // copies `__onclick` onto the surviving node, so the handler frequently runs
    // against a DOM subtree that was built here but then thrown away. Capturing
    // `group`/`head` meant the click toggled an orphan node and the visible one
    // never changed.
    on(head, 'click', (e) => {
      const el = e && e.currentTarget;
      const live = el && el.closest ? el.closest('.work-group') : group;
      if (!live) return;
      const isOpen = !live.classList.contains('open');
      turn._fold[key] = isOpen;
      turn._foldTouchedAt = Date.now();
      paint(live, isOpen);
      followThinkWindows(live, { animate: false });
    });

    const initial = open ? buildBody() : buildTrail();
    if (initial) group.appendChild(initial);
    return group;
  }

  // ---- Turn -----------------------------------------------------------------

  /**
   * A picture that is still streaming arrives as `![image](data:image/…;base64,`
   * followed by megabytes of base64. Until the closing parenthesis markdown
   * cannot turn it into an image, so the raw payload used to be painted (and
   * repainted) in the reply. Treat that tail as "not ready" and keep the turn
   * on its drawing line; the scan continues from the last length so a growing
   * payload is never rescanned from the start.
   */
  function pendingImagePayload(item) {
    const text = String(item.text || '');
    if (item._imagePending === undefined) {
      item._imagePending = /^!\[[^\]]*\]\(\s*data:image\/[a-z0-9.+-]+;base64,/i.test(text.slice(0, 512)) &&
        text.indexOf(')') === -1;
      item._imageScan = text.length;
      return item._imagePending;
    }
    if (!item._imagePending) return false;
    if (text.indexOf(')', item._imageScan) !== -1) {
      item._imagePending = false;
      return false;
    }
    item._imageScan = text.length;
    return true;
  }

  function finalReply(sections, completed) {
    const replies = sections.filter((section) => section.kind === 'answer');
    if (!completed) return replies.at(-1);
    return replies.findLast(({ item }) => item.phase === 'finalAnswer' || item.phase === 'final_answer')
      || replies.findLast(({ item }) => item.phase !== 'commentary')
      || replies.at(-1);
  }

  function renderTurn(tview, turn, hooks, { formats = {}, previous } = {}) {
    const node = h('div.turn', { 'data-turn': turn.id });
    const running = turn.status === 'inProgress';
    const items = turn.items || [];

    // A turn that only compacted the context (manual or automatic) is a divider.
    if (items.length && items.every((i) => i.type === 'contextCompaction') && !(turn._pendingUser || []).length) {
      node.classList.add('turn-divider-wrap');
      const label = running ? tr('正在压缩上下文') : turn.status === 'completed' ? tr('上下文已压缩') : tr('上下文压缩未完成');
      node.appendChild(enter(h('div.turn-divider', { html: `${running ? window.UI.spinnerHtml() : ''}<span>${label}</span>` }), turn));
      if (turn.error) node.appendChild(h('div.turn-error', { text: friendlyError(turn.error.message) || tr('压缩失败') }));
      return node;
    }
    // A long idle gap can outlive the provider's prompt cache; the divider
    // makes the full-price turn visible without blocking anything.
    const cacheTip = window.CacheTip && window.CacheTip.forTurn(tview, turn);
    if (cacheTip) node.appendChild(window.CacheTip.divider(cacheTip));
    const rerender = () => hooks.rerenderTurn(turn.id);

    /*
     * The turn is drawn as a timeline, not as "user bubble + one big work log +
     * final answer".
     *
     * The old shape moved every user message to the top and folded everything
     * else into a single work group, so a message sent while the model was
     * thinking landed above the reasoning it was answering, and any text the
     * model produced mid-turn was rendered in the muted small print of the work
     * log instead of as a reply. A timeline fixes both: a user message starts a
     * new stretch, and a text reply closes the work above it so continued
     * thinking appears below the reply, exactly as other agents do it.
     */
    const sections = [];
    let work = null;
    // A message steered into a running turn has no item yet, but it does have a
    // position (`at` = how many items existed when it was sent). Placing it there
    // closes the work group above it, so the thinking that continues afterwards
    // opens a new group below the message instead of piling onto the old block.
    // Answered questions go back where they were asked, the same way.
    const answeredHere = [...(tview.answered ? tview.answered.entries() : [])]
      .filter(([, a]) => (a.turnId || a.params.turnId || null) === turn.id || (!a.turnId && !a.params.turnId && turn === tview.turns[tview.turns.length - 1]));
    const placed = answeredHere.filter(([, a]) => Number.isFinite(a.at));
    const pending = [
      ...(turn._pendingUser || []).map((item) => ({ at: item.at, sec: { kind: 'user', item } })),
      ...placed.map(([rid, entry]) => ({ at: entry.at, sec: { kind: 'asked', rid, entry } }))
    ].sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity));
    let nextPending = 0;
    const flushPending = (upto) => {
      while (nextPending < pending.length && (pending[nextPending].at ?? Infinity) <= upto) {
        sections.push(pending[nextPending++].sec);
        work = null;
      }
    };
    items.forEach((item, i) => {
      flushPending(i);
      if (item.type === 'userMessage') {
        if (isInternalContextMessage(userText(item))) return;
        sections.push({ kind: 'user', item });
        work = null;
      } else if (item.type === 'agentMessage') {
        if (tview.meta?.engine === 'claude' && emptyClaudePreamble(items, i, running, pending[nextPending]?.at)) return;
        // Older Gemini session/load replays exposed the CLI's placeholders as
        // answers. Hide marker-only entries without touching saved history.
        if (tview.meta?.engine === 'gemini' && /^\s*(?:\[(?:Thought: true|Function Call: [\w.-]+)\]\s*)+$/.test(item.text || '')) return;
        // The base64 half of a picture is not an answer; leaving it out also
        // keeps the "正在绘制" line under the user message instead of a reply
        // full of characters that are about to be replaced by the image.
        if (pendingImagePayload(item)) return;
        // A finished picture is not typed out character by character. If the
        // pacer is still behind, jumping it to the end avoids painting a
        // truncated base64 payload for the moment it catches up.
        if (item._pace && /^!\[[^\]]*\]\(\s*(?:data:image\/|file:\/\/)/i.test(item.text || '')) {
          item._pace.shown = item.text.length;
          item._pace.active = false;
        }
        sections.push({ kind: 'answer', item });
        work = null;
      } else if (ACTIVITY_TYPES.has(item.type)) {
        if (tview.meta?.engine === 'claude' && item.type === 'reasoning' && !reasoningFull(item).trim()) return;
        if (!work) {
          work = { kind: 'work', items: [] };
          sections.push(work);
        }
        work.items.push(item);
      }
    });
    flushPending(Infinity);
    // No public prose before tool use: show an explicit plan step, never
    // sentences inferred from a thinking block or a repeat of the live work
    // header (which already names the tool activity and any blocking prompt).
    const activeWork = sections.at(-1);
    if (running && tview.meta?.engine === 'claude' && activeWork?.kind === 'work'
        && sections.at(-2)?.kind !== 'answer') {
      const tool = activeWork.items.findLast(it => CLAUDE_TOOL_ITEMS.has(it.type));
      const step = turn.plan?.plan?.find(s => s.status === 'inProgress' && typeof s.step === 'string' && s.step.trim());
      if (tool && step?.step) sections.splice(-1, 0, { kind: 'publicProgress', toolId: tool.id, status: step.step });
    }

    // A turn that is still running after its last message shows a quiet
    // "still working" line underneath it. It used to be an empty work group,
    // which survived the turn as a folded "已完成" row below the reply — the
    // thought block that seemed to arrive after the answer. A reply that is
    // still being written already has its caret; it needs no second indicator.
    const lastKind = sections.length ? sections[sections.length - 1].kind : null;
    const preparingTool = turn._toolProgress > 0;
    const blocking = running ? blockingActivity(turn, tview) : null;
    if (running && (preparingTool || blocking) && lastKind === 'answer') {
      // Tool input or a blocking action now owns the live status, not the reply.
      sections.push({ kind: 'toolWaiting' });
    } else if (running && (!sections.length || lastKind === 'user' || lastKind === 'asked')) {
      sections.push({ kind: 'waiting' });
    }
    const tail = sections[sections.length - 1];
    // The reply being written. A running turn that ends on the waiting line has
    // its answer just above it, so the caret follows that section.
    const writing = running ? (tail.kind === 'waiting' ? sections[sections.length - 2] : tail) : null;
    const completed = turn.status === 'completed';
    const compact = completed && hooks.thinkingDisplayMode?.() !== 'detailed';
    const lastAnswer = finalReply(sections, completed);
    const lastWork = sections.findLast((section) => section.kind === 'work');
    const isProcess = (section) => section.kind === 'work' || (section.kind === 'answer' && section !== lastAnswer);
    const processOpen = turn._processOpen === true;
    let hasToggle = false;
    let userSeen = 0;
    let workIndex = 0;
    let replySignatures;
    // The plan card belongs to the first work group; a turn that only has a plan
    // still needs to render it.
    const plan = planCard(turn.plan);

    const appendProcessToggle = () => {
      if (hasToggle) return;
      hasToggle = true;
      const button = h('button.work-head.turn-process-toggle', {
        type: 'button',
        'data-key': 'turn-process-toggle',
        'aria-expanded': String(processOpen),
        onclick: () => {
          turn._processOpen = !turn._processOpen;
          if (turn._processOpen) turn._fold = {};
          rerender();
        }
      }, h('span.work-status', { text: tr(processOpen ? '收起思考过程' : '展开思考过程') }));
      button.insertAdjacentHTML('beforeend', icon('chevron', 'work-chev'));
      node.appendChild(button);
    };

    for (const sec of sections) {
      if (compact && isProcess(sec)) {
        appendProcessToggle();
        if (!processOpen) {
          if (sec.kind === 'work') forgetBodies(sec.items);
          continue;
        }
      }
      if (sec.kind === 'publicProgress') {
        node.appendChild(h('div.work-status.public-progress', {
          'data-key': `progress:${sec.toolId}`, text: tr('工具进度：{0}', [sec.status])
        }));
        continue;
      }
      if (sec.kind === 'asked') {
        node.appendChild(answeredCard(sec.rid, sec.entry));
        continue;
      }
      if (sec.kind === 'user') {
        node.appendChild(userBubble(sec.item, userSeen === 0 ? turn : null, hooks, formats));
        userSeen += 1;
        continue;
      }
      if (sec.kind === 'waiting' || sec.kind === 'toolWaiting') {
        const status = blocking || (preparingTool ? currentActivity(turn)
          : turn._imageGeneration ? tr('正在绘制…') : tr('正在思考…'));
        node.appendChild(h('div.turn-waiting', { 'data-key': 'waiting' },
          h('span.turn-waiting-dots', { html: window.UI.dotsHtml() }),
          h('span', { text: status })));
        continue;
      }
      if (sec.kind === 'answer') {
        // A reply that is not the turn's last word is finished business: it gets
        // its actions, but no memory card until the turn itself is over.
        // The caret means "text is arriving right now", so it belongs only to the
        // very last section of a running turn. It used to follow `lastAnswer`,
        // which stayed true after the sentence was finished and the model had
        // moved on to a tool call — leaving a blinking bar sitting at the end of
        // a paragraph nobody was writing any more.
        // The pacer may still be writing out text after the turn is over; the
        // reply stays "streaming" (caret, no actions) until it has caught up.
        const draining = isDraining(sec.item);
        const streaming = (sec === writing && sec.item.status !== 'completed') || draining;
        const isLast = sec === lastAnswer;
        if (previous) replySignatures ??= liveReplySignatures(previous);
        node.appendChild(agentMessage(sec.item, {
          final: !streaming,
          streaming,
          previousHtml: replySignatures?.get(String(sec.item.id)),
          formats,
          // Copy / branch belong to the turn's answer, not to every sentence the
          // model says between tool calls. On those interim lines the row only
          // added a 28px gap between work blocks and offered nothing useful.
          actions: !running && isLast && !draining,
          // One memory card per turn, on its final reply — not one per reply.
          showMemory: !running && isLast,
          turn,
          hooks
        }));
        continue;
      }
      const group = workGroup(turn, tview, sec.items, {
        hooks,
        rerender,
        live: running && sec === tail,
        blocking,
        index: workIndex,
        plan: workIndex === 0 ? plan : null,
        allowEmpty: true,
        finishedTail: !running && sec === lastWork && tail === sec,
        expandedProcess: compact && processOpen
      });
      workIndex += 1;
      if (group) node.appendChild(group);
    }

    // A turn with nothing but a plan (no work yet) still shows it.
    if (plan && !lastWork) {
      if (compact) appendProcessToggle();
      if (!compact || processOpen) node.appendChild(plan);
    }

    if (running && tview.retryNotice) node.appendChild(h('div.turn-notice', { text: tview.retryNotice, 'data-key': 'retry' }));
    if (turn.error) {
      const errorBox = h('div.turn-error', { 'data-key': 'error', html: `${icon('alert')}<div class="turn-error-text"><div>${esc(friendlyError(turn.error.message) || tr('出错了'))}</div>${turn.error.additionalDetails ? `<div class="muted">${esc(turn.error.additionalDetails)}</div>` : ''}</div>` });
      const err = turn.error;
      errorBox.appendChild(h('button.turn-error-feedback', {
        type: 'button',
        text: tr('反馈'),
        title: tr('把这个报错和最近的日志发给我们'),
        onclick: () => window.Feedback && window.Feedback.open({
          source: 'turn-error',
          message: String(err.message || ''),
          details: String(err.additionalDetails || ''),
          acp: err.acp,
          threadId: tview.id,
          turnId: turn.id,
          model: (tview.meta && tview.meta.model) || ''
        })
      }));
      node.appendChild(errorBox);
    } else if (turn.status === 'interrupted' && !sections.some((s) => s.kind === 'work')) {
      node.appendChild(h('div.turn-notice', { text: tr('已中断'), 'data-key': 'interrupted' }));
    }

    const approvals = [...tview.approvals.entries()].filter(([, r]) => !r.params.turnId || r.params.turnId === turn.id);
    for (const [rid, req] of approvals) {
      node.appendChild(enter(approvalCard(rid, req, hooks.decide), req));
    }
    // Answers without a recorded position (none from this version) keep the old place.
    for (const [rid, entry] of answeredHere.filter(([, a]) => !Number.isFinite(a.at))) node.appendChild(answeredCard(rid, entry));

    // Footer: files this turn produced (open a preview) and its change summary.
    const outs = turn.outputs || [];
    if (!running && (outs.length || turn.diff)) {
      const footer = h('div.turn-footer', { 'data-key': 'footer' });
      for (const o of outs.slice(0, 4)) {
        const name = basename(o.path);
        footer.appendChild(h('button.output-chip', { type: 'button', title: o.rel, html: `${icon(outputIcon(name))}<span>${esc(name)}</span>`, onclick: () => hooks.openOutput(o.path) }));
      }
      if (outs.length > 4) footer.appendChild(h('button.output-chip.more', { type: 'button', text: `+${outs.length - 4}`, onclick: () => hooks.openOutput(null) }));
      if (turn.diff) {
        const st = diffStats(turn.diff);
        const btn = h('button.turn-diff-btn', { type: 'button', title: tr('查看本轮改动') });
        btn.innerHTML = tr("{0}<span>改动 {1} 个文件</span><span class=\"diff-add\">+{2}</span><span class=\"diff-del\">-{3}</span>", [icon('edit'), window.UI.splitDiffByFile(turn.diff).length, st.add, st.del]);
        on(btn, 'click', () => hooks.openDiff(turn));
        footer.appendChild(btn);
      }
      turn._footerAnim = turn._footerAnim || {};
      node.appendChild(enter(footer, turn._footerAnim));
    }
    return node;
  }

  // ---- Public ---------------------------------------------------------------

  const container = () => document.getElementById('transcript-inner');
  const scroller = () => document.getElementById('transcript');

  function isNearBottom() {
    const s = scroller();
    return s.scrollHeight - s.scrollTop - s.clientHeight < 80;
  }

  function scrollToBottom() {
    const s = scroller();
    s.scrollTop = s.scrollHeight;
  }

  // Keep the newest content in view while streaming: a short eased scroll instead of
  // jumping, unless animations are off.
  let followFrame = 0;
  function smoothFollow() {
    if (window.UI.motionReduced()) {
      scrollToBottom();
      return;
    }
    if (followFrame) return;
    let last = performance.now();
    const step = (now) => {
      const s = scroller();
      const target = s.scrollHeight - s.clientHeight;
      const delta = target - s.scrollTop;
      if (delta <= 1) {
        followFrame = 0;
        return;
      }
      s.scrollTop += Math.max(1, delta * easeShare(0.25, now - last));
      last = now;
      followFrame = frames.requestAnimationFrame(step);
    };
    followFrame = frames.requestAnimationFrame(step);
  }

  /**
   * Which model produced a turn. The engine does not store this, so the renderer
   * keeps it in localStorage (see recordTurnModel in app.js) — reading it here
   * keeps the divider correct after a reload without any extra plumbing.
   */
  function modelsForPaint(tview) {
    // Read lazily, once for the whole pass rather than once for each old turn.
    // Retain only this thread's records and don't share stale snapshots across paints.
    let saved;
    return (turn) => {
      if (turn._model) return turn._model;
      if (saved === undefined) {
        try { saved = JSON.parse(localStorage.getItem('cocode:turn-models') || '{}')?.[tview.id] || null; }
        catch (_) { saved = null; }
      }
      return saved?.[turn.id] || null;
    };
  }

  /**
   * One model under any of its names. Turns recorded before the public rename
   * carry an old routing id while the picker holds the display id; compared as
   * plain strings they never matched, so the pending divider never went away.
   */
  function publicModelId(id) {
    const models = (window.AppState && window.AppState.models) || [];
    return window.PublicText ? window.PublicText.matchModelId(id, models) : id;
  }
  function sameModel(a, b) {
    if (window.PublicText && window.PublicText.sameModelId) return window.PublicText.sameModelId(a, b);
    return a === b || (Boolean(a) && Boolean(b) && publicModelId(a) === publicModelId(b));
  }

  /** "model A → model B", shown where the switch happened. */
  function modelSwitchDivider(from, to) {
    // Display names only: an id recorded by an older version is an internal one.
    const name = (id) => {
      const models = (window.AppState && window.AppState.models) || [];
      const pub = publicModelId(id);
      const m = models.find((x) => x.id === pub);
      // Never fall back to the raw id: a conversation saved before the public
      // rename would otherwise show the internal routing name.
      return (m && (m.displayName || m.id)) || tr('默认模型');
    };
    return h('div.model-switch-divider', { 'data-key': 'model-switch' },
      h('span.model-switch-line'),
      h('span.model-switch-text', { text: tr('模型已切换：{0} → {1}', [name(from), name(to)]) }),
      h('span.model-switch-line'));
  }

  /**
   * The model this conversation has actually been running on: the model of its
   * latest turn, else the one it was started with. What the picker shows can
   * differ from it until a message is sent.
   */
  function committedModel(tview, modelOf = modelsForPaint(tview)) {
    if (!tview) return null;
    for (let i = (tview.turns || []).length - 1; i >= 0; i--) {
      const m = modelOf(tview.turns[i]);
      if (m) return m;
    }
    return (tview.meta && tview.meta.model) || null;
  }

  /**
   * Show the model switch as soon as it is picked, not after the next message.
   * It is a divider after the latest turn that has a recorded model, and it is
   * removed again when the picker goes back to the conversation's own model.
   */
  function updatePendingSwitch(tview, selected) {
    const root = container();
    if (!root) return;
    const old = root.querySelector('.model-switch-divider.pending');
    const modelOf = modelsForPaint(tview);
    const base = tview && tview.loaded ? committedModel(tview, modelOf) : null;
    let anchor = null;
    if (base && selected && !sameModel(base, selected)) {
      for (let i = tview.turns.length - 1; i >= 0 && !anchor; i--) {
        if (modelOf(tview.turns[i])) anchor = root.querySelector(`[data-turn="${CSS.escape(tview.turns[i].id)}"]`);
      }
    }
    if (!anchor) {
      if (old) old.remove();
      return;
    }
    if (old && old.dataset.from === base && old.dataset.to === selected && old.previousElementSibling === anchor) return;
    if (old) old.remove();
    const node = modelSwitchDivider(base, selected);
    node.classList.add('pending', 'enter');
    node.dataset.from = base;
    node.dataset.to = selected;
    anchor.after(node);
  }

  /** A message was sent on the new model: the divider is now part of the history. */
  function commitSwitch() {
    const root = container();
    const pending = root && root.querySelector('.model-switch-divider.pending');
    if (pending) pending.classList.remove('pending');
  }

  // Keep one stable element per chapter for scroll anchoring, navigation and
  // notifications. Only the nearby chapters need Markdown, actions and images.
  const turnHeights = new WeakMap();
  const rowTurns = new WeakMap();
  let viewport = null;

  function closeViewport() {
    viewport?.observer.disconnect();
    viewport = null;
  }

  document.addEventListener('cocode:active-thread', (event) => {
    if (viewport && viewport.view.id !== event.detail?.id) closeViewport();
  });

  function deferTurn(row, turn, height) {
    const user = turn.items?.find((i) => i.type === 'userMessage' && !isInternalContextMessage(userText(i)));
    const label = user && parseUserMessage(userText(user)).text;
    row.dataset.turnSpacer = (label || '').replace(/\s+/g, ' ').trim().slice(0, 90);
    row.style.height = `${height}px`;
    row.replaceChildren();
  }

  function materializeTurn(row) {
    const turn = rowTurns.get(row);
    if (!viewport || !turn || !row.isConnected || !row.hasAttribute('data-turn-spacer')) return;
    const prior = bulkRender;
    bulkRender = true;
    try {
      const node = renderTurn(viewport.view, turn, viewport.hooks, viewport.paint);
      window.UI.fillShells(node);
      row.replaceChildren(...node.childNodes);
      row.style.removeProperty('height');
      delete row.dataset.turnSpacer;
      followThinkWindows(row, { animate: false });
    } finally { bulkRender = prior; }
  }

  function updateViewport(entries, observer) {
    if (viewport?.observer !== observer || viewport.finding) return;
    const s = scroller();
    const top = s.getBoundingClientRect().top;
    const scroll = s.scrollTop;
    const selection = window.getSelection();
    const above = [];
    const hide = [];
    const show = [];
    for (const { target: row, isIntersecting } of entries) {
      if (!row.isConnected) continue;
      if (isIntersecting) {
        if (!row.hasAttribute('data-turn-spacer')) continue;
        const rect = row.getBoundingClientRect();
        if (rect.bottom <= top) above.push([row, rect.height]);
        show.push(row);
      } else if (!row.hasAttribute('data-turn-spacer') && !row.contains(document.activeElement)
        && (selection?.isCollapsed !== false || !selection.containsNode(row, true))
        && !row.querySelector('.approval-card, textarea, .work-body, .activity-body, video, audio, .find-hit')
        && !row.classList.contains('find-hit')) {
        const height = row.getBoundingClientRect().height;
        if (height > 0) hide.push([row, height]);
      }
    }
    for (const [row, height] of hide) {
      const turn = rowTurns.get(row);
      turnHeights.set(turn, height);
      deferTurn(row, turn, height);
    }
    for (const row of show) materializeTurn(row);
    // Replace estimates above the reader without moving the visible text.
    if (above.length) s.scrollTop = scroll + above.reduce((sum, [row, height]) =>
      sum + row.getBoundingClientRect().height - height, 0);
  }

  function prepareFind(active) {
    if (!viewport || viewport.finding === active) return;
    viewport.finding = active;
    viewport.observer.disconnect();
    for (const row of viewport.rows) {
      if (active) materializeTurn(row);
      else viewport.observer.observe(row);
    }
  }

  function renderAll(tview, hooks, { prepend = false } = {}) {
    const root = container();
    closeViewport();
    // Pagination inserts missing runs, including gaps after a reconnect.
    // Keep existing rows in the document so selection and expanded work survive.
    const kept = new Map();
    if (prepend) {
      for (const child of [...root.children]) {
        const turn = rowTurns.get(child);
        if (turn) kept.set(turn, child);
        else child.remove();
      }
    } else root.innerHTML = '';
    let cursor = root.firstChild;
    const append = (node) => {
      if (cursor === node) cursor = cursor.nextSibling;
      else root.insertBefore(node, cursor);
    };
    bulkRender = true;
    // The welcome screen is an overlay in the same column as the transcript.
    // Opening a conversation hides it, but any other path that paints turns (a
    // notification jumping to a thread, a bulk re-render, restoring after a
    // language switch) used to leave it floating on top of the messages. Content
    // and welcome are mutually exclusive, so the rule is enforced where the
    // content is drawn. An empty view means "not loaded yet", where the welcome
    // screen is still the right thing to show.
    const welcome = document.getElementById('welcome');
    if (welcome) welcome.hidden = Boolean(tview.turns && tview.turns.length);
    if (tview.meta && tview.meta.parentThreadId) {
      append(h('div.subagent-banner', null,
        h('span', { html: tr("{0}这是一个子智能体的工作记录，它由上级会话派出，完成后把结果交回上级会话。", [icon('agents')]) }),
        h('button.btn.small', { type: 'button', text: tr('返回上级会话'), onclick: () => window.App.openThreadAnywhere(tview.meta.parentThreadId) })));
    }
    if (tview.historyOnly) {
      // The engine could not resume this thread (it stays locked or silent).
      // The transcript above is the copy saved on disk; make that explicit and
      // leave a way to try again without restarting the whole app.
      append(h('div.turn-error', null,
        h('div', { text: tr('引擎还没有恢复这个会话，下面显示的是已保存的历史记录。') }),
        h('div.row', { style: 'margin-top:10px;gap:8px' },
          h('button.btn.small', { type: 'button', text: tr('重试'), onclick: () => hooks.retryLoad?.() }))));
    }
    if (tview.hasMoreBefore) {
      append(h('button.load-more', { type: 'button', text: tr('加载更早的消息'), onclick: hooks.loadMore }));
    }
    let prevModel = null;
    let prevInherited = false;
    const modelOf = modelsForPaint(tview);
    const paint = { formats: {} }; // Fresh each paint, including after a locale or time-zone change.
    const s = scroller();
    if (tview.turns.length > 30 && typeof IntersectionObserver === 'function' && s &&
        /^(auto|scroll)$/.test(getComputedStyle(s).overflowY)) {
      viewport = { view: tview, hooks, paint, rows: [], finding: false,
        observer: new IntersectionObserver(updateViewport, { root: s, rootMargin: '900px 0px' }) };
    }
    const protectedTurns = new Set([...tview.approvals.values()].map((req) => req.params.turnId));
    let remaining = tview.turns.length;
    for (const turn of tview.turns) {
      // Where the earlier conversation ends and this one begins (handoff.js).
      if (prevInherited && !turn._inherited) {
        append(h('div.handoff-divider', null,
          h('span', { text: tr('以上是原对话的记录（只读），已在这个新对话里继续') }),
          tview.originId ? h('button.btn.small', { type: 'button', text: tr('打开原对话'), onclick: () => window.App.openThreadAnywhere(tview.originId) }) : null));
      }
      prevInherited = Boolean(turn._inherited);
      const model = modelOf(turn);
      if (model && prevModel && !sameModel(model, prevModel)) append(modelSwitchDivider(prevModel, model));
      if (model) prevModel = model;
      remaining--;
      const defer = viewport && remaining >= 12 && turn.status === 'completed' && !protectedTurns.has(turn.id)
        && !turn._pendingUser?.length && !turn.items?.some((it) => it._editing || it.type === 'contextCompaction' || peerOf(it));
      let node = kept.get(turn);
      if (defer && !node) {
        node = h('div.turn', { 'data-turn': turn.id });
        deferTurn(node, turn, turnHeights.get(turn) || 180);
      } else if (!node || (!defer && node.hasAttribute('data-turn-spacer'))) {
        node = renderTurn(tview, turn, hooks, paint);
        window.UI.fillShells(node);
      }
      rowTurns.set(node, turn);
      append(node);
      if (defer) {
        viewport.rows.push(node);
        viewport.observer.observe(node);
      }
    }
    while (cursor) { const old = cursor; cursor = cursor.nextSibling; old.remove(); }
    followThinkWindows(root, { animate: false });
    // Approvals that could not be attributed to a loaded turn.
    const orphan = [...tview.approvals.entries()].filter(([, r]) => r.params.turnId && !tview.turns.some((t) => t.id === r.params.turnId));
    for (const [rid, req] of orphan) root.appendChild(approvalCard(rid, req, hooks.decide));
    renderPeerInbox(tview);
    hooks.refreshIdleCacheTip?.();
    bulkRender = false;
    if (!prepend) scrollToBottom();
  }

  function renderPeerInbox(tview, { follow = false } = {}) {
    const root = container();
    const old = root.querySelector('.peer-inbox');
    if (!tview.peerInbox?.size) { old?.remove(); return; }
    const recorded = new Set([...root.querySelectorAll('.turn [data-peer-message]')].map((node) => node.dataset.peerMessage));
    const rows = [...tview.peerInbox.values()].filter((entry) => !recorded.has(entry.id));
    if (!rows.length) { old?.remove(); return; }
    const stick = follow && isNearBottom();
    const inbox = h('div.peer-inbox', { role: 'log', 'aria-label': tr('来自其他 CoCode 对话') }, rows.map(peerBubble));
    if (old) window.UI.morph(old, inbox);
    else root.appendChild(inbox);
    const welcome = document.getElementById('welcome');
    if (welcome) welcome.hidden = true;
    if (stick) smoothFollow();
  }

  function rerenderTurn(tview, turnId, hooks) {
    const turn = tview.turns.find((t) => t.id === turnId);
    if (!turn) return;
    // Drawing a turn means there is content, so the welcome overlay must go.
    // renderAll can run on a still-empty new thread (which shows welcome) and the
    // first message is then added through this path only.
    const welcome = document.getElementById('welcome');
    if (welcome) welcome.hidden = true;
    const stick = isNearBottom();
    const old = container().querySelector(`[data-turn="${CSS.escape(turnId)}"]`);
    const next = renderTurn(tview, turn, hooks, { previous: old });
    // A finished turn folds its work log away. Let the fold play instead of
    // snapping the body out from under the answer that is about to appear.
    // (A manual collapse has already animated itself before re-rendering.)
    // Only the *last* group folds on completion. Earlier groups were already
    // closed when a reply arrived, so animating the first one would fold the
    // wrong block and leave the live one to snap.
    const body = old && old.querySelector('.work-group:last-of-type > .work-body');
    if (body && turn.status !== 'inProgress' && !old._folding && !old.querySelector('.work-group.closing, .turn-process-toggle')
      && !next.querySelector('.work-body') && !window.UI.motionReduced()) {
      const group = body.parentElement;
      old._folding = true;
      if (group) group.classList.add('closing');
      // Collapse the height as well, so the answer slides up instead of jumping.
      body.style.overflow = 'hidden';
      body.style.maxHeight = `${body.offsetHeight}px`;
      void body.offsetHeight;
      body.style.maxHeight = '0px';
      setTimeout(() => {
        old._folding = false;
        const fresh = renderTurn(tview, turn, hooks, { previous: old });
        const node = window.UI.morph(old, fresh);
        followThinkWindows(node, { animate: turn.status === 'inProgress' });
        if (stick || isNearBottom()) smoothFollow();
      }, 190);
      return;
    }
    // Patch in place: replacing the node every streaming tick resets hover,
    // selection and images, which reads as flicker.
    const live = old ? window.UI.morph(old, next) : next;
    rowTurns.set(live, turn);
    if (!old) {
      window.UI.fillShells(next);
      const root = container();
      root.insertBefore(next, root.querySelector('.peer-inbox'));
    }
    if (container().querySelector('.peer-inbox') && live.querySelector('.peer-msg')) renderPeerInbox(tview);
    followThinkWindows(live, { animate: turn.status === 'inProgress' });
    if (stick) smoothFollow();
  }

  // Stop auto-follow as soon as the user scrolls by hand.
  document.addEventListener('DOMContentLoaded', () => {
    scroller().addEventListener('wheel', () => {
      if (followFrame) frames.cancelAnimationFrame(followFrame);
      followFrame = 0;
    }, { passive: true });
  });

  // Delegated handlers for markdown content (links, code copy).
  document.addEventListener('click', (e) => {
    const memoryAdd = e.target.closest('[data-memory-add]');
    if (memoryAdd) {
      const card = memoryAdd.closest('.memory-suggest');
      const text = card && card.getAttribute('data-memory-text');
      if (!card || !text) return;
      const project = card.getAttribute('data-memory-project');
      const replaces = card.getAttribute('data-memory-replaces') || '';
      const adds = card.querySelectorAll('[data-memory-add]');
      adds.forEach((btn) => { btn.disabled = true; });
      const skip = card.querySelector('[data-memory-skip]');
      if (skip) skip.disabled = true;
      window.agent.memory.add(text, memoryAdd.dataset.memoryAdd === 'project' ? project : null, window.App?.activeThreadId?.(), replaces).then((result) => {
        // 'failed' keeps the buttons so the user can retry. Legacy handlers
        // returned a boolean, where false meant "already there" (or failure).
        if (result === 'failed' || result === 'empty') {
          adds.forEach((btn) => { btn.disabled = false; });
          if (skip) skip.disabled = false;
          return;
        }
        memoryStatus.clear();
        memoryStatus.set(cardKey(text, project), 'accepted');
        settleCard(card, result === 'present' || result === false);
      }).catch(() => {
        adds.forEach((btn) => { btn.disabled = false; });
        if (skip) skip.disabled = false;
      });
      return;
    }

    const memorySkip = e.target.closest('[data-memory-skip]');
    if (memorySkip) {
      const card = memorySkip.closest('.memory-suggest');
      const text = card && card.getAttribute('data-memory-text');
      if (!card || !text) return;
      memorySkip.disabled = true;
      const api = window.agent.memory;
      // Older builds have no dismiss handler; hiding it for this session is
      // still better than leaving the clicked card on screen.
      const saved = typeof api.dismiss === 'function' ? api.dismiss(text) : Promise.resolve(false);
      Promise.resolve(saved).then((ok) => {
        // A failed write leaves the card in place so the next visit can retry,
        // instead of pretending the choice was recorded.
        if (ok === false && typeof api.dismiss === 'function') {
          memorySkip.disabled = false;
          return;
        }
        memoryStatus.clear();
        memoryStatus.set(cardKey(text, card.getAttribute('data-memory-project')), 'dismissed');
        document.querySelectorAll('.memory-suggest').forEach((el) => {
          if (el.getAttribute('data-memory-text') === text) el.remove();
        });
      }).catch(() => { memorySkip.disabled = false; });
      return;
    }

    const a = e.target.closest('a[data-external]');
    if (a) {
      e.preventDefault();
      // Through the app so Settings › 链接打开方式 decides (it used to always
      // go to the system browser, whatever the setting said).
      if (window.App && typeof window.App.openLink === 'function') window.App.openLink(a.getAttribute('href'));
      else window.agent.openExternal(a.getAttribute('href'));
      return;
    }
    // Workspace file links written by the agent, e.g. [app.js](src/app.js:42) —
    // and code spans that name a file (`index.html`), so both behave the same.
    const fileLink = e.target.closest('a[data-file], code[data-file]');
    if (fileLink) {
      e.preventDefault();
      const state = window.AppState;
      const view = state && state.views.get(state.activeThreadId);
      // `~` and absolute paths must not get the workspace prefix; FilePaths
      // also strips `:42` locations and decodes %20 in markdown links.
      const home = (state && state.info && state.info.home) || '';
      const absPath = window.FilePaths.resolveIn(fileLink.dataset.file, view, home);
      if (window.App && typeof window.App.openFile === 'function') {
        window.App.openFile(absPath, { x: e.clientX, y: e.clientY });
      } else if (window.Panel && typeof window.Panel.openOutputs === 'function') {
        window.Panel.openOutputs(view, absPath);
      } else {
        window.agent.openPath(absPath);
      }
      return;
    }
    const copy = e.target.closest('.code-copy');
    if (copy) {
      const code = copy.closest('.code-block').querySelector('code').textContent;
      window.agent.copy(code);
      copy.textContent = tr('已复制');
      setTimeout(() => {
        copy.textContent = tr('复制');
      }, 1200);
    }
  });

  window.ThreadRender = { screenActionLabel, renderAll, rerenderTurn, renderPeerInbox, materializeTurn, prepareFind, scrollToBottom, userText, parseUserMessage, friendlyError, pace, paceKick, paceFlush, committedModel, updatePendingSwitch, commitSwitch, paceReasoning, reasoningLength, paceBusy, finishPacing };
})();
