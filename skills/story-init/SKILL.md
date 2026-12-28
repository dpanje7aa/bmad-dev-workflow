---
name: story-init
description: Set up bmad-dev-workflow for the current BMAD project (run once per repo). Detects the repo's lint, type, test and formatting commands and writes a personal config outside the repo.
disable-model-invocation: true
---
# /story-init

Set up this repository for `/story`. Nothing you do here is committed or shared with the team.

1. Run `node "${CLAUDE_SKILL_DIR}/../../bmad-dev-workflow/bin/cli.js" init` from the repository root and show the user its full output.
2. Run `node "${CLAUDE_SKILL_DIR}/../../bmad-dev-workflow/bin/cli.js" doctor` and show its output.
3. Check the detected commands against the repository instead of trusting them:
   - Compare each "checks" command with what CI really runs (look in `.github/workflows/`, `package.json` scripts, `Makefile`, `pyproject.toml`). Point out any check CI runs that is missing, and any detected command that would not work here (wrong folder, a watch-mode test script, a tool that is not installed).
   - Check that the "protected" list covers this repo's end-to-end tests and database migrations, wherever they live.
   - Check that the "frozen tests" commands can run a single test file in this repo.
   - Check the worktree setup: do the `worktree.setup` commands install everything the checks need in a fresh checkout, and do the tests need files git does not track (such as `.env`) that should be added to `worktree.copy`?
   - If the user wants each story in its own Docker sandbox, run `init --sandbox` with the same tool. Then check that the commands work on Linux, where the sandbox runs them (put different values under `sandbox.config`), and that `sandbox.setup` and `sandbox.allowNetwork` cover what the project needs to install and test. Never suggest copying in production credentials.
4. Tell the user what you would change and why. Do not edit the config yourself: it is the user's file. Give them its path (from `init`'s first line) and the exact JSON to change.
5. List what is still missing from the doctor output, with the fix for each. BMAD and the Ponytail review skill are the user's own installs: never install them.
6. End with: "Start a story with `/story <JIRA-KEY>`."
