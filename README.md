# bmad-dev-workflow

Takes a Jira story to a reviewed pull request in Claude Code, for projects that use **BMAD v6** (v6.11 or newer).

BMAD's own `bmad-build` skill does the core work: it reads the repo, writes a spec, stops for your approval, builds, and reviews. This package adds what BMAD v6 leaves out:

- **A bridge from Jira.** `/story PROJ-123` pulls the story and saves it word for word as the build's intent.
- **Gates the agent cannot talk past.** BMAD's approval and "done" rules are instructions in a prompt. Here they are hooks: no source edit until *you* approve the spec, no "done" until checks pass, no editing the tests that define done.
- **A model for each job.** Opus writes and critiques the spec, writes the acceptance tests and reviews. Sonnet builds and runs the Ponytail review. Haiku explains and reports.
- **Review sized to the change.** BMAD's review is not run twice on the same code, and a small low-risk change gets a lighter `/code-review` than a migration.
- **A worktree per story, and a draft PR that is followed up.** Each story gets its own git worktree. The PR opens as a draft, and a last session reads CI, Sonar and Copilot results and handles them with you.
- **Optionally, a Docker sandbox per story.** Claude then works inside a small virtual machine, and pushes, pull requests and Jira stay on your computer. See [Docker sandboxes](#docker-sandboxes).
- **Two things to read.** A visual guide of the story and spec before you approve, and a brief report after the reviewers finish.

It never installs BMAD or Ponytail. Those are your installs; the workflow uses them.

## What one story looks like

You type `/story-worktree PROJ-123` once, then `/story PROJ-123` once per session, with `/clear` between. Files on disk carry the work across sessions.

| Session | What runs | Model | What you do |
|---|---|---|---|
| **Worktree** (`/story-worktree`) | Creates the branch `story/PROJ-123-…` in its own git worktree, copies in the local files git does not track, installs dependencies, and moves the session into it. | Session | Nothing. |
| **A. Spec** | Story pulled from Jira → `.story/PROJ-123/intent.md`. `bmad-build` writes the spec. `spec-critic` checks it against the story and the code. `story-explainer` writes `.story/PROJ-123/guide.html`. | Opus (session), Opus critic, Haiku guide | Answer BMAD's questions. Read the guide and the spec. Run `bdw approve PROJ-123` **in your own terminal**. Choose "Approve and stop". |
| **B. Build** | `acceptance-writer` writes failing tests; they are committed and tagged `frozen/<branch>`. `bmad-build` resumes and hands the work to `story-builder`, which finishes with one `/simplify` pass on its own changes. BMAD then reviews. A hook refuses to let the builder finish while lint, types, affected tests or the frozen tests fail. | Opus tests, Sonnet builder (high effort) | Check each test fails for the right reason. |
| **C. Review and PR** | Reviews, report only: BMAD's review from the build (run again only if the code changed since), Claude Code `/code-review` and `/security-review`, Ponytail review. One merged findings table. `story-reporter` writes a brief report. `pr-scribe` drafts the PR text. A **draft** PR is opened and linked on Jira. | Opus reviews, Sonnet for Ponytail, Haiku report and PR text | Decide which findings to fix. Do your own review. Write "Why" and "What changed". Confirm the push and the Jira update. |
| **D. After the PR** (repeat until green) | Reads the PR from GitHub: CI checks, Sonar's quality gate, Copilot's and people's comments. Adds them to the findings table, fixes what you agree to, records them in the spec's review log, pushes. When everything is green: marks the PR ready and moves the Jira issue. | Opus (session) | Run it after CI, Sonar and Copilot have finished. Decide which findings to fix. Confirm each push, and marking the PR ready. |

## Requirements

- macOS, Linux or Windows (native, or inside WSL), Node 18+, git, the [GitHub CLI](https://cli.github.com) (`gh`). On native Windows, install Git for Windows as well: Claude Code uses its Git Bash. See [Windows](#windows).
- Claude Code with Opus 5.5, Sonnet 5.5 and Haiku 5.5
- BMAD v6.11+ installed in the project (`npx bmad-method@6 install`), and `uv`, which BMAD's skills need
- The Atlassian connector in Claude Code (check with `/mcp`), or the `acli` command-line tool
- Optional but expected: the **Ponytail review skill**, installed by you:
  `npx -y skills add DietrichGebert/ponytail --skill ponytail-review --agent claude-code`
  If you install the full Ponytail plugin instead, set `PONYTAIL_DEFAULT_MODE=off` so its minimal-code mode does not quietly change how BMAD's spec writer and the builder behave.

## Install (once per computer)

From GitHub, without cloning:

```bash
npx github:dpanje7aa/bmad-dev-workflow install
```

Or from a clone:

```bash
git clone https://github.com/dpanje7aa/bmad-dev-workflow.git
node bmad-dev-workflow/bin/cli.js install
```

This copies three skills (`/story-init`, `/story-worktree`, `/story`), seven agents and the hook scripts into `~/.claude`, and registers the hooks in `~/.claude/settings.json` (a backup is kept as `settings.json.bdw-backup`). Use `--claude-dir DIR` to install somewhere else, for example one project's `.claude` folder.

To type `bdw` instead of the long path, on macOS or Linux:

```bash
ln -s ~/.claude/bmad-dev-workflow/bin/bdw /usr/local/bin/bdw
```

On Windows, add the folder `%USERPROFILE%\.claude\bmad-dev-workflow\bin` to your PATH. It holds `bdw.cmd`, which works in PowerShell and Command Prompt.

The hooks do nothing in a project you have not set up. Outside `story/…` branches they only guard approvals and sandbox pushes.

## Set up a project (once per repo)

In Claude Code, inside the repo:

```
/story-init
```

It detects the default branch, Nx or Turborepo, the lint, type and test commands, formatters, end-to-end test and migration folders, the PR template and the BMAD install. Then it checks them against your CI config and tells you what to correct. Read the result: **the gate runs exactly the commands in that config.**

Nothing is committed to the repo:

- the config lives in `~/.bmad-dev-workflow/projects/<repo>/config.json`
- `.story/` (per-story working files) is added to this clone's `.git/info/exclude`
- `_bmad/custom/bmad-build.user.toml` is BMAD's own personal override file, which BMAD keeps out of git. It routes the build to the `story-builder` agent.

`bdw doctor` lists anything still missing.

## Run a story

```
/story-worktree PROJ-123   # once: worktree, branch, dependencies
/clear
/story PROJ-123            # session A: spec
/clear
/story PROJ-123            # session B: tests, build, simplify
/clear
/story PROJ-123            # session C: review, report, draft PR
                           # ...wait for CI, Sonar and Copilot...
/clear
/story PROJ-123            # session D: their results; repeat until green
```

`/story` works out which session you are in from the files on disk: the spec's status, and whether the PR is open. If you run it from the main checkout, it switches the session into the story's worktree first.

**The worktree.** `/story-worktree` creates `<repo>/.claude/worktrees/PROJ-123` on a new branch from the latest default branch. That is Claude Code's own worktree location; change it with `worktree.dir` in the project config, or set `worktree.enabled` to `false` to use a plain branch in your checkout instead. A fresh worktree has no untracked files, so the command copies in the ones under `worktree.copy` that git does not track (by default `_bmad` and `.claude`, which covers BMAD's personal override). It does not copy `.env` files: add the ones your tests need to `worktree.copy`. It then runs the `worktree.setup` commands, which `/story-init` detects from your lockfiles. When the PR is merged, remove the worktree yourself: `git worktree remove .claude/worktrees/PROJ-123`.

**After the PR.** Session C always opens the PR as a draft. Session D runs `bdw pr PROJ-123`, which reads the PR through `gh`: every check, and what Copilot, Sonar and people wrote. If something is still running, it tells you what and stops. Otherwise it puts the findings in the same table as the earlier reviews, fixes what you agree to, appends them to the spec's Review Triage Log, and pushes on your say-so. A push starts CI again, so you run session D again when it finishes. It marks the PR ready only when you say so, and it never merges.

Two things depend on how your repository is set up:

- **Copilot on draft PRs.** Some setups do not start Copilot's review on a draft. Session D tells you when Copilot has not reported and can request it (`gh pr edit <number> --add-reviewer @copilot`).
- **Sonar.** The workflow reads what Sonar reports on the PR: its check, the quality gate summary and its comment. It does not log in to Sonar, so issue details that exist only on the Sonar site are given as a link.

Reviewers are matched by name under `pr.reviewers` in the project config (`copilot` and `sonar` by default). Set a reviewer's `expect` to `"always"` to make session D wait until it has reported, or `"never"` to ignore it.

**Approving the spec.** Run this yourself, in a terminal, when BMAD reaches its checkpoint:

```bash
bdw approve PROJ-123
```

It prints the part of the spec you are approving (the `<frozen-after-approval>` block) and asks you to confirm. Until you do, a hook blocks every source edit on the branch and blocks the builder from starting. If that part of the spec changes later, the block returns until you approve again. The agent cannot run this command: it needs a real terminal, and a hook denies it.

**Allowing a protected file.** If a story really must change an existing end-to-end test, migration or CI file, add its path, one per line, to `.story/PROJ-123/allow-protected.txt`. Only you can edit that file.

## Docker sandboxes

Off by default. When it is on, `/story-worktree PROJ-123` creates a Docker sandbox for the story instead of a worktree, and `/story PROJ-123` drives it from your main checkout. The commands you type stay the same.

**Turn it on.** Install [Docker Sandboxes](https://docs.docker.com/sandboxes-cli/install/) (Windows 11: enable Windows Hypervisor Platform, then `winget install -h Docker.sbx`; Docker Desktop is not needed). Then, once:

```bash
sbx login
sbx policy init balanced     # the network is closed except for a basic list
sbx secret set anthropic     # the API key stays on your computer
bdw init --sandbox           # in each project
```

**What `/story-worktree` does then:**

1. Makes a clone in `../<repo>-stories/PROJ-123` with only the default branch and the story's branch. It is a clone and not a worktree because a worktree's `.git` points at the main checkout, which the sandbox cannot see: git and every hook would stop working.
2. Creates the sandbox with that folder in it. Edits show up in the folder on your computer as they happen.
3. Inside it: installs `uv` if missing, this workflow with its hooks, and your project's config; then runs `worktree.setup` and `sandbox.setup`.
4. Checks from the inside that git, the branch, the config and the hooks work. If they do not, the story does not start. If a step fails, run the command again: it continues from there.

**Who does what.** Claude in the sandbox writes the spec, tests and code, and reviews them. The session on your computer passes its questions to you and your answers back, reads Jira, and pushes and opens the PR when you say so. You approve the spec with the same `bdw approve PROJ-123` in your own terminal. That approval is recorded on your computer, and a push is refused if the spec no longer matches it, if there are commits you have not been shown, or, unless you agree, if protected or CI files changed.

```bash
bdw sandbox open PROJ-123    # work in the sandbox yourself, in this terminal
bdw sandbox diff PROJ-123    # what changed, committed or not
bdw sandbox fetch PROJ-123   # bring its commits here as a local branch
bdw sandbox rm PROJ-123      # remove it, after saving its commits
```

**Your own setup.** Everything specific to your project goes under `sandbox` in the project config:

```jsonc
"sandbox": {
  "enabled": true,
  "dir": "",                                  // where the clones go; empty: ../<repo>-stories
  "copy": [".env.test"],                      // untracked files to copy in, on top of worktree.copy
  "setup": [{ "cwd": ".", "run": "docker compose up -d" }],  // after worktree.setup, on Linux
  "allowNetwork": ["registry.example.com"],   // hosts this project's sandboxes may reach
  "createArgs": ["--memory", "8g"],           // extra arguments for sbx create
  "config": {},                               // project config values that differ in the sandbox
  "launch": "run"                             // or "exec", if starting Claude with sbx run fails
}
```

- The sandbox runs Linux. If a check or setup command only works on Windows, put the Linux one under `sandbox.config`, for example `"config": { "checks": [ … ] }`.
- Do not copy in production credentials. Claude runs there without permission prompts and can read every file.
- Each sandbox has its own Docker engine. It cannot see containers that run on your computer.
- Treat the clone's folder as untrusted. Open it in VS Code's restricted mode, and do not run git, scripts or tests in it on your computer. To review with your own tools, use the branch that `bdw sandbox fetch` brings.
- One story is either in a worktree or in a sandbox. Stories already in a worktree stay there. `bdw worktree KEY --sandbox` or `--no-sandbox` chooses for one story.

## What the hooks enforce

| Hook | When | What it does |
|---|---|---|
| `protect` | before an edit, shell command, agent launch or Jira call | Blocks source edits and the builder until the spec is approved. Blocks edits to frozen acceptance tests and to existing protected files. Blocks force-push, `--no-verify` and moving `frozen/` tags. Asks you before `git push`, any `gh pr` command that changes a PR, GitHub API writes and Jira writes. |
| `protect`, in a sandbox | the same | Denies what it would otherwise ask about (pushes, PR changes, Jira writes): those happen on your computer. Blocks edits and commits if git or the config cannot be read, or if the session leaves the story's branch. |
| `format` | after each edit | Runs the project's formatter and linter on that one file and sends lint errors back to Claude. |
| `gate` | when the builder, or the main session on a built story, tries to finish | Refuses unless frozen tests are untouched and passing, protected files are unchanged, the approval still matches, and the affected lint, type and test checks pass. A tree that already passed is not re-checked. In a sandbox it also refuses when it cannot check. |

If a folder holds a story (it has `.story/`) but git cannot read it, the hooks block edits and say why, instead of switching themselves off. In the main checkout they also protect the approval records and ask before `bdw sandbox push` and `bdw sandbox rm`.

## The agents

| Agent | Model · effort | Job |
|---|---|---|
| `spec-critic` | Opus 5.5 · high, read-only | Checks the spec against the Jira story and the code before you approve |
| `story-explainer` | Haiku 5.5 · medium | Writes the visual guide (`guide.html`) |
| `acceptance-writer` | Opus 5.5 · high | Writes failing acceptance tests before any code |
| `story-builder` | Sonnet 5.5 · high | Implements the approved spec, then runs one `/simplify` pass on its own changes |
| `ponytail-reviewer` | Sonnet 5.5 · high, report only | Runs your Ponytail review skill on the change |
| `story-reporter` | Haiku 5.5 · medium | Writes the brief post-review report (`report.md`) |
| `pr-scribe` | Haiku 5.5 · medium | Drafts the PR description (`pr.md`) |

Run your main session on Opus 5.5 at high effort: BMAD's reviewers inherit the session's model.

## How much review a change gets

Session C does not run every reviewer at full strength on every story. `bdw status KEY` shows the decision and its reason under `review`, and `/story` tells you before it starts. You can always ask for more.

- **BMAD's review.** `bmad-build` reviews the code during the build and logs every finding in the spec's `## Review Triage Log`. Session C reads that log. It runs `bmad-code-review` again only if the code changed after the build, or if it cannot tell (no record of the built code, or no log in the spec).
- **`/code-review`.** `medium` for a change of up to 150 lines in up to 8 files that touches nothing sensitive, `high` otherwise. Sensitive means a protected file, a path containing a word such as `auth`, `token` or `payment`, or a file such as a migration, SQL file, Dockerfile, lockfile or CI config. The limits and lists are under `review` in the project config.
- **`/security-review`.** Always runs.
- **Ponytail review.** Always runs, on Sonnet, through the `ponytail-reviewer` agent.

## Windows

The workflow runs natively on Windows, without WSL. The automated tests run on Windows Server 2025 on every push, including the installed hooks run through Git Bash, PowerShell 7 and Windows PowerShell.

What is different on Windows:

- **Your checks run in `cmd.exe`,** the same shell npm scripts use on Windows. That covers the gate's lint, type and test commands, the formatters, and the worktree setup commands. To use another shell, set `"shell"` in the project config, for example `"shell": "C:/Program Files/Git/bin/bash.exe"` or `"shell": "pwsh"`.
- **The guard hook watches PowerShell too.** Claude Code on Windows runs most commands through its PowerShell tool, so `git push`, force-push, `gh pr` and the approve command are checked there as well as in Bash.
- **The `bdw` shortcut is `bdw.cmd`.** Without it on your PATH, use the full form: `node "$HOME\.claude\bmad-dev-workflow\bin\cli.js" approve PROJ-123` in PowerShell.
- **A check that times out** may leave its child processes running. Close them in Task Manager if a test runner hangs.

Moving from WSL to native Windows:

- **Install again from Windows** (`npx github:dpanje7aa/bmad-dev-workflow install` in PowerShell). The WSL install lives in the WSL home folder, which native Claude Code does not read.
- **Run `/story-init` again** in each repo. The project config is stored per machine and per folder path, and the native commands may differ from the WSL ones.
- **Finish in-flight stories where you started them,** or approve their specs again: approvals are stored with the config.
- **Use a native checkout** (for example `C:\src\repo`), not the WSL files through `\\wsl$`. Git and file watching are slow across that boundary.

Not tested on Windows: Claude Code itself running a story, BMAD's skills (they need `uv` for Windows), and your project's own tools running natively. `bdw doctor` and `/story-init` will show what is missing.

## The project config

`bdw config` prints its path. The parts you are most likely to edit:

```jsonc
{
  "defaultBranch": "main",
  "branchPrefix": "story/",
  // run on each edited file; {file} is the file, cwd may be {"nearest": "package.json"}
  "format": [{ "match": ["**/*.py"], "cwd": {"nearest": "pyproject.toml"}, "run": ["ruff format {file}"] }],
  // run by the gate when a changed file matches "when"; {base} is the merge-base commit
  "checks": [
    { "name": "js: turbo affected", "when": ["**/*.{ts,tsx}"], "cwd": ".", "run": "pnpm exec turbo run lint typecheck test --affected" },
    { "name": "py tests: services/api", "when": ["services/api/**/*.py"], "cwd": "services/api", "run": "pytest -q --testmon" }
  ],
  // how to run the frozen acceptance tests; {files} is the list of frozen test files
  "frozenTests": { "enforce": true, "commands": [{ "match": ["**/*.spec.ts"], "cwd": "apps/web", "run": "pnpm exec playwright test {files}" }] },
  // existing files matching these cannot be changed by the agent
  "protected": ["apps/web/e2e/**", "services/api/migrations/**", ".github/workflows/**"],
  // when /code-review runs at medium instead of high
  "review": { "smallDiff": { "maxLines": 150, "maxFiles": 8 }, "sensitiveWords": ["auth", "token", "payment"], "sensitiveGlobs": ["**/*.sql", "**/migrations/**"] },
  // one worktree per story: where, what to copy in, and how to install dependencies
  "worktree": { "enabled": true, "dir": ".claude/worktrees", "copy": ["_bmad", ".claude"], "setup": [{ "cwd": ".", "run": "pnpm install --frozen-lockfile" }] },
  // automated reviewers session D looks for on the PR; expect is "auto", "always" or "never"
  "pr": { "reviewers": [{ "name": "Copilot", "match": "copilot", "expect": "auto" }, { "name": "Sonar", "match": "sonar", "expect": "auto" }] },
  // optional: the shell that runs the commands above (default: sh, or cmd.exe on Windows)
  // "shell": "pwsh",
  "timeouts": { "checkSeconds": 900, "formatSeconds": 60 }
}
```

Affected-only checks have blind spots (SQL files, fixtures, the boundary between JavaScript and Python). The full suite in CI stays the final judge.

## What has been tested, and what has not

Tested (`npm test`, run on Linux, macOS and Windows on every push, plus runs in Claude Code 2.1.353 on macOS):

- the installer, including merging into an existing `settings.json` and a clean uninstall
- tooling detection on a sample monorepo (Turborepo, pnpm, a Python API, Playwright, BMAD 6.12.4)
- every hook decision: the approval block, protected files, frozen tests, shell commands, Jira writes, a red and a green gate, tampering through the shell
- the review sizing: reusing BMAD's build review, running it again after a code change, and `medium` or `high` for `/code-review`
- worktrees: creating one, copying in untracked files, the hooks and the approval working inside it
- the PR reader, against a stand-in for `gh` and against real public pull requests with Sonar checks and Copilot reviews
- in real Claude Code: `/story` loads and reads the story state, the agents are recognised, the approval hook blocks an edit, and `ponytail-reviewer` runs on Sonnet and invokes a review skill (tested with a stand-in skill, not the real Ponytail)
- in real Claude Code: `/story-worktree` creates the worktree and moves the session into it, `/story` run from the main checkout switches into the story's worktree, and the builder agent can invoke `/simplify` (the invocation only, not a real cleanup)
- the spec format, statuses, checkpoint options and override file were read from BMAD's v6.12.4 source

- the Docker sandbox path, against a stand-in for `sbx`: creating and resuming, the hooks inside it, approval, fetch, push, the PR and removal

Not yet tested: **anything with the real `sbx`**, on any system. Its documentation does not say whether Claude can be started in it without a terminal, which `/story` relies on to pass messages (try `"launch": "exec"`, or `bdw sandbox open`), or how a Windows folder appears inside it. Also not yet tested: a full story against a real BMAD install, a real Jira and a real repo. Treat your first story as the test, on something small. Things to watch on that run:

- that BMAD honours the override and builds with `story-builder` (the subagent's transcript shows its model)
- that the detected check commands are the right ones and fast enough
- whether `/story` can start `/code-review` and `/security-review` itself, or asks you to type them
- that BMAD fills the spec's Review Triage Log, so session C can reuse it
- how long the reviewers take, and what `/cost` shows for each session
- on Windows: that Claude Code, BMAD and your project's tools all work natively, since only this workflow's own code has been tested there
- that a new worktree can run your checks after `worktree.setup`, and whether it needs `.env` files
- what the builder's `/simplify` pass changes, and that the checks still pass after it
- whether Copilot reviews your draft PRs, and what your Sonar reports on the PR

## Limits worth knowing

- Checks on shell commands are pattern matches. They stop accidents and shortcuts, not a determined agent. The gate re-checks results (changed protected files, changed frozen tests) for that reason, and CI and your own review remain the last line.
- Claude Code overrides a blocking Stop hook after 8 blocks in a row with no tool call in between.
- Hooks do not run in `claude -p --bare` sessions.
- If subagents run in the background in your setup and the flow feels disjointed, set `"env": {"CLAUDE_CODE_FORK_SUBAGENT": "0"}` in your Claude Code settings so the session waits for each one.
- Reviewers always find something. Fix what is wrong; do not fix everything.

## Uninstall

```bash
bdw uninstall          # or: node ~/.claude/bmad-dev-workflow/bin/cli.js uninstall
```

Removes the skills, agents, scripts and hook entries. Your other hooks and settings are left alone. Per-project config stays in `~/.bmad-dev-workflow/` until you delete it.

## License

MIT. See [LICENSE](LICENSE).
