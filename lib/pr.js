'use strict';
// Reads the state of a story's pull request from GitHub through the gh CLI:
// CI checks, and what automated reviewers (Copilot, Sonar) and people said.
// Read-only. Everything it returns is data written by others.
const fs = require('fs');
const path = require('path');
const c = require('./common');
const s = require('./spec');

const DEFAULT_PR = {
  // expect: "auto" waits for a reviewer only when there is a sign of it on the
  // PR; "always" waits until it has reported; "never" ignores it.
  reviewers: [
    { name: 'Copilot', match: 'copilot', expect: 'auto' },
    { name: 'Sonar', match: 'sonar', expect: 'auto' },
  ],
};

function prConfig(ctx) {
  const p = ctx.config.pr || {};
  return { reviewers: p.reviewers || DEFAULT_PR.reviewers };
}

const clip = (text, n) => {
  const t = String(text || '').replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/<img[^>]*>/gi, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return t.length > n ? `${t.slice(0, n)} …` : t;
};

// BDW_GH names another gh executable. A .js file is run with Node (the tests use that).
function gh(ctx, args) {
  const bin = process.env.BDW_GH || 'gh';
  const r = /\.[cm]?js$/.test(bin) ? c.run(process.execPath, [bin, ...args], { cwd: ctx.root }) : c.run(bin, args, { cwd: ctx.root });
  if (r.error) return { error: 'the GitHub CLI (gh) is not installed or not on PATH' };
  if (r.code !== 0) return { error: `gh ${args.slice(0, 3).join(' ')} failed: ${(r.err || r.out).trim().split('\n')[0]}` };
  return { out: r.out };
}

