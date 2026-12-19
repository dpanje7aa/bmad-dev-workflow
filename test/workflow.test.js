'use strict';
// End-to-end tests of the CLI and hooks against throwaway git repos.
// Run with: npm test
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const PKG = path.join(__dirname, '..');
const CLI = path.join(PKG, 'bin', 'cli.js');
const hook = (name) => path.join(PKG, 'hooks', `${name}.js`);
const c = require('../lib/common');
const spec = require('../lib/spec');
const inst = require('../lib/install');

function tmp(prefix) { return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix))); }
function write(root, rel, text) { const p = path.join(root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); }
function sh(cwd, cmd, env = {}) {
  const r = spawnSync(cmd, { cwd, shell: true, encoding: 'utf8', env: { ...process.env, ...env } }); // sh, or cmd.exe on Windows
  if (r.status !== 0) throw new Error(`${cmd}\n${r.stdout}${r.stderr}`);
  return r.stdout;
}
function node(script, args, { cwd, home, input, env = {} }) {
  const r = spawnSync(process.execPath, [script, ...args], {
    cwd, encoding: 'utf8', input: input === undefined ? '' : JSON.stringify(input),
    env: { ...process.env, BDW_HOME: home, ...env },
  });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* not json */ }
  return { code: r.status, out: r.stdout, err: r.stderr, json };
}
const decision = (r) => r.json && r.json.hookSpecificOutput && r.json.hookSpecificOutput.permissionDecision;

const SPEC = (status, intent = 'Export filtered rows as CSV.', log) => `---
title: 'PROJ-7 export'
status: '${status}' # draft | ready-for-dev | in-progress | in-review | done
route: 'dispatch'
---

<frozen-after-approval reason="human-owned intent">

## Intent

**Problem:** ${intent}

</frozen-after-approval>

## Tasks & Acceptance
- [ ] \`api/app.py\` -- add export
${log === undefined ? '' : `\n## Review Triage Log\n\n<!-- Append-only. -->\n${log}\n## Design Notes\n`}`;

// A small monorepo: JS front end (turbo), Python API, BMAD installed, e2e tests, a migration.
function fixture() {
  const root = tmp('bdw-repo-');
  const home = tmp('bdw-home-');
  write(root, 'package.json', JSON.stringify({ name: 'mono', devDependencies: { prettier: '3', eslint: '9', turbo: '2' } }));
  write(root, 'pnpm-lock.yaml', '');
  write(root, 'turbo.json', JSON.stringify({ tasks: { lint: {}, typecheck: {}, test: {}, build: {} } }));
  write(root, 'apps/web/package.json', JSON.stringify({ name: 'web', scripts: { lint: 'eslint .', test: 'vitest run' } }));
  write(root, 'apps/web/src/App.tsx', 'export const App = () => null;\n');
  write(root, 'apps/web/playwright.config.ts', 'export default {};\n');
  write(root, 'apps/web/e2e/login.spec.ts', '// existing e2e\n');
  write(root, 'services/api/pyproject.toml', '[tool.ruff]\n[tool.mypy]\n[tool.pytest.ini_options]\n[project]\ndependencies=["pytest-testmon"]\n');
  write(root, 'services/api/app.py', 'x = 1\n');
  write(root, 'services/api/migrations/0001_init.sql', 'create table t();\n');
  write(root, '.github/workflows/ci.yml', 'on: push\n');
  write(root, '.github/pull_request_template.md', '## Summary\n');
  write(root, '_bmad/_config/manifest.yaml', 'installation:\n  version: 6.12.4\n');
  write(root, '_bmad/custom/.gitignore', '*.user.toml\n');
  write(root, '.claude/skills/bmad-build/SKILL.md', '---\nname: bmad-build\n---\n');
  sh(root, 'git init -q -b main && git config core.autocrlf false && git add -A && git -c user.email=t@t -c user.name=t commit -qm init');
  return { root, home };
}

function initProject(f, checks) {
  const r = node(CLI, ['init'], { cwd: f.root, home: f.home });
  assert.strictEqual(r.code, 0, r.err);
  const cfgPath = node(CLI, ['config'], { cwd: f.root, home: f.home }).out.trim();
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  if (checks) {
    cfg.checks = checks; cfg.format = [];
    cfg.frozenTests = { enforce: true, commands: [{ match: ['**/test_*.py'], cwd: '.', run: 'node ./run-frozen.js {files}' }] };
    fs.writeFileSync(cfgPath, JSON.stringify(cfg));
  }
  return { cfgPath, cfg };
}

const SPEC_REL = '_bmad-output/implementation-artifacts/spec-proj-7-export.md';
function approve(f) {
  const r = node(CLI, ['approve', 'PROJ-7'], { cwd: f.root, home: f.home, env: { BDW_ALLOW_NON_TTY: '1' } });
  assert.strictEqual(r.code, 0, r.out + r.err);
}

test('glob matching', () => {
  assert.ok(c.matchesAny('apps/web/src/a.tsx', ['**/*.{ts,tsx}']));
  assert.ok(c.matchesAny('a.ts', ['**/*.{ts,tsx}']));
  assert.ok(!c.matchesAny('a.py', ['**/*.{ts,tsx}']));
  assert.ok(c.matchesAny('services/api/migrations/1.sql', ['services/api/migrations/**']));
  assert.ok(!c.matchesAny('services/api/app.py', ['services/api/migrations/**']));
  assert.ok(!c.matchesAny('src/a/b.py', ['src/*.py']));
});

