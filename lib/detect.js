'use strict';
// Looks at a repo and proposes a per-project config. Nothing here is certain:
// `bdw init` prints the result and the developer reviews it before first use.
const fs = require('fs');
const path = require('path');
const os = require('os');
const { git } = require('./common');
const { DEFAULT_REVIEW } = require('./review');
const { DEFAULT_WORKTREE } = require('./worktree');
const { DEFAULT_PR } = require('./pr');
const { DEFAULT_SANDBOX } = require('./sandbox');

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', '.next', '.nuxt', '.venv', 'venv', 'env', '__pycache__',
  '.tox', '.mypy_cache', '.pytest_cache', '.ruff_cache', 'coverage', 'target', '.claude', '.story',
  '_bmad', '_bmad-output', '.turbo', '.nx', 'vendor',
]);
const JS_GLOBS = ['**/*.{js,jsx,ts,tsx,mjs,cjs,vue,svelte}', '**/package.json'];
const PRETTIER_GLOBS = ['**/*.{js,jsx,ts,tsx,mjs,cjs,vue,svelte,json,css,scss,md,yml,yaml,html}'];

function walk(root, depth) {
  const dirs = [];
  (function visit(rel, d) {
    dirs.push(rel);
    if (d === 0) return;
    let entries = [];
    try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.isDirectory() && !SKIP_DIRS.has(e.name) && !(e.name.startsWith('.') && e.name !== '.github')) {
        visit(rel ? `${rel}/${e.name}` : e.name, d - 1);
      }
    }
  })('', depth);
  return dirs;
}

