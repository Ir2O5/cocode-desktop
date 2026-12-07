'use strict';

const CFB = require('cfb');

// [MS-PPT]: read the current persist directory (not obsolete saves still in
// the stream), then follow the slide list in presentation order.
const RT = {
  document: 1000, slide: 1006, notes: 1008, notesAtom: 1009, persist: 1011,
  textChars: 4000, textBytes: 4008, list: 4080, userEdit: 4085,
  currentUser: 4086, directory: 6002, textbox: 0xf00d
};

function invalid() {
  throw new Error('PowerPoint 文档记录损坏，或不是受支持的 PowerPoint 97–2003 格式');
}

function record(data, at, limit = data.length) {
  if (!Number.isInteger(at) || at < 0 || at + 8 > limit) invalid();
  const flags = data.readUInt16LE(at);
  const start = at + 8;
  const end = start + data.readUInt32LE(at + 4);
  if (end > limit) invalid();
  return { type: data.readUInt16LE(at + 2), ver: flags & 15, instance: flags >>> 4, start, end };
}

function* children(data, parent) {
  for (let at = parent.start; at < parent.end;) {
    const child = record(data, at, parent.end);
    yield child;
    at = child.end;
  }
}

function expect(r, type, size = 0) {
  if (r.type !== type || r.end - r.start < size) invalid();
  return r;
}

function atomText(data, r) {
  if (r.type !== RT.textChars && r.type !== RT.textBytes) return '';
  // TextBytesAtom stores the low bytes of UTF-16 (not a legacy code page).
  if (r.type === RT.textChars && (r.end - r.start) % 2) invalid();
  return data.toString(r.type === RT.textChars ? 'utf16le' : 'latin1', r.start, r.end)
    .replace(/\r\n?|[\v\f]/g, '\n').replace(/\0/g, '').trim();
}

function shapeText(data, parent, depth = 0) {
  if (depth >= 64) invalid();
  const text = [];
  for (const r of children(data, parent)) {
    if (r.type === RT.textChars || r.type === RT.textBytes) {
      const value = atomText(data, r);
      if (value) text.push(value);
    } else if (r.ver === 15 || r.type === RT.textbox) {
      for (const value of shapeText(data, r, depth + 1)) text.push(value);
    }
  }
  return text;
}

function slideList(data, list) {
  const entries = [];
  let entry;
  if (!list) return entries;
  for (const r of children(data, list)) {
    if (r.type === RT.persist) {
      expect(r, RT.persist, 16);
      entry = { persistId: data.readUInt32LE(r.start), slideId: data.readUInt32LE(r.start + 12), text: [] };
      entries.push(entry);
    } else if (entry) {
      const text = atomText(data, r);
      if (text) entry.text.push(text);
    }
  }
  return entries;
}

function readLegacyPpt(bytes) {
  if (bytes.subarray(0, 8).toString('hex') !== 'd0cf11e0a1b11ae1') invalid();
  const file = CFB.read(bytes, { type: 'buffer' });
  const data = CFB.find(file, '/PowerPoint Document')?.content;
  const current = CFB.find(file, '/Current User')?.content;
  if (!data || !current) invalid();
  const user = expect(record(current, 0), RT.currentUser, 12);
  const token = current.readUInt32LE(user.start + 4);
  if (token === 0xf3d1c4df) throw new Error('这份 .ppt 已加密，请先在本地解锁');
  if (token !== 0xe391c05f) invalid();

  const offsets = new Map();
  let at = current.readUInt32LE(user.start + 8);
  let docId;
  while (at) {
    const edit = expect(record(data, at), RT.userEdit, 28);
    docId ??= data.readUInt32LE(edit.start + 16);
    const dirOffset = data.readUInt32LE(edit.start + 12);
    if (dirOffset >= at) invalid();
    const dir = expect(record(data, dirOffset), RT.directory);
    for (let p = dir.start; p < dir.end;) {
      if (p + 4 > dir.end) invalid();
      const entry = data.readUInt32LE(p);
      const first = entry & 0xfffff;
      const count = entry >>> 20;
      p += 4;
      if (!count || p + 4 * count > dir.end) invalid();
      for (let i = 0; i < count; i++, p += 4) {
        if (!offsets.has(first + i)) offsets.set(first + i, data.readUInt32LE(p));
      }
    }
    const prev = data.readUInt32LE(edit.start + 8);
    if (prev >= at) invalid();
    at = prev;
  }

  const doc = expect(record(data, offsets.get(docId)), RT.document);
  const lists = [...children(data, doc)].filter((r) => r.type === RT.list);
  const notesBySlide = new Map();
  for (const entry of slideList(data, lists.find((r) => r.instance === 2))) {
    const notes = expect(record(data, offsets.get(entry.persistId)), RT.notes);
    const atom = [...children(data, notes)].find((r) => r.type === RT.notesAtom);
    if (!atom) continue;
    expect(atom, RT.notesAtom, 4);
    notesBySlide.set(data.readUInt32LE(atom.start), [...entry.text, ...shapeText(data, notes)]);
  }
  return slideList(data, lists.find((r) => r.instance === 0)).map((entry) => {
    const slide = expect(record(data, offsets.get(entry.persistId)), RT.slide);
    return {
      text: [...entry.text, ...shapeText(data, slide)],
      notes: (notesBySlide.get(entry.slideId) || []).filter((value) => !/^\d+$/.test(value))
    };
  });
}

module.exports = { readLegacyPpt };
