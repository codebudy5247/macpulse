// Kokoro: a local neural voice for Jarvis (https://github.com/thewh1teagle/kokoro-onnx, Apache-2.0 model).
// `pcmon kokoro setup` installs it into APP_DIR/kokoro (a Python venv plus the 310 MB model and 26 MB voice pack),
// loads a launchd job (com.pcmon.kokoro) running voice/kokoro_server.py on 127.0.0.1, and switches agent.tts to it.
// The speaker (lib/voice.js) talks to it like the gateway voice API, and falls back to `say` whenever it's unavailable.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { APP_DIR, PATHS, loadConfig, readJSON, assistantName } from './config.js';
import { plist } from './launchd.js';

export const KOKORO_LABEL = 'com.pcmon.kokoro';
export const KOKORO_PORT = 8880;
export const KOKORO_URL = `http://127.0.0.1:${KOKORO_PORT}`;
export const KOKORO_VOICES = {
  bm_george: 'George, British male', bm_fable: 'Fable, British male', bm_lewis: 'Lewis, British male', bm_daniel: 'Daniel, British male',
  am_michael: 'Michael, American male', am_adam: 'Adam, American male', am_eric: 'Eric, American male', am_puck: 'Puck, American male',
  af_heart: 'Heart, American female', af_bella: 'Bella, American female', af_nicole: 'Nicole, American female', af_sarah: 'Sarah, American female',
  bf_emma: 'Emma, British female', bf_isabella: 'Isabella, British female', bf_alice: 'Alice, British female',
};
const DIR = path.join(APP_DIR, 'kokoro');
const PY = path.join(DIR, 'venv', 'bin', 'python');
// int8 (88 MB) by default: twice as fast as the full model (310 MB) on an M1, and a third of the memory.
// agent.kokoro.model: "full" for the full model.
const MODELS = { int8: 'kokoro-v1.0.int8.onnx', full: 'kokoro-v1.0.onnx' };
const modelName = () => MODELS[loadConfig().agent?.kokoro?.model] || MODELS.int8;
const modelPath = () => path.join(DIR, 'models', modelName());
const VOICES = path.join(DIR, 'models', 'voices-v1.0.bin');
const RELEASE = 'https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0';
const SERVER_SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'voice', 'kokoro_server.py');
// run from a copy in APP_DIR: macOS blocks background apps from reading Desktop / Documents folders, where the repo may live
const SERVER = path.join(DIR, 'kokoro_server.py');
const PLIST = path.join(os.homedir(), 'Library', 'LaunchAgents', `${KOKORO_LABEL}.plist`);
const LOG = path.join(PATHS.logDir, 'kokoro.log');
const UID = process.getuid();
// edits the config file as the user wrote it (no defaults merged in); refuses to touch a file it can't parse
function editConfig(fn) {
  const raw = fs.existsSync(PATHS.config) ? readJSON(PATHS.config) : {};
  if (!raw) throw new Error(`can't parse ${PATHS.config}; fix it first`);
  raw.agent = raw.agent || {};
  fn(raw.agent);
  fs.writeFileSync(PATHS.config + '.tmp', JSON.stringify(raw, null, 2) + '\n');
  fs.renameSync(PATHS.config + '.tmp', PATHS.config);
}
const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', stdio: opts.quiet ? 'pipe' : 'inherit', ...opts });

function findPython() { // kokoro-onnx supports Python 3.10–3.13
  for (const v of ['3.13', '3.12', '3.11', '3.10']) {
    for (const p of [`/opt/homebrew/bin/python${v}`, `/usr/local/bin/python${v}`, `/Library/Frameworks/Python.framework/Versions/${v}/bin/python${v}`]) if (fs.existsSync(p)) return p;
  }
  return null;
}

export function kokoroInstalled() { return fs.existsSync(PY) && fs.existsSync(modelPath()) && fs.existsSync(VOICES); }

function install() {
  fs.mkdirSync(path.join(DIR, 'models'), { recursive: true });
  if (!fs.existsSync(PY)) {
    const uv = run('/bin/sh', ['-c', 'command -v uv || ls /opt/homebrew/bin/uv 2>/dev/null'], { quiet: true }).stdout.trim().split('\n')[0];
    const py = findPython();
    if (uv) {
      if (run(uv, ['venv', '-q', '--python', py || '3.12', path.join(DIR, 'venv')]).status) throw new Error('could not create the Python environment');
      if (run(uv, ['pip', 'install', '-q', 'kokoro-onnx==0.6.1'], { env: { ...process.env, VIRTUAL_ENV: path.join(DIR, 'venv') } }).status) throw new Error('could not install kokoro-onnx');
    } else {
      if (!py) throw new Error('needs Python 3.10–3.13 (or uv): brew install python@3.13');
      if (run(py, ['-m', 'venv', path.join(DIR, 'venv')]).status) throw new Error('could not create the Python environment');
      if (run(PY, ['-m', 'pip', 'install', '-q', 'kokoro-onnx==0.6.1']).status) throw new Error('could not install kokoro-onnx');
    }
  }
  for (const [file, name] of [[modelPath(), modelName()], [VOICES, 'voices-v1.0.bin']]) {
    if (fs.existsSync(file)) continue;
    console.log(`  downloading ${name}…`);
    const tmp = file + '.part';
    if (run('curl', ['-fL', '--progress-bar', '-o', tmp, `${RELEASE}/${name}`]).status) { fs.rmSync(tmp, { force: true }); throw new Error(`download of ${name} failed`); }
    fs.renameSync(tmp, file);
  }
}

