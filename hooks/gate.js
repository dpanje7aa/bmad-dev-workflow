#!/usr/bin/env node
'use strict';
// Stop / SubagentStop hook: the "done" gate. On a story branch it refuses to
// let the builder finish (and the main session finish a built story) until:
//   - frozen acceptance tests are untouched and pass,
//   - protected existing files are unchanged (unless the human allowed them),
//   - the spec's human-owned part still matches the recorded approval,
//   - the project's affected lint, type and test checks pass.
// It blocks by printing {"decision":"block"} and exiting 0, which is the form
// Claude Code always honours. A tree that already passed is not re-checked.
const fs = require('fs');
const path = require('path');
const c = require('../lib/common');
const s = require('../lib/spec');
const review = require('../lib/review');

function changedFiles(ctx, base) {
  const tracked = c.gitLines(ctx.root, 'diff', '--name-only', base);
  const untracked = c.gitLines(ctx.root, 'ls-files', '-o', '--exclude-standard');
  return [...new Set([...tracked, ...untracked])];
}

function signature(ctx, base, extra) {
  const diff = c.git(ctx.root, 'diff', base) || '';
  const untracked = c.gitLines(ctx.root, 'ls-files', '-o', '--exclude-standard').map((f) => {
    try { return f + c.sha256(fs.readFileSync(path.join(ctx.root, f))); } catch { return f; }
  }).join('\n');
  return c.sha256([diff, untracked, JSON.stringify(ctx.config), extra].join('\u0000'));
}

// Nothing could be checked. Say so once, then let the turn end with a visible
// warning: the agent cannot always repair this itself.
function cannotCheck(input, reason) {
  const text = `bmad-dev-workflow could not check this work: ${reason}. Nothing here counts as verified.`;
  c.emit(JSON.stringify(input.stop_hook_active ? { systemMessage: text } : { decision: 'block', reason: `${text} Tell the user exactly this, then stop.` }));
  process.exit(0);
}

