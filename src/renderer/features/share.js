'use strict';

/*
 * Share the open conversation as Markdown: copy to the clipboard or save a file.
 */
(function () {
  const features = (window.Features = window.Features || {});

  features.share = function ({ $, S, api, popover, toast, tr }) {
    /** Share the current conversation as Markdown: copy to clipboard or save. */
    function threadToMarkdown(view) {
      const title = view.meta?.name || tr('未命名对话');
      const lines = [`# ${title}`, '', tr("> 由 CoCode 导出 · {0}", [new Date().toLocaleString('zh-CN')]), ''];
      for (const turn of view.turns || []) {
        for (const item of turn.items || []) {
          if (item.type === 'userMessage') {
            const text = (item.content || [])
              .filter((c) => c.type === 'text')
              .map((c) => c.text)
              .join('\n')
              .replace(/<(plugin_context|skill_context)>[\s\S]*?<\/\1>\s*/g, '')
              .trim();
            const peer = window.AgentMessage?.parse(text);
            if (peer) lines.push(`## ${tr('来自 CoCode 对话')} · ${peer.sourceTitle}`, '', peer.text, '');
            else if (text) lines.push(tr('## 你'), '', text, '');
          } else if (item.type === 'agentMessage' && item.text && item.text.trim()) {
            lines.push('## CoCode', '', item.text.trim(), '');
          } else if (item.type === 'commandExecution' && item.command) {
            lines.push('```', item.command, '```', '');
          }
        }
      }
      return lines.join('\n');
    }

    function shareThread(anchor) {
      const view = S.views.get(S.activeThreadId);
      if (!view || !(view.turns || []).length) {
        toast(tr('这个对话还没有内容可以分享'), { kind: 'warn' });
        return;
      }
      const md = threadToMarkdown(view);
      popover(anchor || $('btn-share-thread'), {
        align: 'end',
        items: [
          {
            label: tr('复制为 Markdown'),
            icon: 'copy',
            onClick: () => {
              api.copy(md);
              toast(tr('已复制 Markdown 到剪贴板'));
            }
          },
          {
            label: tr('复制为纯文本'),
            icon: 'file',
            onClick: () => {
              api.copy(md.replace(/^#{1,6}\s*/gm, '').replace(/```[a-z]*\n?/g, '').replace(/^>\s?/gm, ''));
              toast(tr('已复制纯文本到剪贴板'));
            }
          }
        ]
      });
    }

    return { shareThread };
  };
})();
