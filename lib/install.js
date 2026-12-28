'use strict';
// Copies the workflow into a Claude Code config folder (default ~/.claude) and
// registers its hooks in that folder's settings.json. Never installs BMAD or
// Ponytail: those are the developer's own installs.
const fs = require('fs');
const path = require('path');
const os = require('os');

const PKG_ROOT = path.join(__dirname, '..');
const MARK = '/bmad-dev-workflow/hooks/';
const SKILLS = ['story', 'story-init', 'story-worktree'];

function defaultClaudeDir() {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name);
    const d = path.join(dest, e.name);
    if (e.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

function hookEntries(installDir) {
  // Forward slashes work in every shell Claude Code may use for hooks, Windows included.
  const cmd = (name) => `node "${path.join(installDir, 'hooks', name).replace(/\\/g, '/')}"`;
  const protect = { type: 'command', command: cmd('protect.js'), timeout: 30 };
  const gate = { type: 'command', command: cmd('gate.js'), timeout: 1800 };
  return {
    PreToolUse: [
      { matcher: 'Edit|Write|MultiEdit|NotebookEdit|Bash|PowerShell|Agent|Task', hooks: [protect] },
      { matcher: 'mcp__.*([Jj]ira|[Aa]tlassian).*', hooks: [protect] },
    ],
    PostToolUse: [
      { matcher: 'Edit|Write|MultiEdit', hooks: [{ type: 'command', command: cmd('format.js'), timeout: 180 }] },
    ],
    Stop: [{ hooks: [gate] }],
    SubagentStop: [{ matcher: 'story-builder', hooks: [gate] }],
  };
}

function isOurs(group) {
  return (group.hooks || []).some((h) => typeof h.command === 'string' && h.command.includes(MARK));
}

function stripHooks(settings) {
  if (!settings.hooks) return settings;
  for (const event of Object.keys(settings.hooks)) {
    if (!Array.isArray(settings.hooks[event])) continue;
    settings.hooks[event] = settings.hooks[event].filter((g) => !isOurs(g));
    if (!settings.hooks[event].length) delete settings.hooks[event];
  }
  if (!Object.keys(settings.hooks).length) delete settings.hooks;
  return settings;
}

function mergeHooks(settings, installDir) {
  stripHooks(settings);
  settings.hooks = settings.hooks || {};
  for (const [event, groups] of Object.entries(hookEntries(installDir))) {
    settings.hooks[event] = (settings.hooks[event] || []).concat(groups);
  }
  return settings;
}

function loadSettings(file) {
  if (!fs.existsSync(file)) return {};
  const text = fs.readFileSync(file, 'utf8');
  if (!text.trim()) return {};
  try { return JSON.parse(text); } catch (e) {
    throw new Error(`${file} is not valid JSON (${e.message}). Fix it, then run install again. Nothing was changed.`);
  }
}

function saveSettings(file, settings) {
  if (fs.existsSync(file) && !fs.existsSync(`${file}.bdw-backup`)) fs.copyFileSync(file, `${file}.bdw-backup`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
}

function install(claudeDir) {
  const dir = path.resolve(claudeDir || defaultClaudeDir());
  const installDir = path.join(dir, 'bmad-dev-workflow');
  const settingsFile = path.join(dir, 'settings.json');
  const settings = loadSettings(settingsFile); // fail before touching anything
  if (path.resolve(PKG_ROOT) === installDir) throw new Error('This is the installed copy. To update it, run install from a clone or with npx.');
  fs.rmSync(installDir, { recursive: true, force: true });
  // skills and agents are kept here too, so a sandbox can be set up from the installed copy
  for (const part of ['bin', 'lib', 'hooks', 'templates', 'skills', 'agents']) copyDir(path.join(PKG_ROOT, part), path.join(installDir, part));
  fs.copyFileSync(path.join(PKG_ROOT, 'package.json'), path.join(installDir, 'package.json'));
  const shim = path.join(installDir, 'bin', 'bdw');
  fs.writeFileSync(shim, '#!/bin/sh\nexec node "$(dirname "$0")/cli.js" "$@"\n');
  fs.chmodSync(shim, 0o755);
  fs.writeFileSync(`${shim}.cmd`, '@echo off\r\nnode "%~dp0cli.js" %*\r\n'); // the same shortcut for PowerShell and cmd
  for (const skill of SKILLS) {
    fs.rmSync(path.join(dir, 'skills', skill), { recursive: true, force: true });
    copyDir(path.join(PKG_ROOT, 'skills', skill), path.join(dir, 'skills', skill));
  }
  const agents = fs.readdirSync(path.join(PKG_ROOT, 'agents')).filter((f) => f.endsWith('.md'));
  fs.mkdirSync(path.join(dir, 'agents'), { recursive: true });
  for (const a of agents) fs.copyFileSync(path.join(PKG_ROOT, 'agents', a), path.join(dir, 'agents', a));
  saveSettings(settingsFile, mergeHooks(settings, installDir));
  return { dir, installDir, settingsFile, shim, agents, skills: SKILLS };
}

function uninstall(claudeDir) {
  const dir = path.resolve(claudeDir || defaultClaudeDir());
  const settingsFile = path.join(dir, 'settings.json');
  if (fs.existsSync(settingsFile)) saveSettings(settingsFile, stripHooks(loadSettings(settingsFile)));
  fs.rmSync(path.join(dir, 'bmad-dev-workflow'), { recursive: true, force: true });
  for (const skill of SKILLS) fs.rmSync(path.join(dir, 'skills', skill), { recursive: true, force: true });
  for (const a of fs.readdirSync(path.join(PKG_ROOT, 'agents'))) fs.rmSync(path.join(dir, 'agents', a), { force: true });
  return { dir };
}

module.exports = { install, uninstall, mergeHooks, stripHooks, hookEntries, defaultClaudeDir, MARK };
