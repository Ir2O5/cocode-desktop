'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { CODEX_HOME } = require('./paths.cjs');

const isDirectory = (dir) => {
  try { return fs.statSync(dir).isDirectory(); } catch { return false; }
};

/** Installing the coordinator opts into SkillBall, not every user's global skills. */
function skillBallRoot(settings = {}, options = {}) {
  if (settings.skillOverrides?.['auto-skill-activator'] === false) return '';
  const userRoot = options.userRoot || path.join(CODEX_HOME, 'skills');
  const activeRoot = options.activeRoot || path.join(os.homedir(), '.codex', 'skills');
  const coordinatorRoots = [userRoot, settings.skillsDir].filter((dir) => typeof dir === 'string' && dir);
  const installed = coordinatorRoots.some((dir) => fs.existsSync(path.join(dir, 'auto-skill-activator', 'SKILL.md')));
  return installed && isDirectory(activeRoot) ? activeRoot : '';
}

/**
 * Folders a sandboxed shell must be able to write so the coordinator can mount
 * a switched-off skill: `skill_manager.py activate` symlinks it into the
 * activation root, which lies outside the workspace and failed under 默认权限.
 * Resolved from the current settings on every call, because the user can turn
 * the coordinator off or point CoCode at another skills folder at any time.
 */
function skillWritableRoots(settings = {}, options = {}) {
  const root = skillBallRoot(settings, options);
  if (!root) return [];
  const out = [path.resolve(root)];
  try {
    const real = fs.realpathSync(root);
    if (!out.includes(real)) out.push(real);
  } catch { /* skillBallRoot already checked it exists */ }
  return out;
}

/** Shared by Codex and the modified OpenCode engine; never copies external files. */
function extraSkillRoots(bundledDir, settings = {}, options = {}) {
  const roots = [bundledDir, settings.skillsDir, skillBallRoot(settings, options)]
    .filter((dir) => typeof dir === 'string' && dir);
  const seen = new Set();
  return roots.filter((dir) => {
    if (!isDirectory(dir)) return false;
    let real;
    try { real = fs.realpathSync(dir); } catch { return false; }
    if (seen.has(real)) return false;
    seen.add(real);
    return true;
  }).map((dir) => path.resolve(dir));
}

/** OpenCode caches discovery per process; changed skill bodies need a new connection. */
function skillInventorySignature(roots) {
  const hash = crypto.createHash('sha256');
  for (const root of [...roots].sort()) {
    hash.update(root).update('\0');
    let entries = [];
    try { entries = fs.readdirSync(root).sort(); } catch { continue; }
    for (const name of entries) {
      if (name.startsWith('.') || name === '__MACOSX') continue;
      const dir = path.join(root, name);
      if (!isDirectory(dir)) continue;
      let file = path.join(dir, 'SKILL.md');
      if (!fs.existsSync(file)) {
        let children = [];
        try { children = fs.readdirSync(dir).filter((n) => !n.startsWith('.') && isDirectory(path.join(dir, n))); } catch { continue; }
        if (children.length !== 1) continue;
        file = path.join(dir, children[0], 'SKILL.md');
      }
      try {
        hash.update(file).update('\0').update(fs.readFileSync(file)).update('\0');
      } catch { /* broken links do not prevent other skills from loading */ }
    }
  }
  return hash.digest('hex');
}

module.exports = { skillBallRoot, skillWritableRoots, extraSkillRoots, skillInventorySignature };
