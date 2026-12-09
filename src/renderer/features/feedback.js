'use strict';

/*
 * One-click feedback from an error (an error toast or a failed turn).
 *
 * The main process gathers the context and redacts it (main/feedback.cjs).
 * The user sees all of it before anything is sent, adds a note if they like,
 * and either sends or cancels. Nothing leaves the machine without that click.
 */
(function () {
  const features = (window.Features = window.Features || {});
  const tr = (s, args) => window.I18N.t(s, args);

  features.feedback = function ({ $, S, h, dialog, toast }) {
  let open = false;

  /** An upstream failure can reach us as a JSON envelope; show its message. */
  function readableError(text) {
    const raw = String(text || '').trim();
    if (!raw.startsWith('{')) return raw;
    try {
      const obj = JSON.parse(raw);
      const message = (obj && obj.error && obj.error.message) || (obj && obj.message);
      if (typeof message === 'string' && message.trim()) return message.trim();
    } catch (_) {}
    return raw;
  }

  function previewText(c) {
    const x = c.context || {};
    const lines = [
      `${tr('时间')}: ${x.localTime || x.time || ''}`,
      `${tr('版本')}: CoCode ${x.app || ''} · ${x.platform || ''}`,
      x.login ? `${tr('登录方式')}: ${x.login}` : '',
      x.model ? `${tr('模型')}: ${x.model}` : '',
      x.threadId ? `${tr('会话')}: ${x.threadId}${x.turnId ? ` / ${x.turnId}` : ''}` : '',
      '',
      `${tr('报错')}:`,
      c.message || '-',
      x.details ? `\n${x.details}` : ''
    ];
    if (x.logs) {
      for (const [key, label] of [
        ['gateway', '近期请求日志'],
        ['internal', '内部事件日志'],
        ['engine', '引擎诊断日志']
      ]) lines.push('', `${tr(label)}:`, x.logs[key] || tr('（无）'));
    }
    return lines.filter((l, i) => l !== '' || lines[i - 1] !== '').join('\n');
  }

  function feedbackPayload(collected, includeLogs) {
    if (includeLogs) return collected;
    const { logs, ...context } = collected.context || {};
    return { ...collected, context };
  }

  /**
   * @param {{ source?: string, message?: string, details?: string, threadId?: string, turnId?: string, model?: string, acp?: Record<string, unknown> }} ctx
   */
  async function openFeedback(input = {}) {
    if (open) return;
    // A toast knows only its text; the conversation on screen is the best guess.
    const ctx = {
      ...input,
      threadId: input.threadId || (S && S.activeThreadId) || '',
      // Payload fields the preload had to drop to make an IPC call cloneable.
      ipcDrops: window.agent && typeof window.agent.ipcDrops === 'function' ? window.agent.ipcDrops() : []
    };
    open = true;
    try {
      let collected;
      try {
        collected = await window.agent.feedback.collect(ctx);
      } catch (err) {
        toast(tr('无法整理反馈信息：{0}', [err.message]), { kind: 'error', feedback: false });
        return;
      }
      const note = h('textarea.text-input.feedback-note', { rows: 4, placeholder: tr('补充说明（可选）：当时在做什么，期望的结果是什么') });
      // The dialog confirms on Enter; in the note Enter is a new line (⌘/Ctrl+Enter still sends).
      note.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !(e.metaKey || e.ctrlKey)) e.stopPropagation();
      });
      const includeLogs = h('input', { type: 'checkbox' });
      includeLogs.checked = true;
      const preview = h('pre.feedback-preview', { text: previewText(collected) });
      includeLogs.addEventListener('change', () => {
        preview.textContent = previewText(feedbackPayload(collected, includeLogs.checked));
      });
      const content = h('div.feedback-form', null,
        collected.message ? h('div.feedback-error', { text: readableError(collected.message) }) : null,
        h('label.feedback-label', { text: tr('备注') }),
        note,
        h('label.feedback-label.feedback-log-option', null, includeLogs, tr('附上近期请求和内部诊断日志')),
        h('details.feedback-details', null,
          h('summary', { text: tr('查看将要发送的全部内容') }),
          preview));
      setTimeout(() => note.focus(), 0);
      const fromError = Boolean(collected.message);
      const ok = await dialog({
        title: tr(fromError ? '反馈这个问题' : '发送反馈'),
        body: fromError
          ? tr('只在你确认发送后上传。日志只包含近期诊断信息，可取消附带。')
          : tr('可以写下你的建议或问题。你可以预览内容，并决定是否附带日志。'),
        content,
        confirmText: tr('发送'),
        cancelText: tr('取消')
      });
      if (!ok) return;
      try {
        const res = await window.agent.feedback.send({ ...feedbackPayload(collected, includeLogs.checked), note: note.value });
        toast(tr('反馈已发送，编号 {0}', [(res && res.ticket) || '-']), { kind: 'success', timeout: 6000 });
      } catch (err) {
        toast(tr('反馈发送失败：{0}', [err.message]), { kind: 'error', feedback: false });
      }
    } finally {
      open = false;
    }
  }

  return { open: openFeedback, previewText };
  };
})();
