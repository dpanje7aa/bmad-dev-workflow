'use strict';
// Decides how much review a built story needs, so small, low-risk changes do
// not pay for the same review as a migration:
//   - whether BMAD's own review must run again (only if the code changed after
//     the build, when bmad-build already reviewed it), and
//   - the level for Claude Code's /code-review (medium for a small diff that
//     touches nothing sensitive, high otherwise).
const fs = require('fs');
const path = require('path');
const c = require('./common');
const s = require('./spec');

const LOCKFILES = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb', 'uv.lock', 'poetry.lock', 'Pipfile.lock'];

const DEFAULT_REVIEW = {
  smallDiff: { maxLines: 150, maxFiles: 8 },
  // a changed path containing one of these words (any case) is sensitive
  sensitiveWords: ['auth', 'login', 'session', 'permission', 'security', 'crypto', 'secret', 'password', 'token', 'payment', 'billing'],
  sensitiveGlobs: ['**/*.sql', '**/migrations/**', '**/alembic/**', '**/Dockerfile*', '**/*.tf', '.github/**', '**/.env*',
    ...LOCKFILES.map((f) => `**/${f}`)],
};

function reviewConfig(ctx) {
  const r = ctx.config.review || {};
  return {
    smallDiff: { ...DEFAULT_REVIEW.smallDiff, ...(r.smallDiff || {}) },
    sensitiveWords: r.sensitiveWords || DEFAULT_REVIEW.sensitiveWords,
    sensitiveGlobs: r.sensitiveGlobs || DEFAULT_REVIEW.sensitiveGlobs,
  };
}

// The workflow's own files and BMAD's spec files are not "the code".
function isCode(ctx, rel) {
  const art = s.artifactsDir(ctx).rel;
  return !(rel === '.story' || rel.startsWith('.story/') || rel === art || rel.startsWith(`${art}/`));
}

function pathspec(ctx) {
  return ['--', '.', ':(exclude).story', `:(exclude)${s.artifactsDir(ctx).rel}`];
}

function untrackedCode(ctx) {
  return c.gitLines(ctx.root, 'ls-files', '-o', '--exclude-standard').filter((f) => isCode(ctx, f));
}

// One hash for the state of the code on this branch, committed or not.
function codeSignature(ctx, base) {
  const diff = c.git(ctx.root, 'diff', base, ...pathspec(ctx)) || '';
  const untracked = untrackedCode(ctx).map((f) => {
    try { return f + c.sha256(fs.readFileSync(path.join(ctx.root, f))); } catch { return f; }
  }).join('\n');
  return c.sha256([diff, untracked].join('\u0000'));
}

function builtPath(ctx, key) {
  return path.join(ctx.stateDir, 'built', `${key}.json`);
}

// Called by the gate the first time the main session stops on a built story:
// remembers the code BMAD built and reviewed. Never overwritten, and not
// written once the review has started.
function recordBuilt(ctx, key, base) {
  const file = builtPath(ctx, key);
  if (fs.existsSync(file)) return false;
  if (fs.existsSync(path.join(s.storyDir(ctx, key), 'review.md'))) return false;
  c.writeFile(file, JSON.stringify({ key, signature: codeSignature(ctx, base), head: c.git(ctx.root, 'rev-parse', 'HEAD'), at: new Date().toISOString() }, null, 2) + '\n');
  return true;
}

// How many findings BMAD logged in the spec during the build. null = no log.
function triageRows(specAbs) {
  let text;
  try { text = fs.readFileSync(specAbs, 'utf8').replace(/\r\n/g, '\n'); } catch { return null; }
  const m = /^## Review Triage Log[ \t]*\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(text);
  if (!m) return null;
  const lines = m[1].replace(/<!--[\s\S]*?-->/g, '').split('\n').map((l) => l.trim()).filter(Boolean);
  const table = lines.filter((l) => l.startsWith('|') && !/^\|[\s:|-]+\|?$/.test(l));
  const hasHeader = lines.some((l) => /^\|[\s:|-]+\|?$/.test(l));
  const list = lines.filter((l) => /^([-*+]|\d+[.)])\s/.test(l));
  return Math.max(0, table.length - (hasHeader ? 1 : 0)) + list.length;
}

function diffStats(ctx, base, cfg) {
  const files = [];
  let lines = 0;
  for (const row of c.gitLines(ctx.root, 'diff', '--numstat', base, ...pathspec(ctx))) {
    const [add, del, ...rest] = row.split('\t');
    const file = rest.join('\t');
    files.push(file);
    if (!LOCKFILES.includes(path.basename(file))) lines += (parseInt(add, 10) || 0) + (parseInt(del, 10) || 0);
  }
  for (const file of untrackedCode(ctx)) {
    files.push(file);
    try { lines += fs.readFileSync(path.join(ctx.root, file), 'utf8').split('\n').length; } catch { /* unreadable */ }
  }
  const sensitive = files.filter((f) => {
    const low = f.toLowerCase();
    return cfg.sensitiveWords.some((w) => low.includes(String(w).toLowerCase()))
      || c.matchesAny(f, cfg.sensitiveGlobs) || c.matchesAny(f, ctx.config.protected);
  });
  return { files, lines, sensitive };
}

function reviewPlan(ctx, key, spec) {
  const base = c.baseCommit(ctx);
  if (!base) return null;
  const cfg = reviewConfig(ctx);
  const d = diffStats(ctx, base, cfg);

  const small = d.lines <= cfg.smallDiff.maxLines && d.files.length <= cfg.smallDiff.maxFiles;
  let level = 'high';
  let why;
  if (d.sensitive.length) why = `touches sensitive files (${d.sensitive.slice(0, 3).join(', ')}${d.sensitive.length > 3 ? ', …' : ''})`;
  else if (!small) why = `${d.lines} changed lines in ${d.files.length} files is over the small-change limit (${cfg.smallDiff.maxLines} lines, ${cfg.smallDiff.maxFiles} files)`;
  else { level = 'medium'; why = `small change (${d.lines} lines in ${d.files.length} files) that touches nothing sensitive`; }

  const built = c.readJson(builtPath(ctx, key));
  const changedSinceBuild = built && built.signature ? codeSignature(ctx, base) !== built.signature : null;
  const rows = spec ? triageRows(spec.abs) : null;
  let rerun = true;
  let bmadWhy;
  if (changedSinceBuild === null) bmadWhy = 'there is no record of the code as BMAD built it, so its build review cannot be matched to the current code';
  else if (changedSinceBuild) bmadWhy = 'the code changed after BMAD built and reviewed it';
  else if (rows === null) bmadWhy = 'the spec has no Review Triage Log section, so there is no sign that the build review ran';
  else { rerun = false; bmadWhy = `the code is unchanged since BMAD built and reviewed it (${rows} finding${rows === 1 ? '' : 's'} in the spec's Review Triage Log)`; }

  return {
    changedFiles: d.files.length,
    changedLines: d.lines,
    sensitiveFiles: d.sensitive.slice(0, 10),
    codeReviewLevel: level,
    codeReviewReason: why,
    bmadTriageRows: rows,
    changedSinceBuild,
    rerunBmadReview: rerun,
    bmadReason: bmadWhy,
  };
}

module.exports = { DEFAULT_REVIEW, reviewConfig, codeSignature, builtPath, recordBuilt, triageRows, reviewPlan };