function detect(root) {
  const has = (p) => fs.existsSync(path.join(root, p));
  const read = (p) => { try { return fs.readFileSync(path.join(root, p), 'utf8'); } catch { return ''; } };
  const json = (p) => { try { return JSON.parse(read(p)); } catch { return null; } };
  const under = (dir, glob) => (dir ? `${dir}/${glob}` : glob);
  const dirs = walk(root, 3);
  const notes = [];

  // Default branch
  let defaultBranch = (git(root, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD') || '').replace(/^origin\//, '');
  if (!defaultBranch) {
    defaultBranch = ['main', 'master', 'develop'].find((b) => git(root, 'rev-parse', '--verify', '--quiet', b) !== null)
      || git(root, 'branch', '--show-current') || 'main';
    notes.push(`Could not read origin's default branch; assumed "${defaultBranch}".`);
  }

  // JavaScript / TypeScript
  const pkgDirs = dirs.filter((d) => has(under(d, 'package.json')));
  const pm = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : (has('bun.lockb') || has('bun.lock')) ? 'bun' : 'npm';
  const exec = { pnpm: 'pnpm exec', yarn: 'yarn', bun: 'bunx', npm: 'npx' }[pm];
  const runScript = { pnpm: 'pnpm run', yarn: 'yarn run', bun: 'bun run', npm: 'npm run' }[pm];
  const checks = [];
  let jsTool = 'none';
  if (pkgDirs.length) {
    if (has('nx.json')) {
      jsTool = 'nx';
      checks.push({ name: 'js: nx affected', when: JS_GLOBS, cwd: '.', run: `${exec} nx affected -t lint typecheck test --base={base}` });
    } else if (has('turbo.json')) {
      jsTool = 'turbo';
      const turbo = json('turbo.json') || {};
      const tasks = Object.keys(turbo.tasks || turbo.pipeline || {}).map((t) => t.split('#').pop());
      const wanted = ['lint', 'typecheck', 'check-types', 'type-check', 'test'].filter((t) => tasks.includes(t));
      if (wanted.length) checks.push({ name: 'js: turbo affected', when: JS_GLOBS, cwd: '.', run: `${exec} turbo run ${wanted.join(' ')} --affected` });
      else notes.push('turbo.json has no lint/typecheck/test tasks; add a JS check by hand.');
    } else {
      for (const d of pkgDirs) {
        const scripts = (json(under(d, 'package.json')) || {}).scripts || {};
        const wanted = ['lint', 'typecheck', 'type-check', 'test'].filter((s) => scripts[s]);
        if (!wanted.length) continue;
        checks.push({
          name: `js: ${d || 'root'}`,
          when: d ? [`${d}/**`] : JS_GLOBS,
          cwd: d || '.',
          run: wanted.map((s) => `${runScript} ${s}`).join(' && '),
        });
      }
      notes.push('No Nx or Turborepo found: JS checks run whole packages. Check that no "test" script starts a watch mode.');
    }
  }

  // Python
  const pyMarkers = ['pyproject.toml', 'setup.cfg', 'setup.py', 'requirements.txt', 'pytest.ini'];
  const pyDirs = dirs.filter((d) => pyMarkers.some((m) => has(under(d, m))));
  const frozen = [];
  let ruffSeen = false;
  let ruffRunner = '';
  for (const d of pyDirs) {
    const text = ['pyproject.toml', 'setup.cfg', 'requirements.txt', 'requirements-dev.txt', 'dev-requirements.txt']
      .map((f) => read(under(d, f))).join('\n');
    const runner = (has(under(d, 'uv.lock')) || has('uv.lock')) ? 'uv run '
      : (has(under(d, 'poetry.lock')) || has('poetry.lock')) ? 'poetry run ' : '';
    const when = [under(d, '**/*.py'), under(d, 'pyproject.toml')];
    const label = d || 'root';
    if (/\[tool\.ruff|^ruff\b|["']ruff[\w\[\]=<>~!., -]*["']/m.test(text) || has(under(d, 'ruff.toml')) || has(under(d, '.ruff.toml'))) {
      ruffSeen = true; ruffRunner = runner;
      checks.push({ name: `py lint: ${label}`, when, cwd: d || '.', run: `${runner}ruff check .` });
    }
    if (/\[tool\.mypy|\[mypy\]/.test(text) || has(under(d, 'mypy.ini'))) {
      checks.push({ name: `py types: ${label}`, when, cwd: d || '.', run: `${runner}mypy .` });
    } else if (/\[tool\.pyright/.test(text) || has(under(d, 'pyrightconfig.json'))) {
      checks.push({ name: `py types: ${label}`, when, cwd: d || '.', run: `${runner}pyright` });
    }
    if (/\[tool\.pytest|\[pytest\]|pytest/.test(text) || has(under(d, 'pytest.ini')) || has(under(d, 'conftest.py')) || has(under(d, 'tests'))) {
      const testmon = /pytest-testmon/.test(text) ? ' --testmon' : '';
      checks.push({ name: `py tests: ${label}`, when, cwd: d || '.', run: `${runner}pytest -q${testmon}` });
      frozen.push({ match: [under(d, '**/test_*.py'), under(d, '**/*_test.py')], cwd: d || '.', run: `${runner}pytest -q {files}` });
    }
  }

  // What a fresh worktree needs before checks can run: dependencies.
  const setup = [];
  const jsInstall = { pnpm: 'pnpm install --frozen-lockfile', yarn: 'yarn install', bun: 'bun install', npm: has('package-lock.json') ? 'npm ci' : 'npm install' }[pm];
  if (has('package.json')) setup.push({ cwd: '.', run: jsInstall });
  else for (const d of pkgDirs.slice(0, 6)) setup.push({ cwd: d, run: { pnpm: 'pnpm install', yarn: 'yarn install', bun: 'bun install', npm: has(under(d, 'package-lock.json')) ? 'npm ci' : 'npm install' }[pm] });
  if (has('uv.lock')) setup.push({ cwd: '.', run: 'uv sync' });
  else if (has('poetry.lock')) setup.push({ cwd: '.', run: 'poetry install' });
  for (const d of pyDirs.filter(Boolean)) {
    if (has(under(d, 'uv.lock'))) setup.push({ cwd: d, run: 'uv sync' });
    else if (has(under(d, 'poetry.lock'))) setup.push({ cwd: d, run: 'poetry install' });
  }
  if (pyDirs.length && !setup.some((x) => /uv sync|poetry install/.test(x.run))) {
    notes.push('No uv.lock or poetry.lock found: add the command that installs the Python environment to worktree.setup, or new worktrees cannot run the Python checks.');
  }
  notes.push('New worktrees get BMAD and Claude Code files that git does not track, but not .env files. Add any the tests need to worktree.copy.');

  // Formatters and linters that run on each edited file
  const format = [];
  const allDeps = pkgDirs.map((d) => {
    const p = json(under(d, 'package.json')) || {};
    return Object.keys({ ...p.dependencies, ...p.devDependencies });
  }).flat();
  const rootFiles = (() => { try { return fs.readdirSync(root); } catch { return []; } })();
  if (allDeps.includes('prettier') || rootFiles.some((f) => /^\.prettierrc|^prettier\.config\./.test(f))) {
    format.push({ match: PRETTIER_GLOBS, cwd: { nearest: 'package.json' }, run: [`${exec} prettier --write --ignore-unknown {file}`] });
  }
  if (allDeps.includes('eslint') || rootFiles.some((f) => /^\.eslintrc|^eslint\.config\./.test(f))) {
    format.push({ match: ['**/*.{js,jsx,ts,tsx,mjs,cjs,vue,svelte}'], cwd: { nearest: 'package.json' }, run: [`${exec} eslint --fix {file}`] });
  }
  if (ruffSeen) {
    format.push({ match: ['**/*.py'], cwd: { nearest: 'pyproject.toml' }, run: [`${ruffRunner}ruff format {file}`, `${ruffRunner}ruff check --fix {file}`] });
  }

  // Files the agent may not change once they exist on the default branch
  const protectedGlobs = [];
  for (const d of dirs) {
    const name = path.basename(d);
    if (['e2e', 'cypress', 'playwright'].includes(name)) protectedGlobs.push(`${d}/**`);
    if (name === 'migrations' || /(^|\/)alembic\/versions$/.test(d)) protectedGlobs.push(`${d}/**`);
  }
  if (has('.github/workflows')) protectedGlobs.push('.github/workflows/**');
  for (const f of ['.gitlab-ci.yml', 'Jenkinsfile', 'azure-pipelines.yml']) if (has(f)) protectedGlobs.push(f);
  if (has('.circleci')) protectedGlobs.push('.circleci/**');
  if (has('_bmad')) protectedGlobs.push('_bmad/**');

  // Playwright acceptance tests
  for (const d of dirs) {
    if (['playwright.config.ts', 'playwright.config.js', 'playwright.config.mjs'].some((f) => has(under(d, f)))) {
      frozen.push({ match: [under(d, '**/*.spec.{ts,tsx,js,jsx}'), under(d, '**/*.e2e.{ts,js}')], cwd: d || '.', run: `${exec} playwright test {files}` });
    }
  }

  // BMAD
  const manifest = read('_bmad/_config/manifest.yaml');
  const version = (/^\s*version:\s*["']?([\d.]+[\w.-]*)/m.exec(manifest) || [])[1] || '';
  const bmadCfg = [read('_bmad/config.toml'), read('_bmad/bmm/config.yaml'), read('_bmad/config.user.toml')].join('\n');
  let artifacts = (/implementation_artifacts\s*[:=]\s*["']?([^"'\n#]+)/.exec(bmadCfg) || [])[1] || '';
  artifacts = artifacts.trim().replace(/^\{project-root\}\//, '').replace(/\/+$/, '');
  if (!artifacts || artifacts.includes('{')) artifacts = '_bmad-output/implementation-artifacts';
  const skillDirs = [path.join(root, '.claude', 'skills'), path.join(os.homedir(), '.claude', 'skills')];
  const hasSkill = (n) => skillDirs.some((d) => fs.existsSync(path.join(d, n, 'SKILL.md')));
  const bmad = {
    installed: has('_bmad'),
    version,
    implementationArtifacts: artifacts,
    hasBuild: hasSkill('bmad-build'),
    hasCodeReview: hasSkill('bmad-code-review'),
  };
  if (!bmad.installed) notes.push('No _bmad folder: BMAD is not installed in this repo. Install BMAD v6 first (npx bmad-method@6 install).');
  else if (!bmad.hasBuild) notes.push('BMAD is installed but the bmad-build skill was not found in .claude/skills. This workflow needs BMAD v6.11 or newer (or BMAD installed as a plugin, which this check cannot see).');
  if (version && !/^6\./.test(version)) notes.push(`BMAD version ${version} detected; this workflow was written against v6.12.`);

  const prTemplate = ['.github/pull_request_template.md', '.github/PULL_REQUEST_TEMPLATE.md', 'docs/pull_request_template.md',
    'pull_request_template.md', 'PULL_REQUEST_TEMPLATE.md'].find((f) => has(f)) || null;

  if (!checks.length) notes.push('No lint, type or test commands detected. Add them under "checks" or the gate has nothing to run.');

  return {
    config: {
      version: 1,
      defaultBranch,
      remote: 'origin',
      branchPrefix: 'story/',
      bmad,
      jsTool,
      format,
      checks,
      frozenTests: { enforce: true, commands: frozen },
      protected: [...new Set(protectedGlobs)],
      prTemplate,
      review: JSON.parse(JSON.stringify(DEFAULT_REVIEW)),
      worktree: { ...DEFAULT_WORKTREE, copy: [...DEFAULT_WORKTREE.copy], setup },
      sandbox: JSON.parse(JSON.stringify(DEFAULT_SANDBOX)),
      pr: JSON.parse(JSON.stringify(DEFAULT_PR)),
      timeouts: { checkSeconds: 900, formatSeconds: 60 },
    },
    notes,
  };
}

// Is Ponytail's review skill available? The workflow only uses it; it never
// installs it.
function findSkillFile(dir, name, depth) {
  if (depth < 0) return null;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  for (const e of entries) {
    if (!e.isDirectory() || e.name === 'node_modules' || e.name === '.git') continue;
    const sub = path.join(dir, e.name);
    if (e.name === name && fs.existsSync(path.join(sub, 'SKILL.md'))) return path.join(sub, 'SKILL.md');
    const deeper = findSkillFile(sub, name, depth - 1);
    if (deeper) return deeper;
  }
  return null;
}

function findPonytail(root) {
  const home = os.homedir();
  const places = [
    [path.join(root, '.claude', 'skills', 'ponytail-review', 'SKILL.md'), 'ponytail-review'],
    [path.join(home, '.claude', 'skills', 'ponytail-review', 'SKILL.md'), 'ponytail-review'],
  ];
  for (const [file, skill] of places) if (fs.existsSync(file)) return { found: true, skill, invoke: `/${skill}`, file };
  const pluginDir = path.join(home, '.claude', 'plugins');
  try {
    const plugins = fs.readFileSync(path.join(pluginDir, 'installed_plugins.json'), 'utf8');
    if (/ponytail/i.test(plugins)) {
      return { found: true, skill: 'ponytail:ponytail-review', invoke: '/ponytail:ponytail-review', file: findSkillFile(pluginDir, 'ponytail-review', 7) };
    }
  } catch { /* no plugin list */ }
  return { found: false, skill: null, invoke: null, file: null };
}

module.exports = { detect, findPonytail };
