'use strict';
// Shared helpers for the CLI and the hooks. No dependencies.
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const MAX_BUFFER = 64 * 1024 * 1024;
const IS_WIN = process.platform === 'win32';

// Canonical form of a path: symlinks resolved and, on Windows, the real
// letter case and long names (C:\Users\RUNNER~1 -> C:\Users\runneradmin).
function realpath(p) {
  try { return fs.realpathSync.native(p); } catch { return path.resolve(p); }
}

// Git Bash writes C:\Users\me as /c/Users/me. Node on Windows needs the former.
function nativePath(p) {
  if (!IS_WIN || typeof p !== 'string') return p;
  const m = /^\/([A-Za-z])(\/.*)?$/.exec(p);
  return m ? `${m[1].toUpperCase()}:${(m[2] || '/').replace(/\//g, '\\')}` : p;
}

// Where per-project config, approvals and gate results live. Outside every
// repo, so nothing here is committed and git worktrees share it.
function homeDir() {
  return process.env.BDW_HOME || path.join(os.homedir(), '.bmad-dev-workflow');
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: MAX_BUFFER, windowsHide: true, ...opts });
  return { code: r.status === null ? 1 : r.status, out: r.stdout || '', err: r.stderr || '', error: r.error };
}

// Which family of shell runs the project's commands: sh on macOS and Linux,
// cmd.exe on Windows, or whatever "shell" in the project config names.
function shellKind(shell) {
  if (typeof shell === 'string' && shell) {
    if (/(^|[\\/])(pwsh|powershell)(\.exe)?$/i.test(shell)) return 'powershell';
    if (/(^|[\\/])cmd(\.exe)?$/i.test(shell)) return 'cmd';
    return 'posix';
  }
  return IS_WIN ? 'cmd' : 'posix';
}

// Runs one of the project's own commands (a check, a formatter, an install)
// through the system shell. Exit code 127 always means "command not found".
function runShell(command, cwd, timeoutMs, env = {}, shell) {
  const r = spawnSync(command, {
    shell: shell || true,
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: MAX_BUFFER,
    windowsHide: true,
    env: { ...process.env, ...env },
  });
  const timedOut = !!(r.error && r.error.code === 'ETIMEDOUT');
  const out = (r.stdout || '') + (r.stderr || '');
  let code = r.status === null ? (timedOut ? 124 : 1) : r.status;
  if (code !== 0 && shellKind(shell) !== 'posix' && /is not recognized as (an internal or external command|the name of a cmdlet)/i.test(out)) code = 127;
  return { code, out, timedOut };
}

