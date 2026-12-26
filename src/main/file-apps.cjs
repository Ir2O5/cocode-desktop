'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const { createHash } = require('node:crypto');
const { t } = require('./i18n.cjs');
const filePaths = require('../shared/file-paths.js');
const looseFiles = require('./loose-files.cjs');
const exec = promisify(execFile);
const run = (file, args, env) => exec(file, args, { timeout: 5000, maxBuffer: 128 * 1024, windowsHide: true, env }).then(({ stdout }) => stdout);

const SCRIPT = /\.(?:app|command|tool|sh|zsh|bash|fish|exe|bat|cmd|com|ps1|vbs|js|jse|wsf|msi|scr|pkg|dmg|jar|scpt|applescript|workflow|desktop|appimage|run|bin|pyw?|rb|pl|php|vbe|reg|lnk|url)$/i;
const EDITOR = /^(?:visual studio code(?: - insiders)?|code(?: - insiders)?|cursor|windsurf|sublime text|bbedit|textedit|coteditor|notepad(?:\+\+)?|gedit|kate|mousepad|xed|geany|kedit|vim|gvim|emacs|nano)(?:\.exe|\.app)?$/i;
const MAC_LIST = `ObjC.import('AppKit');
function run(argv) {
  var ws = $.NSWorkspace.sharedWorkspace, url = $.NSURL.fileURLWithPath(argv[0]);
  if (!ws.respondsToSelector('URLsForApplicationsToOpenURL:')) return '[]';
  var all = ws.URLsForApplicationsToOpenURL(url), first = ws.URLForApplicationToOpenURL(url);
  var preferred = first.isNil() ? '' : ObjC.unwrap(first.path);
  var list = [];
  for (var i = 0; i < Number(all.count); i++) {
    var p = ObjC.unwrap(all.objectAtIndex(i).path);
    list.push({ path: p, name: ObjC.unwrap($.NSFileManager.defaultManager.displayNameAtPath(p)), default: p === preferred });
  }
  if (preferred && !list.some(function (row) { return row.default; })) list.unshift({ path: preferred, default: true });
  return JSON.stringify(list);
}`;