// `gh api --paginate --jq` prints one JSON value per line.
function ghLines(ctx, host, endpoint, jq) {
  const args = ['api', ...(host && host !== 'github.com' ? ['--hostname', host] : []), endpoint, '--paginate', '--jq', jq];
  const r = gh(ctx, args);
  if (r.error) return [];
  return r.out.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

function checkState(k) {
  if (k.__typename === 'StatusContext') {
    if (['PENDING', 'EXPECTED'].includes(k.state)) return 'pending';
    return k.state === 'SUCCESS' ? 'pass' : 'fail';
  }
  if (k.status !== 'COMPLETED') return 'pending';
  if (['SUCCESS', 'NEUTRAL'].includes(k.conclusion)) return 'pass';
  return k.conclusion === 'SKIPPED' ? 'skipped' : 'fail';
}

// branch: read the PR of that branch instead of the current one (a story in a sandbox).
function snapshot(ctx, key, { url: knownUrl, branch } = {}) {
  let url = '';
  if (branch) url = knownUrl || branch;
  else try { url = (fs.readFileSync(path.join(s.storyDir(ctx, key), 'pr-url.txt'), 'utf8').match(/https?:\/\/\S+/) || [''])[0]; } catch { /* no file */ }
  const fields = 'number,url,state,isDraft,headRefOid,headRefName,author,reviewDecision,reviewRequests,statusCheckRollup,reviews,comments';
  const v = gh(ctx, ['pr', 'view', ...(url ? [url] : []), '--json', fields]);
  if (v.error) return { key, error: v.error };
  let pr;
  try { pr = JSON.parse(v.out); } catch { return { key, error: 'gh pr view did not return JSON' }; }
  const m = /^https?:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(pr.url || '');
  if (!m) return { key, error: `cannot read owner and repository from the PR link ${pr.url}` };
  const [, host, owner, repo, number] = m;
  const author = (pr.author && pr.author.login) || '';

  const inline = ghLines(ctx, host, `repos/${owner}/${repo}/pulls/${number}/comments`,
    '.[] | {login: .user.login, path, line: (.line // .original_line), outdated: (.line == null), reply: (.in_reply_to_id != null), body, url: .html_url}');
  const runs = ghLines(ctx, host, `repos/${owner}/${repo}/commits/${pr.headRefOid}/check-runs`,
    '.check_runs[] | {name, app: .app.slug, title: .output.title, summary: .output.summary}');

  const checks = (pr.statusCheckRollup || []).map((k) => {
    const name = k.name || k.context || '(unnamed)';
    const run = runs.find((r) => r.name === name) || {};
    return { name, workflow: k.workflowName || '', state: checkState(k), link: k.detailsUrl || k.targetUrl || '', app: run.app || '', title: run.title || '', summary: run.summary || '' };
  });

  const cfg = prConfig(ctx);
  const claimed = (login) => cfg.reviewers.some((r) => new RegExp(r.match, 'i').test(login || ''));
  const reviewers = cfg.reviewers.filter((r) => r.expect !== 'never').map((r) => {
    const re = new RegExp(r.match, 'i');
    const mine = checks.filter((k) => re.test(k.name) || re.test(k.workflow) || re.test(k.app));
    const requested = (pr.reviewRequests || []).some((q) => re.test(q.login || q.name || q.slug || ''));
    const reviews = (pr.reviews || []).filter((x) => re.test((x.author && x.author.login) || ''));
    const comments = (pr.comments || []).filter((x) => re.test((x.author && x.author.login) || ''));
    const notes = inline.filter((x) => re.test(x.login || '') && !x.reply);
    const seen = mine.length || reviews.length || comments.length || notes.length;
    const state = (mine.some((k) => k.state === 'pending') || requested) ? 'running' : seen ? 'done' : 'absent';
    const onHead = reviews.some((x) => x.commit && x.commit.oid === pr.headRefOid);
    const findings = [
      ...mine.filter((k) => k.title || k.summary || k.state === 'fail').map((k) => ({ kind: 'check', name: k.name, result: k.state, title: k.title, text: clip(k.summary, 1500), link: k.link })),
      ...reviews.filter((x) => (x.body || '').trim()).slice(-2).map((x) => ({ kind: 'review', state: x.state, onLatestCommit: !!(x.commit && x.commit.oid === pr.headRefOid), text: clip(x.body, 1500) })),
      ...notes.map((x) => ({ kind: 'inline', file: x.path, line: x.line, outdated: x.outdated, text: clip(x.body, 900), link: x.url })),
      ...comments.slice(-2).map((x) => ({ kind: 'comment', text: clip(x.body, 1500), link: x.url })),
    ];
    return {
      name: r.name, expect: r.expect, state,
      requested: requested && !mine.some((k) => k.state === 'pending') ? true : undefined,
      result: mine.some((k) => k.state === 'fail') ? 'fail' : mine.length && state === 'done' ? 'pass' : undefined,
      reviewedOlderCommit: state === 'done' && reviews.length > 0 && !onHead && !mine.length ? true : undefined,
      findings,
    };
  });

  const people = [
    ...(pr.reviews || []).filter((x) => !claimed(x.author && x.author.login) && (x.body || '').trim())
      .map((x) => ({ by: x.author.login, kind: 'review', state: x.state, text: clip(x.body, 900) })),
    ...inline.filter((x) => !claimed(x.login) && !x.reply && x.login !== author)
      .map((x) => ({ by: x.login, kind: 'inline', file: x.path, line: x.line, outdated: x.outdated, text: clip(x.body, 900), link: x.url })),
  ].slice(0, 60);

  const pending = checks.filter((k) => k.state === 'pending');
  const failed = checks.filter((k) => k.state === 'fail');
  const waitingOn = [
    ...pending.map((k) => `check "${k.name}" is still running`),
    ...reviewers.filter((r) => r.requested).map((r) => `${r.name} has been asked to review and has not finished`),
    ...reviewers.filter((r) => r.expect === 'always' && r.state === 'absent').map((r) => `${r.name} has not reported yet`),
  ];
  const localHead = c.git(ctx.root, 'rev-parse', branch ? `refs/heads/${branch}` : 'HEAD');
  const absent = reviewers.filter((r) => r.state === 'absent').map((r) => r.name);
  const settled = waitingOn.length === 0;
  let next;
  if (pr.state !== 'OPEN') next = `The PR is ${pr.state.toLowerCase()}. Nothing more to do here.`;
  else if (!settled) next = 'Not finished yet. Tell the user what is still running; do not start on findings unless they ask.';
  else if (!checks.length) next = 'No check has reported on this PR. CI may not have started, or may not run on draft PRs here: ask the user.';
  else next = `Everything that was running has finished: ${failed.length} failed check(s). Collect the findings and decide with the user.`;

  return {
    key,
    pr: { number: Number(number), url: pr.url, state: pr.state, isDraft: !!pr.isDraft, branch: pr.headRefName, head: pr.headRefOid, reviewDecision: pr.reviewDecision || '' },
    localDiffersFromPr: localHead && localHead !== pr.headRefOid ? true : undefined,
    checks: {
      total: checks.length,
      passed: checks.filter((k) => k.state === 'pass').length,
      skipped: checks.filter((k) => k.state === 'skipped').length,
      pending: pending.map((k) => k.name),
      failed: failed.map((k) => ({ name: k.name, workflow: k.workflow, title: k.title, link: k.link })),
    },
    reviewers,
    notReported: absent.length ? absent : undefined,
    peopleComments: people,
    settled,
    waitingOn,
    next,
  };
}

module.exports = { DEFAULT_PR, prConfig, snapshot };
