'use strict';

/*
 * Quoted replies: the on-screen quote cards and the plain-text preamble the
 * model receives have to agree exactly, including after a thread is reloaded
 * from disk. Both halves therefore live here as pure functions.
 *
 * Shape sent to the model:
 *
 *   用户引用（第 1 段）：
 *   “selected reply text”
 *   用户引用（第 2 段）：
 *   “another passage”
 *   说明：what the user typed
 *
 * The heading is kept in Chinese on purpose: it is model-facing text, not UI.
 * The UI labels themselves are translated.
 */
(function () {
  const HEAD = /^用户引用（第 (\d+) 段）：[ \t]*\n/;
  const NEXT_HEAD = '\n用户引用（第 ';
  const NOTE = '\n说明：';
  const FILE_HEAD = /^来源文件：("(?:[^"\\]|\\.)*") · (\d+)\n“/;

  function textOf(quote) {
    const value = typeof quote === 'string' ? quote : (quote && quote.text);
    const text = String(value == null ? '' : value);
    return quote?.file && text.trim() ? text : text.trim();
  }

  /** Wrap the user's message with the passages they quoted, if any. */
  function format(text, quotes) {
    const list = (quotes || []).map((quote) => ({ text: textOf(quote), file: quote?.file })).filter((quote) => quote.text);
    if (!list.length) return text || '';
    const blocks = list.map(({ text: passage, file }, index) => `用户引用（第 ${index + 1} 段）：\n${file ? `来源文件：${JSON.stringify(file)} · ${passage.length}\n` : ''}“${passage}”`);
    return `${blocks.join('\n')}${NOTE}${text || ''}`;
  }

  /** A file quote carries its origin; legacy conversation quotes stay strings. */
  function parse(raw) {
    const source = String(raw || '');
    if (!source.startsWith('用户引用（第 1 段）：')) return { quotes: [], text: source };
    const quotes = [];
    let cursor = 0;
    let noteAt = -1;
    while (true) {
      const head = HEAD.exec(source.slice(cursor));
      if (!head) break;
      const bodyStart = cursor + head[0].length;
      const origin = FILE_HEAD.exec(source.slice(bodyStart));
      if (origin) {
        try {
          const file = JSON.parse(origin[1]);
          const start = bodyStart + origin[0].length;
          const end = start + Number(origin[2]);
          const text = source.slice(start, end);
          if (file && text.trim() && source[end] === '”') {
            quotes.push({ file, text });
            if (source.startsWith(NOTE, end + 1)) { noteAt = end + 1; break; }
            cursor = end + 2;
            continue;
          }
        } catch (_) { /* Fall back to the existing plain quote shape. */ }
      }
      const nextHead = source.indexOf(NEXT_HEAD, bodyStart);
      const note = source.indexOf(NOTE, bodyStart);
      if (note >= 0 && (nextHead < 0 || note < nextHead)) {
        const body = clean(source.slice(bodyStart, note));
        if (body) quotes.push(body);
        noteAt = note;
        break;
      }
      if (nextHead < 0) break;
      const body = clean(source.slice(bodyStart, nextHead));
      if (body) quotes.push(body);
      cursor = nextHead + 1;
    }
    if (noteAt < 0 || !quotes.length) return { quotes: [], text: source };
    return { quotes, text: source.slice(noteAt + NOTE.length) };
  }

  function clean(body) {
    let value = String(body).trim();
    if (value.startsWith('“')) value = value.slice(1);
    if (value.endsWith('”')) value = value.slice(0, -1);
    return value.trim();
  }

  window.QuoteText = { format, parse };
})();
