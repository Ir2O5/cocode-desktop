'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createMobileFiles, projectFileLink } = require('../src/main/mobile-files.cjs');
const { pathToFileURL } = require('node:url');
const { PREVIEW_LIMIT } = require('../src/main/mobile-files.cjs');

test('file transfer is bounded to a project, owner and version; never overwrites', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cocode-mobile-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const project = path.join(dir, 'project');
  await fs.mkdir(project);
  await fs.writeFile(path.join(dir, 'outside.txt'), 'not part of the project');
  await fs.symlink(dir, path.join(project, 'shortcut'), 'dir');
  await fs.symlink(path.join(dir, 'outside.txt'), path.join(project, 'linked.txt'));
  let permissionMode = 'default';
  const files = createMobileFiles({ projects: () => [{ id: 'p1', path: project }], settings: () => ({ permissionMode }) });
  const payload = { projectId: 'p1', name: '结果.bin', parts: [] };
  const content = Buffer.alloc(36_000, 0xE4);
  let { id, chunk } = await files('file_upload_start', { ...payload, size: content.length }, 'phone-A');
  await assert.rejects(files('file_upload_finish', { id }, 'phone-B'), /失效/);
  await assert.rejects(files('file_upload_finish', { id }, 'phone-A'), /没有传完/);
  for (let offset = 0; offset < content.length; offset += chunk) {
    await files('file_upload_chunk', { id, offset, content: content.subarray(offset, offset + chunk).toString('base64') }, 'phone-A');
  }
  await files('file_upload_finish', { id }, 'phone-A');
  assert.deepEqual(await fs.readFile(path.join(project, payload.name)), content);
  const first = await files('file_download', { ...payload, offset: 0 }, 'phone-A');
  const last = await files('file_download', { ...payload, offset: first.next, version: first.version }, 'phone-A');
  assert.deepEqual(Buffer.concat([first, last].map((piece) => Buffer.from(piece.content, 'base64'))), content);
  await assert.rejects(files('file_download', { ...payload, offset: first.next, version: 'stale' }), /文件已变更/);
  const listed = (await files('files_list', payload)).items;
  assert.deepEqual(listed.map(({ updatedAt, ...entry }) => entry), [{ name: payload.name, directory: false, size: content.length }]);
  assert.ok(listed[0].updatedAt > 0);
  await assert.rejects(files('file_download', { ...payload, offset: 0, name: 'linked.txt' }), /无法访问/);
  await assert.rejects(files('files_list', { ...payload, parts: ['shortcut'] }), /普通文件夹/);
  await assert.rejects(files('files_list', { ...payload, parts: ['..'] }), /路径无效/);
  await assert.rejects(files('file_upload_start', { ...payload, size: 0 }, 'phone-A'), { code: 'file_exists' });
  const race = { ...payload, name: '后来出现.txt', size: 0 };
  ({ id } = await files('file_upload_start', race, 'phone-A'));
  await fs.writeFile(path.join(project, race.name), '原件');
  await assert.rejects(files('file_upload_finish', { id }, 'phone-A'), /不会覆盖/);
  await files('file_upload_cancel', { id }, 'phone-A');
  assert.equal(await fs.readFile(path.join(project, race.name), 'utf8'), '原件');
  permissionMode = 'readOnly';
  assert.equal((await files('files_list', payload)).canUpload, false);
  await assert.rejects(files('file_upload_start', { ...payload, size: 0 }), /只读/);
});

test('concurrent keep-both uploads never replace a file and only report committed names', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cocode-keep-both-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const events = [];
  const files = createMobileFiles({ projects: () => [{ id: 'p', path: root }], settings: () => ({}),
    onUploaded: event => events.push(event) });
  await fs.writeFile(path.join(root, '报告.md'), 'original');
  const params = { projectId: 'p', name: '报告.md', size: 1, keepBoth: true };
  await Promise.all(['A', 'B'].map(async client => {
    const { id } = await files('file_upload_start', params, client);
    await files('file_upload_chunk', { id, offset: 0, content: Buffer.from(client).toString('base64') }, client);
    const { name } = await files('file_upload_finish', { id }, client);
    assert.equal(await fs.readFile(path.join(root, name), 'utf8'), client);
  }));
  assert.deepEqual(events.map(e => e.name).sort(), ['报告 (1).md', '报告 (2).md']);
  assert.ok(events.every(e => e.projectId === 'p' && e.root === root && e.parts.length === 0 && e.path === path.join(root, e.name)));
  assert.equal(await fs.readFile(path.join(root, params.name), 'utf8'), 'original');
});