// Quotes one argument (a file path) for the shell that will run it.
function shQuote(s, shell) {
  const t = String(s);
  const kind = shellKind(shell);
  if (kind === 'cmd') return `"${t.replace(/"/g, '')}"`;
  if (kind === 'powershell') return `'${t.replace(/'/g, "''")}'`;
  return "'" + t.replace(/'/g, "'\\''") + "'";
}

function git(cwd, ...args) {
  const r = run('git', args, { cwd });
  return r.code === 0 ? r.out.replace(/\n+$/, '') : null;
}

function gitLines(cwd, ...args) {
  const out = git(cwd, ...args);
  return out ? out.split('\n').filter(Boolean) : [];
}

function repoRoot(cwd) {
  const top = git(cwd, 'rev-parse', '--show-toplevel');
  return top ? path.resolve(top) : null;
}

// The main checkout's root, even when cwd is a linked worktree.
function mainRoot(root) {
  let common = git(root, 'rev-parse', '--git-common-dir');
  if (!common) return root;
  if (!path.isAbsolute(common)) common = path.resolve(root, common);
  common = realpath(common);
  return path.basename(common) === '.git' ? path.dirname(common) : root;
}

function projectId(main) {
  const name = path.basename(main).replace(/[^A-Za-z0-9._-]/g, '_') || 'project';
  const id = IS_WIN ? path.resolve(main).toLowerCase() : main; // Windows paths ignore case
  return `${name}-${crypto.createHash('sha1').update(id).digest('hex').slice(0, 8)}`;
}

function stateDirFor(main) {
  return path.join(homeDir(), 'projects', projectId(main));
}

function keyFromText(text) {
  const m = /([A-Z][A-Z0-9]+-\d+)/.exec(text || '');
  return m ? m[1] : null;
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

// Everything a hook needs to know about where it is running. Returns null when
// the directory is not a git repo or the project was never initialised, in
// which case every hook does nothing.
function loadContext(cwd) {
  const root = repoRoot(nativePath(cwd) || process.cwd());
  if (!root) return null;
  const main = mainRoot(root);
  const stateDir = stateDirFor(main);
  const cfgPath = path.join(stateDir, 'config.json');
  const config = readJson(cfgPath);
  if (!config) return null;
  const branch = git(root, 'branch', '--show-current') || '';
  const prefix = config.branchPrefix === undefined ? 'story/' : config.branchPrefix;
  const key = branch.startsWith(prefix) ? keyFromText(branch) : null;
  return { root, main, stateDir, cfgPath, config, branch, key, storyBranch: !!key };
}

// Written by the sandbox setup, inside a story's Docker sandbox only.
function sandboxMarkerPath() { return path.join(homeDir(), 'sandbox.json'); }

// The nearest folder at or above cwd that has a .git entry.
function gitFolder(cwd) {
  let dir = path.resolve(cwd);
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    if (path.dirname(dir) === dir) return null;
    dir = path.dirname(dir);
  }
}

// What a hook should work with:
//   { ctx }                 a set-up project (ctx.guest is set inside a sandbox)
//   { broken, root, guest } a story is here but its state cannot be read, so
//                           the hook must block instead of staying silent
//   {}                      nothing to do with this workflow
function hookContext(cwdIn) {
  const cwd = nativePath(cwdIn) || process.cwd();
  const marker = sandboxMarkerPath();
  let ctx = loadContext(cwd);
  if (fs.existsSync(marker)) {
    const guest = readJson(marker);
    if (!guest || !guest.root) return { broken: `the sandbox marker ${marker} cannot be read`, root: gitFolder(cwd) || cwd, guest: {} };
    if (!ctx) ctx = loadContext(guest.root); // the session moved to another folder
    if (!ctx) return { broken: `git or the project config cannot be read in ${guest.root}`, root: guest.root, guest };
    if (ctx.key !== guest.key) return { broken: `this sandbox is for ${guest.key}, but the current branch is "${ctx.branch || '(none)'}". Switch back to ${guest.branch}`, root: ctx.root, guest };
    return { ctx: { ...ctx, guest }, guest };
  }
  if (ctx) return { ctx };
  const folder = gitFolder(cwd);
  if (folder && !repoRoot(folder) && fs.existsSync(path.join(folder, '.story'))) {
    return { broken: `git cannot read ${folder}, which holds a story`, root: folder };
  }
  return {};
}

function baseCommit(ctx) {
  const branch = ctx.config.defaultBranch || 'main';
  const remote = ctx.config.remote || 'origin';
  return git(ctx.root, 'merge-base', 'HEAD', `${remote}/${branch}`) || git(ctx.root, 'merge-base', 'HEAD', branch);
}

// Repo-relative path with forward slashes, or null when the file is outside
// the repo. Resolves symlinks (macOS /tmp -> /private/tmp) on the nearest
// existing ancestor so new files work too.
function relToRoot(root, file) {
  let abs = path.resolve(file);
  let tail = '';
  for (;;) {
    try { abs = fs.realpathSync.native(abs); break; } catch {
      const parent = path.dirname(abs);
      if (parent === abs) break;
      tail = path.join(path.basename(abs), tail);
      abs = parent;
    }
  }
  const full = tail ? path.join(abs, tail) : abs;
  const realRoot = realpath(root);
  const rel = path.relative(realRoot, full);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

function isInside(dir, file) {
  const rel = path.relative(path.resolve(dir), path.resolve(file));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// Minimal glob: ** crosses directories, * and ? stay inside one, {a,b} alternates.
function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') re += '(?:';
    else if (c === '}') re += ')';
    else if (c === ',') re += '|';
    else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

function matchesAny(rel, globs) {
  return (globs || []).some((g) => globToRegExp(g).test(rel));
}

// Write and wait for it: process.exit() right after an asynchronous write can lose the output.
function emit(text, fd = 1) {
  try { fs.writeSync(fd, text); } catch { (fd === 2 ? process.stderr : process.stdout).write(text); }
}

function readStdin() {
  try { return fs.readFileSync(0, 'utf8'); } catch { return ''; }
}

function tail(text, lines) {
  const all = String(text).replace(/\s+$/, '').split('\n');
  return all.slice(-lines).join('\n');
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

module.exports = {
  IS_WIN, realpath, nativePath, shellKind, homeDir, run, runShell, shQuote, git, gitLines, repoRoot, mainRoot, projectId, stateDirFor,
  keyFromText, readJson, writeFile, loadContext, sandboxMarkerPath, hookContext, baseCommit, relToRoot, isInside,
  globToRegExp, matchesAny, readStdin, emit, tail, sha256,
};
