'use strict';
// One Docker sandbox (a small virtual machine, made with Docker's `sbx` tool)
// per story. This is the HOST side. The story gets a self-contained clone, not
// a git worktree: a worktree's .git points at the main checkout, which the
// sandbox cannot see, so git and every hook would stop working in there.
//
// Trust: Claude runs without permission prompts in the sandbox and can write
// anything in the clone, .git included. So once the sandbox exists the host
//   - never runs git inside the clone (only fetches from it),
//   - never follows a symlink when reading or writing the clone's .story files,
//   - keeps its own approval record, and pushes only what that record covers.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const c = require('./common');
const s = require('./spec');
const worktree = require('./worktree');

const PKG_ROOT = path.join(__dirname, '..');
const PAYLOAD = '.story/.bdw'; // temporary copy of this package, for the sandbox to install from

const DEFAULT_SANDBOX = {
  enabled: false,
  dir: '', // where the clones go; default: a "<repo>-stories" folder next to the repo
  copy: [], // files git does not track, on top of worktree.copy
  setup: [], // commands run in the sandbox after worktree.setup: [{ "cwd": ".", "run": "..." }]
  allowNetwork: [], // hosts this project's sandboxes may reach, on top of your sbx policy
  createArgs: [], // extra arguments for `sbx create`, e.g. ["--memory", "8g"]
  config: {}, // project config values that differ in the sandbox (it runs Linux)
  launch: 'run', // how Claude is started: "run" (sbx run) or "exec" (sbx exec)
  tools: [{ need: 'uv', run: 'curl -LsSf https://astral.sh/uv/install.sh | sh' }], // BMAD needs uv
};

function sandboxConfig(ctx) {
  const cfg = { ...DEFAULT_SANDBOX, ...(ctx.config.sandbox || {}) };
  cfg.dir = path.resolve(ctx.main, cfg.dir || path.join('..', `${path.basename(ctx.main)}-stories`));
  return cfg;
}

// Text from the sandbox can end up in a terminal: drop control characters.
// eslint-disable-next-line no-control-regex
const clean = (text) => String(text || '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');

// BDW_SBX names another sbx executable. A .js file is run with Node (the tests use that).
function sbx(args, opts = {}) {
  const bin = process.env.BDW_SBX || 'sbx';
  const js = /\.[cm]?js$/.test(bin);
  const r = spawnSync(js ? process.execPath : bin, js ? [bin, ...args] : args,
    { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...opts });
  if (r.error && r.error.code === 'ENOENT') return { code: 127, out: '', err: 'Docker Sandboxes (sbx) is not installed or not on PATH. Windows: winget install -h Docker.sbx' };
  return { code: r.status === null ? 1 : r.status, out: r.stdout || '', err: r.stderr || (r.error ? r.error.message : '') };
}
const why = (r) => clean(c.tail(r.err.trim() || r.out.trim() || `exit code ${r.code}`, 15));

// The JSON a command printed, even with progress lines around it.
function lastJson(text) {
  const t = clean(text).trim();
  try { return JSON.parse(t); } catch { /* look closer */ }
  const lines = t.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].startsWith('{')) continue;
    for (const candidate of [lines[i], lines.slice(i).join('\n')]) {
      try { return JSON.parse(candidate); } catch { /* keep looking */ }
    }
  }
  return null;
}

// --- the record of a story's sandbox, kept outside the clone ---
const recordPath = (ctx, key) => path.join(ctx.stateDir, 'sandboxes', `${key}.json`);
const find = (ctx, key) => (key ? c.readJson(recordPath(ctx, key)) : null);
const save = (ctx, rec) => { c.writeFile(recordPath(ctx, rec.key), JSON.stringify(rec, null, 2) + '\n'); return rec; };
// Enough of a context to read the clone's spec files without running git there.
const cloneCtx = (ctx, rec) => ({ ...ctx, root: rec.dir });

function sandboxName(ctx, key) {
  const id = c.projectId(ctx.main);
  const repo = id.slice(0, -9).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30).replace(/-+$/, '') || 'repo';
  return `${repo}-${key.toLowerCase()}-${id.slice(-4)}`.slice(0, 63);
}

