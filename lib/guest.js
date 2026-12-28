'use strict';
// The part of the workflow that runs INSIDE a story's Docker sandbox. The host
// starts it once, right after the sandbox is created: it installs the skills,
// agents and hooks, writes the project config, and leaves a marker file that
// tells the hooks they are in a sandbox and must fail closed.
const fs = require('fs');
const os = require('os');
const path = require('path');
const c = require('./common');
const inst = require('./install');

const SETUP_TIMEOUT = 30 * 60 * 1000;

function onPath(bin) {
  return (process.env.PATH || '').split(path.delimiter).filter(Boolean)
    .some((d) => (c.IS_WIN ? ['.exe', '.cmd', ''] : ['']).some((e) => fs.existsSync(path.join(d, bin + e))));
}

// file: the JSON the host wrote next to this package's temporary copy.
function setup(file) {
  const job = c.readJson(file);
  if (!job) return { error: `cannot read ${file}` };
  const root = c.realpath(process.cwd());
  // The folder is owned by the host's user, which git would otherwise refuse to read.
  c.git(root, 'config', '--global', '--replace-all', 'safe.directory', root);
  for (const k of ['name', 'email']) if (job.git && job.git[k]) c.git(root, 'config', '--global', `user.${k}`, job.git[k]);
  if (!c.repoRoot(root)) return { error: `git cannot read ${root} inside the sandbox: ${c.run('git', ['status'], { cwd: root }).err.trim()}` };

  const installed = inst.install();
  c.writeFile(path.join(c.stateDirFor(c.mainRoot(root)), 'config.json'), JSON.stringify(job.config, null, 2) + '\n');
  c.writeFile(c.sandboxMarkerPath(), JSON.stringify({ key: job.key, branch: job.branch, root }, null, 2) + '\n');

  // Tools installed below land here; later steps need to find them.
  process.env.PATH = [path.join(os.homedir(), '.local', 'bin'), process.env.PATH].join(path.delimiter);
  const steps = [
    ...(job.tools || []).filter((t) => !onPath(t.need)).map((t) => ({ cwd: '.', run: t.run })),
    ...(job.setup || []),
  ];
  const results = steps.map((step) => {
    process.stderr.write(`[sandbox] $ ${step.run}   [in ${step.cwd || '.'}]\n`);
    const r = c.runShell(step.run, path.join(root, step.cwd || '.'), SETUP_TIMEOUT);
    return { run: step.run, ok: r.code === 0, tail: r.code === 0 ? undefined : c.tail(r.out, 30) };
  });
  return { root, cli: path.join(installed.installDir, 'bin', 'cli.js'), setup: results };
}

// Runs in a fresh shell after setup. "problems" mean the safeguards do not
// work, so the story must not start. "warnings" are things to look at.
function check(key) {
  const problems = [];
  const warnings = [];
  const h = c.hookContext(process.cwd());
  if (h.broken) problems.push(h.broken);
  else if (!h.guest) problems.push('the sandbox marker file is missing');
  else if (h.ctx.key !== key) problems.push(`the branch belongs to ${h.ctx.key}, not ${key}`);
  if (h.ctx && !c.baseCommit(h.ctx)) problems.push(`cannot find where this branch left ${h.ctx.config.defaultBranch}`);
  const settings = c.readJson(path.join(inst.defaultClaudeDir(), 'settings.json')) || {};
  if (!JSON.stringify(settings.hooks || {}).includes(inst.MARK)) problems.push('the hooks are not registered in the sandbox\'s Claude Code settings');
  for (const bin of ['claude', 'uv']) if (!onPath(bin)) warnings.push(`"${bin}" is not on the PATH in the sandbox`);
  if (h.ctx && !c.git(h.ctx.root, 'config', 'user.email')) warnings.push('git has no user.email in the sandbox, so commits will fail');
  return { key, problems, warnings };
}

// The host's copy of an approval, passed in after the human approved there.
function approve(key, hash, specRel) {
  const h = c.hookContext(process.cwd());
  if (!h.ctx) return { error: h.broken || 'no story here' };
  if (!/^[0-9a-f]{64}$/.test(hash || '') || !specRel) return { error: 'bad approval record' };
  c.writeFile(path.join(h.ctx.stateDir, 'approvals', `${key}.json`),
    JSON.stringify({ key, spec: specRel, hash, approvedAt: new Date().toISOString() }, null, 2) + '\n');
  return { key, approved: true };
}

module.exports = { setup, check, approve };
