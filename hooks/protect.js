#!/usr/bin/env node
'use strict';
// PreToolUse hook. On a story branch of an initialised project it:
//   - blocks edits to frozen acceptance tests and to protected files that
//     already exist on the default branch;
//   - blocks source edits and the builder agent until a human has approved
//     the spec (and again if the approved part of the spec changes);
//   - keeps approval records and the human-owned allow list out of the
//     agent's reach;
//   - asks the human before git push, PR creation and Jira writes.
// Anywhere else it does nothing. Pattern checks on shell commands are a speed
// bump, not a security boundary: the Stop gate re-checks the results.
const fs = require('fs');
const path = require('path');
const c = require('../lib/common');
const s = require('../lib/spec');

function decide(decision, reason) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: reason },
  }));
  process.exit(0);
}
const deny = (reason) => decide('deny', `bmad-dev-workflow: ${reason}`);
const ask = (reason) => decide('ask', `bmad-dev-workflow: ${reason}`);

function approveCommand(ctx) {
  return `bdw approve ${ctx.key}   (or: node ~/.claude/bmad-dev-workflow/bin/cli.js approve ${ctx.key})`;
}

function requireApproval(ctx, what) {
  const specs = s.findSpecs(ctx, ctx.key);
  if (!s.workflowActive(ctx, ctx.key, specs)) return;
  const spec = specs[0];
  if (!spec) {
    deny(`${what} is blocked: story ${ctx.key} has no spec yet. Write the spec with bmad-build and get it approved first.`);
  }
  const state = s.approvalState(ctx, ctx.key, spec);
  if (state === 'valid') return;
  const why = state === 'stale'
    ? `the human-owned part of ${spec.rel} changed after it was approved`
    : `${spec.rel} has no recorded human approval`;
  deny(`${what} is blocked: ${why}. Stop and ask the user to read the spec and run, in their own terminal: ${approveCommand(ctx)}. Never run that command yourself.`);
}

function checkFile(ctx, file) {
  if (c.isInside(c.homeDir(), file)) deny('approval records and project config are human-owned. Do not edit them.');
  const rel = c.relToRoot(ctx.root, file);
  if (!rel) return;
  if (/^\.story\/[^/]+\/allow-protected\.txt$/.test(rel)) {
    deny(`${rel} is the human's allow list. Ask the user to add the path themselves.`);
  }
  const base = c.baseCommit(ctx);
  const tag = `frozen/${ctx.branch}`;
  if (base && c.git(ctx.root, 'rev-parse', '--verify', '--quiet', `refs/tags/${tag}`) !== null) {
    const frozen = c.gitLines(ctx.root, 'diff', '--name-only', '--diff-filter=A', base, tag);
    if (frozen.includes(rel)) {
      deny(`${rel} is a frozen acceptance test for ${ctx.key}. Fix the code, not the test. If the test itself is wrong, stop and tell the user why.`);
    }
  }
  if (c.matchesAny(rel, ctx.config.protected) && base && c.git(ctx.root, 'cat-file', '-e', `${base}:${rel}`) !== null) {
    let allowed = [];
    try { allowed = fs.readFileSync(path.join(s.storyDir(ctx, ctx.key), 'allow-protected.txt'), 'utf8').split('\n').map((l) => l.trim()); } catch { /* none */ }
    if (!allowed.includes(rel)) {
      deny(`${rel} is a protected existing file (end-to-end test, migration, CI or BMAD file). If the story truly needs this change, stop and ask the user to add the path to .story/${ctx.key}/allow-protected.txt.`);
    }
  }
  const artifacts = s.artifactsDir(ctx).rel;
  if (rel.startsWith('.story/') || rel === artifacts || rel.startsWith(`${artifacts}/`) || rel.startsWith('_bmad/custom/')) return;
  requireApproval(ctx, `Editing ${rel}`);
}

function checkBash(ctx, command) {
  const cmd = String(command || '');
  if (/\b(bdw|bmad-dev-workflow|cli\.js)\s+approve\b/.test(cmd)) {
    deny('only the human approves a spec. Ask the user to run the approve command in their own terminal.');
  }
  if (cmd.includes('.bmad-dev-workflow') && /(>|\btee\b|\brm\b|\bmv\b|\bcp\b|\bsed\b|\btouch\b)/.test(cmd)) {
    deny('approval records and project config are human-owned. Do not write to them.');
  }
  if (/allow-protected\.txt/.test(cmd) && /(>|\btee\b|\bsed\b|\bmv\b|\bcp\b)/.test(cmd)) {
    deny('the allow list is human-owned. Ask the user to edit it.');
  }
  if (/\bgit\s+tag\b[^|;&]*(\s-d\b|\s--delete\b|\s-f\b|\s--force\b)[^|;&]*frozen\//.test(cmd)) {
    deny('frozen acceptance-test tags cannot be moved or deleted by the agent.');
  }
  if (/\bgit\s+(commit|push)\b[^|;&]*\s--no-verify\b/.test(cmd)) deny('--no-verify is not allowed on a story branch.');
  if (/\bgit\s+push\b[^|;&]*(\s--force\b|\s--force-with-lease\b|\s-f\b|\s\+\S+)/.test(cmd)) deny('force-push is not allowed on a story branch.');
  if (/\bgit\s+push\b/.test(cmd)) ask(`push ${ctx.branch} to the remote?`);
  if (/\bgh\s+pr\s+(create|merge|ready|close|edit|comment|review|reopen)\b/.test(cmd)) ask('change a pull request on GitHub?');
  if (/\bgh\s+api\b/.test(cmd) && /(\s(-X|--method)[\s=]*(POST|PUT|PATCH|DELETE)\b|\s(-f|-F|--field|--raw-field|--input)\b)/i.test(cmd)) ask('write to GitHub through the API?');
  if (/\bacli\s+jira\s+workitem\s+(transition|comment-create|edit|create|delete|assign)\b/.test(cmd)) ask('write to Jira?');
}

function main() {
  let input = {};
  try { input = JSON.parse(c.readStdin() || '{}'); } catch { process.exit(0); }
  const ctx = c.loadContext(input.cwd);
  if (!ctx || !ctx.storyBranch) process.exit(0);
  const tool = input.tool_name || '';
  const ti = input.tool_input || {};
  if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(tool)) {
    const file = ti.file_path || ti.notebook_path;
    if (file) checkFile(ctx, path.resolve(input.cwd || ctx.root, file));
  } else if (tool === 'Bash') {
    checkBash(ctx, ti.command);
  } else if (tool === 'Agent' || tool === 'Task') {
    if (ti.subagent_type === 'story-builder') requireApproval(ctx, 'Starting the builder');
  } else if (/^mcp__/.test(tool) && /jira|atlassian/i.test(tool)
      && /(transition|addOrEdit|edit|create|update|delete|comment|assign|worklog)/i.test(tool.split('__').pop())) {
    ask('write to Jira?');
  }
  process.exit(0);
}

try { main(); } catch (e) {
  // Never break a session because the hook itself failed.
  process.stderr.write(`bmad-dev-workflow protect hook error (ignored): ${e.message}\n`);
  process.exit(0);
}
