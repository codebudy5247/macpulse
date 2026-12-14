// Wake word detection with openWakeWord models (https://github.com/dscripka/openWakeWord, Apache-2.0).
// Apple's speech recognizer often drops a short name after "hey" ("Hey Atlas, what time…" → "What time…"),
// and macOS sometimes removes its on-device model for a while. A dedicated wake word model avoids both:
// PcmonVoice (which has the microphone permission) pipes 16 kHz audio to voice/wakeword.py, and the
// recognizer only runs after the wake word, for the request.
//
// `pcmon wake setup` installs it into APP_DIR/wakeword: a small Python venv (numpy + onnxruntime) and three
// ONNX models (~4 MB). Config: agent.wake.engine ("openwakeword" | "apple"), agent.wake.model
// ("hey_jarvis", or the path of your own .onnx model), agent.wake.phrase, agent.wake.threshold (0.5).
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { APP_DIR } from './config.js';

const DIR = path.join(APP_DIR, 'wakeword');
const PY = path.join(DIR, 'venv', 'bin', 'python');
const MODELS = path.join(DIR, 'models');
// a copy outside ~/Desktop: launchd processes can't read there until macOS asks the user
const SCRIPT = path.join(DIR, 'wakeword.py');
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'voice', 'wakeword.py');
const RELEASE = 'https://github.com/dscripka/openWakeWord/releases/download/v0.5.1';
// the ready-made models of openWakeWord that fit an assistant
export const BUILTIN = { hey_jarvis: 'hey Jarvis', hey_mycroft: 'hey Mycroft', alexa: 'Alexa', hey_rhasspy: 'hey Rhasspy' };

const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', stdio: opts.quiet ? 'pipe' : 'inherit', ...opts });

const modelFile = (model) => (model.endsWith('.onnx') ? model : path.join(MODELS, `${model}_v0.1.onnx`));

export function wakewordInstalled(model = 'hey_jarvis') {
  return fs.existsSync(PY) && fs.existsSync(path.join(MODELS, 'embedding_model.onnx')) && fs.existsSync(modelFile(model));
}

// what to say: "hey Jarvis"
export function wakePhraseFor(w = {}) {
  if (w.phrase) return String(w.phrase);
  if ((w.engine || 'apple') !== 'openwakeword') return `hey ${w.name || 'Atlas'}`;
  const m = w.model || 'hey_jarvis';
  return BUILTIN[m] || path.basename(m, '.onnx').replace(/_v\d.*$/, '').replace(/_/g, ' ');
}

function findPython() {
  for (const v of ['3.13', '3.12', '3.11', '3.10']) {
    for (const p of [`/opt/homebrew/bin/python${v}`, `/usr/local/bin/python${v}`, `/Library/Frameworks/Python.framework/Versions/${v}/bin/python${v}`]) if (fs.existsSync(p)) return p;
  }
  return null;
}

export function installWakeword(model = 'hey_jarvis') {
  fs.mkdirSync(MODELS, { recursive: true });
  if (!fs.existsSync(PY)) {
    const venv = path.join(DIR, 'venv');
    const uv = run('/bin/sh', ['-c', 'command -v uv || ls /opt/homebrew/bin/uv 2>/dev/null'], { quiet: true }).stdout.trim().split('\n')[0];
    const py = findPython();
    if (uv) {
      if (run(uv, ['venv', '-q', '--python', py || '3.12', venv]).status) throw new Error('could not create the Python environment');
      if (run(uv, ['pip', 'install', '-q', 'numpy', 'onnxruntime'], { env: { ...process.env, VIRTUAL_ENV: venv } }).status) throw new Error('could not install onnxruntime');
    } else {
      if (!py) throw new Error('needs Python 3.10–3.13 (or uv): brew install python@3.13');
      if (run(py, ['-m', 'venv', venv]).status) throw new Error('could not create the Python environment');
      if (run(PY, ['-m', 'pip', 'install', '-q', 'numpy', 'onnxruntime']).status) throw new Error('could not install onnxruntime');
    }
  }
  const files = ['melspectrogram.onnx', 'embedding_model.onnx'];
  if (!model.endsWith('.onnx')) files.push(`${model}_v0.1.onnx`);
  else if (!fs.existsSync(model)) throw new Error(`no model at ${model}`);
  for (const name of files) {
    const file = path.join(MODELS, name);
    if (fs.existsSync(file)) continue;
    console.log(`  downloading ${name}…`);
    if (run('curl', ['-fsSL', '-o', file + '.part', `${RELEASE}/${name}`]).status) { fs.rmSync(file + '.part', { force: true }); throw new Error(`download of ${name} failed`); }
    fs.renameSync(file + '.part', file);
  }
  fs.copyFileSync(SRC, SCRIPT);
}

// the PcmonVoice arguments that run the detector, or [] when the recognizer should spot the wake word
export function detectorArgs(w = {}) {
  if ((w.engine || 'apple') !== 'openwakeword') return [];
  const model = w.model || 'hey_jarvis';
  if (!wakewordInstalled(model)) return [];
  fs.copyFileSync(SRC, SCRIPT); // keep the copy current
  const det = [PY, SCRIPT, '--models', MODELS, '--model', modelFile(model), '--threshold', String(w.threshold || 0.5), ...(w.debug ? ['--debug'] : [])];
  return det.flatMap((a) => ['--detector-arg', a]);
}
