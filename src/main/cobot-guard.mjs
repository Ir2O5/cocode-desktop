import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';

const profile = process.env.COCODE_COBOT_PROFILE;
const workspace = process.env.COCODE_COBOT_WORKSPACE;
const localOnly = process.env.COCODE_COBOT_LOCAL_ONLY === '1';
const managed = process.env.COCODE_COBOT_MANAGED_WORKSPACE === '1';
const attachments = new Set(JSON.parse(process.env.COCODE_COBOT_ATTACHMENTS || '[]'));
const fileTools = new Set(['read', 'edit', 'write', 'multiedit', 'glob', 'grep', 'list', 'apply_patch']);
const credentials = /(?:^|[\\/])(?:\.env[^\\/]*|\.secrets|\.ssh|\.gnupg|\.aws|\.kube|\.netrc|\.npmrc|\.git-credentials|[^\\/]+\.(?:key|pem))(?:[\\/]|$)/i;
const commandScopes = new Map();
const dynamic = process.env.COCODE_COBOT_SCOPED_SHELL === '1' && process.platform !== 'win32';
const autoReview = process.env.COCODE_COBOT_AUTO_REVIEW === '1';
const revoked = process.env.COCODE_COBOT_SHELL_REVOCATION;
const scopeDir = process.env.COCODE_COBOT_SCOPE_DIR;
const code = process.env.COCODE_COBOT_APP_CODE;
const privateBotControl = /(?:^|\/)(?:botharness(?:\.writer-lock)?\.db(?:-[\w]+)?|settings\.json|credentials?\.json|auth\.json)$/i;
const startup = /(?:^|\/)(?:\.bash(?:rc|_profile|_login)|\.profile|\.zsh(?:rc|env|profile|login)|\.gitconfig|\.config\/(?:autostart|systemd)|Library\/LaunchAgents|\.git\/(?:config|hooks))(?:\/|$)/i;
const secretFiles = ['.env*', '.secrets', '.ssh', '.gnupg', '.aws', '.kube', '.netrc', '.npmrc', '.git-credentials', '*.pem', '*.key'];
const nativeCommunications = [
  'Mail', 'Messages', 'Application Support/AddressBook', 'Containers/com.apple.mail', 'Containers/com.apple.MobileSMS'
].map((dir) => path.join(os.homedir(), 'Library', dir));

