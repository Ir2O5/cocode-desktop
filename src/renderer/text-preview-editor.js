'use strict';

(function () {
  async function open(host, { file, api, draft, onChange, onSaved, onClose }) {
    const { h, toast, dialog } = window.UI;
    const tr = window.I18N.t;
    if (!window.TextEditorRuntime) throw new Error(tr('内置代码编辑器组件未加载'));
    const original = draft || await api.preview.text(file);
    if (!host.isConnected || host.querySelector('.text-preview-editor')) return null;
    let baseline = original.text;
    let revision = original.revision;
    let value = original.value ?? baseline;
    let busy = false;
    let destroyed = false;
    let editor;
    const source = h('div.text-editor-source', { 'data-preview-source': file });
    const status = h('span.text-editor-status', { role: 'status' });
    const saveButton = h('button.btn.primary.small', { type: 'button', text: tr('保存'), onclick: () => save() });
    const back = h('button.btn.small', { type: 'button', text: tr('返回预览'), onclick: () => close() });
    const bar = h('div.text-editor-toolbar', null, status, back, saveButton);
    const panel = h('div.text-preview-editor', null, bar, source);
    const dirty = () => value !== baseline;
    const snapshot = () => dirty() ? { text: baseline, revision, value } : null;
    function sync() {
      saveButton.disabled = busy || !dirty();
      back.disabled = busy;
      status.textContent = busy ? tr('正在保存…') : dirty() ? tr('有未保存的修改') : tr('所有修改已保存');
    }
    async function save() {
      if (busy || !dirty()) return;
      const text = value;
      busy = true;
      sync();
      try {
        const result = await api.preview.saveText(file, { text, revision });
        baseline = text;
        revision = result.revision;
        if (!destroyed) editor.baseline(text);
        onChange?.(snapshot());
        onSaved?.(text);
      } catch (err) {
        toast(err.message, { kind: 'error' });
      } finally {
        busy = false;
        if (!destroyed) sync();
      }
    }
    async function close() {
      if (busy) return;
      destroy();
      onClose?.();
    }
    function destroy() {
      if (destroyed) return;
      destroyed = true;
      editor.destroy();
      panel.remove();
    }
    host.appendChild(panel);
    editor = window.TextEditorRuntime.mount(source, { text: baseline, draft: value, file,
      onChange: (text) => { value = text; sync(); onChange?.(snapshot()); }, save });
    window.PreviewActions.registerEditor(source, editor);
    sync();
    editor.focus();
    return { close, destroy, dirty, save, snapshot, async confirmClose() {
      if (busy) return false;
      return !dirty() || Boolean(await dialog({ title: tr('放弃未保存的修改？'), body: file, confirmText: tr('放弃修改'), danger: true }));
    } };
  }

  window.TextPreviewEditor = { open };
})();