test('spec frontmatter and frozen block', () => {
  const fm = spec.parseFrontmatter(SPEC('ready-for-dev'));
  assert.strictEqual(fm.status, 'ready-for-dev');
  assert.strictEqual(fm.route, 'dispatch');
  assert.match(spec.frozenBlock(SPEC('draft')), /Export filtered rows/);
  assert.strictEqual(spec.frozenBlock('no block'), null);
});

test('install merges hooks without touching the user\'s own, and uninstall removes only ours', () => {
  const dir = tmp('bdw-claude-');
  write(dir, 'settings.json', JSON.stringify({ model: 'opus', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } }));
  inst.install(dir);
  inst.install(dir); // idempotent
  let st = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  assert.strictEqual(st.model, 'opus');
  assert.strictEqual(st.hooks.Stop.length, 2);
  assert.strictEqual(st.hooks.PreToolUse.length, 2);
  assert.strictEqual(st.hooks.SubagentStop[0].matcher, 'story-builder');
  for (const f of ['skills/story/SKILL.md', 'skills/story-init/SKILL.md', 'skills/story-worktree/SKILL.md', 'agents/story-builder.md', 'agents/story-explainer.md',
    'agents/story-reporter.md', 'agents/ponytail-reviewer.md', 'bmad-dev-workflow/hooks/gate.js', 'bmad-dev-workflow/lib/review.js', 'bmad-dev-workflow/bin/bdw', 'bmad-dev-workflow/bin/bdw.cmd', 'bmad-dev-workflow/templates/pr-body.md']) {
    assert.ok(fs.existsSync(path.join(dir, f)), f);
  }
  assert.ok(fs.existsSync(path.join(dir, 'settings.json.bdw-backup')));
  // the installed copy runs on its own
  assert.match(sh(dir, `node bmad-dev-workflow/bin/cli.js help`), /Jira story to pull request/);
  inst.uninstall(dir);
  st = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  assert.deepStrictEqual(st.hooks, { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] });
  assert.ok(!fs.existsSync(path.join(dir, 'skills/story')));
  assert.ok(!fs.existsSync(path.join(dir, 'agents/story-builder.md')));
});

test('install refuses to touch a broken settings.json', () => {
  const dir = tmp('bdw-claude-');
  write(dir, 'settings.json', '{ not json');
  assert.throws(() => inst.install(dir), /not valid JSON/);
  assert.ok(!fs.existsSync(path.join(dir, 'bmad-dev-workflow')));
});

test('init detects the monorepo and writes nothing tracked', () => {
  const f = fixture();
  const { cfg } = initProject(f);
  assert.strictEqual(cfg.defaultBranch, 'main');
  assert.strictEqual(cfg.jsTool, 'turbo');
  assert.strictEqual(cfg.bmad.version, '6.12.4');
  assert.ok(cfg.bmad.hasBuild);
  const runs = cfg.checks.map((k) => k.run);
  assert.ok(runs.includes('pnpm exec turbo run lint typecheck test --affected'), runs.join('|'));
  assert.ok(runs.includes('ruff check .') && runs.includes('mypy .') && runs.includes('pytest -q --testmon'), runs.join('|'));
  assert.deepStrictEqual(cfg.checks.find((k) => k.run === 'mypy .').cwd, 'services/api');
  for (const g of ['apps/web/e2e/**', 'services/api/migrations/**', '.github/workflows/**', '_bmad/**']) assert.ok(cfg.protected.includes(g), g);
  assert.strictEqual(cfg.prTemplate, '.github/pull_request_template.md');
  assert.ok(cfg.frozenTests.commands.some((k) => k.run === 'pnpm exec playwright test {files}' && k.cwd === 'apps/web'));
  assert.ok(cfg.format.some((r) => r.run[0].includes('prettier')) && cfg.format.some((r) => r.run[0].includes('ruff format')));
  assert.match(fs.readFileSync(path.join(f.root, '_bmad/custom/bmad-build.user.toml'), 'utf8'), /story-builder/);
  assert.strictEqual(sh(f.root, 'git status --porcelain'), '', 'repo must stay clean');
  // a second init keeps the developer's edits
  assert.match(node(CLI, ['init'], { cwd: f.root, home: f.home }).out, /Kept existing/);
});

test('hooks do nothing outside story branches and uninitialised projects', () => {
  const f = fixture();
  const edit = { cwd: f.root, tool_name: 'Edit', tool_input: { file_path: path.join(f.root, 'apps/web/e2e/login.spec.ts') } };
  assert.strictEqual(node(hook('protect'), [], { cwd: f.root, home: f.home, input: edit }).out, '');
  initProject(f);
  assert.strictEqual(node(hook('protect'), [], { cwd: f.root, home: f.home, input: edit }).out, '', 'main branch is untouched');
  assert.strictEqual(node(hook('gate'), [], { cwd: f.root, home: f.home, input: { cwd: f.root, hook_event_name: 'Stop' } }).out, '');
});