function load() {
  run('launchctl', ['bootout', `gui/${UID}/${KOKORO_LABEL}`], { quiet: true });
  for (let i = 0; i < 30 && run('launchctl', ['print', `gui/${UID}/${KOKORO_LABEL}`], { quiet: true }).status === 0; i++) spawnSync('sleep', ['0.1']);
  const r = run('launchctl', ['bootstrap', `gui/${UID}`, PLIST], { quiet: true });
  if (r.status) throw new Error(`launchctl: ${r.stderr.trim()}`);
}

export function kokoroOn() {
  const cfg = loadConfig();
  const k = cfg.agent?.kokoro || {};
  fs.mkdirSync(path.dirname(PLIST), { recursive: true });
  fs.mkdirSync(PATHS.logDir, { recursive: true });
  fs.copyFileSync(SERVER_SRC, SERVER);
  fs.writeFileSync(PLIST, plist({
    Label: KOKORO_LABEL,
    ProgramArguments: [PY, SERVER, '--model', modelPath(), '--voices', VOICES, '--port', String(KOKORO_PORT),
      '--voice', cfg.agent?.tts?.voice || 'bm_george', '--idle-minutes', String(k.idleMinutes ?? 15)],
    EnvironmentVariables: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: os.homedir() },
    RunAtLoad: true,
    KeepAlive: true,
    ThrottleInterval: 30,
    ProcessType: 'Interactive',
    StandardOutPath: LOG,
    StandardErrorPath: LOG,
  }));
  load();
}

export function kokoroOff() {
  run('launchctl', ['bootout', `gui/${UID}/${KOKORO_LABEL}`], { quiet: true });
  fs.rmSync(PLIST, { force: true });
}

export function kokoroState() {
  if (!fs.existsSync(PLIST)) return { installed: kokoroInstalled(), on: false };
  const r = run('launchctl', ['print', `gui/${UID}/${KOKORO_LABEL}`], { quiet: true });
  const pid = r.stdout?.match(/^\s*pid = (\d+)$/m)?.[1];
  return { installed: kokoroInstalled(), on: true, pid: pid ? Number(pid) : null };
}

export function kokoroLogTail(n = 4) {
  try { return fs.readFileSync(LOG, 'utf8').trim().split('\n').slice(-n); } catch { return []; }
}

// `pcmon kokoro setup [voice]` / `off` / `status` / `voices`
export async function kokoroCli(sub = 'status', arg) {
  const cfg = loadConfig();
  const restartJarvis = () => run('launchctl', ['kickstart', '-k', `gui/${UID}/com.pcmon.jarvis`], { quiet: true });
  if (sub === 'setup' || sub === 'on') {
    if (arg && !KOKORO_VOICES[arg]) { console.log(`Unknown voice "${arg}". See \`pcmon kokoro voices\`.`); process.exitCode = 1; return; }
    if (!kokoroInstalled()) { console.log('Installing Kokoro (about 250 MB)…'); install(); }
    let voice;
    editConfig((a) => {
      const prev = a.tts || {};
      if (prev.provider !== 'kokoro') a.ttsBeforeKokoro = prev; // `pcmon kokoro off` puts it back
      voice = arg || (prev.provider === 'kokoro' && prev.voice) || 'bm_george';
      a.tts = { provider: 'kokoro', url: KOKORO_URL, voice, speed: prev.speed || 1.0, stream: true };
    });
    kokoroOn();
    restartJarvis();
    console.log(`${assistantName()} now speaks with Kokoro (${KOKORO_VOICES[voice]}). Local, offline; the macOS voice is the backup.`);
    console.log('Other voices: `pcmon kokoro voices`, then `pcmon kokoro setup <voice>`. Back to the macOS voice: `pcmon kokoro off`.');
  } else if (sub === 'off') {
    kokoroOff();
    let back = 'system';
    if (cfg.agent?.tts?.provider === 'kokoro') {
      editConfig((a) => {
        a.tts = a.ttsBeforeKokoro || { provider: 'system', url: null, voice: null, speed: 1.0, stream: true };
        back = a.tts.provider;
        delete a.ttsBeforeKokoro;
      });
      restartJarvis();
    }
    console.log(`Kokoro off; ${assistantName()} uses ${back === 'gateway' ? 'the gateway voice' : 'the macOS voice'} again. The files stay in ${DIR} (delete the folder to remove them).`);
  } else if (sub === 'voices') {
    const cur = cfg.agent?.tts?.provider === 'kokoro' ? cfg.agent.tts.voice : null;
    for (const [id, d] of Object.entries(KOKORO_VOICES)) console.log(`  ${id === cur ? '●' : ' '} ${id.padEnd(12)} ${d}`);
  } else {
    const st = kokoroState();
    console.log(!st.installed ? 'Kokoro not installed. `pcmon kokoro setup` installs it (about 250 MB).'
      : !st.on ? 'Kokoro installed but off. `pcmon kokoro setup` turns it on.'
        : st.pid ? `Kokoro voice server running (pid ${st.pid}), voice ${cfg.agent?.tts?.voice}.` : 'Kokoro is on but not running. Recent log:');
    for (const l of kokoroLogTail(st.pid ? 3 : 8)) console.log('  ' + l);
  }
}
