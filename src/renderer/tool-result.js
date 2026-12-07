'use strict';

/*
 * Tool results are not always plain text. Screen tools return an image content
 * block (often wrapped in a JSON string), and the transcript used to print the
 * whole base64 payload as the "result". This extracts image blocks and the
 * human-readable summary, leaving the raw JSON to the caller only when there is
 * no picture.
 *
 * Pure functions, no DOM: the same file runs in the page and in the tests.
 */
(function (root) {
  const isImageMime = (mime) => /^image\//i.test(String(mime || ''));
  const isDataImage = (s) => /^data:image\/[^;]+;base64,/i.test(String(s || ''));

  function imageSrc(value) {
    if (!value || typeof value !== 'object') return '';
    if (typeof value.url === 'string' && (isDataImage(value.url) || /^https?:\/\//i.test(value.url))) return value.url;
    if (typeof value.data !== 'string' || !value.data) return '';
    if (isDataImage(value.data)) return value.data;
    const mime = isImageMime(value.mimeType) ? value.mimeType : 'image/png';
    return `data:${mime};base64,${value.data}`;
  }

  /**
   * @param {*} value a result object, its content array, or a JSON string
   * @param {Array<{src:string,mimeType?:string}>} images
   * @param {string[]} texts
   * @param {Set<string>} seen
   * @param {Set<string>} seenText
   * @param {number} depth
   */
  function walk(value, images, texts, seen, seenText, depth) {
    if (value == null || depth > 8) return;
    if (typeof value === 'string') {
      const s = value.trim();
      if (!s) return;
      if (s.startsWith('{') || s.startsWith('[')) {
        try {
          walk(JSON.parse(s), images, texts, seen, seenText, depth + 1);
          return;
        } catch (_) {}
      }
      if (isDataImage(s)) {
        if (!seen.has(s)) { seen.add(s); images.push({ src: s }); }
        return;
      }
      // A bare base64 blob is image bytes, not a result to read. Printing it
      // was the original bug; skip it instead of adding another wall of text.
      if (s.length > 2000 && /^[A-Za-z0-9+/=\s]+$/.test(s)) return;
      if (!seenText.has(s)) { seenText.add(s); texts.push(s); }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item, images, texts, seen, seenText, depth + 1);
      return;
    }
    if (typeof value !== 'object') return;

    if (value.type === 'image') {
      const src = imageSrc(value);
      if (src && !seen.has(src)) { seen.add(src); images.push({ src, mimeType: value.mimeType || undefined }); }
      return;
    }
    if (value.type === 'text') {
      walk(value.text, images, texts, seen, seenText, depth + 1);
      return;
    }
    if (value.type === 'content') {
      walk(value.content, images, texts, seen, seenText, depth + 1);
      return;
    }

    if (value.content !== undefined) walk(value.content, images, texts, seen, seenText, depth + 1);
    if (value.structuredContent !== undefined) walk(value.structuredContent, images, texts, seen, seenText, depth + 1);
    if (value.images !== undefined) walk(value.images, images, texts, seen, seenText, depth + 1);
    if (value.text !== undefined) walk(value.text, images, texts, seen, seenText, depth + 1);
    if (value.data !== undefined && isImageMime(value.mimeType)) {
      const src = imageSrc(value);
      if (src && !seen.has(src)) { seen.add(src); images.push({ src, mimeType: value.mimeType }); }
    }
  }

  /** Split a tool result into displayable images and readable text. */
  function fromResult(result) {
    const images = [];
    const texts = [];
    const seen = new Set();
    const seenText = new Set();
    if (result && typeof result === 'object' && result.content !== undefined) {
      walk(result.content, images, texts, seen, seenText, 0);
      if (result.structuredContent !== undefined) walk(result.structuredContent, images, texts, seen, seenText, 0);
    } else {
      walk(result, images, texts, seen, seenText, 0);
    }
    return { images, text: texts.join('\n').trim() };
  }

  const api = { fromResult, imageSrc };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ToolResult = api;
})(typeof window !== 'undefined' ? window : globalThis);
