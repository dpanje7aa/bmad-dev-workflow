#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const c = require('../lib/common');
const s = require('../lib/spec');
const { detect, findPonytail } = require('../lib/detect');
const inst = require('../lib/install');
const review = require('../lib/review');
const worktree = require('../lib/worktree');
const prs = require('../lib/pr');

const HELP = `bmad-dev-workflow: Jira story to pull request for BMAD v6 projects in Claude Code

Once per computer:
  install [--claude-dir DIR]   Copy the /story skill, agents and hooks into ~/.claude
  uninstall [--claude-dir DIR] Remove them again

Once per project (run inside the repo, or use /story-init in Claude Code):
  init [--force]               Detect the repo's tooling and write its config
  doctor                       Check that everything the workflow needs is present
  config                       Print the path of this project's config file

Per story:
  worktree KEY [--slug WORDS] [--setup]
                               Create the story's git worktree and branch (used by /story-worktree)
  status [KEY]                 Show where a story is (used by /story)
  pr [KEY]                     Read the story's pull request: CI checks, Copilot, Sonar, comments
  approve KEY [SPEC]           Record YOUR approval of the spec. Run it yourself, in a terminal.
`;

function args() {
  const out = { _: [] };
  const argv = process.argv.slice(3);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--claude-dir') out.claudeDir = argv[++i];
    else if (argv[i] === '--force') out.force = true;
    else if (argv[i] === '--slug') out.slug = argv[++i];
    else if (argv[i] === '--setup') out.setup = true;
    else out._.push(argv[i]);
  }
  return out;
}

function fail(msg) { process.stderr.write(`${msg}\n`); process.exit(1); }

function needRoot() {
  const root = c.repoRoot(process.cwd());
  if (!root) fail('Not inside a git repository. Run this from your project folder.');
  return root;
}

function needContext() {
  const ctx = c.loadContext(process.cwd());
  if (!ctx) fail('This project is not initialised. Run: bdw init   (or /story-init in Claude Code)');
  return ctx;
}

function cmdInstall(a) {
  const r = inst.install(a.claudeDir);
  console.log(`Installed bmad-dev-workflow into ${r.dir}
  skills: ${r.skills.map((x) => '/' + x).join(', ')}
  agents: ${r.agents.map((x) => x.replace(/\.md$/, '')).join(', ')}
  hooks:  registered in ${r.settingsFile}

Not installed (yours to install): BMAD v6 and the Ponytail review skill.

Next:
  1. Optional, so you can type "bdw":  ln -s "${r.shim}" /usr/local/bin/bdw
  2. In each BMAD project, open Claude Code and run /story-init
  3. Start a story with /story PROJ-123`);
}

function cmdUninstall(a) {
  const r = inst.uninstall(a.claudeDir);
  console.log(`Removed bmad-dev-workflow from ${r.dir}. Per-project config in ${c.homeDir()} was left in place.`);
}

const BMAD_TOML = () => fs.readFileSync(path.join(__dirname, '..', 'templates', 'bmad-build.user.toml'), 'utf8');