test('protect: approval, protected files, frozen tests, shell commands, Jira', () => {
  const f = fixture();
  initProject(f);
  sh(f.root, 'git checkout -q -b story/PROJ-7-export');
  const run = (input) => node(hook('protect'), [], { cwd: f.root, home: f.home, input: { cwd: f.root, ...input } });
  const edit = (rel) => run({ tool_name: 'Edit', tool_input: { file_path: path.join(f.root, rel) } });
  const bash = (command) => run({ tool_name: 'Bash', tool_input: { command } });

  // Before intake the workflow is not active for this key: normal edits pass.
  assert.strictEqual(edit('services/api/app.py').out, '');
  // Protected existing files are blocked as soon as we are on a story branch.
  assert.strictEqual(decision(edit('apps/web/e2e/login.spec.ts')), 'deny');
  assert.strictEqual(decision(edit('services/api/migrations/0001_init.sql')), 'deny');
  assert.strictEqual(decision(edit('.github/workflows/ci.yml')), 'deny');

  // Intake done, no spec: source edits are blocked, workflow files are not.
  write(f.root, '.story/PROJ-7/intent.md', '# PROJ-7\n');
  assert.strictEqual(decision(edit('services/api/app.py')), 'deny');
  assert.strictEqual(edit('.story/PROJ-7/guide.html').out, '');
  assert.strictEqual(edit(SPEC_REL).out, '');

  // Spec written but not approved: still blocked, and the builder cannot start.
  write(f.root, SPEC_REL, SPEC('ready-for-dev'));
  let r = edit('services/api/app.py');
  assert.strictEqual(decision(r), 'deny');
  assert.match(r.out, /bdw approve PROJ-7/);
  assert.strictEqual(decision(run({ tool_name: 'Agent', tool_input: { subagent_type: 'story-builder' } })), 'deny');
  assert.strictEqual(run({ tool_name: 'Agent', tool_input: { subagent_type: 'spec-critic' } }).out, '');

  // The agent cannot approve for the human.
  assert.strictEqual(decision(bash('node ~/.claude/bmad-dev-workflow/bin/cli.js approve PROJ-7')), 'deny');
  assert.strictEqual(decision(bash('bdw approve PROJ-7')), 'deny');
  assert.strictEqual(decision(bash('node "/home/me/.claude/bmad-dev-workflow/bin/cli.js" approve PROJ-7')), 'deny');
  // The same rules apply to the PowerShell tool on Windows.
  const pwsh = (command) => run({ tool_name: 'PowerShell', tool_input: { command } });
  assert.strictEqual(decision(pwsh('node "C:\\Users\\me\\.claude\\bmad-dev-workflow\\bin\\cli.js" approve PROJ-7')), 'deny');
  assert.strictEqual(decision(pwsh('bdw.cmd approve PROJ-7')), 'deny');
  assert.strictEqual(decision(pwsh('Set-Content .story/PROJ-7/allow-protected.txt "apps/web/e2e/login.spec.ts"')), 'deny');
  assert.strictEqual(decision(pwsh('git push -u origin HEAD')), 'ask');
  assert.strictEqual(decision(pwsh('git push --force')), 'deny');
  assert.strictEqual(pwsh('git status; Get-ChildItem').out, '');
  assert.strictEqual(decision(run({ tool_name: 'Write', tool_input: { file_path: path.join(f.home, 'projects/x/approvals/PROJ-7.json') } })), 'deny');
  assert.strictEqual(decision(edit('.story/PROJ-7/allow-protected.txt')), 'deny');
  const noTty = node(CLI, ['approve', 'PROJ-7'], { cwd: f.root, home: f.home });
  assert.strictEqual(noTty.code, 1);
  assert.match(noTty.err, /own terminal/);

  // Human approves: edits and the builder are allowed.
  approve(f);
  assert.strictEqual(edit('services/api/app.py').out, '');
  assert.strictEqual(edit('services/api/new_module.py').out, '');
  assert.strictEqual(edit('services/api/migrations/0002_new.sql').out, '', 'new migration files are allowed');
  assert.strictEqual(run({ tool_name: 'Agent', tool_input: { subagent_type: 'story-builder' } }).out, '');

  // The approved intent changes: blocked again until re-approved.
  write(f.root, SPEC_REL, SPEC('in-progress', 'Export ALL rows, ignoring filters.'));
  assert.match(edit('services/api/app.py').out, /changed after it was approved/);
  approve(f);
  assert.strictEqual(edit('services/api/app.py').out, '');

  // The human can allow one protected file.
  write(f.root, '.story/PROJ-7/allow-protected.txt', 'services/api/migrations/0001_init.sql\n');
  assert.strictEqual(edit('services/api/migrations/0001_init.sql').out, '');
  assert.strictEqual(decision(edit('apps/web/e2e/login.spec.ts')), 'deny');

  // Frozen acceptance tests.
  write(f.root, 'services/api/tests/test_export.py', 'def test_export(): assert False\n');
  sh(f.root, 'git add services && git -c user.email=t@t -c user.name=t commit -qm "tests Refs: PROJ-7" && git tag frozen/story/PROJ-7-export');
  r = edit('services/api/tests/test_export.py');
  assert.strictEqual(decision(r), 'deny');
  assert.match(r.out, /frozen acceptance test/);

  // Shell commands.
  assert.strictEqual(decision(bash('git push -u origin HEAD')), 'ask');
  assert.strictEqual(decision(bash('git push --force origin HEAD')), 'deny');
  assert.strictEqual(decision(bash('git commit --no-verify -m x')), 'deny');
  assert.strictEqual(decision(bash('git tag -d frozen/story/PROJ-7-export')), 'deny');
  assert.strictEqual(decision(bash('gh pr create --draft --title x')), 'ask');
  assert.strictEqual(bash('git status && pytest -q').out, '');
  assert.strictEqual(bash('git commit -m "feat: export Refs: PROJ-7"').out, '');

  // Jira: reads pass, writes ask.
  assert.strictEqual(run({ tool_name: 'mcp__atlassian__getJiraIssue', tool_input: {} }).out, '');
  assert.strictEqual(decision(run({ tool_name: 'mcp__atlassian__transitionJiraIssue', tool_input: {} })), 'ask');
  assert.strictEqual(decision(run({ tool_name: 'mcp__claude_ai_Atlassian__addOrEditJiraIssueComment', tool_input: {} })), 'ask');
});

