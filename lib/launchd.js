// Install / uninstall the login items (launchd user agents) and build the menu-bar app.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PATHS, loadConfig, ensureDirs } from './config.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'pcmon.js');
const SWIFT_SRC = path.join(ROOT, 'menubar', 'PcmonBar.swift');
const AGENTS_DIR = path.join(os.homedir(), 'Library', 'LaunchAgents');
const UID = process.getuid();

export const LABELS = { agent: 'com.pcmon.agent', menubar: 'com.pcmon.menubar', jarvis: 'com.pcmon.jarvis' };
const APP = path.join(PATHS.appDir, 'PcmonBar.app');
const APP_EXEC = path.join(APP, 'Contents', 'MacOS', 'PcmonBar');
const plistPath = (label) => path.join(AGENTS_DIR, `${label}.plist`);

const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export function plist(dict) {
  const val = (v) => {
    if (typeof v === 'boolean') return v ? '<true/>' : '<false/>';
    if (typeof v === 'number') return `<integer>${v}</integer>`;
    if (Array.isArray(v)) return `<array>${v.map(val).join('')}</array>`;
    if (typeof v === 'object') return `<dict>${Object.entries(v).map(([k, x]) => `<key>${xml(k)}</key>${val(x)}`).join('')}</dict>`;
    return `<string>${xml(v)}</string>`;
  };
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">${val(dict)}</plist>
`;
}

const ok = (m) => console.log(`  \x1b[32m✓\x1b[0m ${m}`);
const warn = (m) => console.log(`  \x1b[33m!\x1b[0m ${m}`);

export function buildMenubar() {
  const swiftc = spawnSync('xcrun', ['--find', 'swiftc'], { encoding: 'utf8' });
  if (swiftc.status !== 0) {
    warn('Swift compiler not found — skipping menu-bar app (install with `xcode-select --install`)');
    return false;
  }
  fs.rmSync(APP, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(APP_EXEC), { recursive: true });
  const build = spawnSync('xcrun', ['swiftc', '-O', '-swift-version', '5', '-o', APP_EXEC, SWIFT_SRC, '-framework', 'Cocoa', '-framework', 'SwiftUI', '-framework', 'Network'], { encoding: 'utf8' });
  if (build.status !== 0) {
    warn('Menu-bar build failed:\n' + build.stderr);
    return false;
  }
  fs.writeFileSync(path.join(APP, 'Contents', 'Info.plist'), plist({
    CFBundleIdentifier: LABELS.menubar,
    CFBundleName: 'pcmon',
    CFBundleDisplayName: 'pcmon',
    CFBundleExecutable: 'PcmonBar',
    CFBundlePackageType: 'APPL',
    CFBundleShortVersionString: '1.0',
    CFBundleVersion: '1',
    LSMinimumSystemVersion: '12.0',
    LSUIElement: true, // menu-bar only, no Dock icon
  }));
  spawnSync('codesign', ['--force', '--sign', '-', APP]); // ad-hoc sign so macOS will launch it
  ok(`Built menu-bar app → ${APP}`);
  return true;
}

function writeDashboardCommand() {
  // No login shell: shell startup files can hang (e.g. a stale pyenv lock) and slow every open.
  // Instead, reuse the PATH of the terminal `pcmon install` ran in, so pm2, docker and claude resolve the same way.
  const q = (s) => s.replace(/[\\"$`]/g, '\\$&');
  const cmd = (tab) => `#!/bin/zsh -f\n# Opened by the pcmon menu-bar app and the "hey Jarvis" listener\nexport PATH="${q(process.env.PATH || '/usr/local/bin:/usr/bin:/bin')}"\n${tab ? `export PCMON_TAB=${tab}\n` : ''}exec "${process.execPath}" "${BIN}"\n`;
  fs.writeFileSync(PATHS.dashboardCommand, cmd(null));
  const agentCmd = path.join(PATHS.appDir, 'Open Agent.command');
  fs.writeFileSync(agentCmd, cmd('ask'));
  fs.rmSync(path.join(PATHS.appDir, 'Open Chat.command'), { force: true }); // old name
  for (const f of [PATHS.dashboardCommand, agentCmd]) fs.chmodSync(f, 0o755);
}

function launchctl(...args) {
  return spawnSync('launchctl', args, { encoding: 'utf8' });
}
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function load(label) {
  launchctl('bootout', `gui/${UID}/${label}`); // ignore "not loaded"
  // bootout finishes asynchronously; wait for the old job to disappear before loading the new one
  for (let i = 0; i < 50 && launchctl('print', `gui/${UID}/${label}`).status === 0; i++) sleep(100);
  let r;
  for (let attempt = 0; attempt < 5; attempt++) {
    r = launchctl('bootstrap', `gui/${UID}`, plistPath(label));
    if (r.status === 0) return;
    sleep(500);
  }
  throw new Error(`launchctl bootstrap ${label} failed: ${r.stderr.trim()}`);
}

export async function install({ menubar = true } = {}) {
  ensureDirs();
  loadConfig(); // writes default thresholds on first run
  fs.mkdirSync(AGENTS_DIR, { recursive: true });
  console.log('Installing pcmon login items…');

  const env = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: os.homedir() };
  fs.writeFileSync(plistPath(LABELS.agent), plist({
    Label: LABELS.agent,
    ProgramArguments: [process.execPath, BIN, 'agent'],
    EnvironmentVariables: env,
    RunAtLoad: true,
    KeepAlive: true,
    ThrottleInterval: 30,
    ProcessType: 'Background',
    LowPriorityIO: true,
    Nice: 5,
    StandardOutPath: PATHS.agentLog,
    StandardErrorPath: PATHS.agentLog,
  }));
  load(LABELS.agent);
  ok(`Background agent loaded (${LABELS.agent}) — alerts on, starts at login`);

  writeDashboardCommand();
  // the resident Jarvis helper: warm answers for "hey Jarvis" and the menu-bar window
  try { (await import('./jarvisd.js')).jarvisOn(); ok(`Jarvis helper loaded (${LABELS.jarvis})`); } catch (e) { warn(`Jarvis helper: ${e.message}`); }
  if (menubar && buildMenubar()) {
    fs.writeFileSync(plistPath(LABELS.menubar), plist({
      Label: LABELS.menubar,
      ProgramArguments: [APP_EXEC],
      RunAtLoad: true,
      KeepAlive: { SuccessfulExit: false }, // relaunch on crash, stay quit when you choose Quit
      ProcessType: 'Interactive',
      LimitLoadToSessionType: 'Aqua',
      StandardOutPath: PATHS.menubarLog,
      StandardErrorPath: PATHS.menubarLog,
    }));
    load(LABELS.menubar);
    ok(`Menu-bar app loaded (${LABELS.menubar})`);
  }

  if (loadConfig().agent?.wake?.enabled) {
    const { wakeOn } = await import('./wake.js');
    try { ok(`Wake word listener loaded — say "hey ${await wakeOn({ quiet: true })}"`); } catch (e) { console.log(`  ! Wake word listener: ${e.message}`); }
  }

  console.log(`
  Thresholds: ${PATHS.config}
  Logs:       ${PATHS.logDir}

  Note: the node path is pinned to ${process.execPath}.
  If you switch Node versions or move this folder, run \`pcmon install\` again.`);
}

export function uninstall() {
  console.log('Removing pcmon login items…');
  for (const label of Object.values(LABELS)) {
    launchctl('bootout', `gui/${UID}/${label}`);
    fs.rmSync(plistPath(label), { force: true });
    ok(`Removed ${label}`);
  }
  launchctl('bootout', `gui/${UID}/com.pcmon.wake`); // wake word listener (the config keeps your choice)
  fs.rmSync(plistPath('com.pcmon.wake'), { force: true });
  fs.rmSync(APP, { recursive: true, force: true });
  fs.rmSync(PATHS.status, { force: true });
  ok('Removed menu-bar app');
  console.log(`\n  Kept your settings and logs: ${PATHS.appDir}, ${PATHS.logDir}`);
}

export function serviceState(label) {
  if (!fs.existsSync(plistPath(label))) return { installed: false };
  const r = launchctl('print', `gui/${UID}/${label}`);
  if (r.status !== 0) return { installed: true, loaded: false };
  const state = r.stdout.match(/^\s*state = (.+)$/m)?.[1];
  const pid = r.stdout.match(/^\s*pid = (\d+)$/m)?.[1];
  return { installed: true, loaded: true, state, pid: pid ? Number(pid) : null };
}

export function restart(label) {
  execFileSync('launchctl', ['kickstart', '-k', `gui/${UID}/${label}`]);
}