function cmdInit(a) {
  const root = needRoot();
  const main = c.mainRoot(root);
  const stateDir = c.stateDirFor(main);
  const cfgPath = path.join(stateDir, 'config.json');
  const { config, notes } = detect(root);
  let wrote = false;
  if (!fs.existsSync(cfgPath) || a.force) { c.writeFile(cfgPath, JSON.stringify(config, null, 2) + '\n'); wrote = true; }
  const current = c.readJson(cfgPath);

  // Keep the workflow's working files out of git without touching .gitignore.
  let common = c.git(root, 'rev-parse', '--git-common-dir');
  if (common && !path.isAbsolute(common)) common = path.resolve(root, common);
  const exclude = path.join(common, 'info', 'exclude');
  const have = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '';
  if (!/^\.story\/$/m.test(have)) c.writeFile(exclude, `${have}${have && !have.endsWith('\n') ? '\n' : ''}.story/\n`);

  // BMAD's own personal override file: routes the build to our builder agent.
  let toml = 'skipped (no _bmad folder)';
  const customDir = path.join(root, '_bmad', 'custom');
  const tomlPath = path.join(customDir, 'bmad-build.user.toml');
  if (fs.existsSync(path.join(root, '_bmad'))) {
    if (fs.existsSync(tomlPath)) {
      toml = fs.readFileSync(tomlPath, 'utf8').includes('story-builder')
        ? 'already in place'
        : `exists and was NOT changed. Merge in ${path.join(__dirname, '..', 'templates', 'bmad-build.user.toml')} by hand`;
    } else {
      c.writeFile(tomlPath, BMAD_TOML());
      toml = 'written';
      if (c.run('git', ['check-ignore', '-q', tomlPath], { cwd: root }).code !== 0) {
        fs.appendFileSync(exclude, '_bmad/custom/*.user.toml\n');
      }
    }
  }

  const pony = findPonytail(root);
  const rc = review.reviewConfig({ config: current });
  const wc = worktree.worktreeConfig({ config: current });
  console.log(`${wrote ? 'Wrote' : 'Kept existing'} project config: ${cfgPath}${wrote ? '' : '   (use --force to re-detect)'}
BMAD override _bmad/custom/bmad-build.user.toml: ${toml}
.story/ added to this clone's git exclude list (nothing is committed).

What the gate will run (edit the config file to change any of this):
  default branch : ${current.defaultBranch}
  BMAD           : ${current.bmad.installed ? `installed${current.bmad.version ? ' v' + current.bmad.version : ''}, bmad-build ${current.bmad.hasBuild ? 'found' : 'NOT found'}` : 'NOT installed'}
  specs folder   : ${current.bmad.implementationArtifacts}
  per-edit       : ${(current.format || []).map((f) => f.run.join(' ; ')).join(' | ') || '(none)'}
  checks         :${(current.checks || []).map((k) => `\n    - ${k.name}: ${k.run}   [in ${k.cwd}]`).join('') || ' (none)'}
  frozen tests   :${((current.frozenTests || {}).commands || []).map((k) => `\n    - ${k.run}   [in ${k.cwd}]`).join('') || ' (none)'}
  protected      : ${(current.protected || []).join(', ') || '(none)'}
  PR template    : ${current.prTemplate || '(none: the built-in format is used)'}
  worktrees      : ${wc.enabled ? `one per story under ${wc.dir}/<KEY>; setup: ${wc.setup.map((x) => x.run).join(' ; ') || '(none: add your install command)'}` : 'off (stories use a branch in this checkout)'}
  /code-review   : medium for a change of up to ${rc.smallDiff.maxLines} lines in ${rc.smallDiff.maxFiles} files that touches nothing sensitive, otherwise high
  Ponytail review: ${pony.found ? `found (${pony.invoke})` : 'NOT installed. Install it yourself; the review step will tell you when it is missing.'}
${notes.length ? `\nCheck these:\n${notes.map((n) => `  - ${n}`).join('\n')}\n` : ''}`);
}

function storyStatus(ctx, key) {
  const specs = s.findSpecs(ctx, key);
  const spec = specs[0] || null;
  const approval = s.approvalState(ctx, key, spec);
  const dir = s.storyDir(ctx, key);
  const has = (f) => fs.existsSync(path.join(dir, f));
  const frozenTag = c.git(ctx.root, 'rev-parse', '--verify', '--quiet', `refs/tags/frozen/${ctx.branch}`) !== null;
  let phase;
  let next;
  if (!spec) {
    phase = 'A';
    next = has('intent.md') ? 'Intent saved, no spec yet: run bmad-build on the intent file.' : 'Intake: read the Jira story, save intent.md, create the branch, write the spec.';
  } else if (spec.status === 'draft') {
    phase = 'A'; next = 'Spec is a draft: resume bmad-build to finish it, then critique, visual guide and human approval.';
  } else if (spec.status === 'done') {
    phase = has('pr-url.txt') ? 'D' : 'C';
    next = phase === 'D' ? 'PR is open: read CI, Sonar and Copilot results (the pr command), handle the findings, then mark the PR ready.' : 'Built: run the reviews, the brief report, the human review, then the PR.';
  } else if (approval !== 'valid') {
    phase = 'A'; next = `Spec is "${spec.status}" but the human approval is ${approval}: the user must run "bdw approve ${key}" in their own terminal.`;
  } else {
    phase = 'B';
    next = spec.status === 'ready-for-dev'
      ? (frozenTag ? 'Approved, tests frozen: run bmad-build to implement.' : 'Approved: write and freeze acceptance tests, then run bmad-build to implement.')
      : `Build in flight (${spec.status}): resume bmad-build on the spec.`;
  }
  return {
    key,
    branch: ctx.branch,
    onStoryBranch: ctx.storyBranch && ctx.key === key,
    defaultBranch: ctx.config.defaultBranch,
    dirtyFiles: c.gitLines(ctx.root, 'status', '--porcelain').length,
    intentFile: has('intent.md') ? `.story/${key}/intent.md` : null,
    guideFile: has('guide.html') ? `.story/${key}/guide.html` : null,
    spec: spec ? { path: spec.rel, status: spec.status, route: spec.route } : null,
    otherSpecs: specs.slice(1).map((x) => x.rel),
    approval,
    frozenTestsTagged: frozenTag,
    reviewFile: has('review.md') ? `.story/${key}/review.md` : null,
    prTemplate: ctx.config.prTemplate || path.join(__dirname, '..', 'templates', 'pr-body.md'),
    bmad: ctx.config.bmad,
    ponytail: findPonytail(ctx.root),
    review: phase === 'C' ? review.reviewPlan(ctx, key, spec) : null,
    prUrl: has('pr-url.txt') ? (fs.readFileSync(path.join(dir, 'pr-url.txt'), 'utf8').match(/https?:\/\/\S+/) || [null])[0] : null,
    phase,
    next,
  };
}