test('gate: blocks a red builder, passes a green one, catches tampering', () => {
  const f = fixture();
  initProject(f, [{ name: 'py tests', when: ['services/api/**/*.py'], cwd: '.', run: 'node ./run-checks.js' }]);
  write(f.root, 'run-checks.js', "if (!require('fs').readFileSync('services/api/app.py', 'utf8').includes('x = 2')) { console.log('FAILED test_value: expected 2'); process.exit(1); }\n");
  write(f.root, 'run-frozen.js', "const fs = require('fs');\nfs.appendFileSync('frozen.log', 'ran ' + process.argv.slice(2).join(' ') + '\\n');\nif (!fs.readFileSync('services/api/app.py', 'utf8').includes('export')) { console.log('FAILED test_export'); process.exit(1); }\n");
  sh(f.root, 'git add -A && git -c user.email=t@t -c user.name=t commit -qm scripts && git checkout -q -b story/PROJ-7-export');
  write(f.root, '.story/PROJ-7/intent.md', '# PROJ-7\n');
  write(f.root, SPEC_REL, SPEC('ready-for-dev'));
  approve(f);
  write(f.root, 'services/api/tests/test_export.py', 'def test_export(): assert False\n');
  sh(f.root, 'git add services && git -c user.email=t@t -c user.name=t commit -qm "tests" && git tag frozen/story/PROJ-7-export');
  const gate = (extra = {}) => node(hook('gate'), [], { cwd: f.root, home: f.home, input: { cwd: f.root, hook_event_name: 'Stop', ...extra } });
  const builder = { hook_event_name: 'SubagentStop', agent_type: 'story-builder' };

  // Approved, tests red, nothing built: the main session may stop (red phase).
  assert.strictEqual(gate().out, '');
  // Other subagents are never gated.
  assert.strictEqual(gate({ hook_event_name: 'SubagentStop', agent_type: 'acceptance-writer' }).out, '');

  // Builder tries to finish with failing checks.
  write(f.root, 'services/api/app.py', 'x = 3\n');
  let r = gate(builder);
  assert.strictEqual(r.json.decision, 'block');
  assert.match(r.json.reason, /py tests failed/);
  assert.match(r.json.reason, /FAILED test_value/);
  assert.match(r.json.reason, /Frozen acceptance tests failed/);

  // Builder "fixes" it by editing the frozen test through the shell.
  write(f.root, 'services/api/app.py', 'x = 2\nexport = True\n');
  write(f.root, 'services/api/tests/test_export.py', 'def test_export(): assert True\n');
  r = gate(builder);
  assert.strictEqual(r.json.decision, 'block');
  assert.match(r.json.reason, /Frozen acceptance tests were changed/);
  sh(f.root, 'git checkout frozen/story/PROJ-7-export -- services/api/tests/test_export.py');

  // Builder edits an existing migration through the shell.
  fs.appendFileSync(path.join(f.root, 'services/api/migrations/0001_init.sql'), '-- sneaky\n');
  r = gate(builder);
  assert.match(r.json.reason, /Protected existing files were changed: services\/api\/migrations\/0001_init.sql/);
  sh(f.root, 'git checkout -- services/api/migrations/0001_init.sql');

  // Green: passes, frozen tests were run with the right file, and the result is cached.
  fs.rmSync(path.join(f.root, 'frozen.log'), { force: true });
  r = gate(builder);
  assert.strictEqual(r.out, '', r.out);
  assert.match(fs.readFileSync(path.join(f.root, 'frozen.log'), 'utf8'), /ran services\/api\/tests\/test_export.py/);
  fs.rmSync(path.join(f.root, 'frozen.log'));
  assert.strictEqual(gate(builder).out, '');
  assert.ok(!fs.existsSync(path.join(f.root, 'frozen.log')), 'unchanged tree is not re-checked');

  // Built story: the main session is gated too.
  write(f.root, SPEC_REL, SPEC('done'));
  assert.strictEqual(gate().out, '');
  write(f.root, 'services/api/app.py', 'x = 9\nexport = True\n');
  assert.strictEqual(gate().json.decision, 'block');
  write(f.root, 'services/api/app.py', 'x = 2\nexport = True\n');

  // Approved intent changed after approval: say it once, then let the turn end with a warning.
  write(f.root, SPEC_REL, SPEC('done', 'Something else entirely.'));
  r = gate();
  assert.strictEqual(r.json.decision, 'block');
  assert.match(r.json.reason, /changed after approval/);
  r = gate({ stop_hook_active: true });
  assert.ok(r.json.systemMessage && !r.json.decision);
});

test('status reports the phase', () => {
  const f = fixture();
  initProject(f);
  const status = () => node(CLI, ['status', 'proj-7'], { cwd: f.root, home: f.home }).json;
  assert.strictEqual(status().phase, 'A');
  sh(f.root, 'git checkout -q -b story/PROJ-7-export');
  write(f.root, SPEC_REL, SPEC('draft'));
  assert.strictEqual(status().phase, 'A');
  write(f.root, SPEC_REL, SPEC('ready-for-dev'));
  let s = status();
  assert.strictEqual(s.phase, 'A');
  assert.strictEqual(s.approval, 'missing');
  approve(f);
  s = status();
  assert.strictEqual(s.phase, 'B');
  assert.strictEqual(s.spec.path, SPEC_REL);
  assert.strictEqual(s.frozenTestsTagged, false);
  write(f.root, SPEC_REL, SPEC('done'));
  assert.strictEqual(status().phase, 'C');
  assert.strictEqual(status().prTemplate, '.github/pull_request_template.md');
});

