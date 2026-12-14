// "Hey Jarvis": a launchd job runs the voice helper in wake mode (on-device, always listening). When it hears
// the wake phrase plus a request, it runs `pcmon heard "<request>"`, which hands the request to an open
// dashboard (unix socket inbox), or else answers it in the background (spoken + notification, see headless.js).
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { APP_DIR, PATHS, loadConfig, readJSON } from './config.js';
import { VOICE_APP, voiceAppReady, buildVoiceApp } from './voice.js';
import { plist } from './launchd.js';
import { detectorArgs, wakePhraseFor } from './wakeword.js';

export const WAKE_LABEL = 'com.pcmon.wake';
const UID = process.getuid();
const PLIST = path.join(os.homedir(), 'Library', 'LaunchAgents', `${WAKE_LABEL}.plist`);
const EXEC = path.join(VOICE_APP, 'Contents', 'MacOS', 'PcmonVoice');
const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'pcmon.js');
const LOG = path.join(PATHS.logDir, 'wake.log');
const inboxPath = (pid) => path.join(APP_DIR, `inbox-${pid}.sock`);

const launchctl = (...a) => spawnSync('launchctl', a, { encoding: 'utf8' });

// ---------- service ----------
export function wakeState() {
  if (!fs.existsSync(PLIST)) return { installed: false };
  const r = launchctl('print', `gui/${UID}/${WAKE_LABEL}`);
  const pid = r.stdout?.match(/^\s*pid = (\d+)$/m)?.[1];
  return { installed: true, running: !!pid, pid: pid ? Number(pid) : null };
}

function setEnabled(on) {
  const raw = readJSON(PATHS.config) || {};
  raw.agent = { ...(raw.agent || {}), wake: { ...(raw.agent?.wake || {}), enabled: on } };
  fs.writeFileSync(PATHS.config, JSON.stringify(raw, null, 2) + '\n');
}

export async function wakeOn({ quiet = false } = {}) {
  const cfg = loadConfig().agent;
  const w = cfg.wake || {};
  if (!voiceAppReady()) {
    if (!quiet) console.log('Building the voice helper (one time)…');
    const err = await buildVoiceApp();
    if (err) throw new Error(err);
  }
  const args = [EXEC, '--wake', '--name', w.name || 'Atlas', '--silence', String(cfg.silenceSeconds || 1.0), ...(cfg.voice ? ['--voice', cfg.voice] : [])];
  if (cfg.locale) args.push('--locale', cfg.locale);
  // more ways the recognizer mishears the name, e.g. ["at las", "atlus"]
  const aliases = (Array.isArray(w.aliases) ? w.aliases : []).map((a) => String(a).replace(/,/g, ' ').trim()).filter(Boolean);
  if (aliases.length) args.push('--aliases', aliases.join(','));
  if (w.debug) args.push('--debug'); // logs everything it hears to wake.log: for testing only
  // with a wake word model (pcmon wake setup) the recognizer only runs after the wake word
  args.push(...detectorArgs(w), '--phrase', wakePhraseFor(w));
  args.push('--', process.execPath, BIN, 'heard');
  fs.mkdirSync(path.dirname(PLIST), { recursive: true });
  fs.mkdirSync(PATHS.logDir, { recursive: true });
  fs.writeFileSync(PLIST, plist({
    Label: WAKE_LABEL,
    ProgramArguments: args,
    RunAtLoad: true,
    KeepAlive: { SuccessfulExit: false }, // restart after a crash or device change; stay stopped when permission is missing
    ThrottleInterval: 10,
    // the PATH of the terminal this ran in, so `pcmon heard` finds claude, pm2 and docker (launchd's is /usr/bin:/bin)
    EnvironmentVariables: { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin', HOME: os.homedir() },
    ProcessType: 'Interactive',
    LimitLoadToSessionType: 'Aqua',
    StandardOutPath: LOG,
    StandardErrorPath: LOG,
  }));
  launchctl('bootout', `gui/${UID}/${WAKE_LABEL}`);
  for (let i = 0; i < 30 && launchctl('print', `gui/${UID}/${WAKE_LABEL}`).status === 0; i++) spawnSync('sleep', ['0.1']);
  const r = launchctl('bootstrap', `gui/${UID}`, PLIST);
  if (r.status !== 0) throw new Error(`launchctl bootstrap failed: ${r.stderr.trim()}`);
  setEnabled(true);
  return wakePhraseFor(w);
}

export function wakeOff() {
  launchctl('bootout', `gui/${UID}/${WAKE_LABEL}`);
  fs.rmSync(PLIST, { force: true });
  setEnabled(false);
}

export function wakeLogTail(n = 5) {
  try { return fs.readFileSync(LOG, 'utf8').trim().split('\n').slice(-n); } catch { return []; }
}

// ---------- delivering a heard request ----------
function trySend(sock, msg) {
  return new Promise((resolve) => {
    const c = net.connect(sock);
    const t = setTimeout(() => { c.destroy(); resolve(false); }, 1500);
    c.on('connect', () => c.write(JSON.stringify(msg) + '\n'));
    c.on('data', () => { clearTimeout(t); c.end(); resolve(true); });
    c.on('error', () => { clearTimeout(t); resolve(false); });
  });
}

function inboxes() {
  return fs.readdirSync(APP_DIR)
    .filter((f) => /^inbox-\d+\.sock$/.test(f))
    .map((f) => path.join(APP_DIR, f))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs); // newest dashboard first
}

