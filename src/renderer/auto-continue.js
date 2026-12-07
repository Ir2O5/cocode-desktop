'use strict';

/*
 * Repeat-loop recovery.
 *
 * The engine interrupts a turn whose output fell into a loop (repeat-guard.cjs)
 * and marks it `repeatLoop`. Without a recovery turn the task stopped at 已中断
 * and the user had to type 继续. The app carries on once, asking the model to
 * check the last result before repeating a command; a recovery turn that loops
 * again is handed back to the user.
 *
 * The old "announced a next step and stopped" auto-continue was removed on
 * 2026-11-09: against 52 real triggers it also fired on normal hand-offs
 * ("暂时不发", delivery notes), making finished turns continue. A turn that
 * asks the user or finishes its report is now left alone.
 */
(function (root) {
  const TAG_OPEN = '<auto_continue>';
  const TAG_CLOSE = '</auto_continue>';
  const MARKER_RE = /<auto_continue>[\s\S]*?<\/auto_continue>\s*/;
  const REPEAT_MARK = '上一次输出进入重复循环';
  const REPEAT_PROMPT = `${TAG_OPEN}${REPEAT_MARK}，已被自动中断。请从当前进度继续：先根据上面已有的工具结果确认上一步是否已经完成，已完成的命令不要重复执行；然后调用下一步需要的工具，或直接给出结论。不要写进度口号。${TAG_CLOSE}`;

  // The gateway appends this marker when a reply stream dies after text has
  // already reached the client (OpenCode/DeepSeek resets mid-answer). Without a
  // recovery turn the user is left with a half sentence and a retry that would
  // replay the whole answer.
  const TRUNCATED_MARK = '[连接中断，回复可能不完整]';
  const CONTINUE_MARK = '上一次回复在输出途中被网络中断截断';
  const CONTINUE_PROMPT = `${TAG_OPEN}${CONTINUE_MARK}，末尾带有“${TRUNCATED_MARK}”标记。请从断点继续写完剩余内容：不要重复已经输出的部分，不要重新开头，直接接着写；如果剩余内容已经写完，请简短说明完成。${TAG_CLOSE}`;

  const itemText = (item) => String(item && (item.text || (Array.isArray(item.content) ? item.content.map((c) => c.text || '').join('') : '')) || '');

  /** The user's latest instruction in this turn, if it is still there. */
  function lastUserText(turn) {
    const items = (turn && turn.items) || [];
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i] && items[i].type === 'userMessage') return itemText(items[i]);
    }
    return '';
  }

  function isMarker(raw) {
    return MARKER_RE.test(String(raw || ''));
  }

  function isRepeatRecovery(raw) {
    return isMarker(raw) && String(raw).includes(REPEAT_MARK);
  }

  /** Should the app carry on once after the engine stopped this turn for a repeat loop? */
  function shouldRecoverRepeat(turn, meta) {
    if (!turn || !turn.repeatLoop || turn.status === 'completed') return false;
    if (turn._interruptRequested) return false; // the user pressed stop as well
    // Only the general engine runs the repeat guard.
    if (meta && (meta.engine === 'claude' || meta.engine === 'gemini')) return false;
    return !isRepeatRecovery(lastUserText(turn));
  }

  /** The final assistant text, but only when it is still the last thing in the turn. */
  function trailingAssistantText(turn) {
    const items = (turn && turn.items) || [];
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i];
      if (!item) continue;
      if (item.type === 'agentMessage') return itemText(item);
      if (item.type === 'userMessage') return '';
      // A tool call, tool result or reasoning item after the text means the turn
      // moved on; the reply was not cut off at the end.
      return '';
    }
    return '';
  }

  /** Should the app finish a reply that the gateway marked as cut off mid-answer? */
  function shouldRecoverTruncated(turn, meta) {
    if (!turn || turn._interruptRequested) return false;
    if (meta && (meta.engine === 'claude' || meta.engine === 'gemini')) return false;
    if (!trailingAssistantText(turn).trimEnd().endsWith(TRUNCATED_MARK)) return false;
    // Only once per interruption: a recovery that is cut off again stays with
    // the user instead of looping recovery turns.
    return !isTruncatedRecovery(lastUserText(turn));
  }

  function isTruncatedRecovery(raw) {
    return isMarker(raw) && String(raw).includes(CONTINUE_MARK);
  }

  const api = { REPEAT_PROMPT, CONTINUE_PROMPT, TRUNCATED_MARK, MARKER_RE, shouldRecoverRepeat, shouldRecoverTruncated, isMarker, isRepeatRecovery, isTruncatedRecovery };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AutoContinue = api;
})(typeof window !== 'undefined' ? window : globalThis);
