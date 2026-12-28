'use strict';
// The Docker sandbox path, end to end, against a stand-in for Docker's sbx.
// The stand-in runs commands on this computer in the clone's folder, with a
// home folder of their own. It cannot show how the real sbx behaves.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const PKG = path.join(__dirname, '..');
const CLI = path.join(PKG, 'bin', 'cli.js');
const sandbox = require('../lib/sandbox');

const tmp = (p) => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const write = (root, rel, text) => { const p = path.join(root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
const read = (...p) => fs.readFileSync(path.join(...p), 'utf8');
function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, `git ${args.join(' ')}\n${r.stderr}`);
  return r.stdout.trim();
}

const FAKE_SBX = `
const fs = require('fs'), path = require('path'), { spawnSync } = require('child_process');
const dir = process.env.FAKE_SBX_DIR, home = path.join(dir, 'home'), stateFile = path.join(dir, 'state.json');
const args = process.argv.slice(2).filter((a) => a !== '--no-input');
const read = () => { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return {}; } };
const save = (s) => fs.writeFileSync(stateFile, JSON.stringify(s));
fs.appendFileSync(path.join(dir, 'log.txt'), JSON.stringify(args) + '\\n');
const [verb] = args, all = read();
if (verb === '--version') { console.log('sbx fake'); process.exit(0); }
if (fs.existsSync(path.join(dir, 'fail-' + verb))) { console.error('not signed in'); process.exit(1); }
if (verb === 'create') { all[args[args.indexOf('--name') + 1]] = args[args.length - 1]; save(all); process.exit(0); }
if (verb === 'policy') process.exit(0);
if (verb === 'rm') { delete all[args[args.length - 1]]; save(all); process.exit(0); }
if (verb === 'run' || verb === 'exec' && args[2] === 'claude') {
  console.log('Starting sandbox...');
  console.log(JSON.stringify({ result: 'reply to: ' + args[args.indexOf('-p') + 1], session_id: 's-1', is_error: false }));
  process.exit(0);
}
if (verb === 'exec') {
  const ws = all[args[1]];
  if (!ws) { console.error('no such sandbox'); process.exit(125); }
  fs.mkdirSync(home, { recursive: true });
  const env = { ...process.env, HOME: home, USERPROFILE: home, GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig') };
  for (const k of ['BDW_HOME', 'BDW_SBX', 'BDW_GH', 'CLAUDE_CONFIG_DIR', 'BDW_ALLOW_NON_TTY']) delete env[k];
  const r = spawnSync(args[2] === 'node' ? process.execPath : args[2], args.slice(3), { cwd: ws, env, stdio: 'inherit' });
  process.exit(r.status === null ? 1 : r.status);
}
process.exit(1);
`;

const SPEC_REL = '_bmad-output/implementation-artifacts/spec-proj-7-export.md';
const SPEC = (status, intent = 'Export rows as CSV.') => `---\ntitle: 'PROJ-7 export'\nstatus: '${status}'\n---\n\n<frozen-after-approval>\n${intent}\n</frozen-after-approval>\n`;

