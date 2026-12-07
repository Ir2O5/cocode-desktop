const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

test('native fork preserves the journal as of the checkpoint, including later-edited messages', async (t) => {
  const { createForkRecording } = await import('../native-tools/gemini-session-fork.mjs');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cocode-fork-journal-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const source = { sessionPath: path.join(dir, 'parent.jsonl'), sessionData: { projectHash: 'project' } };
  const kept = [
    { id: 'request', type: 'user', content: 'before' },
    { id: 'response', type: 'gemini', content: 'original answer' },
    { $patch: { id: 'response', content: 'selected answer' } },
    { $cocodeForkAfter: 'response' }
  ];
  const meta = { sessionId: 'parent', projectHash: 'project', summary: 'parent summary' };
  const rows = [meta, ...kept, { $set: { memoryScratchpad: 'future scratchpad' } },
    { $patch: { id: 'response', content: 'future edit' } }, { $rewindTo: 'request' }];
  const input = rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
  await fs.writeFile(source.sessionPath, input);
  const read = async (child) => (await fs.readFile(child.filePath, 'utf8')).trim().split('\n').map(JSON.parse);
  const fork = await createForkRecording(source, 'response');
  const [header, ...prefix] = await read(fork);
  assert.equal(header.sessionId, fork.sessionId);
  assert.equal(header.projectHash, meta.projectHash);
  assert.ok(!Object.hasOwn(header, 'summary'));
  assert.deepEqual(prefix, kept);
  const childPrefix = await createForkRecording({ sessionPath: fork.filePath, sessionData: header }, 'response');
  assert.deepEqual((await read(childPrefix)).slice(1), kept);
  const tip = await read(await createForkRecording(source, undefined));
  assert.deepEqual(tip.slice(1), [...kept, ...rows.slice(-2)]);
  assert.equal((await read(await createForkRecording(source, null))).length, 1);
  const before = await fs.readdir(dir);
  await assert.rejects(createForkRecording(source, 'missing'), /checkpoint/);
  assert.deepEqual(await fs.readdir(dir), before);
  assert.equal(await fs.readFile(source.sessionPath, 'utf8'), input);
});