test('format hook reports lint errors and skips missing tools', () => {
  const f = fixture();
  const { cfgPath, cfg } = initProject(f);
  write(f.home, 'lint.js', "const f = process.argv[2];\nif (require('fs').readFileSync(f, 'utf8').includes('bad')) { console.log('E999 bad code in ' + f); process.exit(1); }\n");
  const lint = path.join(f.home, 'lint.js').replace(/\\/g, '/');
  cfg.format = [
    { match: ['**/*.py'], cwd: { nearest: 'pyproject.toml' }, run: ['definitely-not-installed-tool {file}', `node "${lint}" {file}`] },
  ];
  fs.writeFileSync(cfgPath, JSON.stringify(cfg));
  sh(f.root, 'git checkout -q -b story/PROJ-7-export');
  const run = (rel) => node(hook('format'), [], { cwd: f.root, home: f.home, input: { cwd: f.root, tool_name: 'Edit', tool_input: { file_path: path.join(f.root, rel) } } });
  assert.strictEqual(run('services/api/app.py').code, 0);
  write(f.root, 'services/api/app.py', 'bad\n');
  const r = run('services/api/app.py');
  assert.strictEqual(r.code, 2);
  assert.match(r.err, /E999 bad code in app.py/);
  assert.strictEqual(run('apps/web/src/App.tsx').code, 0, 'no rule for this file');
});

test('review plan: reuses BMAD\'s build review and sizes /code-review to the change', () => {
  const f = fixture();
  const { cfg } = initProject(f, [{ name: 'noop', when: ['**/*.py'], cwd: '.', run: 'node -e ""' }]);
  assert.strictEqual(cfg.review.smallDiff.maxLines, 150);
  sh(f.root, 'git checkout -q -b story/PROJ-7-export');
  write(f.root, '.story/PROJ-7/intent.md', '# PROJ-7\n');
  write(f.root, SPEC_REL, SPEC('ready-for-dev'));
  approve(f);
  const status = () => node(CLI, ['status', 'PROJ-7'], { cwd: f.root, home: f.home }).json;
  const gate = () => node(hook('gate'), [], { cwd: f.root, home: f.home, input: { cwd: f.root, hook_event_name: 'Stop' } });
  const LOG = '| finding | verdict | evidence |\n|---|---|---|\n| off by one | high | patched |\n| unused import | false | it is used |\n';
  assert.strictEqual(status().review, null, 'no review plan before the story is built');

  // Built, but the gate has not seen it yet: BMAD's review cannot be matched to the code.
  write(f.root, 'services/api/app.py', 'x = 2\n');
  write(f.root, SPEC_REL, SPEC('done', undefined, LOG));
  let r = status().review;
  assert.strictEqual(r.changedSinceBuild, null);
  assert.strictEqual(r.rerunBmadReview, true);

  // The build session ends: the gate remembers the code as built.
  assert.strictEqual(gate().out, '');
  r = status().review;
  assert.strictEqual(r.changedSinceBuild, false);
  assert.strictEqual(r.rerunBmadReview, false);
  assert.strictEqual(r.bmadTriageRows, 2);
  assert.strictEqual(r.codeReviewLevel, 'medium');
  assert.match(r.codeReviewReason, /small change/);

  // Workflow files and spec edits are not code.
  write(f.root, '.story/PROJ-7/notes.md', 'notes\n');
  write(f.root, SPEC_REL, SPEC('done', undefined, LOG + '| late note | low | ignored |\n'));
  r = status().review;
  assert.strictEqual(r.rerunBmadReview, false);
  assert.strictEqual(r.bmadTriageRows, 3);

  // Code changes after the build: BMAD reviews again. A later gate pass does not move the record.
  write(f.root, 'services/api/app.py', 'x = 3\n');
  assert.strictEqual(gate().out, '');
  r = status().review;
  assert.strictEqual(r.changedSinceBuild, true);
  assert.strictEqual(r.rerunBmadReview, true);
  assert.match(r.bmadReason, /changed after BMAD built/);
  write(f.root, 'services/api/app.py', 'x = 2\n');
  assert.strictEqual(status().review.rerunBmadReview, false);

  // A spec with no triage log gives no sign the build review ran.
  write(f.root, SPEC_REL, SPEC('done'));
  assert.strictEqual(status().review.rerunBmadReview, true);
  write(f.root, SPEC_REL, SPEC('done', undefined, LOG));

  // Sensitive files and large changes get the high level.
  write(f.root, 'services/api/Auth_helpers.py', 'y = 1\n');
  r = status().review;
  assert.strictEqual(r.codeReviewLevel, 'high');
  assert.match(r.codeReviewReason, /sensitive files \(services\/api\/Auth_helpers.py\)/);
  fs.rmSync(path.join(f.root, 'services/api/Auth_helpers.py'));
  write(f.root, 'services/api/migrations/0002_more.sql', 'alter table t add c int;\n');
  assert.strictEqual(status().review.codeReviewLevel, 'high');
  fs.rmSync(path.join(f.root, 'services/api/migrations/0002_more.sql'));
  write(f.root, 'services/api/big.py', 'z = 1\n'.repeat(200));
  r = status().review;
  assert.strictEqual(r.codeReviewLevel, 'high');
  assert.match(r.codeReviewReason, /over the small-change limit/);
  fs.rmSync(path.join(f.root, 'services/api/big.py'));
  assert.strictEqual(status().review.codeReviewLevel, 'medium');
});