function cmdStatus(a) {
  const ctx = c.loadContext(process.cwd());
  if (!ctx) { console.log(JSON.stringify({ error: 'Project not initialised. Run /story-init first.' }, null, 2)); return; }
  const key = c.keyFromText((a._[0] || '').toUpperCase()) || ctx.key;
  if (!key) { console.log(JSON.stringify({ error: 'No Jira key given and the current branch has none. Usage: /story PROJ-123' }, null, 2)); return; }
  // A story that has its own worktree is worked on there, not here.
  const wt = worktree.findStoryWorktree(ctx, key);
  if (wt && worktree.real(wt.path) !== worktree.real(ctx.root)) {
    console.log(JSON.stringify({
      key, enterWorktree: wt.path, branch: wt.branch,
      next: `Story ${key} lives in the worktree at ${wt.path}. Switch this session into it (EnterWorktree tool with that path), then read the status again from there.`,
    }, null, 2));
    return;
  }
  const st = storyStatus(ctx, key);
  const wcfg = worktree.worktreeConfig(ctx);
  st.needsWorktree = wcfg.enabled && !wt && !st.onStoryBranch;
  if (st.needsWorktree) st.next = `No worktree for ${key} yet. The user runs /story-worktree ${key} first, then /clear and /story ${key}.`;
  console.log(JSON.stringify(st, null, 2));
}

function cmdWorktree(a) {
  const ctx = needContext();
  const key = c.keyFromText((a._[0] || '').toUpperCase());
  if (!key) fail('Usage: bdw worktree PROJ-123 [--slug "short words"] [--setup]');
  const r = worktree.create(ctx, key, a.slug || a._.slice(1).join(' '));
  if (r.error) { console.log(JSON.stringify(r, null, 2)); process.exit(1); }
  if (a.setup) {
    r.setupResults = (r.setup || []).map((step) => {
      process.stderr.write(`$ ${step.run}   [in ${step.cwd || '.'}]\n`);
      const out = c.runShell(step.run, path.join(r.path, step.cwd || '.'), 30 * 60 * 1000, {}, ctx.config.shell);
      return { run: step.run, ok: out.code === 0, tail: out.code === 0 ? undefined : c.tail(out.out, 30) };
    });
  }
  r.next = `Worktree ready at ${r.path} on ${r.branch}. Work on ${key} from that folder.`;
  console.log(JSON.stringify(r, null, 2));
}

function cmdPr(a) {
  const ctx = needContext();
  const key = c.keyFromText((a._[0] || '').toUpperCase()) || ctx.key;
  if (!key) fail('Usage: bdw pr PROJ-123');
  console.log(JSON.stringify(prs.snapshot(ctx, key), null, 2));
}

function cmdApprove(a) {
  let ctx = needContext();
  const key = c.keyFromText((a._[0] || '').toUpperCase()) || ctx.key;
  if (!key) fail('Usage: bdw approve PROJ-123 [path/to/spec.md]');
  // The spec lives in the story's worktree; let the user approve from any folder of the repo.
  const wt = worktree.findStoryWorktree(ctx, key);
  if (wt && worktree.real(wt.path) !== worktree.real(ctx.root)) ctx = c.loadContext(wt.path) || ctx;
  if (!process.stdin.isTTY && process.env.BDW_ALLOW_NON_TTY !== '1') {
    fail('Approval must come from a person: run this in your own terminal, not through Claude.');
  }
  let spec;
  if (a._[1]) {
    const abs = path.resolve(a._[1]);
    spec = s.findSpecs(ctx, key).find((x) => x.abs === abs) || (() => {
      const text = fs.readFileSync(abs, 'utf8');
      return { abs, rel: c.relToRoot(ctx.root, abs), status: s.parseFrontmatter(text).status, frozen: s.frozenBlock(text) };
    })();
  } else {
    const specs = s.findSpecs(ctx, key);
    if (!specs.length) fail(`No spec for ${key} found under ${s.artifactsDir(ctx).rel}. Pass its path: bdw approve ${key} path/to/spec.md`);
    if (specs.length > 1) console.log(`Several specs mention ${key}; using the best match. Others: ${specs.slice(1).map((x) => x.rel).join(', ')}`);
    spec = specs[0];
  }
  if (!spec.frozen) fail(`${spec.rel} has no <frozen-after-approval> block, so there is nothing to approve yet.`);
  console.log(`Spec:   ${spec.rel}\nStatus: ${spec.status}\n\n----- what you are approving (the human-owned intent) -----\n${spec.frozen}\n-----------------------------------------------------------\n`);
  const finish = () => {
    const rec = s.recordApproval(ctx, key, spec);
    console.log(`Approved ${key}. Recorded at ${s.approvalPath(ctx, key)} (${rec.hash.slice(0, 12)}).\nIf this part of the spec changes later, the workflow stops until you approve again.`);
  };
  if (!process.stdin.isTTY) return finish();
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.question('Approve this intent for implementation? [y/N] ', (answer) => {
    rl.close();
    if (/^y(es)?$/i.test(answer.trim())) finish(); else console.log('Not approved.');
  });
}