function fixture() {
  const base = tmp('bdw-sbx-');
  const f = { base, root: path.join(base, 'shop'), home: path.join(base, 'state'), box: path.join(base, 'box'), origin: path.join(base, 'origin.git') };
  fs.mkdirSync(f.box);
  write(f.box, 'sbx.js', FAKE_SBX);
  git(base, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  write(f.root, 'src/app.py', 'x = 1\n');
  write(f.root, '.github/workflows/ci.yml', 'on: push\n');
  write(f.root, '_bmad/_config/manifest.yaml', 'installation:\n  version: 6.12.4\n');
  write(f.root, '_bmad/custom/.gitignore', '*.user.toml\n');
  write(f.root, '.gitignore', '.env.test\n');
  git(f.root, 'init', '-q', '-b', 'main');
  git(f.root, 'config', 'user.name', 'Dev');
  git(f.root, 'config', 'user.email', 'dev@example.invalid');
  git(f.root, 'config', 'core.autocrlf', 'false');
  git(f.root, 'add', '-A');
  git(f.root, 'commit', '-qm', 'init');
  git(f.root, 'remote', 'add', 'origin', f.origin);
  git(f.root, 'push', '-q', 'origin', 'main');
  git(f.root, 'branch', 'someone-elses-work');
  write(f.root, '.env.test', 'LOCAL=1\n');
  f.env = { ...process.env, BDW_HOME: f.home, BDW_SBX: path.join(f.box, 'sbx.js'), FAKE_SBX_DIR: f.box };
  f.cli = (args, { cwd = f.root, env = {} } = {}) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', env: { ...f.env, ...env } });
    let json = null;
    try { json = JSON.parse(r.stdout); } catch { /* text */ }
    return { code: r.status, out: r.stdout, err: r.stderr, json };
  };
  assert.strictEqual(f.cli(['init', '--sandbox']).code, 0);
  f.cfgPath = f.cli(['config']).out.trim();
  f.config = (change) => { const cfg = JSON.parse(read(f.cfgPath)); change(cfg); fs.writeFileSync(f.cfgPath, JSON.stringify(cfg)); };
  f.config((cfg) => {
    cfg.sandbox.tools = []; // no downloads in the tests
    cfg.sandbox.copy = ['.env.test'];
    cfg.sandbox.allowNetwork = ['registry.example.com'];
    cfg.sandbox.setup = [{ cwd: '.', run: 'node -e "require(\'fs\').writeFileSync(\'.story/ran.txt\', \'yes\')"' }];
    cfg.checks = []; cfg.format = [];
    cfg.shell = 'C:/only/on/the/host.exe';
  });
  f.log = () => read(f.box, 'log.txt').trim().split('\n').map((l) => JSON.parse(l));
  // A hook as Claude Code would run it: inside the sandbox, or on the host.
  f.hook = (name, where, input) => {
    const guestHome = path.join(f.box, 'home');
    const env = where === 'guest' ? { ...process.env, HOME: guestHome, USERPROFILE: guestHome, GIT_CONFIG_GLOBAL: path.join(guestHome, '.gitconfig') } : f.env;
    if (where === 'guest') { delete env.BDW_HOME; delete env.CLAUDE_CONFIG_DIR; }
    const r = spawnSync(process.execPath, [path.join(PKG, 'hooks', `${name}.js`)], { cwd: f.base, encoding: 'utf8', env, input: JSON.stringify(input) });
    const j = r.stdout ? JSON.parse(r.stdout) : {};
    return { decision: j.decision || (j.hookSpecificOutput || {}).permissionDecision || null, reason: j.reason || (j.hookSpecificOutput || {}).permissionDecisionReason || '', message: j.systemMessage };
  };
  return f;
}
const approve = (f) => f.cli(['approve', 'PROJ-7'], { env: { BDW_ALLOW_NON_TTY: '1' } });

