#!/usr/bin/env node
'use strict';
// PostToolUse hook: format and lint the one file that was just edited, using
// the project's own tools. Lint errors go back to Claude (exit 2). A tool that
// is not installed is skipped silently.
const fs = require('fs');
const path = require('path');
const c = require('../lib/common');

function resolveCwd(rule, fileAbs, root) {
  const cwd = rule.cwd;
  if (cwd && typeof cwd === 'object' && cwd.nearest) {
    let dir = path.dirname(fileAbs);
    for (;;) {
      if (fs.existsSync(path.join(dir, cwd.nearest))) return dir;
      if (path.resolve(dir) === path.resolve(root) || path.dirname(dir) === dir) return root;
      dir = path.dirname(dir);
    }
  }
  return path.join(root, typeof cwd === 'string' ? cwd : '.');
}

function main() {
  let input = {};
  try { input = JSON.parse(c.readStdin() || '{}'); } catch { process.exit(0); }
  const cwdIn = c.nativePath(input.cwd);
  const { ctx } = c.hookContext(cwdIn);
  if (!ctx || !ctx.storyBranch) process.exit(0);
  const file = c.nativePath((input.tool_input || {}).file_path);
  if (!file) process.exit(0);
  const abs = path.resolve(cwdIn || ctx.root, file);
  const rel = c.relToRoot(ctx.root, abs);
  if (!rel || !fs.existsSync(abs)) process.exit(0);
  const timeout = ((ctx.config.timeouts || {}).formatSeconds || 60) * 1000;
  const problems = [];
  for (const rule of ctx.config.format || []) {
    if (!c.matchesAny(rel, rule.match)) continue;
    const cwd = resolveCwd(rule, path.join(ctx.root, rel), ctx.root);
    const target = (path.relative(cwd, path.join(ctx.root, rel)) || rel).split(path.sep).join('/');
    for (const template of rule.run || []) {
      const cmd = template.replace(/\{file\}/g, c.shQuote(target, ctx.config.shell));
      const r = c.runShell(cmd, cwd, timeout, {}, ctx.config.shell);
      if (r.code === 0 || r.code === 126 || r.code === 127) continue; // ok, or tool not installed
      problems.push(`$ ${cmd}\n${c.tail(r.out, 30)}`);
    }
  }
  if (problems.length) {
    c.emit(`Lint problems in ${rel} (fix the code):\n${problems.join('\n\n')}\n`, 2);
    process.exit(2);
  }
  process.exit(0);
}

try { main(); } catch (e) {
  process.stderr.write(`bmad-dev-workflow format hook error (ignored): ${e.message}\n`);
  process.exit(0);
}
