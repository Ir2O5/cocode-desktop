import { basicSetup } from 'codemirror';
import { EditorState } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { indentWithTab } from '@codemirror/commands';
import { HighlightStyle, StreamLanguage, syntaxHighlighting } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import { unifiedMergeView, getOriginalDoc, originalDocChangeEffect } from '@codemirror/merge';
import { cpp } from '@codemirror/lang-cpp';
import { java } from '@codemirror/lang-java';
import { json } from '@codemirror/lang-json';
import { python } from '@codemirror/lang-python';
import { html } from '@codemirror/lang-html';
import { javascript } from '@codemirror/lang-javascript';
import { css } from '@codemirror/lang-css';
import { xml } from '@codemirror/lang-xml';
import { markdown } from '@codemirror/lang-markdown';
import { rust } from '@codemirror/lang-rust';
import { sql } from '@codemirror/lang-sql';
import { yaml } from '@codemirror/lang-yaml';
import { go } from '@codemirror/legacy-modes/mode/go';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import { ruby } from '@codemirror/legacy-modes/mode/ruby';
import { toml } from '@codemirror/legacy-modes/mode/toml';
export { EditorView };

const languages = {
  c: cpp, cpp, cc: cpp, h: cpp, hpp: cpp, cxx: cpp, java, json, jsonc: json,
  py: python, pyw: python, html, htm: html, js: javascript, mjs: javascript, cjs: javascript,
  jsx: () => javascript({ jsx: true }), ts: () => javascript({ typescript: true }),
  tsx: () => javascript({ typescript: true, jsx: true }),
  css, xml, svg: xml, md: markdown, markdown, rs: rust, sql, yaml, yml: yaml,
  go: () => StreamLanguage.define(go), sh: () => StreamLanguage.define(shell), bash: () => StreamLanguage.define(shell),
  rb: () => StreamLanguage.define(ruby), toml: () => StreamLanguage.define(toml)
};
const syntax = syntaxHighlighting(HighlightStyle.define([
  { tag: [tags.keyword, tags.operatorKeyword], color: 'var(--editor-keyword)' },
  { tag: [tags.string, tags.regexp, tags.special(tags.string)], color: 'var(--editor-string)' },
  { tag: [tags.number, tags.bool, tags.null], color: 'var(--editor-number)' },
  { tag: [tags.typeName, tags.className, tags.tagName, tags.atom], color: 'var(--editor-type)' },
  { tag: [tags.comment, tags.meta], color: 'var(--text-3)', fontStyle: 'italic' },
  { tag: [tags.heading, tags.strong], fontWeight: '700' }
]));

export function mount(parent, { text, draft, file, onChange, save }) {
  const ext = file.split('.').pop().toLowerCase();
  const view = new EditorView({
    parent,
    doc: draft,
    extensions: [
      keymap.of([{ key: 'Mod-s', preventDefault: true, run: () => { save(); return true; } }, indentWithTab]),
      basicSetup, EditorState.tabSize.of(4), syntax, languages[ext]?.() || [],
      EditorView.contentAttributes.of({ 'aria-label': file, spellcheck: 'false' }),
      unifiedMergeView({ original: text, mergeControls: false, gutter: true, highlightChanges: true }),
      EditorView.updateListener.of((update) => { if (update.docChanged) onChange(update.state.doc.toString()); })
    ]
  });
  return {
    focus: () => view.focus(),
    destroy: () => view.destroy(),
    selection: () => view.state.selection.ranges.map((range) => view.state.sliceDoc(range.from, range.to)).filter(Boolean).join('\n'),
    baseline(value) {
      const original = EditorState.create({ doc: getOriginalDoc(view.state) });
      view.dispatch({ effects: originalDocChangeEffect(view.state, original.changes({ from: 0, to: original.doc.length, insert: value })) });
    }
  };
}
