'use strict';
// BMAD v6 spec files (written by bmad-build) and the human approval record.
const fs = require('fs');
const path = require('path');
const { sha256, readJson, writeFile } = require('./common');

const APPROVED_STATUSES = ['ready-for-dev', 'in-progress', 'in-review', 'done'];

function artifactsDir(ctx) {
  const rel = (ctx.config.bmad && ctx.config.bmad.implementationArtifacts) || '_bmad-output/implementation-artifacts';
  return { rel: rel.replace(/\/+$/, ''), abs: path.join(ctx.root, rel) };
}

// `status: 'draft' # comment` -> { status: 'draft' }
function parseFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const out = {};
  if (!m) return out;
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (!kv) continue;
    let v = kv[2].trim();
    const quoted = /^(['"])(.*?)\1/.exec(v);
    if (quoted) v = quoted[2];
    else v = v.replace(/\s+#.*$/, '').trim();
    out[kv[1]] = v;
  }
  return out;
}

// The human-owned part of a spec. BMAD wraps it in <frozen-after-approval>.
function frozenBlock(text) {
  const m = /<frozen-after-approval[^>]*>([\s\S]*?)<\/frozen-after-approval>/.exec(text);
  if (!m) return null;
  return m[1].replace(/\r\n/g, '\n').split('\n').map((l) => l.replace(/\s+$/, '')).join('\n').trim();
}

function listMarkdown(dir, depth) {
  let out = [];
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory() && depth > 0) out = out.concat(listMarkdown(p, depth - 1));
    else if (e.isFile() && e.name.endsWith('.md')) out.push(p);
  }
  return out;
}

// Specs that belong to a Jira key: the key is in the file name (BMAD leads the
// slug with the ticket id) or in the text. Newest first.
function findSpecs(ctx, key) {
  if (!key) return [];
  const dir = artifactsDir(ctx);
  const needle = key.toLowerCase();
  const found = [];
  for (const file of listMarkdown(dir.abs, 2)) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    const fm = parseFrontmatter(text);
    if (!fm.status) continue;
    const inName = path.basename(file).toLowerCase().includes(needle);
    if (!inName && !text.toLowerCase().includes(needle)) continue;
    found.push({
      abs: file,
      rel: path.relative(ctx.root, file).split(path.sep).join('/'),
      status: fm.status,
      route: fm.route || '',
      title: fm.title || '',
      baseline: fm.baseline_commit || '',
      frozen: frozenBlock(text),
      inName,
      mtime: fs.statSync(file).mtimeMs,
    });
  }
  return found.sort((a, b) => (b.inName - a.inName) || (b.mtime - a.mtime));
}

function approvalPath(ctx, key) {
  return path.join(ctx.stateDir, 'approvals', `${key}.json`);
}

// 'none' (no spec), 'missing', 'stale' (spec's frozen part changed since) or 'valid'.
function approvalState(ctx, key, spec) {
  if (!spec) return 'none';
  const rec = readJson(approvalPath(ctx, key));
  if (!rec) return 'missing';
  if (spec.frozen === null) return 'stale';
  return rec.hash === sha256(spec.frozen) && rec.spec === spec.rel ? 'valid' : 'stale';
}

function recordApproval(ctx, key, spec) {
  const rec = { key, spec: spec.rel, hash: sha256(spec.frozen), approvedAt: new Date().toISOString() };
  writeFile(approvalPath(ctx, key), JSON.stringify(rec, null, 2) + '\n');
  return rec;
}

function storyDir(ctx, key) {
  return path.join(ctx.root, '.story', key);
}

// Is this story being run through the workflow? True once intake saved the
// Jira story or a spec for the key exists.
function workflowActive(ctx, key, specs) {
  if (!key) return false;
  return fs.existsSync(path.join(storyDir(ctx, key), 'intent.md')) || (specs || findSpecs(ctx, key)).length > 0;
}

module.exports = {
  APPROVED_STATUSES, artifactsDir, parseFrontmatter, frozenBlock, findSpecs,
  approvalPath, approvalState, recordApproval, storyDir, workflowActive,
};