test('acknowledged progress renews the idle deadline; resume is bound to owner, file and project', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cocode-idle-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const files = createMobileFiles({ projects: () => [{ id: 'p', path: root }, { id: 'other', path: root }], settings: () => ({}) });
  const params = { projectId: 'p', name: '慢速.dat', size: 3 };
  const { id } = await files('file_upload_start', params, 'phone');
  t.mock.timers.tick(299_000);
  await files('file_upload_chunk', { id, offset: 0, content: 'YQ==' }, 'phone');
  t.mock.timers.tick(2_000);
  const resume = { ...params, resumeId: id };
  for (const [payload, client] of [[resume, 'other'], [{ ...resume, name: 'other.txt' }, 'phone'],
    [{ ...resume, projectId: 'other' }, 'phone'], [{ ...resume, size: 9 }, 'phone']]) {
    await assert.rejects(files('file_upload_start', payload, client), { code: 'file_expired' });
  }
  assert.equal((await files('file_upload_start', resume, 'phone')).next, 1);
  t.mock.timers.tick(298_001);
  await assert.rejects(files('file_upload_start', resume, 'phone'), { code: 'file_expired' });
  assert.ok(!(await fs.readdir(root)).includes(params.name));
});

test('reply file paths stay in their own project, including encoded paths and line numbers', () => {
  const projects = [{ id: 'p', path: '/fixture/work' }, { id: 'other', path: '/fixture/private' }];
  const cwd = '/fixture/work/docs';
  const target = { projectId: 'p', parts: ['docs'], name: '设计 稿.md' };
  assert.deepEqual(projectFileLink('./设计%20稿.md#L4-L9', cwd, projects), target);
  assert.deepEqual(projectFileLink(`${pathToFileURL('/fixture/work/docs/设计 稿.md')}#L10`, cwd, projects), target);
  assert.throws(() => projectFileLink('/fixture/private/report.txt', cwd, projects), /项目内/);
  assert.throws(() => projectFileLink('%2e%2e/message.txt', cwd, projects), /项目内/);
  assert.throws(() => projectFileLink('https://other.example/report.txt', cwd, projects), /项目内/);
});

test('additional project roots are browsable and the directory listing can be paged without duplicates', async (t) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'cocode-project-roots-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const main = path.join(temp, 'main');
  const extra = path.join(temp, 'shared assets');
  await Promise.all([fs.mkdir(main), fs.mkdir(extra)]);
  const names = Array.from({ length: 170 }, (_, i) => `文件${String(i).padStart(3, '0')}.txt`);
  await Promise.all(names.map((name) => fs.writeFile(path.join(extra, name), name)));
  const projects = [{ id: 'p', path: main, folders: [extra] }];
  const files = createMobileFiles({ projects: () => projects, settings: () => ({}) });
  const args = { projectId: 'p', root: extra };
  const first = await files('files_list', args);
  assert.deepEqual(first.roots, [main, extra]);
  assert.ok(first.next);
  const last = await files('files_list', { ...args, after: first.next });
  assert.equal(last.next, undefined);
  assert.deepEqual([...first.items, ...last.items].map((item) => item.name), names);
  const target = projectFileLink(names[0], extra, projects);
  assert.deepEqual(target, { ...args, name: names[0], parts: [] });
  assert.equal(Buffer.from((await files('file_download', { ...target, offset: 0 })).content, 'base64').toString(), names[0]);
  await assert.rejects(files('files_list', { ...args, root: temp }), /登记的项目文件夹/);
});

test('the 50 MiB preview boundary does not prevent larger files from downloading', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cocode-large-file-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const name = '文件.pdf';
  const actual = path.join(root, name);
  await fs.writeFile(actual, '%PDF-fixture');
  await fs.truncate(actual, PREVIEW_LIMIT);
  const files = createMobileFiles({ projects: () => [{ id: 'test', path: root }], settings: () => ({}),
    preview: async ({ read, page }) => ({ kind: 'fixture', text: (await read(12)).toString(), page }) });
  const target = { projectId: 'test', name };
  const onLimit = await files('file_stat', target);
  assert.equal(onLimit.size, 50 * 1024 * 1024);
  assert.equal((await files('file_preview', { ...target, page: 2, version: onLimit.version })).text, '%PDF-fixture');
  await fs.truncate(actual, PREVIEW_LIMIT + 10);
  const larger = await files('file_stat', target);
  assert.deepEqual(await files('file_preview', { ...target, page: 1, version: larger.version }), { kind: 'too-large' });
  await assert.rejects(files('file_download', { ...target, offset: 0, version: onLimit.version }), /已变更/);
  const head = await files('file_download', { ...target, offset: 0, version: larger.version, chunk: larger.chunk });
  assert.equal(head.next, 512 * 1024);
  const tail = await files('file_download', { ...target, offset: PREVIEW_LIMIT, version: larger.version, chunk: larger.chunk });
  assert.equal(tail.next, larger.size);
  assert.equal(Buffer.from(tail.content, 'base64').length, 10);
});