test('sandbox: /story-worktree creates a clone and a sandbox with working safeguards', () => {
  const f = fixture();
  const r = f.cli(['worktree', 'PROJ-7', '--slug', 'Export rows']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  const dir = path.join(f.base, 'shop-stories', 'PROJ-7');
  assert.strictEqual(r.json.path, dir);
  assert.strictEqual(r.json.branch, 'story/PROJ-7-export-rows');
  assert.match(r.json.sandbox.name, /^shop-proj-7-[0-9a-f]{4}$/);
  assert.ok(r.json.copied.includes('.env.test'));
  assert.ok(r.json.copied.includes('_bmad/custom/bmad-build.user.toml'));

  // A real clone, with LF, only this story's branch, and the real origin.
  assert.ok(fs.statSync(path.join(dir, '.git')).isDirectory());
  assert.strictEqual(git(dir, 'config', 'core.autocrlf'), 'false');
  assert.strictEqual(git(dir, 'branch', '--format=%(refname:short)'), 'story/PROJ-7-export-rows');
  assert.strictEqual(git(dir, 'remote', 'get-url', 'origin'), f.origin);
  assert.strictEqual(git(dir, 'status', '--porcelain'), '');

  // Set up from the inside, and the temporary copy of this package is gone.
  assert.strictEqual(read(dir, '.story/ran.txt'), 'yes');
  assert.ok(!fs.existsSync(path.join(dir, '.story/.bdw')));
  const inside = path.join(f.box, 'home');
  assert.match(read(inside, '.claude/settings.json'), /bmad-dev-workflow\/hooks\/gate\.js/);
  assert.ok(fs.existsSync(path.join(inside, '.claude/skills/story/sandbox.md')));
  const stateDir = path.join(inside, '.bmad-dev-workflow/projects');
  const cfg = JSON.parse(read(stateDir, fs.readdirSync(stateDir)[0], 'config.json'));
  assert.strictEqual(cfg.worktree.enabled, false);
  assert.strictEqual(cfg.shell, undefined);
  assert.ok(f.log().some((a) => a[0] === 'policy' && a.includes('--sandbox') && a.includes('registry.example.com')));

  // Again: nothing new.
  assert.strictEqual(f.cli(['worktree', 'PROJ-7']).json.created, false);
  assert.strictEqual(f.log().filter((a) => a[0] === 'create').length, 1);
  const st = f.cli(['status', 'PROJ-7']).json;
  assert.strictEqual(st.phase, 'A');
  assert.strictEqual(st.intentSaved, false);
  assert.strictEqual(st.sandbox.dir, dir);
  // Another story has none yet; and a story can opt out.
  assert.strictEqual(f.cli(['status', 'PROJ-70']).json.needsWorktree, true);
  assert.strictEqual(f.cli(['worktree', 'PROJ-8', '--no-sandbox']).json.sandbox, undefined);
});

test('sandbox: a failed creation continues where it stopped', () => {
  const f = fixture();
  write(f.box, 'fail-create', '');
  const bad = f.cli(['worktree', 'PROJ-7']);
  assert.strictEqual(bad.code, 1);
  assert.match(bad.json.error, /not signed in[\s\S]*sbx login/);
  assert.match(f.cli(['status', 'PROJ-7']).json.error, /not finished/);
  fs.rmSync(path.join(f.box, 'fail-create'));
  assert.strictEqual(f.cli(['worktree', 'PROJ-7']).json.created, true);
  const missing = f.cli(['worktree', 'PROJ-9'], { env: { BDW_SBX: 'no-such-sbx-program' } });
  assert.match(missing.json.error, /not installed/);
});

test('sandbox: hooks inside fail closed, and hand pushes and Jira to the host', () => {
  const f = fixture();
  f.cli(['worktree', 'PROJ-7']);
  const dir = path.join(f.base, 'shop-stories', 'PROJ-7');
  const file = path.join(dir, 'src/app.py');
  const edit = () => f.hook('protect', 'guest', { cwd: dir, tool_name: 'Edit', tool_input: { file_path: file } });
  const bash = (command, cwd = dir) => f.hook('protect', 'guest', { cwd, tool_name: 'Bash', tool_input: { command } });
  write(dir, '.story/PROJ-7/intent.md', 'x');
  assert.match(edit().reason, /no spec yet/);
  for (const cmd of ['git push', 'gh pr create --draft']) assert.match(bash(cmd).reason, /not from inside the sandbox/);
  assert.strictEqual(bash('git push', f.base).decision, 'deny'); // also after moving out of the repo
  assert.strictEqual(f.hook('protect', 'guest', { cwd: dir, tool_name: 'mcp__atlassian__editJiraIssue', tool_input: {} }).decision, 'deny');
  assert.strictEqual(bash('node ~/.claude/bmad-dev-workflow/bin/cli.js sandbox-approve PROJ-7 abc x').decision, 'deny');
  assert.strictEqual(bash('ls').decision, null);

  // Leaving the story branch does not switch the hooks off.
  git(dir, 'switch', '-q', '-c', 'elsewhere');
  assert.match(edit().reason, /this sandbox is for PROJ-7/);
  git(dir, 'switch', '-q', 'story/PROJ-7');

  // Nor does a repository git cannot read.
  fs.renameSync(path.join(dir, '.git'), path.join(dir, 'git-away'));
  assert.match(edit().reason, /cannot be read/);
  assert.strictEqual(bash('git commit -m x').decision, 'deny');
  const stop = f.hook('gate', 'guest', { cwd: dir, hook_event_name: 'Stop' });
  assert.strictEqual(stop.decision, 'block');
  assert.match(stop.reason, /could not check/);
  const again = f.hook('gate', 'guest', { cwd: dir, hook_event_name: 'Stop', stop_hook_active: true });
  assert.strictEqual(again.decision, null);
  assert.match(again.message, /could not check/);
});

test('hooks on the host: a story folder git cannot read is blocked, other folders are left alone', () => {
  const f = fixture();
  const broken = path.join(f.base, 'mounted-worktree');
  write(broken, '.git', 'gitdir: C:/src/shop/.git/worktrees/PROJ-7\n');
  const edit = () => f.hook('protect', 'host', { cwd: broken, tool_name: 'Edit', tool_input: { file_path: path.join(broken, 'a.py') } });
  assert.strictEqual(edit().decision, null); // not a story
  write(broken, '.story/PROJ-7/intent.md', 'x');
  assert.match(edit().reason, /git cannot read/);
  assert.strictEqual(f.hook('gate', 'host', { cwd: broken, hook_event_name: 'Stop' }).decision, 'block');
});

test('sandbox: run, approve, fetch, push, PR and remove', () => {
  const f = fixture();
  f.cli(['worktree', 'PROJ-7', '--slug', 'export']);
  const dir = path.join(f.base, 'shop-stories', 'PROJ-7');
  const branch = 'story/PROJ-7-export';

  // The conversation: a phase starts fresh, an answer continues it.
  assert.match(f.cli(['sandbox', 'run', 'PROJ-7', '--message', 'hi']).json.error, /no conversation/);
  assert.strictEqual(f.cli(['sandbox', 'run', 'PROJ-7']).json.reply, 'reply to: /story PROJ-7');
  assert.strictEqual(f.cli(['sandbox', 'run', 'PROJ-7', '--message', 'use "B", $5']).json.reply, 'reply to: use "B", $5');
  const runs = f.log().filter((a) => a[0] === 'run');
  assert.ok(!runs[0].includes('--resume'));
  assert.deepStrictEqual(runs[1].slice(-2), ['--resume', 's-1']);
  f.config((cfg) => { cfg.sandbox.launch = 'exec'; });
  assert.strictEqual(f.cli(['sandbox', 'run', 'PROJ-7']).json.reply, 'reply to: /story PROJ-7');

  // Intake goes in from the host.
  write(f.root, '.story/PROJ-7/intent.md', 'the story');
  assert.strictEqual(f.cli(['sandbox', 'put', 'PROJ-7', path.join('.story', 'PROJ-7', 'intent.md')]).code, 0);
  assert.strictEqual(read(dir, '.story/PROJ-7/intent.md'), 'the story');

  // Approval: recorded on the host, and known inside.
  write(dir, SPEC_REL, SPEC('ready-for-dev'));
  assert.strictEqual(f.cli(['status', 'PROJ-7']).json.approval, 'missing');
  const ok = approve(f);
  assert.strictEqual(ok.code, 0, ok.out + ok.err);
  assert.match(ok.out, /Export rows as CSV/);
  let st = f.cli(['status', 'PROJ-7']).json;
  assert.strictEqual(st.approval, 'valid');
  assert.strictEqual(st.phase, 'B');
  assert.strictEqual(f.hook('protect', 'guest', { cwd: dir, tool_name: 'Edit', tool_input: { file_path: path.join(dir, 'src/app.py') } }).decision, null);

  // Work, then look at it from the host.
  write(dir, 'src/app.py', 'x = 2\n');
  assert.match(f.cli(['sandbox', 'diff', 'PROJ-7']).out, /\+x = 2/);
  write(dir, SPEC_REL, SPEC('done'));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'Export\n\nRefs: PROJ-7');
  assert.match(f.cli(['sandbox', 'push', 'PROJ-7']).json.error, /Fetch and look/);
  let got = f.cli(['sandbox', 'fetch', 'PROJ-7']).json;
  assert.strictEqual(got.commits.length, 1);
  assert.deepStrictEqual(got.protectedChanges, []);
  assert.strictEqual(got.uncommittedFiles, 0);
  assert.strictEqual(git(f.root, 'show', `${branch}:src/app.py`), 'x = 2');

  // A commit made after the user looked is not pushed unseen.
  write(dir, '.github/workflows/new.yml', 'on: push\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'sneaky');
  assert.match(f.cli(['sandbox', 'push', 'PROJ-7']).json.error, /new commits/);
  // CI files need an explicit yes.
  const guarded = f.cli(['sandbox', 'push', 'PROJ-7']);
  assert.strictEqual(guarded.code, 1);
  assert.deepStrictEqual(guarded.json.protectedChanges, ['.github/workflows/new.yml']);
  // A spec changed after approval blocks the push, whatever the sandbox's own record says.
  write(dir, SPEC_REL, SPEC('done', 'Something else.'));
  assert.match(f.cli(['sandbox', 'push', 'PROJ-7', '--allow-protected']).json.error, /"stale"/);
  write(dir, SPEC_REL, SPEC('done'));
  const pushed = f.cli(['sandbox', 'push', 'PROJ-7', '--allow-protected']);
  assert.strictEqual(pushed.code, 0, pushed.out);
  assert.strictEqual(git(f.origin, 'rev-parse', branch), git(dir, 'rev-parse', 'HEAD'));

  // The PR is read on the host and handed in.
  assert.strictEqual(f.cli(['sandbox', 'pr-url', 'PROJ-7', 'https://example.com/x']).code, 1);
  const url = 'https://github.com/acme/shop/pull/42';
  assert.strictEqual(f.cli(['sandbox', 'pr-url', 'PROJ-7', url]).json.prUrl, url);
  st = f.cli(['status', 'PROJ-7']).json;
  assert.strictEqual(st.phase, 'D');
  write(f.base, 'gh.js', `const a = process.argv; if (a[2] === 'pr') { if (a[4] !== '${url}') process.exit(1); console.log(JSON.stringify({ url: a[4], state: 'OPEN', headRefOid: 'abc' })); }`);
  assert.strictEqual(f.cli(['pr', 'PROJ-7'], { env: { BDW_GH: path.join(f.base, 'gh.js') } }).json.pr.number, 42);
  assert.strictEqual(JSON.parse(read(dir, '.story/PROJ-7/pr-snapshot.json')).pr.number, 42);

  // Removing keeps the work: not while something is uncommitted.
  write(dir, 'src/more.py', 'y = 1\n');
  assert.match(f.cli(['sandbox', 'rm', 'PROJ-7']).json.error, /1 file\(s\) are not committed/);
  fs.rmSync(path.join(dir, 'src/more.py'));
  assert.strictEqual(f.cli(['sandbox', 'rm', 'PROJ-7']).code, 0);
  assert.deepStrictEqual(JSON.parse(read(f.box, 'state.json')), {});
  assert.ok(fs.existsSync(dir));
});

test('sandbox: the host guards approvals and pushes from the main checkout', () => {
  const f = fixture();
  const bash = (command) => f.hook('protect', 'host', { cwd: f.root, tool_name: 'PowerShell', tool_input: { command } }).decision;
  assert.strictEqual(bash('bdw approve PROJ-7'), 'deny');
  assert.strictEqual(bash('sbx exec x node /a/bmad-dev-workflow/bin/cli.js sandbox-approve PROJ-7 h s'), 'deny');
  assert.strictEqual(bash('node "C:/Users/a/.claude/bmad-dev-workflow/bin/cli.js" sandbox push PROJ-7'), 'ask');
  assert.strictEqual(bash('bdw sandbox rm PROJ-7'), 'ask');
  assert.strictEqual(bash('bdw sandbox fetch PROJ-7'), null);
  assert.strictEqual(bash('git push'), null); // ordinary work in the main checkout is not ours
  const approvals = path.join(path.dirname(f.cfgPath), 'approvals', 'PROJ-7.json');
  assert.strictEqual(f.hook('protect', 'host', { cwd: f.root, tool_name: 'Write', tool_input: { file_path: approvals } }).decision, 'deny');
});

test('sandbox: links and logins do not cross the boundary', { skip: process.platform === 'win32' && 'needs symlinks' }, () => {
  const f = fixture();
  git(f.root, 'remote', 'set-url', 'origin', 'https://user:hunter2@git.example.invalid/shop.git');
  const r = f.cli(['worktree', 'PROJ-7']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  const dir = r.json.path;
  assert.ok(!read(dir, '.git/config').includes('hunter2'));
  write(f.base, 'secret.txt', 'host secret');
  fs.mkdirSync(path.join(dir, '.story/PROJ-7'), { recursive: true });
  fs.symlinkSync(path.join(f.base, 'secret.txt'), path.join(dir, '.story/PROJ-7/pr.md'));
  assert.match(f.cli(['sandbox', 'get', 'PROJ-7', 'pr.md']).err, /symbolic link/);
  assert.match(f.cli(['sandbox', 'get', 'PROJ-7', '../../.git/config']).err, /not a plain file name/);
  write(f.base, 'pr.md', 'overwrite');
  assert.match(f.cli(['sandbox', 'put', 'PROJ-7', path.join(f.base, 'pr.md')]).err, /symbolic link/);
  assert.strictEqual(read(f.base, 'secret.txt'), 'host secret');
});

test('sandbox: reads JSON between progress lines, and drops terminal codes', () => {
  assert.deepStrictEqual(sandbox.lastJson('Starting...\r\n{"a":1}\n'), { a: 1 });
  assert.deepStrictEqual(sandbox.lastJson('x\n{\n  "a": 1\n}\n'), { a: 1 });
  assert.strictEqual(sandbox.lastJson('nothing'), null);
  assert.strictEqual(sandbox.clean('\x1b[2Jok\x07\n'), 'ok\n');
});