function contains(root, target) {
  const rel = path.relative(root, target);
  return !rel || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function resolveTarget(target, depth = 0) {
  if (depth > 100) throw new Error('CoBot cannot resolve this path.');
  try { return fs.realpathSync(target); }
  catch (err) {
    if (!['ENOENT', 'ENOTDIR'].includes(err.code)) throw err;
    // OpenCode can write a new file. Resolve the existing ancestor, including
    // a symlink whose target is missing, before checking the target scope.
    try { return resolveTarget(path.resolve(path.dirname(target), fs.readlinkSync(target)), depth + 1); }
    catch (linkErr) { if (!['ENOENT', 'EINVAL', 'ENOTDIR', 'UNKNOWN'].includes(linkErr.code)) throw linkErr; }
    const parent = path.dirname(target);
    if (parent === target) throw err;
    return path.join(resolveTarget(parent, depth + 1), path.basename(target));
  }
}

function guardPath(value, recursive, readOnly = false) {
  if (typeof value !== 'string' || !value || !profile || !workspace) return;
  const absolute = path.resolve(workspace, value);
  const target = resolveTarget(absolute);
  if (localOnly && (!contains(workspace, absolute) || !contains(workspace, target))) {
    throw new Error('Blocked by CoBot: this policy prohibits access outside the working folder.');
  }
  const publicFile = /^(?:shared\/CONTACTS\.md|bots\/[\w-]+\/PROFILE\.md)$/.test(path.relative(path.join(profile, 'cobot'), target).split(path.sep).join('/'));
  if (contains(workspace, absolute) && !contains(workspace, target)) {
    throw new Error('Blocked by CoBot: links cannot extend the workspace boundary.');
  }
  const relative = path.relative(profile, target).split(path.sep).join('/');
  // A directory read only lists immediate entries. Searching recursively or
  // opening a protected file is a different operation; never inherit that grant.
  const directoryRead = readOnly && !recursive && fs.statSync(target, { throwIfNoEntry: false })?.isDirectory();
  const dshDocument = /^(?:engines\/dsh\/)(?:[\w.-]+\/)*bots\/[\w-]+\/(?:memory\/)?(?:SOUL|MEMORY|PROFILE|RULES|AGENTS|IDENTITY|USER|HEARTBEAT)\.md$/i.test(relative);
  if (credentials.test(value) || credentials.test(target) ||
      nativeCommunications.some((dir) => contains(dir, target) || (recursive && contains(target, dir))) ||
      (!readOnly && (startup.test(target.split(path.sep).join('/')) || (code && contains(code, target)))) ||
      (privateBotControl.test(target.split(path.sep).join('/')) && /[\\/](?:\.dsh|engines[\\/]dsh)[\\/]/i.test(target)) ||
      ((contains(profile, target) || (recursive && contains(target, profile))) && !directoryRead && !dshDocument && !(readOnly && (attachments.has(target) || publicFile)) &&
        !(managed && contains(workspace, target)))) {
    throw new Error('Blocked by CoBot: this path contains private application state or credentials.');
  }
}

function literalArgs(s) {
  if (!s || s.length > 2000 || /[\r\n`$;&|<>\\*?[\]{}!]/.test(s)) return [];
  const lex = /(?:^|\s+)(?:"([^"]*)"|'([^']*)'|([^\s"']+))/gy;
  const src = s.trim(), out = [];
  while (lex.lastIndex < src.length) {
    const m = lex.exec(src);
    if (!m) return [];
    out.push(m[1] ?? m[2] ?? m[3]);
  }
  return out;
}

function absoluteFrom(cwd, value = '.') {
  if (value === '~' || value.startsWith('~/')) value = path.join(os.homedir(), value.slice(1));
  return resolveTarget(path.resolve(cwd, value));
}

function shellArea(dir, readOnly) {
  if (localOnly && !contains(workspace, dir)) {
    throw new Error('Blocked by CoBot: this policy prohibits access outside the working folder.');
  }
  const normalized = dir.split(path.sep).join('/');
  // A writable whole home would include launch agents, tool configuration,
  // other sessions and the shell wrapper itself. Use native file tools there.
  if (contains(dir, profile) || contains(dir, os.homedir()) || credentials.test(dir) || startup.test(normalized) || /[*?[\]{}]/.test(dir) ||
      (code && contains(code, dir)) || /^\/(?:Volumes|mnt|media|opt|proc|sys|dev|private|private\/var|var|run)$/.test(normalized) ||
      (contains(profile, dir) && !(managed && contains(workspace, dir))) ||
      /(?:^|\/)(?:\.dsh|\.codex|\.config|\.local|Library|Applications|etc|usr|System)(?:\/|$)/i.test(normalized) ||
      normalized === '/tmp' || normalized === '/private/tmp' || contains(dir, resolveTarget(os.tmpdir()))) {
    throw new Error('CoBot: this directory includes protected application or system state. Use read to list it, or set workdir to an ordinary project subfolder (no registration needed).');
  }
  const rules = { ':minimal': 'read', [dir]: readOnly ? 'read' : 'write' };
  if (code && contains(dir, code)) rules[code] = 'deny';
  for (const name of [...secretFiles, '.git/hooks', ...(readOnly ? [] : ['.git/config']), '.bashrc', '.zshrc', '.zshenv', '.profile']) {
    rules[path.join(dir, '**', name)] = 'deny';
  }
  return `{${Object.entries(rules).map(([k, v]) => `${JSON.stringify(k)}=${JSON.stringify(v)}`).join(',')}}`;
}

function scopeCommand(input, args) {
  if (/\bcobot-inspect-(?:local|external)\b/.test(args.command || '')) throw new Error('Reserved CoBot internal command.');
  const cwd = absoluteFrom(workspace, typeof args.workdir === 'string' && args.workdir || '.');
  const words = literalArgs(args.command);
  let kind, flags = '', file;
  if (words[0] === 'ls' || words[0] === '/bin/ls') {
    const rest = [...words.slice(1)];
    if (/^-[laAh1dF]+$/.test(rest[0])) flags = rest.shift();
    if (rest[0] === '--') rest.shift();
    if (rest.length < 2 && !rest[0]?.startsWith('-')) { kind = 'ls'; file = absoluteFrom(cwd, rest[0]); }
  } else if (words[0] === 'git' || words[0] === '/usr/bin/git') {
    const rest = [...words.slice(1)];
    let folder = cwd;
    if (rest[0] === '-C' && rest.length > 2) { rest.shift(); folder = absoluteFrom(cwd, rest.shift()); }
    if (rest.shift() === 'status' && (!rest.length || (rest.length === 1 && /^(?:--short|--porcelain(?:=v[12])?|-s|-sb)$/.test(rest[0])))) {
      kind = 'git'; flags = rest[0] || ''; file = folder;
    }
  }
  const env = {};
  if (kind) {
    guardPath(file, false, true);
    if (kind === 'git') env.COCODE_CMD_FILESYSTEM = shellArea(file, true);
    env.COCODE_INSPECT_KIND = kind;
    env.COCODE_INSPECT_FLAGS = flags;
    env.COCODE_INSPECT_PATH = file;
    const where = contains(workspace, file) ? 'local' : 'external';
    args.command = `cobot-inspect-${where} ${kind === 'git' ? 'git-status' : 'ls'} '${file.replace(/'/g, `'\\''`)}'`;
  } else {
    env.COCODE_CMD_FILESYSTEM = shellArea(cwd, autoReview);
  }
  if (scopeDir && typeof input.callID === 'string' && input.callID.length < 512) {
    const id = createHash('sha256').update(input.callID).digest('hex');
    fs.writeFileSync(path.join(scopeDir, id), kind ? (fs.statSync(file, { throwIfNoEntry: false })?.isDirectory() ? file : path.dirname(file)) : cwd,
      { mode: 0o600 });
  }
  commandScopes.set(input.callID, env);
}