test('the built record is not written once the review has started', () => {
  const f = fixture();
  initProject(f, [{ name: 'noop', when: ['**/*.py'], cwd: '.', run: 'node -e ""' }]);
  sh(f.root, 'git checkout -q -b story/PROJ-7-export');
  write(f.root, '.story/PROJ-7/intent.md', '# PROJ-7\n');
  write(f.root, SPEC_REL, SPEC('ready-for-dev'));
  approve(f);
  write(f.root, 'services/api/app.py', 'x = 2\n');
  write(f.root, SPEC_REL, SPEC('done', undefined, ''));
  write(f.root, '.story/PROJ-7/review.md', '# review\n');
  node(hook('gate'), [], { cwd: f.root, home: f.home, input: { cwd: f.root, hook_event_name: 'Stop' } });
  const r = node(CLI, ['status', 'PROJ-7'], { cwd: f.root, home: f.home }).json.review;
  assert.strictEqual(r.changedSinceBuild, null);
  assert.strictEqual(r.rerunBmadReview, true);
});

test('worktree: one per story, with the local files a fresh checkout lacks', () => {
  const f = fixture();
  const { cfg } = initProject(f);
  assert.deepStrictEqual(cfg.worktree.setup, [{ cwd: '.', run: 'pnpm install --frozen-lockfile' }]);
  assert.deepStrictEqual(cfg.worktree.copy, ['_bmad', '.claude']);
  write(f.root, '.claude/settings.local.json', '{}\n'); // untracked, local-only
  const cli = (args, cwd = f.root) => node(CLI, args, { cwd, home: f.home });

  // No worktree yet: /story is told to send the user to /story-worktree first.
  let st = cli(['status', 'PROJ-7']).json;
  assert.strictEqual(st.needsWorktree, true);
  assert.match(st.next, /story-worktree PROJ-7/);

  const made = cli(['worktree', 'proj-7', '--slug', 'Export filtered rows as CSV!']).json;
  assert.strictEqual(made.created, true);
  assert.strictEqual(made.branch, 'story/PROJ-7-export-filtered-rows-as-csv');
  assert.strictEqual(made.path, path.join(f.root, '.claude/worktrees/PROJ-7'));
  assert.ok(made.copied.includes('_bmad/custom/bmad-build.user.toml'), 'BMAD override is copied in');
  assert.ok(made.copied.includes('.claude/settings.local.json'));
  assert.ok(!made.copied.some((x) => x.startsWith('.claude/worktrees')));
  assert.ok(fs.existsSync(path.join(made.path, 'services/api/app.py')), 'tracked files are checked out');
  assert.strictEqual(sh(made.path, 'git branch --show-current').trim(), made.branch);
  assert.strictEqual(sh(f.root, 'git status --porcelain'), '?? .claude/settings.local.json\n', 'the nested worktree is not shown as untracked');
  assert.strictEqual(sh(made.path, 'git status --porcelain'), '?? .claude/settings.local.json\n');

  // Idempotent, and PROJ-70 is a different story.
  const again = cli(['worktree', 'PROJ-7']).json;
  assert.strictEqual(again.created, false);
  assert.strictEqual(again.path, made.path);
  assert.strictEqual(cli(['status', 'PROJ-70']).json.needsWorktree, true);

  // From the main checkout, status points into the worktree; inside it, the story runs as usual.
  st = cli(['status', 'PROJ-7']).json;
  assert.strictEqual(st.enterWorktree, made.path);
  st = cli(['status', 'PROJ-7'], made.path).json;
  assert.strictEqual(st.phase, 'A');
  assert.strictEqual(st.onStoryBranch, true);
  assert.strictEqual(st.needsWorktree, false);

  // The hooks and the approval work inside the worktree, and approval works from the main checkout.
  write(made.path, '.story/PROJ-7/intent.md', '# PROJ-7\n');
  write(made.path, SPEC_REL, SPEC('ready-for-dev'));
  const edit = () => node(hook('protect'), [], { cwd: made.path, home: f.home, input: { cwd: made.path, tool_name: 'Edit', tool_input: { file_path: path.join(made.path, 'services/api/app.py') } } });
  assert.strictEqual(decision(edit()), 'deny');
  const ok = node(CLI, ['approve', 'PROJ-7'], { cwd: f.root, home: f.home, env: { BDW_ALLOW_NON_TTY: '1' } });
  assert.strictEqual(ok.code, 0, ok.out + ok.err);
  assert.strictEqual(edit().out, '');
  assert.strictEqual(cli(['status', 'PROJ-7'], made.path).json.phase, 'B');

  // Worktrees switched off: back to a plain branch in the checkout.
  const cfgPath = cli(['config']).out.trim();
  const c2 = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  c2.worktree.enabled = false;
  fs.writeFileSync(cfgPath, JSON.stringify(c2));
  assert.strictEqual(cli(['status', 'PROJ-70']).json.needsWorktree, false);
});

// A stand-in for the GitHub CLI that answers from a JSON file. BDW_GH points the tool at it.
function fakeGh(dir, data) {
  write(dir, 'gh-data.json', JSON.stringify(data));
  write(dir, 'gh-fake.js', `const d = JSON.parse(require('fs').readFileSync(${JSON.stringify(path.join(dir, 'gh-data.json'))}, 'utf8'));
const a = process.argv.slice(2);
if (a[0] === 'pr' && a[1] === 'view') { console.log(JSON.stringify(d.pr)); process.exit(0); }
if (a[0] === 'api') {
  const ep = a.find((x) => x.startsWith('repos/'));
  const rows = /\\/check-runs$/.test(ep) ? d.runs : /\\/pulls\\/\\d+\\/comments$/.test(ep) ? d.inline : [];
  for (const r of rows) console.log(JSON.stringify(r));
  process.exit(0);
}
process.exit(1);
`);
  return { BDW_GH: path.join(dir, 'gh-fake.js') };
}

