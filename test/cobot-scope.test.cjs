'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cobot-guard-test-')));
const profile = path.join(dir, 'profile'), workspace = path.join(dir, 'project');
fs.mkdirSync(profile); fs.mkdirSync(workspace);
process.env.CODEX_AGENT_HOME = profile;
const { buildBotConfig } = require('../src/main/cobot-engine.cjs');
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('platform without confidential shell read-isolation retains approved directory and file tools', () => {
  const options = { endpoint: { apiKey: 'dummy', baseURL: 'localhost' }, model: 'fixture', policy: { mode: 'ask', rules: {} }, independentShell: false };
  const { permission } = buildBotConfig(options);
  assert.equal(permission.bash, 'deny');
  assert.equal(permission.read['*'], 'ask');
  assert.equal(permission.external_directory, 'ask');
  assert.equal(permission.edit, 'ask');
  assert.deepEqual(buildBotConfig({ ...options, privateReply: true }).permission, { '*': 'deny' });
});

test('receiving a refusal revokes subsequent interpreter calls in the same turn, without disabling approved document reads', async () => {
  const revoked = path.join(profile, 'revoked');
  Object.assign(process.env, { COCODE_COBOT_PROFILE: profile, COCODE_COBOT_WORKSPACE: workspace,
    COCODE_COBOT_SHELL_REVOCATION: revoked, COCODE_COBOT_SCOPED_SHELL: '1' });
  const guard = await (await import('../src/main/cobot-guard.mjs')).CoBotGuard();
  const before = guard['tool.execute.before'];
  fs.writeFileSync(revoked, '');
  await assert.rejects(before({ tool: 'bash', callID: 'blocked' }, { args: { command: 'ls' } }), /was denied/);
  await before({ tool: 'read' }, { args: { filePath: profile } });
  await assert.rejects(before({ tool: 'read' }, { args: { filePath: path.join(profile, 'cobot-policy.json') } }), /Blocked by CoBot/);
});

test('blocking other folders bounds file tools and the shell working directory', async () => {
  const other = path.join(dir, 'other-project');
  fs.mkdirSync(other);
  Object.assign(process.env, { COCODE_COBOT_PROFILE: profile, COCODE_COBOT_WORKSPACE: workspace,
    COCODE_COBOT_LOCAL_ONLY: '1', COCODE_COBOT_SCOPED_SHELL: '1', COCODE_COBOT_SHELL_REVOCATION: '' });
  const guard = await (await import('../src/main/cobot-guard.mjs?local-only')).CoBotGuard();
  const before = guard['tool.execute.before'];
  await before({ tool: 'read' }, { args: { filePath: workspace } });
  await assert.rejects(before({ tool: 'read' }, { args: { filePath: other } }), /outside the working folder/);
  await assert.rejects(before({ tool: 'edit' }, { args: { filePath: path.join(other, 'notes.txt') } }), /outside the working folder/);
  if (process.platform !== 'win32') {
    await assert.rejects(before({ tool: 'bash' }, { args: { workdir: other, command: 'pwd' } }), /outside the working folder/);
  }
});
