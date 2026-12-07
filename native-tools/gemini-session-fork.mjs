// Shipped beside the pinned Gemini CLI. The JSONL recorder also writes patches,
// rewinds and replacements: truncating today's reconstructed message array is
// not equivalent to restoring what the model knew when a turn ended.
import { createReadStream } from 'node:fs';
import { open, link, unlink, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';

export function markForkBoundary(recorder) {
  if (!recorder?.getConversationFilePath() || !Array.isArray(recorder.messageOrder)) return;
  const id = recorder.messageOrder.at(-1) ?? null;
  recorder.appendRecord({ $cocodeForkAfter: id });
  // The upstream recorder disables itself on ENOSPC.
  if (recorder.getConversationFilePath()) return id;
}

async function* prefixRecords(source, after) {
  if (after === null) return;
  if (source.sessionPath.endsWith('.json')) {
    if (after !== undefined) throw new Error('This legacy Gemini recording has no checkpoint for that turn.');
    yield* source.sessionData.messages;
    return;
  }

  const size = (await stat(source.sessionPath)).size;
  if (!size) throw new Error('Empty Gemini session recording.');
  const stream = createReadStream(source.sessionPath, { end: size - 1, encoding: 'utf8' });
  const input = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of input) {
      if (!line.trim()) continue;
      const row = JSON.parse(line);
      if (Object.hasOwn(row, '$cocodeForkAfter')) {
        yield { $cocodeForkAfter: row.$cocodeForkAfter };
        if (after !== undefined && row.$cocodeForkAfter === after) return;
      } else if (typeof row.id === 'string' || row.$patch || typeof row.$rewindTo === 'string') {
        yield row;
      } else if (Array.isArray(row.$set?.messages) || Array.isArray(row.messages)) {
        // Keep journal operations, never clone the parent's mutable metadata
        // (session ID, scratchpad, summary, directories or old counters).
        yield { $set: { messages: row.$set?.messages ?? row.messages } };
      }
    }
    if (after !== undefined) throw new Error('The requested Gemini turn checkpoint was not found.');
  } finally {
    input.close();
    stream.destroy();
  }
}

export async function createForkRecording(source, after) {
  const sessionId = randomUUID();
  const time = new Date().toISOString();
  const dir = dirname(source.sessionPath);
  const filePath = join(dir, `session-${time.slice(0, 16).replace(/:/g, '-')}-${sessionId.slice(0, 8)}.jsonl`);
  const tmp = join(dir, `.fork-${sessionId}.tmp`);
  const fd = await open(tmp, 'wx', 0o600);
  try {
    let batch = JSON.stringify({
      sessionId, projectHash: source.sessionData.projectHash, kind: 'main',
      startTime: time, lastUpdated: time
    }) + '\n';
    for await (const record of prefixRecords(source, after)) {
      batch += JSON.stringify(record) + '\n';
      if (batch.length >= 128 * 1024) {
        await fd.writeFile(batch);
        batch = '';
      }
    }
    if (batch) await fd.writeFile(batch);
    await fd.sync();
    await fd.close();
    // Atomic publication without overwriting even a colliding short ID.
    await link(tmp, filePath);
    return { sessionId, filePath };
  } finally {
    await fd.close();
    await unlink(tmp);
  }
}
