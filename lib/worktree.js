'use strict';
// One git worktree per story, so several stories can be in flight without
// stashing. The worktree is a normal `git worktree add`; by default it lives
// under <repo>/.claude/worktrees/<KEY>, Claude Code's own location, which lets
// a session switch between story worktrees.
const fs = require('fs');
const path = require('path');
const c = require('./common');

const DEFAULT_WORKTREE = {
  enabled: true,
  dir: '.claude/worktrees', // relative to the main checkout, or absolute
  // Untracked or git-ignored files a fresh worktree lacks. Files only; never overwrites.
  copy: ['_bmad', '.claude'],
  // Commands that make a fresh worktree usable (install dependencies).
  setup: [],
};

function worktreeConfig(ctx) {
  const w = ctx.config.worktree || {};
  return {
    enabled: w.enabled !== false,
    dir: w.dir || DEFAULT_WORKTREE.dir,
    copy: w.copy || DEFAULT_WORKTREE.copy,
    setup: w.setup || [],
  };
}

const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

function listWorktrees(root) {
  const out = c.git(root, 'worktree', 'list', '--porcelain') || '';
  return out.split(/\n\n+/).map((block) => {
    const wt = {};
    for (const line of block.split('\n')) {
      if (line.startsWith('worktree ')) wt.path = line.slice(9);
      else if (line.startsWith('branch ')) wt.branch = line.slice(7).replace(/^refs\/heads\//, '');
    }
    return wt;
  }).filter((wt) => wt.path);
}

// Does this branch belong to the story? story/PROJ-7-x matches PROJ-7, not PROJ-70.
function branchHasKey(ctx, branch, key) {
  const prefix = ctx.config.branchPrefix === undefined ? 'story/' : ctx.config.branchPrefix;
  if (!branch || !branch.startsWith(prefix)) return false;
  const rest = branch.slice(prefix.length);
  return rest.startsWith(key) && !/[0-9A-Za-z]/.test(rest.charAt(key.length));
}

function findStoryWorktree(ctx, key) {
  return listWorktrees(ctx.root).find((wt) => branchHasKey(ctx, wt.branch, key)) || null;
}

function slugify(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
}

// Copy the untracked and ignored files a fresh checkout lacks (BMAD's personal
// override, a local BMAD or Claude Code setup). Tracked files are already there.
function copyLocalFiles(ctx, dest) {
  const cfg = worktreeConfig(ctx);
  const nested = path.relative(ctx.main, path.resolve(ctx.main, cfg.dir)).split(path.sep).join('/');
  const copied = [];
  for (const entry of cfg.copy) {
    if (!fs.existsSync(path.join(ctx.main, entry))) continue;
    for (const rel of c.gitLines(ctx.main, 'ls-files', '-o', '--', entry)) {
      if (rel.endsWith('/')) continue; // a nested repository or worktree
      if (!nested.startsWith('..') && (rel === nested || rel.startsWith(`${nested}/`))) continue;
      const to = path.join(dest, rel);
      if (fs.existsSync(to)) continue;
      try {
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(path.join(ctx.main, rel), to);
        copied.push(rel);
      } catch { /* unreadable file: skip */ }
    }
  }
  return copied;
}

function excludeNested(ctx, cfg) {
  const rel = path.relative(ctx.main, path.resolve(ctx.main, cfg.dir)).split(path.sep).join('/');
  if (!rel || rel.startsWith('..')) return;
  let common = c.git(ctx.main, 'rev-parse', '--git-common-dir');
  if (!common) return;
  if (!path.isAbsolute(common)) common = path.resolve(ctx.main, common);
  const file = path.join(common, 'info', 'exclude');
  const have = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (!have.split('\n').includes(`${rel}/`)) c.writeFile(file, `${have}${have && !have.endsWith('\n') ? '\n' : ''}${rel}/\n`);
}

function create(ctx, key, slugText) {
  const cfg = worktreeConfig(ctx);
  const existing = findStoryWorktree(ctx, key);
  if (existing) {
    const here = real(existing.path) === real(ctx.main);
    return { key, path: existing.path, branch: existing.branch, created: false, copied: here ? [] : copyLocalFiles(ctx, existing.path), setup: cfg.setup,
      note: here ? 'The main checkout is already on this story\'s branch; no worktree was made.' : 'A worktree for this story already exists.' };
  }
  const remote = ctx.config.remote || 'origin';
  const def = ctx.config.defaultBranch || 'main';
  const prefix = ctx.config.branchPrefix === undefined ? 'story/' : ctx.config.branchPrefix;
  const notes = [];
  if (c.run('git', ['fetch', '--quiet', remote, def], { cwd: ctx.main }).code !== 0) notes.push(`Could not fetch ${remote}/${def}; branching from what is already here.`);
  const start = c.git(ctx.main, 'rev-parse', '--verify', '--quiet', `${remote}/${def}`) !== null ? `${remote}/${def}` : def;

  // Reuse a branch that already exists for this story, otherwise start a new one.
  const local = c.gitLines(ctx.main, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').find((b) => branchHasKey(ctx, b, key));
  const slug = slugify(slugText);
  const branch = local || `${prefix}${key}${slug ? `-${slug}` : ''}`;
  const dir = path.join(path.resolve(ctx.main, cfg.dir), key);
  if (fs.existsSync(dir)) return { error: `${dir} already exists but is not a worktree for ${key}. Move or remove it first.` };
  excludeNested(ctx, cfg);
  const args = local ? ['worktree', 'add', dir, branch] : ['worktree', 'add', '--no-track', '-b', branch, dir, start];
  const r = c.run('git', args, { cwd: ctx.main });
  if (r.code !== 0) return { error: `git ${args.join(' ')} failed: ${(r.err || r.out).trim()}` };
  return {
    key, path: real(dir), branch, created: true, from: local ? `existing branch ${local}` : start,
    copied: copyLocalFiles(ctx, dir), setup: cfg.setup, note: notes.join(' ') || undefined,
  };
}

module.exports = { DEFAULT_WORKTREE, worktreeConfig, listWorktrees, findStoryWorktree, branchHasKey, slugify, copyLocalFiles, create, real };