// "woke" / "idle": lets an open dashboard show that the wake listener is taking a request
// After a spoken reply: let the wake listener take one more question without "hey Jarvis" for a few seconds.
export function openFollowUp(seconds = 8) {
  try { fs.writeFileSync(path.join(APP_DIR, 'followup'), String(Date.now() + seconds * 1000)); } catch {}
}

// the resident Jarvis helper (jarvisd), used when no dashboard is open
const JARVIS_SOCK = path.join(APP_DIR, 'jarvis.sock');

export async function deliverStatus(status) {
  for (const s of [...inboxes(), JARVIS_SOCK]) if (fs.existsSync(s) && await trySend(s, { status })) return;
}

export async function deliver(text) {
  const socks = fs.readdirSync(APP_DIR)
    .filter((f) => /^inbox-\d+\.sock$/.test(f))
    .map((f) => path.join(APP_DIR, f))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs); // newest dashboard first
  for (const s of socks) {
    if (await trySend(s, { text })) return 'dashboard';
    fs.rmSync(s, { force: true }); // left behind by a dashboard that crashed
  }
  if (fs.existsSync(JARVIS_SOCK) && await trySend(JARVIS_SOCK, { text })) return 'jarvisd';
  // no dashboard open: answer here, out loud (headless.js)
  const { answerInBackground } = await import('./headless.js');
  await answerInBackground(text);
  return 'background';
}

// The dashboard's inbox. onRequest(text) runs for each heard request ('' = only the wake word was heard).
export function openInbox(onRequest, onStatus) {
  const sock = inboxPath(process.pid);
  fs.rmSync(sock, { force: true });
  const server = net.createServer((c) => {
    let buf = '';
    c.on('data', (d) => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i < 0) return;
      let msg = null;
      try { msg = JSON.parse(buf.slice(0, i)); } catch {}
      c.end('ok\n');
      if (msg && typeof msg.text === 'string') onRequest(msg.text);
      else if (msg && typeof msg.status === 'string') onStatus?.(msg.status);
    });
    c.on('error', () => {});
  });
  server.on('error', () => {});
  server.listen(sock);
  return () => { server.close(); fs.rmSync(sock, { force: true }); };
}

// bring the terminal app running this dashboard to the front
export function bringTerminalForward() {
  const id = process.env.__CFBundleIdentifier;
  if (id) spawn('open', ['-b', id], { stdio: 'ignore' }).on('error', () => {});
}