// Runs this package's own command inside the sandbox and reads its JSON.
function guest(rec, args, opts) {
  const r = sbx(['exec', rec.name, 'node', rec.cli, ...args], opts);
  const json = lastJson(r.out);
  return json || { error: `the sandbox did not answer (${args[0]}): ${why(r)}` };
}

// A path inside the clone, refusing to pass through a symlink.
function safePath(rec, rel) {
  let at = rec.dir;
  for (const part of rel.split('/')) {
    if (!/^[A-Za-z0-9._-]+$/.test(part) || part === '.' || part === '..') throw new Error(`not a plain file name: ${rel}`);
    at = path.join(at, part);
    let st = null;
    try { st = fs.lstatSync(at); } catch { /* does not exist yet */ }
    if (st && st.isSymbolicLink()) throw new Error(`${at} is a symbolic link. Refusing to use it.`);
  }
  return at;
}

// --- creating ---
const withoutLogin = (url) => url.replace(/^(https?:\/\/)[^@/]*@/i, '$1');

function makeClone(ctx, key, branch, isNew, dir) {
  const remote = ctx.config.remote || 'origin';
  const def = ctx.config.defaultBranch || 'main';
  const notes = [];
  if (c.run('git', ['fetch', '--quiet', remote, def], { cwd: ctx.main }).code !== 0) notes.push(`Could not fetch ${remote}/${def}; starting from what is already here.`);
  const start = c.git(ctx.main, 'rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${def}`) !== null ? `refs/remotes/${remote}/${def}` : `refs/heads/${def}`;
  const url = c.git(ctx.main, 'remote', 'get-url', remote);
  const tracking = `refs/remotes/${remote}/${def}`;
  fs.mkdirSync(dir, { recursive: true });
  // Only the default branch and this story's branch go in, not your other work.
  // Line endings are fixed to LF: the same files are read by git on Linux.
  const steps = [
    ['init', '--quiet', '--template=', '-b', 'bdw-empty'],
    ['config', 'core.autocrlf', 'false'],
    ['config', 'core.eol', 'lf'],
    ...(url ? [['remote', 'add', remote, withoutLogin(url)]] : []),
    ['fetch', '--quiet', '--no-tags', ctx.main, `+${start}:${tracking}`, ...(isNew ? [] : [`+refs/heads/${branch}:refs/heads/${branch}`])],
    isNew ? ['switch', '--quiet', '--no-track', '-c', branch, tracking] : ['switch', '--quiet', branch],
  ];
  for (const args of steps) {
    const r = c.run('git', args, { cwd: dir });
    if (r.code !== 0) {
      fs.rmSync(dir, { recursive: true, force: true }); // we made it just now
      return { error: `git ${args[0]} failed while making the clone: ${(r.err || r.out).trim()}` };
    }
  }
  // The same personal ignore rules as the main checkout, and always .story/.
  let common = c.git(ctx.main, 'rev-parse', '--git-common-dir') || '.git';
  if (!path.isAbsolute(common)) common = path.resolve(ctx.main, common);
  let mine = '';
  try { mine = fs.readFileSync(path.join(common, 'info', 'exclude'), 'utf8'); } catch { /* none */ }
  c.writeFile(path.join(dir, '.git', 'info', 'exclude'), `${mine}${mine && !mine.endsWith('\n') ? '\n' : ''}.story/\n`);
  return { note: notes.join(' ') || undefined, from: isNew ? start.replace(/^refs\/(remotes|heads)\//, '') : `existing branch ${branch}` };
}

function writePayload(ctx, rec, cfg) {
  const dir = path.join(rec.dir, ...PAYLOAD.split('/'));
  fs.rmSync(dir, { recursive: true, force: true });
  for (const part of ['bin', 'lib', 'hooks', 'templates', 'skills', 'agents']) fs.cpSync(path.join(PKG_ROOT, part), path.join(dir, part), { recursive: true });
  fs.copyFileSync(path.join(PKG_ROOT, 'package.json'), path.join(dir, 'package.json'));
  const { shell, sandbox, ...config } = ctx.config; // the host's shell does not exist in there
  c.writeFile(path.join(dir, 'setup.json'), JSON.stringify({
    key: rec.key,
    branch: rec.branch,
    git: { name: c.git(ctx.main, 'config', 'user.name'), email: c.git(ctx.main, 'config', 'user.email') },
    tools: cfg.tools,
    setup: [...((config.worktree || {}).setup || []), ...cfg.setup],
    config: { ...config, ...cfg.config, worktree: { ...(config.worktree || {}), enabled: false } },
  }, null, 2));
  return dir;
}

const say = (text) => process.stderr.write(`${text}\n`);

// Safe to run again after a failure: it carries on from the last step that worked.
function create(ctx, key, slugText) {
  const cfg = sandboxConfig(ctx);
  let rec = find(ctx, key);
  const view = (extra) => ({ key, sandbox: { name: rec.name, dir: rec.dir }, path: rec.dir, branch: rec.branch, ...extra });
  if (rec && rec.state === 'ready') return view({ created: false, note: 'This story already has a sandbox.' });
  const version = sbx(['--version']);
  if (version.code !== 0) return { error: why(version) };

  let made = {};
  if (!rec) {
    const dir = path.join(cfg.dir, key);
    if (fs.existsSync(dir)) return { error: `${dir} already exists but is not a sandbox folder this project knows. Move or remove it first.` };
    const prefix = ctx.config.branchPrefix === undefined ? 'story/' : ctx.config.branchPrefix;
    const local = c.gitLines(ctx.main, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').find((b) => worktree.branchHasKey(ctx, b, key));
    const slug = worktree.slugify(slugText);
    const branch = local || `${prefix}${key}${slug ? `-${slug}` : ''}`;
    say(`Making a clone for ${key} in ${dir}`);
    made = makeClone(ctx, key, branch, !local, dir);
    if (made.error) return made;
    made.copied = worktree.copyLocalFiles(ctx, dir, [...worktree.worktreeConfig(ctx).copy, ...cfg.copy]);
    rec = save(ctx, { key, name: sandboxName(ctx, key), dir: c.realpath(dir), branch, state: 'cloned', createdAt: new Date().toISOString() });
  }
  const retry = `Fix it, then run the same command again: it continues from here.`;
  if (rec.state === 'cloned') {
    say(`Creating the Docker sandbox ${rec.name} (the first one downloads an image)`);
    const r = sbx(['--no-input', 'create', '--name', rec.name, ...cfg.createArgs, 'claude', rec.dir]);
    if (r.code !== 0) return { error: `sbx create failed: ${why(r)}\n${retry} On a new computer you may need: sbx login, then sbx policy init balanced.` };
    save(ctx, Object.assign(rec, { state: 'created' }));
  }
  if (cfg.allowNetwork.length) {
    const r = sbx(['--no-input', 'policy', 'allow', 'network', '--sandbox', rec.name, cfg.allowNetwork.join(',')]);
    if (r.code !== 0) return { error: `could not allow ${cfg.allowNetwork.join(', ')} for the sandbox: ${why(r)}\n${retry}` };
  }
  say('Installing the workflow and the project\'s dependencies in the sandbox');
  const payload = writePayload(ctx, rec, cfg);
  const run = sbx(['exec', rec.name, 'node', `${PAYLOAD}/bin/cli.js`, 'sandbox-setup', `${PAYLOAD}/setup.json`], { stdio: ['ignore', 'pipe', 'inherit'] });
  fs.rmSync(payload, { recursive: true, force: true });
  const done = lastJson(run.out);
  if (!done || done.error) {
    return { error: `setting up the sandbox failed: ${done ? done.error : run.code === 127 ? 'Node.js was not found in the sandbox image' : why(run)}\n${retry}` };
  }
  rec.cli = done.cli;
  const checked = guest(rec, ['sandbox-check', key]);
  if (checked.error || (checked.problems || []).length) {
    return { error: `the safeguards do not work in the sandbox, so the story must not start: ${checked.error || checked.problems.join('; ')}\n${retry}` };
  }
  save(ctx, Object.assign(rec, { state: 'ready' }));
  return view({ created: true, from: made.from, copied: made.copied, setupResults: done.setup, warnings: checked.warnings.length ? checked.warnings : undefined, note: made.note });
}

// --- working with an existing sandbox ---
function need(ctx, key) {
  const rec = find(ctx, key);
  if (!rec) throw new Error(`${key} has no sandbox. Create it with /story-worktree ${key}.`);
  if (rec.state !== 'ready') throw new Error(`The sandbox for ${key} is not finished. Run /story-worktree ${key} again.`);
  return rec;
}

function hostApproval(ctx, rec) {
  const cc = cloneCtx(ctx, rec);
  return s.approvalState(ctx, rec.key, s.findSpecs(cc, rec.key)[0] || null);
}

function status(ctx, key) {
  const rec = need(ctx, key);
  const story = guest(rec, ['status', key]);
  return {
    key,
    sandbox: { name: rec.name, dir: rec.dir, branch: rec.branch },
    phase: story.phase || null,
    next: story.next,
    error: story.error,
    approval: hostApproval(ctx, rec),
    intentSaved: !!story.intentFile,
    spec: story.spec || null,
    uncommittedFiles: story.dirtyFiles,
    review: story.review || undefined,
    prUrl: rec.prUrl || null,
    conversation: rec.session ? 'open' : 'none',
  };
}

// One turn of Claude inside the sandbox. Without a message it starts the
// story's current phase in a new conversation; with one it answers the last.
function run(ctx, key, message) {
  const rec = need(ctx, key);
  if (message && !rec.session) return { error: `There is no conversation to answer yet. Start the phase first: sandbox run ${key}` };
  const claude = ['-p', message || `/story ${key}`, '--output-format', 'json', ...(message ? ['--resume', rec.session] : [])];
  const launch = sandboxConfig(ctx).launch;
  const args = launch === 'exec'
    ? ['exec', rec.name, 'claude', '--dangerously-skip-permissions', ...claude]
    : ['--no-input', 'run', '--name', rec.name, '--', ...claude];
  const r = sbx(args);
  const out = lastJson(r.out);
  if (!out || out.result === undefined) {
    return { error: `Claude did not answer from the sandbox: ${why(r)}`,
      hint: `Set "launch" under "sandbox" in the project config to "${launch === 'exec' ? 'run' : 'exec'}" and try again, or work in it directly: bdw sandbox open ${key}` };
  }
  if (out.session_id) save(ctx, Object.assign(rec, { session: out.session_id }));
  return { key, reply: out.result, failed: out.is_error || undefined, costUsd: out.total_cost_usd, state: status(ctx, key) };
}

function open(ctx, key) {
  const rec = need(ctx, key);
  return sbx(['run', '--name', rec.name], { stdio: 'inherit' }).code;
}

// Asks the sandbox's git, so nothing in the clone's .git runs on this computer.
function diff(ctx, key) {
  const rec = need(ctx, key);
  const remote = ctx.config.remote || 'origin';
  const files = sbx(['exec', rec.name, 'git', 'status', '--short']);
  const d = sbx(['exec', rec.name, 'git', '--no-pager', 'diff', '--no-color', '--merge-base', `${remote}/${ctx.config.defaultBranch || 'main'}`]);
  if (d.code !== 0) throw new Error(why(d));
  return clean(`${files.out.trim() ? `Not committed yet:\n${files.out}\n` : ''}${d.out}`);
}

const CI_FILES = ['.github/**', '.gitlab-ci.yml', '.circleci/**', 'Jenkinsfile', 'azure-pipelines.yml'];

// Brings the story's commits into the main checkout as a normal local branch.
function fetch(ctx, key) {
  const rec = need(ctx, key);
  const ref = `refs/heads/${rec.branch}`;
  const r = c.run('git', ['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', rec.dir, `${ref}:${ref}`], { cwd: ctx.main });
  if (r.code !== 0) return { error: `could not fetch ${rec.branch} from the sandbox's clone: ${(r.err || r.out).trim()}` };
  const head = c.git(ctx.main, 'rev-parse', ref);
  const remote = ctx.config.remote || 'origin';
  const def = ctx.config.defaultBranch || 'main';
  const base = c.git(ctx.main, 'merge-base', ref, `${remote}/${def}`) || c.git(ctx.main, 'merge-base', ref, def);
  const changed = (filter) => c.gitLines(ctx.main, 'diff', '--name-only', '--no-renames', `--diff-filter=${filter}`, base, ref);
  const guarded = [...new Set([
    ...changed('MD').filter((f) => c.matchesAny(f, ctx.config.protected)),
    ...changed('AMD').filter((f) => c.matchesAny(f, CI_FILES)),
  ])];
  save(ctx, Object.assign(rec, { fetched: head }));
  const inside = guest(rec, ['status', key]);
  return {
    key, branch: rec.branch, head, base,
    commits: c.gitLines(ctx.main, 'log', '--oneline', `${base}..${ref}`),
    stat: c.git(ctx.main, 'diff', '--stat', base, ref),
    approval: hostApproval(ctx, rec),
    protectedChanges: guarded,
    uncommittedFiles: inside.error ? undefined : inside.dirtyFiles,
    error: undefined,
  };
}

// Pushes exactly what the last fetch brought over, and nothing newer.
function push(ctx, key, allowProtected) {
  const rec = need(ctx, key);
  const ref = `refs/heads/${rec.branch}`;
  const head = c.git(ctx.main, 'rev-parse', '--verify', '--quiet', ref);
  if (!rec.fetched || head !== rec.fetched) return { error: `Fetch and look at the changes first: sandbox fetch ${key}` };
  const now = fetch(ctx, key);
  if (now.error) return now;
  if (now.head !== head) return { error: `The sandbox has new commits (${now.head.slice(0, 10)}) since you looked. Look at them, then push again.`, stat: now.stat };
  if (now.approval !== 'valid') return { error: `The spec's approval on this computer is "${now.approval}". Read the spec and run in your own terminal: bdw approve ${key}` };
  if (now.protectedChanges.length && !allowProtected) {
    return { error: 'Protected or CI files changed. Only if the user agrees to each of these, push again with --allow-protected.', protectedChanges: now.protectedChanges };
  }
  const remote = ctx.config.remote || 'origin';
  const r = c.run('git', ['push', '--set-upstream', remote, `${ref}:${ref}`], { cwd: ctx.main });
  if (r.code !== 0) return { error: `git push failed: ${(r.err || r.out).trim()}` };
  return { key, pushed: head, branch: rec.branch, uncommittedFiles: now.uncommittedFiles };
}

function setPrUrl(ctx, key, url) {
  const rec = need(ctx, key);
  if (!/^https:\/\/[^\s/]+\/[^\s/]+\/[^\s/]+\/pull\/\d+$/.test(url || '')) return { error: 'Usage: bdw sandbox pr-url PROJ-123 https://github.com/<owner>/<repo>/pull/<number>' };
  save(ctx, Object.assign(rec, { prUrl: url }));
  c.writeFile(safePath(rec, `.story/${key}/pr-url.txt`), `${url}\n`);
  return { key, prUrl: url };
}

// Small files in and out of the clone's .story/<KEY>/ folder.
function put(ctx, key, file) {
  const rec = need(ctx, key);
  const to = safePath(rec, `.story/${key}/${path.basename(file || '')}`);
  c.writeFile(to, fs.readFileSync(file));
  return { key, written: to };
}

function get(ctx, key, name) {
  const rec = need(ctx, key);
  const from = safePath(rec, `.story/${key}/${name || ''}`);
  if (!fs.existsSync(from)) return { error: `${name} does not exist in the sandbox's .story/${key} folder.` };
  const to = path.join(ctx.main, '.story', key, name);
  c.writeFile(to, fs.readFileSync(from));
  return { key, file: to };
}

function remove(ctx, key, force) {
  const rec = find(ctx, key);
  if (!rec) return { error: `${key} has no sandbox.` };
  if (rec.state === 'ready' && !force) {
    const f = fetch(ctx, key);
    if (f.error) return { error: `Not removed, because its commits could not be saved first. ${f.error}\nTo remove it anyway: --force` };
    if (f.uncommittedFiles !== 0) return { error: `Not removed: ${f.uncommittedFiles === undefined ? 'the sandbox did not say whether everything is committed' : `${f.uncommittedFiles} file(s) are not committed`}. To remove it anyway: --force` };
  }
  if (rec.state !== 'cloned') {
    const r = sbx(['rm', '--force', rec.name]);
    if (r.code !== 0) return { error: `sbx rm failed: ${why(r)}` };
  }
  fs.rmSync(recordPath(ctx, key), { force: true });
  return { key, removed: rec.name, note: `The clone is still at ${rec.dir}. Delete that folder when you no longer need it.` };
}

module.exports = {
  DEFAULT_SANDBOX, sandboxConfig, sandboxName, find, need, cloneCtx, guest, create, status, run, open, diff, fetch, push, setPrUrl, put, get, remove, clean, lastJson, safePath,
};
