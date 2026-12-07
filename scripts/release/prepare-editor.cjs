'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');

async function prepareEditor(root) {
  const { metafile } = await require('esbuild').build({
    absWorkingDir: root, entryPoints: ['scripts/release/text-editor-entry.mjs'],
    outfile: 'src/renderer/vendor/text-editor/editor.js',
    target: 'chrome130', globalName: 'TextEditorRuntime',
    format: 'iife', bundle: true, minify: true, legalComments: 'inline', metafile: true
  });
  const packages = new Set();
  for (const file of Object.keys(metafile.inputs)) {
    const modules = file.lastIndexOf('node_modules/');
    if (modules < 0) continue;
    const [name, sub] = file.slice(modules + 'node_modules/'.length).split('/');
    packages.add(path.resolve(root, file.slice(0, modules), 'node_modules', name, ...(name.startsWith('@') ? [sub] : [])));
  }
  const notices = await Promise.all([...packages].sort().map(async (dir) => {
    const meta = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf8'));
    const name = (await fs.readdir(dir)).find((entry) => /^licen[cs]e(?:\.(?:txt|md))?$/i.test(entry));
    if (!name) throw new Error(`Missing license for editor dependency ${meta.name}`);
    return `${meta.name} ${meta.version}\n${await fs.readFile(path.join(dir, name), 'utf8')}`;
  }));
  await fs.writeFile(path.join(root, 'src/renderer/vendor/text-editor/LICENSES.txt'), notices.join('\n\n'));
}

module.exports = { prepareEditor };
if (require.main === module) prepareEditor(path.resolve(__dirname, '../..')).catch((err) => { console.error(err.message); process.exitCode = 1; });
