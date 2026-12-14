// Paths and user configuration (alert thresholds).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = os.homedir();
export const APP_DIR = path.join(HOME, 'Library', 'Application Support', 'pcmon');
export const LOG_DIR = path.join(HOME, 'Library', 'Logs', 'pcmon');
export const PATHS = {
  appDir: APP_DIR,
  logDir: LOG_DIR,
  config: path.join(APP_DIR, 'config.json'),
  status: path.join(APP_DIR, 'status.json'),   // written by the agent, read by menu bar + dashboard
  snooze: path.join(APP_DIR, 'snooze-until'),  // epoch ms; alerts muted until then
  alertsLog: path.join(LOG_DIR, 'alerts.log'),
  agentLog: path.join(LOG_DIR, 'agent.log'),
  menubarLog: path.join(LOG_DIR, 'menubar.log'),
  dashboardCommand: path.join(APP_DIR, 'Open Dashboard.command'),
};

export const DEFAULT_CONFIG = {
  // how often the background agent samples (seconds)
  intervalSeconds: 5,
  // after an alert clears, wait this long before the same alert can fire again
  cooldownMinutes: 15,
  // play a sound with notifications
  sound: true,
  rules: {
    cpu: { enabled: true, threshold: 90, forSeconds: 60, description: 'Total CPU usage %' },
    memory: { enabled: true, threshold: 85, forSeconds: 30, description: 'Memory pressure %' },
    disk: { enabled: true, threshold: 90, forSeconds: 0, description: 'Disk space used % (any volume)' },
    battery: { enabled: true, threshold: 15, forSeconds: 0, description: 'Battery % while discharging (alerts at or below)' },
    thermal: { enabled: true, description: 'CPU being thermally throttled' },
    pm2: { enabled: true, restarts: 3, windowMinutes: 5, description: 'PM2 app errored, or restarted N times within the window' },
  },
  // Agent tab: backend "auto" uses ANTHROPIC_API_KEY when set, otherwise your Claude Code login.
  // speak: read replies aloud "auto" (only for spoken questions), "on" or "off".
  // voice / rate: macOS `say` voice and words per minute (null = system default; list voices with `say -v ?`).
  // locale: speech recognition language, e.g. "en-US" (null = system language). silenceSeconds: pause that ends listening.
  // wake: say "hey <name>" anywhere to talk to the agent (turn on with `pcmon wake on`; listens on-device only).
  agent: { backend: 'auto', model: 'claude-opus-5-5', effort: 'medium', speak: 'auto', voice: null, rate: null, locale: null, silenceSeconds: 1.0, wake: { enabled: false, name: 'Atlas' },
    // spoken questions: a faster model and lower effort (replies are 1–3 sentences); typed ones use model/effort above
    voiceModel: 'claude-haiku-5-5', voiceEffort: 'low',
    // reply voice: "system" = macOS say; "gateway" = your AI Gateway's /v1/audio/speech (key in the Keychain, falls back to say)
    tts: { provider: 'system', url: null, voice: null, speed: 1.0, stream: true } },
  // Dashboard: mouse = clickable tabs/rows and wheel scrolling (hold ⌥ Option to select text)
  ui: { mouse: true },
};

export function ensureDirs() {
  fs.mkdirSync(APP_DIR, { recursive: true });
  fs.mkdirSync(LOG_DIR, { recursive: true });
}

function merge(base, over) {
  if (typeof base !== 'object' || base === null || Array.isArray(base)) return over ?? base;
  const out = { ...base };
  for (const k of Object.keys(over || {})) out[k] = merge(base[k], over[k]);
  return out;
}

// Loads config, writing defaults on first run. Unknown/missing keys fall back to defaults.
export function loadConfig() {
  ensureDirs();
  if (!fs.existsSync(PATHS.config)) {
    fs.writeFileSync(PATHS.config, JSON.stringify(DEFAULT_CONFIG, null, 2) + '\n');
    return structuredClone(DEFAULT_CONFIG);
  }
  try {
    return merge(DEFAULT_CONFIG, JSON.parse(fs.readFileSync(PATHS.config, 'utf8')));
  } catch (err) {
    console.error(`pcmon: could not parse ${PATHS.config} (${err.message}); using defaults`);
    return structuredClone(DEFAULT_CONFIG);
  }
}

// what the assistant is called: the wake word ("hey Atlas") and the name shown in the menu bar and dashboard
export const assistantName = (cfg = loadConfig()) => String(cfg.agent?.wake?.name || 'Atlas').trim() || 'Atlas';

export function readJSON(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// atomic write so readers never see a half-written file
export function writeJSON(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}

export function snoozedUntil() {
  try {
    const v = Number(fs.readFileSync(PATHS.snooze, 'utf8').trim());
    return v > Date.now() ? v : 0;
  } catch {
    return 0;
  }
}
