'use strict';

const { StringDecoder } = require('string_decoder');
const { createHash } = require('crypto');
const { performance } = require('perf_hooks');

const MAX_EVENT = 64 * 1024;
const MAX_BLOCKS = 128;
const TYPES = new Set(['text', 'thinking', 'redacted_thinking', 'tool_use']);

// Observe, never transform. Signatures are opaque; no classification may depend
// on their bytes. Only types, lengths and text fingerprints leave this parser.
class AnthropicTrace {
  constructor({ now = () => performance.now(), startedAt = now() } = {}) {
    this.elapsed = () => Math.round(now() - startedAt);
    this.first = { thinkingMs: null, textMs: null, toolMs: null };
    this.decoder = new StringDecoder('utf8');
    this.line = '';
    this.lineHasContent = false;
    this.data = '';
    this.eventSize = 0;
    this.skipping = false;
    this.active = new Map();
    this.blocks = [];
    this.parseErrors = 0;
    this.droppedEvents = 0;
    this.droppedBlocks = 0;
    this.result = null;
  }

  write(chunk) {
    if (this.result) return;
    const text = this.decoder.write(chunk);
    let start = 0;
    for (let i = 0; i < text.length; i++) {
      if (text[i] !== '\n') continue;
      this._line(text.slice(start, i), true);
      start = i + 1;
    }
    this._line(text.slice(start), false);
  }

  _line(piece, complete) {
    this.eventSize += piece.length + (complete ? 1 : 0);
    this.lineHasContent ||= piece.replace(/\r$/, '').length > 0;
    if (this.eventSize > MAX_EVENT && !this.skipping) {
      this.skipping = true;
      this.droppedEvents++;
      this.line = '';
      this.data = '';
    }
    if (!this.skipping) this.line += piece;
    if (!complete) return;
    const line = this.line.replace(/\r$/, '');
    // A discarded line still needs its real length to distinguish an event
    // boundary from a newline inside an oversized JSON data line.
    const blank = !this.lineHasContent;
    this.lineHasContent = false;
    if (blank) {
      if (!this.skipping && this.data) this._event();
      this.data = '';
      this.eventSize = 0;
      this.skipping = false;
    } else if (!this.skipping && line.startsWith('data:')) {
      this.data += (this.data ? '\n' : '') + line.slice(5).replace(/^ /, '');
    }
    this.line = '';
  }

  _event() {
    if (this.data === '[DONE]') return;
    let e;
    try { e = JSON.parse(this.data); } catch (_) { this.parseErrors++; return; }
    if (!e || typeof e !== 'object') return;
    if (e.type === 'message_start') this.active.clear();
    if (!Number.isSafeInteger(e.index) || e.index < 0) return;
    if (e.type === 'content_block_start') {
      if (this.blocks.length >= MAX_BLOCKS) {
        this.droppedBlocks++;
        this.active.delete(e.index);
        return;
      }
      const rawType = e.content_block?.type;
      const type = TYPES.has(rawType) ? rawType : 'other';
      const block = { index: e.index, type, chars: 0, hash: createHash('sha256'), mismatches: 0 };
      this.blocks.push(block);
      this.active.set(e.index, block);
      const initial = type === 'thinking' ? e.content_block.thinking : type === 'text' ? e.content_block.text : null;
      this._text(block, initial);
      if (type === 'tool_use') this.first.toolMs ??= this.elapsed();
    } else if (e.type === 'content_block_delta') {
      const block = this.active.get(e.index);
      const d = e.delta;
      if (!block || !d) return;
      if (d.type === 'thinking_delta' || d.type === 'text_delta') {
        const type = d.type === 'thinking_delta' ? 'thinking' : 'text';
        if (block.type !== type) block.mismatches++;
        this._text(block, type === 'thinking' ? d.thinking : d.text, type);
      }
    } else if (e.type === 'content_block_stop') {
      this.active.delete(e.index);
    }
  }

  _text(block, text, type = block.type) {
    if (typeof text !== 'string') return;
    // An isolated replacement character can precede thoughts or tool work.
    // Keep its fingerprint for diagnosis, but it is not the first reply.
    const visible = type === 'text' ? /[^\s\uFFFD]/u.test(text) : Boolean(text.trim());
    if (type === block.type && visible) this.first[`${type}Ms`] ??= this.elapsed();
    block.chars += text.length;
    block.hash.update(text);
  }

  finish() {
    if (!this.result) {
      this.result = {
        blocks: this.blocks.map((b) => ({
          index: b.index, type: b.type, chars: b.chars,
          sha256: b.hash.digest('hex'), mismatches: b.mismatches
        })),
        first: this.first,
        parseErrors: this.parseErrors, droppedEvents: this.droppedEvents, droppedBlocks: this.droppedBlocks,
        incomplete: Boolean(this.eventSize || this.line || this.data || this.decoder.lastNeed)
      };
      this.active.clear();
      this.line = '';
      this.data = '';
    }
    return this.result;
  }
}

module.exports = { AnthropicTrace };