let input = {};
function main() {
  try { input = JSON.parse(c.readStdin() || '{}'); } catch { process.exit(0); }
  const event = input.hook_event_name || 'Stop';
  const isBuilder = event === 'SubagentStop' && input.agent_type === 'story-builder';
  if (event === 'SubagentStop' && !isBuilder) process.exit(0);
  const { ctx, broken } = c.hookContext(input.cwd);
  if (broken) cannotCheck(input, broken);
  if (!ctx || !ctx.storyBranch) process.exit(0);
  const base = c.baseCommit(ctx);
  if (!base && ctx.guest) cannotCheck(input, `cannot find where this branch left ${ctx.config.defaultBranch}`);
  if (!base) process.exit(0);

  const specs = s.findSpecs(ctx, ctx.key);
  const spec = specs[0] || null;
  const approval = s.approvalState(ctx, ctx.key, spec);
  // First stop on a built story: remember the code BMAD built and reviewed, so
  // the review phase can tell whether BMAD's review still applies to it.
  if (event === 'Stop' && spec && spec.status === 'done') {
    try { review.recordBuilt(ctx, ctx.key, base); } catch { /* best effort */ }
  }
  const okFile = path.join(ctx.stateDir, 'gate', `${ctx.branch.replace(/[^A-Za-z0-9._-]/g, '_')}.ok`);
  const sig = signature(ctx, base, [spec && spec.status, approval, isBuilder].join('|'));
  try { if (fs.readFileSync(okFile, 'utf8').trim() === sig) process.exit(0); } catch { /* not passed yet */ }

  const fixable = []; // the agent can fix these
  const human = []; // only the human can
  const changed = changedFiles(ctx, base);

  // 1. Frozen acceptance tests
  const tag = `frozen/${ctx.branch}`;
  let frozenFiles = [];
  if (c.git(ctx.root, 'rev-parse', '--verify', '--quiet', `refs/tags/${tag}`) !== null) {
    frozenFiles = c.gitLines(ctx.root, 'diff', '--name-only', '--diff-filter=A', base, tag);
    const touched = frozenFiles.length ? c.gitLines(ctx.root, 'diff', '--name-only', tag, '--', ...frozenFiles) : [];
    if (touched.length) {
      fixable.push(`Frozen acceptance tests were changed: ${touched.join(', ')}. Restore them with: git checkout ${tag} -- <file>. Fix the code, not the tests.`);
    }
  }

  // 2. Protected existing files
  let allowed = [];
  try { allowed = fs.readFileSync(path.join(s.storyDir(ctx, ctx.key), 'allow-protected.txt'), 'utf8').split('\n').map((l) => l.trim()).filter(Boolean); } catch { /* none */ }
  const modified = c.gitLines(ctx.root, 'diff', '--name-only', '--diff-filter=MDR', base)
    .filter((f) => c.matchesAny(f, ctx.config.protected) && !allowed.includes(f));
  if (modified.length) {
    human.push(`Protected existing files were changed: ${modified.join(', ')}. Revert them (git checkout ${base.slice(0, 12)} -- <file>), or ask the user to add each path to .story/${ctx.key}/allow-protected.txt if the story truly needs it.`);
  }

  // 3. Human approval of the spec
  if (spec && s.APPROVED_STATUSES.includes(spec.status) && approval !== 'valid') {
    const why = approval === 'stale' ? 'its human-owned part changed after approval' : 'no human approval is recorded';
    human.push(`Spec ${spec.rel} is "${spec.status}" but ${why}. Ask the user to read it and run in their own terminal: bdw approve ${ctx.key}`);
  }

  // 4. Checks. The builder must be green before it may finish; the main
  // session must be green once the story is built (status "done").
  const runChecks = isBuilder || (spec && spec.status === 'done');
  if (runChecks) {
    const timeout = ((ctx.config.timeouts || {}).checkSeconds || 900) * 1000;
    const env = { BDW_BASE: base, BDW_KEY: ctx.key };
    const exec = (name, cmd, cwdRel) => {
      const r = c.runShell(cmd, path.join(ctx.root, cwdRel || '.'), timeout, env, ctx.config.shell);
      if (r.code !== 0) {
        const head = r.timedOut ? `${name} timed out` : r.code === 127 ? `${name}: command not found (fix the command in the project config)` : `${name} failed`;
        fixable.push(`${head}\n$ ${cmd}\n${c.tail(r.out, 60)}`);
      }
    };
    for (const check of ctx.config.checks || []) {
      if (!changed.some((f) => c.matchesAny(f, check.when))) continue;
      exec(check.name, check.run.replace(/\{base\}/g, base), check.cwd);
    }
    const ft = ctx.config.frozenTests || {};
    if (ft.enforce !== false && frozenFiles.length) {
      for (const cmd of ft.commands || []) {
        const cwdAbs = path.join(ctx.root, cmd.cwd || '.');
        const files = frozenFiles.filter((f) => c.matchesAny(f, cmd.match) && fs.existsSync(path.join(ctx.root, f)));
        if (!files.length) continue;
        const list = files.map((f) => c.shQuote(path.relative(cwdAbs, path.join(ctx.root, f)).split(path.sep).join('/'), ctx.config.shell)).join(' ');
        exec('Frozen acceptance tests', cmd.run.replace(/\{files\}/g, list), cmd.cwd);
      }
    }
  }

  if (!fixable.length && !human.length) {
    if (runChecks) c.writeFile(okFile, sig + '\n');
    process.exit(0);
  }
  // Problems only the human can clear must not trap the agent in a loop: say
  // it once, then let the turn end with a visible warning.
  if (!fixable.length && input.stop_hook_active) {
    c.emit(JSON.stringify({ systemMessage: `bmad-dev-workflow gate still open for ${ctx.key}:\n- ${human.join('\n- ')}` }));
    process.exit(0);
  }
  const reason = [
    `bmad-dev-workflow gate for ${ctx.key} is not green. Fix the code, never the checks.`,
    ...fixable,
    ...(human.length ? ['Needs the user (tell them exactly this, then stop):', ...human] : []),
  ].join('\n\n');
  c.emit(JSON.stringify({ decision: 'block', reason }));
  process.exit(0);
}

try { main(); } catch (e) {
  if (fs.existsSync(c.sandboxMarkerPath())) cannotCheck(input, `the gate itself failed (${e.message})`);
  process.stderr.write(`bmad-dev-workflow gate hook error (ignored): ${e.message}\n`);
  process.exit(0);
}
