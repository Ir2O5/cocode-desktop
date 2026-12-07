'use strict';

/*
 * GPT web replies carry ChatGPT's private-use citation markers:
 * U+E200 "cite" U+E202 turn<id>view<id> U+E201. They are routing metadata,
 * not answer text, and used to reach the user as "cite turn471145view0".
 */

const assert = require('assert');
const { strip, cleanValue, fixStream } = require('../src/main/account/citation.cjs');

const OPEN = '\ue200';
const SEP = '\ue202';
const CLOSE = '\ue201';
const marker = (n) => `${OPEN}cite${SEP}turn${n}view0${CLOSE}`;

function through(stream, chunks) {
  return new Promise((resolve, reject) => {
    const out = [];
    stream.on('data', (c) => out.push(c));
    stream.on('error', reject);
    stream.on('end', () => resolve(Buffer.concat(out).toString('utf8')));
    for (const chunk of chunks) stream.write(chunk);
    stream.end();
  });
}

(async () => {
  assert.strictEqual(strip(`前文${marker(747746)}后文`), '前文后文');
  assert.strictEqual(strip(`${marker(1)}${marker(2)}`), '');
  assert.strictEqual(strip('普通回答'), '普通回答');

  const payload = { type: 'response.output_text.delta', delta: `答案${marker(7)}`, index: 0 };
  assert.deepStrictEqual(cleanValue(payload), { type: 'response.output_text.delta', delta: '答案', index: 0 });
  const clean = { type: 'response.output_text.delta', delta: '答案' };
  assert.strictEqual(cleanValue(clean), clean, 'untouched payload keeps its identity');

  const data = JSON.stringify({ type: 'response.output_text.delta', delta: `答案${marker(9)}` });
  const events = `event: response.output_text.delta\ndata: ${data}\n\n`;
  const out = await through(fixStream(), [events.slice(0, 17), events.slice(17, 45), events.slice(45)]);
  assert.ok(!out.includes(OPEN), `marker leaked: ${JSON.stringify(out)}`);
  assert.ok(out.includes('答案'), out);
  assert.ok(out.includes('event: response.output_text.delta'), out);

  const untouched = 'event: response.created\ndata: {"type":"response.created"}\n\n';
  assert.strictEqual(await through(fixStream(), [untouched]), untouched);

  console.log('citation: 6 passed, 0 failed');
})().catch((err) => {
  console.error(`citation: FAIL ${err.message}`);
  process.exit(1);
});