function cmdDoctor(a) {
  const rows = [];
  const add = (ok, label, hint) => rows.push(`  ${ok ? 'ok     ' : 'MISSING'} ${label}${ok || !hint ? '' : `  -> ${hint}`}`);
  const exts = c.IS_WIN ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';') : [''];
  const which = (bin) => (process.env.PATH || '').split(path.delimiter).filter(Boolean)
    .some((d) => exts.some((e) => { try { return fs.statSync(path.join(d, bin + e)).isFile(); } catch { return false; } }));
  const dir = path.resolve(a.claudeDir || inst.defaultClaudeDir());
  add(Number(process.versions.node.split('.')[0]) >= 18, `Node ${process.versions.node}`, 'Node 18 or newer');
  add(which('git'), 'git');
  add(which('claude'), 'Claude Code CLI', 'https://code.claude.com');
  add(which('gh'), 'GitHub CLI (gh), used to open the PR', 'https://cli.github.com');
  add(which('uv'), 'uv, which BMAD v6.12 skills need', 'https://docs.astral.sh/uv/');
  add(fs.existsSync(path.join(dir, 'skills', 'story', 'SKILL.md')), `/story skill in ${dir}`, 'run: bdw install');
  add(fs.existsSync(path.join(dir, 'agents', 'story-builder.md')), 'agents installed', 'run: bdw install');
  let hooksOk = false;
  try { hooksOk = JSON.stringify(JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).hooks || {}).includes(inst.MARK); } catch { /* none */ }
  add(hooksOk, 'hooks registered in settings.json', 'run: bdw install');
  const root = c.repoRoot(process.cwd());
  if (!root) rows.push('  (not in a git repo: project checks skipped)');
  else {
    const ctx = c.loadContext(process.cwd());
    add(!!ctx, 'project initialised', 'run: bdw init  (or /story-init)');
    if (ctx) {
      add(ctx.config.bmad.installed, 'BMAD installed in this repo', 'npx bmad-method@6 install');
      add(ctx.config.bmad.hasBuild, 'bmad-build skill (BMAD v6.11+)', 'update BMAD, or ignore if BMAD is a plugin');
      add(!!c.baseCommit(ctx), `default branch "${ctx.config.defaultBranch}" reachable`, 'git fetch origin, or fix defaultBranch in the config');
      add((ctx.config.checks || []).length > 0, 'gate has checks to run', 'add lint/type/test commands to the config');
      const toml = path.join(ctx.root, '_bmad', 'custom', 'bmad-build.user.toml');
      add(fs.existsSync(toml) && fs.readFileSync(toml, 'utf8').includes('story-builder'), 'BMAD build routed to the story-builder agent', 'run: bdw init');
    }
    add(findPonytail(root).found, 'Ponytail review skill (installed by you)', 'npx -y skills add DietrichGebert/ponytail --skill ponytail-review --agent claude-code');
  }
  console.log(`bmad-dev-workflow doctor\n${rows.join('\n')}\n\nNot checked here: the Atlassian (Jira) connector. In Claude Code run /mcp to confirm it is connected.`);
}

function main() {
  const cmd = process.argv[2];
  const a = args();
  switch (cmd) {
    case 'install': return cmdInstall(a);
    case 'uninstall': return cmdUninstall(a);
    case 'init': return cmdInit(a);
    case 'status': return cmdStatus(a);
    case 'worktree': return cmdWorktree(a);
    case 'pr': return cmdPr(a);
    case 'approve': return cmdApprove(a);
    case 'doctor': return cmdDoctor(a);
    case 'config': return console.log(needContext().cfgPath);
    default: process.stdout.write(HELP); process.exit(cmd && cmd !== 'help' && cmd !== '--help' ? 1 : 0);
  }
}

try { main(); } catch (e) { fail(e.message); }