export const CoBotGuard = async () => ({
  'tool.execute.before': async (input, { args = {} }) => {
    const { tool } = input;
    if (tool === 'bash' && revoked && fs.existsSync(revoked)) throw new Error('CoBot: an operation was denied. Shell is disabled for the remainder of this turn; do not retry through another tool.');
    if (dynamic && tool === 'bash') scopeCommand(input, args);
    if (!fileTools.has(tool)) return;
    if (tool === 'apply_patch') {
      const patch = args.patchText || args.patch;
      if (typeof patch !== 'string') return;
      for (const [, operation, target] of patch.matchAll(/^\*\*\* (Add File:|Update File:|Delete File:|Move to:)\s*(.+)$/gm)) {
        if (autoReview && ['Delete File:', 'Move to:'].includes(operation)) throw new Error('CoBot: deletion and moves are not allowed by automatic review.');
        guardPath(target.trim(), false);
      }
    } else {
      const recursive = tool === 'glob' || tool === 'grep' || tool === 'list';
      guardPath(args.filePath || args.file_path || args.path || (recursive ? '.' : ''), recursive, tool === 'read');
    }
  },
  'shell.env': async (input, output) => {
    if (!output) return;
    output.env = { ...output.env,
      OPENCODE_CONFIG_CONTENT: '', COCODE_COBOT_PROFILE: '', COCODE_COBOT_WORKSPACE: '', COCODE_COBOT_MANAGED_WORKSPACE: '', COCODE_COBOT_ATTACHMENTS: '', COCODE_COBOT_AUTO_REVIEW: '',
      COCODE_COBOT_LOCAL_ONLY: '',
      COCODE_COBOT_SHELL_REVOCATION: '', COCODE_COBOT_SCOPE_DIR: '', COCODE_INSPECT_KIND: '', COCODE_INSPECT_FLAGS: '', COCODE_INSPECT_PATH: '', COCODE_CMD_FILESYSTEM: '', ...(commandScopes.get(input.callID) || {}) };
  },
  'tool.execute.after': async (input) => { commandScopes.delete(input.callID); }
});