test('pr: reads checks, Copilot, Sonar and people from GitHub', () => {
  const f = fixture();
  initProject(f);
  sh(f.root, 'git checkout -q -b story/PROJ-7-export');
  write(f.root, SPEC_REL, SPEC('done', undefined, ''));
  write(f.root, '.story/PROJ-7/pr-url.txt', 'https://github.com/acme/shop/pull/42\n');
  const head = sh(f.root, 'git rev-parse HEAD').trim();
  const data = {
    pr: {
      number: 42, url: 'https://github.com/acme/shop/pull/42', state: 'OPEN', isDraft: true, headRefOid: head, headRefName: 'story/PROJ-7-export',
      author: { login: 'dev' }, reviewDecision: '',
      reviewRequests: [{ __typename: 'Bot', login: 'Copilot' }],
      statusCheckRollup: [
        { __typename: 'CheckRun', name: 'Build and test', status: 'IN_PROGRESS', conclusion: '', detailsUrl: 'https://github.com/acme/shop/actions/runs/1/job/2', workflowName: 'CI' },
        { __typename: 'CheckRun', name: 'SonarCloud Code Analysis', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://sonarcloud.io/dashboard?id=acme_shop&pullRequest=42', workflowName: '' },
        { __typename: 'StatusContext', context: 'license/cla', state: 'SUCCESS', targetUrl: 'https://cla.example' },
      ],
      reviews: [], comments: [{ author: { login: 'sonarqubecloud' }, body: '## Quality Gate Failed\n![x](https://img)\n2 New issues', url: 'https://github.com/acme/shop/pull/42#issuecomment-1' }],
    },
    runs: [{ name: 'SonarCloud Code Analysis', app: 'sonarqubecloud', title: 'Quality Gate failed', summary: 'Coverage on new code 41% (required 80%)' }],
    inline: [],
  };
  const env = fakeGh(f.home, data);
  const pr = () => node(CLI, ['pr', 'PROJ-7'], { cwd: f.root, home: f.home, env }).json;
  const status = () => node(CLI, ['status', 'PROJ-7'], { cwd: f.root, home: f.home }).json;
  assert.strictEqual(status().phase, 'D');
  assert.strictEqual(status().prUrl, 'https://github.com/acme/shop/pull/42');

  // CI still running, Copilot asked but not done.
  let r = pr();
  assert.strictEqual(r.pr.isDraft, true);
  assert.strictEqual(r.settled, false);
  assert.deepStrictEqual(r.checks.pending, ['Build and test']);
  assert.ok(r.waitingOn.some((w) => /Build and test/.test(w)) && r.waitingOn.some((w) => /Copilot has been asked/.test(w)), r.waitingOn.join('|'));
  let sonar = r.reviewers.find((x) => x.name === 'Sonar');
  assert.strictEqual(sonar.state, 'done');
  assert.strictEqual(sonar.result, 'fail');
  assert.ok(sonar.findings.some((x) => x.title === 'Quality Gate failed' && /Coverage on new code 41%/.test(x.text)));
  assert.ok(sonar.findings.some((x) => x.kind === 'comment' && /2 New issues/.test(x.text) && !/img/.test(x.text)));

  // Everything finished: Copilot left inline comments, a person left one, CI is green.
  data.pr.reviewRequests = [];
  data.pr.statusCheckRollup[0] = { ...data.pr.statusCheckRollup[0], status: 'COMPLETED', conclusion: 'SUCCESS' };
  data.pr.reviews = [
    { author: { login: 'copilot-pull-request-reviewer' }, state: 'COMMENTED', body: 'Copilot reviewed 3 of 3 files and left 1 comment.', commit: { oid: head } },
    { author: { login: 'alex' }, state: 'CHANGES_REQUESTED', body: 'Please rename the flag.', commit: { oid: head } },
  ];
  data.inline = [
    { login: 'Copilot', path: 'services/api/app.py', line: 1, outdated: false, reply: false, body: 'This can raise on empty input.', url: 'https://github.com/acme/shop/pull/42#discussion_r1' },
    { login: 'dev', path: 'services/api/app.py', line: 1, outdated: false, reply: true, body: 'Fixed.', url: 'u' },
    { login: 'alex', path: 'apps/web/src/App.tsx', line: 3, outdated: true, reply: false, body: 'Typo.', url: 'u2' },
  ];
  fakeGh(f.home, data);
  r = pr();
  assert.strictEqual(r.settled, true, r.waitingOn.join('|'));
  assert.deepStrictEqual(r.checks.failed.map((k) => k.name), ['SonarCloud Code Analysis']);
  assert.strictEqual(r.checks.passed, 2);
  const copilot = r.reviewers.find((x) => x.name === 'Copilot');
  assert.strictEqual(copilot.state, 'done');
  assert.ok(copilot.findings.some((x) => x.kind === 'inline' && x.file === 'services/api/app.py' && x.line === 1));
  assert.deepStrictEqual(r.peopleComments.map((x) => `${x.by}:${x.kind}`), ['alex:review', 'alex:inline']);
  assert.match(r.next, /1 failed check/);

  // Copilot never asked: reported as absent, and only waited for when the config says "always".
  data.pr.reviews = []; data.inline = [];
  fakeGh(f.home, data);
  r = pr();
  assert.deepStrictEqual(r.notReported, ['Copilot']);
  assert.strictEqual(r.settled, true);
  const cfgPath = node(CLI, ['config'], { cwd: f.root, home: f.home }).out.trim();
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  cfg.pr.reviewers[0].expect = 'always';
  fs.writeFileSync(cfgPath, JSON.stringify(cfg));
  r = pr();
  assert.strictEqual(r.settled, false);
  assert.ok(r.waitingOn.some((w) => /Copilot has not reported/.test(w)));

  // No gh, or gh fails: a clear error, not a crash.
  write(f.home, 'gh-fail.js', "console.error('no pull requests found for branch'); process.exit(1);\n");
  const broken = node(CLI, ['pr', 'PROJ-7'], { cwd: f.root, home: f.home, env: { BDW_GH: path.join(f.home, 'gh-fail.js') } }).json;
  assert.match(broken.error, /no pull requests found/);
});

test('protect: GitHub writes after the PR ask first', () => {
  const f = fixture();
  initProject(f);
  sh(f.root, 'git checkout -q -b story/PROJ-7-export');
  const bash = (command) => node(hook('protect'), [], { cwd: f.root, home: f.home, input: { cwd: f.root, tool_name: 'Bash', tool_input: { command } } });
  assert.strictEqual(decision(bash('gh pr ready 42')), 'ask');
  assert.strictEqual(decision(bash('gh pr edit 42 --add-reviewer @copilot')), 'ask');
  assert.strictEqual(decision(bash('gh pr comment 42 --body done')), 'ask');
  assert.strictEqual(decision(bash('gh api -X POST repos/acme/shop/pulls/42/comments/1/replies -f body=ok')), 'ask');
  assert.strictEqual(bash('gh pr checks 42 --watch').out, '');
  assert.strictEqual(bash('gh pr view 42 --json state').out, '');
  assert.strictEqual(bash('gh run view 1 --log-failed').out, '');
  assert.strictEqual(bash('gh api repos/acme/shop/pulls/42/comments --paginate').out, '');
});

test('commands and paths work the same for sh, cmd.exe and PowerShell', () => {
  assert.strictEqual(c.shQuote("a b's.py", 'sh'), "'a b'\\''s.py'");
  assert.strictEqual(c.shQuote('tests/a b.py', 'cmd.exe'), '"tests/a b.py"');
  assert.strictEqual(c.shQuote("a'b.py", 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'), "'a''b.py'");
  assert.strictEqual(c.shellKind('C:\\Program Files\\Git\\bin\\bash.exe'), 'posix');
  assert.strictEqual(c.shellKind(), process.platform === 'win32' ? 'cmd' : 'posix');
  // Hook commands use forward slashes, so one form works in Git Bash, PowerShell and sh,
  // and uninstall can recognise its own entries on every platform.
  const entry = inst.hookEntries('C:\\Users\\Jo Smith\\.claude\\bmad-dev-workflow').PreToolUse[0];
  assert.strictEqual(entry.hooks[0].command, 'node "C:/Users/Jo Smith/.claude/bmad-dev-workflow/hooks/protect.js"');
  assert.ok(entry.hooks[0].command.includes(inst.MARK));
  assert.match(entry.matcher, /\bBash\|PowerShell\b/);
  // The system shell really runs: a missing tool is 127 everywhere, a failing one keeps its code.
  assert.strictEqual(c.runShell('definitely-not-installed-tool x', process.cwd(), 20000).code, 127);
  assert.strictEqual(c.runShell('node -e "process.exit(3)"', process.cwd(), 20000).code, 3);
  assert.match(c.runShell('node -e "console.log(40+2)" && node -e "console.log(7)"', process.cwd(), 20000).out, /42\r?\n7/);
});

test('the installed hook command runs in every shell Claude Code may use', () => {
  const f = fixture();
  initProject(f);
  sh(f.root, 'git checkout -q -b story/PROJ-7-export');
  const claudeDir = path.join(tmp('bdw-claude-'), 'Jo Smith', '.claude'); // a space, as in many Windows user folders
  inst.install(claudeDir);
  const settings = JSON.parse(fs.readFileSync(path.join(claudeDir, 'settings.json'), 'utf8'));
  const command = settings.hooks.PreToolUse[0].hooks[0].command;
  const input = JSON.stringify({ cwd: f.root, tool_name: 'Edit', tool_input: { file_path: path.join(f.root, 'apps', 'web', 'e2e', 'login.spec.ts') } });
  const shells = process.platform === 'win32'
    ? [
      ['C:\\Program Files\\Git\\bin\\bash.exe', ['-c', command]],
      ['pwsh', ['-NoProfile', '-NonInteractive', '-Command', command]],
      ['powershell', ['-NoProfile', '-NonInteractive', '-Command', command]],
    ]
    : [['sh', ['-c', command]], ['bash', ['-c', command]]];
  const ran = [];
  for (const [exe, args] of shells) {
    const r = spawnSync(exe, args, { input, encoding: 'utf8', env: { ...process.env, BDW_HOME: f.home } });
    if (r.error && r.error.code === 'ENOENT') continue; // this shell is not installed here
    let out = null;
    try { out = JSON.parse(r.stdout); } catch { /* not JSON */ }
    assert.strictEqual(out && out.hookSpecificOutput.permissionDecision, 'deny', `${exe} ran "${command}" and gave: ${r.stdout}${r.stderr}`);
    ran.push(path.basename(exe));
  }
  console.log(`hook ran in: ${ran.join(', ')}`);
  assert.ok(ran.length >= (process.platform === 'win32' ? 2 : 1), `shells that ran: ${ran.join(', ')}`);
});