const WIN_LIST = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$ext = [IO.Path]::GetExtension($env:COCODE_OPEN_FILE)
if (!$ext) { '[]'; exit }
$base = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\$ext"
$class = 'Registry::HKEY_CLASSES_ROOT'
$prog = (Get-ItemProperty -LiteralPath "$base\UserChoice").ProgId
if (!$prog) { $prog = (Get-Item -LiteralPath "$class\$ext").GetValue('') }
function AppFromClass($id, $default) {
  if (!$id) { return }
  $cmd = (Get-Item -LiteralPath "$class\$id\shell\open\command").GetValue('')
  if ($cmd -and $cmd -match '^\s*(?:"([^"]+\.exe)"|(.+?\.exe))(?=\s|$)') {
    $p = if ($Matches[1]) { $Matches[1] } else { $Matches[2] }
    @{ path = [Environment]::ExpandEnvironmentVariables($p); default = $default }
  }
}
$rows = @(AppFromClass $prog $true)
$list = Get-ItemProperty -LiteralPath "$base\OpenWithList"
foreach ($letter in ($list.MRUList.ToCharArray() | Select-Object -First 8)) {
  $name = $list.([string]$letter)
  if ($name) { $rows += @(AppFromClass "Applications\$name" $false) }
}
foreach ($key in @("$base\OpenWithProgids", "$class\$ext\OpenWithProgids")) {
  foreach ($name in (Get-Item -LiteralPath $key).GetValueNames()) { $rows += @(AppFromClass $name $false) }
}
ConvertTo-Json -InputObject @($rows) -Compress
`;

function desktopDirs(env = process.env) {
  return [env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), ...(env.XDG_DATA_DIRS || '/usr/local/share:/usr/share').split(':')].filter(Boolean);
}

async function linuxApps(file) {
  const env = { ...process.env, LC_ALL: 'C' };
  const stat = await run('gio', ['info', '-a', 'standard::content-type', file], env);
  const mime = stat.match(/standard::content-type:\s*([^\s]+)/)?.[1];
  if (!mime) return [];
  const data = await run('gio', ['mime', mime], env);
  const ids = [...data.matchAll(/(?:^Default application[^:]*:\s*|^\s+)([\w.-]+\.desktop)\s*$/gm)].map((m) => m[1]);
  return (await Promise.all([...new Set(ids)].slice(0, 12).map(async (id) => {
    for (const dir of desktopDirs()) {
      const target = path.join(dir, 'applications', id);
      try {
        const content = (await fs.readFile(target, 'utf8')).split(/^\[/m)[1];
        if (!content?.startsWith('Desktop Entry]') || /^Hidden=true$/m.test(content) || !/^Type=Application$/m.test(content)) return null;
        return { path: target, name: content.match(/^Name=(.+)$/m)?.[1], default: data.includes(`: ${id}\n`) };
      } catch (_) {}
    }
    return null;
  }))).filter(Boolean);
}

const within = (p, root) => {
  if (!root) return false;
  const rel = path.relative(root, p);
  return rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};

function isLaunchable(file, st) {
  return SCRIPT.test(file) || (st.isFile() && process.platform !== 'win32' && Boolean(st.mode & 0o111));
}

function createFileApps({ app, shell, dialog, roots }) {
  const choices = new Map();
  async function target(file) {
    const home = app.getPath('home');
    // Accept the same forms as the previewer: `~/…`, absolute paths, and —
    // when the written path is gone — the one file under our roots with that
    // name (outputs:preview falls back the same way). Before this, a link the
    // panel could preview still failed here with 无效的预览文件, so the system
    // app menu could not open the very file on screen.
    const written = filePaths.expandHome(
      filePaths.toPlatformPath(typeof file === 'string' ? file : '', '', home),
      home,
    );
    if (!written || !path.isAbsolute(written)) throw new Error(t('无效的预览文件'));
    const allowed = roots().filter(Boolean);
    let real = await fs.realpath(written).catch(() => '');
    // Only recover a path that claims to be inside our roots: an out-of-range
    // link must not silently open a same-named file from the home folder.
    if (!real && allowed.some((root) => within(written, root))) {
      const match = await looseFiles.findOne(written, allowed);
      if (match) real = await fs.realpath(match).catch(() => '');
    }
    const st = real ? await fs.stat(real).catch(() => null) : null;
    const rootsReal = await Promise.all(allowed.map((r) => fs.realpath(r).catch(() => '')));
    if (!st || !st.isFile() || !rootsReal.some((root) => within(real, root))) {
      throw new Error(t('无效的预览文件'));
    }
    return { file: real, risky: isLaunchable(real, st) };
  }

  async function openWith(file, row) {
    const full = await target(file);
    if (full.risky && !EDITOR.test(row.name) && !EDITOR.test(path.basename(row.path))) throw new Error(t('出于安全考虑，脚本只能交给文本编辑器打开'));
    const args = process.platform === 'darwin' ? ['-a', row.path, full.file] : process.platform === 'linux' ? ['launch', row.path, full.file] : [full.file];
    const cmd = process.platform === 'darwin' ? '/usr/bin/open' : process.platform === 'linux' ? 'gio' : row.path;
    if (process.platform !== 'win32') { await run(cmd, args); return; }
    await new Promise((resolve, reject) => {
      const child = spawn(cmd, args, { shell: false, detached: true, stdio: 'ignore', windowsHide: true });
      child.once('error', reject);
      child.once('spawn', () => { child.unref(); resolve(); });
    });
  }

  return {
    async list(file) {
      const full = await target(file);
      let rows = [];
      try {
        if (process.platform === 'darwin') rows = JSON.parse(await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', MAC_LIST, full.file]));
        else if (process.platform === 'win32') rows = JSON.parse(await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WIN_LIST], { ...process.env, COCODE_OPEN_FILE: full.file }));
        else rows = await linuxApps(full.file);
      } catch (_) { /* The system-default and chooser still work. */ }
      const candidates = [];
      const seen = new Set();
      for (const row of (Array.isArray(rows) ? rows : []).sort((a, b) => Number(b.default) - Number(a.default))) {
        if (!row || typeof row.path !== 'string' || !path.isAbsolute(row.path) || seen.has(row.path)) continue;
        seen.add(row.path);
        const st = await fs.stat(row.path).catch(() => null);
        if (!st) continue;
        row.name ||= path.basename(row.path, path.extname(row.path));
        if (full.risky && !EDITOR.test(row.name) && !EDITOR.test(path.basename(row.path))) continue;
        candidates.push(row);
        if (candidates.length === 5) break;
      }
      const links = new Map();
      choices.delete(full.file);
      choices.set(full.file, links);
      if (choices.size > 48) choices.delete(choices.keys().next().value);
      const apps = await Promise.all(candidates.map(async (row) => {
        const id = createHash('sha256').update(row.path).digest('hex').slice(0, 20);
        links.set(id, row);
        const icon = await app.getFileIcon(row.path, { size: 'small' }).then((image) => image.isEmpty() ? '' : image.toDataURL()).catch(() => '');
        return { id, name: row.name.replace(/\.app$/, ''), default: Boolean(row.default), icon };
      }));
      return { apps, risky: full.risky };
    },
    async open(file, id) {
      const full = await target(file);
      if (id === 'default') {
        if (full.risky) throw new Error(t('出于安全考虑，脚本只能交给文本编辑器打开'));
        const error = await shell.openPath(full.file);
        if (error) throw new Error(error);
      } else {
        const row = choices.get(full.file)?.get(id);
        if (!row) throw new Error(t('该应用不在当前打开列表中'));
        await openWith(file, row);
      }
    },
    async choose(file, window) {
      await target(file);
      const ext = process.platform === 'darwin' ? 'app' : process.platform === 'win32' ? 'exe' : 'desktop';
      const result = await dialog.showOpenDialog(window, { title: t('选择其他应用…'), properties: ['openFile'],
        filters: [{ name: t('应用程序'), extensions: [ext] }],
        ...(process.platform === 'darwin' ? { defaultPath: '/Applications' } : process.platform === 'linux' ? { defaultPath: '/usr/share/applications' } : {}) });
      const selected = result.filePaths[0];
      if (!result.canceled && selected && path.extname(selected).toLowerCase() === `.${ext}`) {
        await openWith(file, { path: selected, name: path.basename(selected, `.${ext}`) });
      }
    }
  };
}

module.exports = { createFileApps, isLaunchable };
