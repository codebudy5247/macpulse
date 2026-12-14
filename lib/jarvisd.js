// jarvisd: the resident Jarvis helper (launchd job com.pcmon.jarvis).
// It answers "hey Jarvis" requests when no dashboard is open, and anything asked in the menu-bar window,
// with one agent session that stays warm, so replies don't wait for `claude` to start.
//
// Socket: ~/Library/Application Support/pcmon/jarvis.sock, one JSON object per line.
//   in:  {text}                    a spoken request (from the wake listener, same shape as the dashboard inbox)
//        {status: "woke"|"idle"}   the wake listener heard "hey Jarvis" / gave up
//        {op: "ask", text, voice}  {op: "listen"}  {op: "stop"}  {op: "reset"}  {op: "warm"}
//        {op: "subscribe"}         keep the connection open and receive events (the menu-bar window)
//   out: "ok\n" for one-shot messages; events for subscribers:
//        {ev:"history", items, state} {ev:"state", state} {ev:"user", text, voice} {ev:"assistant"}
//        {ev:"text", delta} {ev:"tool", name, phase, ok} {ev:"done", meta} {ev:"level", value} {ev:"partial", text}
//   state: idle | wake | listening | thinking | speaking
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { APP_DIR, PATHS, loadConfig } from './config.js';
import { AgentSession, voicePrefix } from './assistant.js';
import { Speaker, listen, speakable } from './voice.js';
import { quickAnswer } from './quick.js';
import { notify } from './alerts.js';
import { plist } from './launchd.js';

export const JARVIS_SOCK = path.join(APP_DIR, 'jarvis.sock');
export const JARVIS_LABEL = 'com.pcmon.jarvis';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'pcmon.js');
const PLIST = path.join(os.homedir(), 'Library', 'LaunchAgents', `${JARVIS_LABEL}.plist`);
const LOG = path.join(PATHS.logDir, 'jarvis.log');
const NEW_CONVERSATION_MS = 15 * 60_000; // a question after 15 quiet minutes starts a fresh conversation
const UID = process.getuid();
const launchctl = (...a) => spawnSync('launchctl', a, { encoding: 'utf8' });
const log = (m) => console.log(`${new Date().toISOString()} ${m}`);

// ---------- service ----------
export function jarvisOn() {
  fs.mkdirSync(path.dirname(PLIST), { recursive: true });
  fs.mkdirSync(PATHS.logDir, { recursive: true });
  fs.writeFileSync(PLIST, plist({
    Label: JARVIS_LABEL,
    ProgramArguments: [process.execPath, BIN, 'jarvisd'],
    RunAtLoad: true,
    KeepAlive: true,
    ThrottleInterval: 10,
    // the PATH of the terminal this ran in, so claude, pm2 and docker resolve (launchd's own is /usr/bin:/bin)
    EnvironmentVariables: { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin', HOME: os.homedir() },
    ProcessType: 'Interactive',
    LimitLoadToSessionType: 'Aqua',
    StandardOutPath: LOG,
    StandardErrorPath: LOG,
  }));
  launchctl('bootout', `gui/${UID}/${JARVIS_LABEL}`);
  for (let i = 0; i < 30 && launchctl('print', `gui/${UID}/${JARVIS_LABEL}`).status === 0; i++) spawnSync('sleep', ['0.1']);
  const r = launchctl('bootstrap', `gui/${UID}`, PLIST);
  if (r.status !== 0) throw new Error(`launchctl bootstrap failed: ${r.stderr.trim()}`);
}

export function jarvisOff() {
  launchctl('bootout', `gui/${UID}/${JARVIS_LABEL}`);
  fs.rmSync(PLIST, { force: true });
}

export function jarvisState() {
  if (!fs.existsSync(PLIST)) return { installed: false };
  const pid = launchctl('print', `gui/${UID}/${JARVIS_LABEL}`).stdout?.match(/^\s*pid = (\d+)$/m)?.[1];
  return { installed: true, running: !!pid, pid: pid ? Number(pid) : null };
}

// Return / Esc deny: the dialog takes focus, so a keystroke meant for another app must never approve an action
function dialog(title, detail) {
  const script = [
    'on run argv',
    'try',
    'set r to display dialog (item 2 of argv) with title "Jarvis" buttons {"Deny", "Allow"} default button "Deny" cancel button "Deny" with icon caution giving up after 90',
    'if gave up of r then return "no"',
    'if button returned of r is "Allow" then return "yes"',
    'end try',
    'return "no"',
    'end run',
  ];
  const text = `Allow: ${title}?${detail ? `\n\n${detail}` : ''}`;
  return new Promise((resolve) => execFile('osascript', [...script.flatMap((l) => ['-e', l]), title, text], { timeout: 100_000 }, (err, out) => resolve(!err && String(out).trim() === 'yes')));
}

// ---------- the helper ----------
export async function runJarvisd() {
  const cfg = loadConfig().agent || {};
  const V = { model: cfg.voiceModel || 'claude-sonnet-5-5', effort: cfg.voiceEffort || 'low' };
  const speaker = new Speaker({ voice: cfg.voice, rate: cfg.rate, tts: cfg.tts });
  const subs = new Set();
  const history = [];        // what the window shows: {role, text, voice?, tools?}
  const quickNotes = [];     // commands run without the agent, told to it on the next turn
  let state = 'idle';
  let lastTurn = 0;
  let listening = null;      // one-shot listen handle (mic button)
  let turn = 0;

  const emit = (ev) => { const line = JSON.stringify(ev) + '\n'; for (const c of subs) c.write(line); };
  const setState = (s) => { if (s !== state) { state = s; emit({ ev: 'state', state }); } };
  const push = (item) => { history.push(item); if (history.length > 60) history.splice(0, history.length - 60); return item; };

  const session = new AgentSession({
    backend: cfg.backend, model: V.model, effort: V.effort,
    approve: async (req) => {
      speaker.flush();
      speaker.say(`I need your OK to ${req.title.replace(/^./, (c) => c.toLowerCase())}.`);
      emit({ ev: 'approval', title: req.title });
      return dialog(req.title, req.detail);
    },
  });

  // after a spoken reply has been read out: idle, and let the wake listener take a follow-up without "hey Jarvis"
  const afterSpeech = (myTurn, voice) => {
    const t = setInterval(() => {
      if (speaker.speaking) return;
      clearInterval(t);
      if (myTurn !== turn) return;
      setState('idle');
      if (voice) { try { fs.writeFileSync(path.join(APP_DIR, 'followup'), String(Date.now() + 8000)); } catch {} }
    }, 150);
  };

  let interruptedAt = 0;
  const STOP_RE = /^(?:(?:hey |ok |okay )?jarvis )?(?:ok(?:ay)? )?(?:stop(?: it| talking| that)?|cancel(?: that)?|never ?mind|shut up|be quiet|quiet|enough|that'?s enough|thanks|thank you|got it)$/;

  async function ask(raw, voice) {
    const text = String(raw || '').trim();
    if (!text) return;
    // "hey Jarvis, stop" right after interrupting it: the interruption was the point, nothing more to do
    if (voice && Date.now() - interruptedAt < 20_000 && STOP_RE.test(text.toLowerCase().replace(/[.!?,]/g, '').trim())) {
      interruptedAt = 0;
      setState('idle');
      return;
    }
    const myTurn = ++turn;
    if (session.busy) session.cancel?.(); // a new request interrupts the one in progress
    speaker.stop();
    listening?.cancel(); listening = null;
    if (lastTurn && Date.now() - lastTurn > NEW_CONVERSATION_MS && session.sessionId) {
      session.sessionId = null;
      session.messages = [];
      emit({ ev: 'system', text: 'New conversation' });
      push({ role: 'system', text: 'New conversation' });
    }
    lastTurn = Date.now();
    push({ role: 'user', text, voice });
    emit({ ev: 'user', text, voice });
    setState('thinking');
    const t0 = Date.now();
    const item = push({ role: 'assistant', text: '', tools: [] });
    emit({ ev: 'assistant' });
    log(`${voice ? 'heard' : 'asked'}: ${text.length} chars`);

    const quick = await quickAnswer(text);
    if (myTurn !== turn) return;
    if (quick) {
      if (quick.call) { item.tools.push({ name: quick.call.name, ok: true }); emit({ ev: 'tool', name: quick.call.name, phase: 'done', ok: true }); }
      item.text = quick.text;
      emit({ ev: 'text', delta: quick.text });
      item.meta = `instant · ${((Date.now() - t0) / 1000).toFixed(1)}s`;
      emit({ ev: 'done', meta: item.meta });
      quickNotes.push(`(Earlier, handled directly without you: "${text}" → ${quick.detail || quick.text})`);
      if (voice) { setState('speaking'); speaker.say(quick.text); afterSpeech(myTurn, voice); } else setState('idle');
      return;
    }

    const notes = quickNotes.splice(0).join('\n');
    await new Promise((resolve) => session.send((notes ? notes + '\n' : '') + (voice ? `${voicePrefix()} ${text}` : text), {
      onText: (d) => {
        if (myTurn !== turn) return;
        item.text += d;
        emit({ ev: 'text', delta: d });
        if (voice) { speaker.push(d); if (state === 'thinking' && speaker.speaking) setState('speaking'); }
      },
      onTool: (t) => {
        if (myTurn !== turn) return;
        if (voice) speaker.flush();
        if (t.phase === 'start') item.tools.push({ name: t.name, id: t.id });
        else { const x = item.tools.find((y) => y.id === t.id); if (x) x.ok = t.ok; }
        emit({ ev: 'tool', name: t.name, phase: t.phase, ok: t.ok });
      },
      onDone: (info) => {
        const bits = [];
        if (info?.note) bits.push(info.note);
        if (info?.ms) bits.push(`${((Date.now() - t0) / 1000).toFixed(1)}s`);
        item.meta = bits.join(' · ');
        if (myTurn === turn) emit({ ev: 'done', meta: item.meta });
        resolve();
      },
      onError: (e) => {
        item.text = item.text || `Sorry, that didn't work: ${e.message}`;
        if (myTurn === turn) { emit({ ev: 'text', delta: item.text }); emit({ ev: 'done', meta: 'error' }); if (voice) speaker.say("Sorry, that didn't work."); }
        resolve();
      },
    }, V));
    if (myTurn !== turn) return;
    lastTurn = Date.now();
    if (voice) {
      speaker.flush();
      // nobody is looking at the window: show the answer as a notification too
      const shown = speakable(item.text).replace(/\s+/g, ' ').trim();
      if (!subs.size && shown) notify(`“${text.length > 60 ? text.slice(0, 59) + '…' : text}”`, shown.length > 220 ? shown.slice(0, 219) + '…' : shown, { sound: false, subtitle: 'Jarvis' });
      setState(speaker.speaking ? 'speaking' : 'idle');
      afterSpeech(myTurn, voice);
    } else setState('idle');
    session.prewarm(V); // ready for the next one
  }

  function startListening() {
    if (listening) { listening.stop(); return; } // second press: done talking
    speaker.stop();
    setState('listening');
    emit({ ev: 'partial', text: '' });
    listening = listen({
      locale: cfg.locale,
      silence: cfg.silenceSeconds || 1.0,
      onEvent: (ev) => {
        if (ev.type === 'level') emit({ ev: 'level', value: ev.value });
        else if (ev.type === 'partial') emit({ ev: 'partial', text: ev.text });
        else if (ev.type === 'final' || ev.type === 'error') {
          listening = null;
          const wake = (cfg.wake?.name || 'Atlas').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const text = ev.type === 'final' ? ev.text.trim().replace(new RegExp(`^(?:(?:hey|hi|ok|okay)[\\s,]*)?(?:${wake}|jarvis)\\b[\\s,.!?]*`, 'i'), '').trim() : '';
          if (text) ask(text.replace(/^./, (c) => c.toUpperCase()), true);
          else { setState('idle'); if (ev.type === 'error' && ev.message !== 'cancelled') emit({ ev: 'system', text: `Voice: ${ev.message}` }); }
        }
      },
    });
    session.prewarm(V); // warm up while you talk
  }

  function handle(msg, c) {
    if (msg.op === 'subscribe') {
      subs.add(c);
      c.on('close', () => subs.delete(c));
      c.write(JSON.stringify({ ev: 'history', items: history, state, name: cfg.wake?.name || 'Atlas' }) + '\n');
      return true; // stays open
    }
    if (typeof msg.text === 'string' && !msg.op) {      // from the wake listener
      if (msg.text.trim()) ask(msg.text, true); else startListening();
    } else if (msg.status === 'woke') {
      // "hey Jarvis" while it talks: go quiet at once, so you can talk over it
      if (state === 'speaking' || state === 'thinking') {
        turn++;
        speaker.stop();
        if (session.busy) session.cancel?.();
        interruptedAt = Date.now();
        log('interrupted');
      }
      setState('wake');
      session.prewarm(V); // you're still saying the request: start claude meanwhile
      speaker.warm();     // and load the voice model
    } else if (msg.status === 'idle') {
      if (state === 'wake') setState('idle');
    } else if (msg.op === 'announce') { // a background web task finished (lib/webtask.js)
      const text = String(msg.text || '');
      const item = push({ role: 'assistant', text: `${msg.ok ? 'Web task done' : 'Web task failed'}: ${text}`, tools: [{ name: 'web_task', ok: Boolean(msg.ok) }], meta: 'background' });
      emit({ ev: 'assistant' }); emit({ ev: 'text', delta: item.text }); emit({ ev: 'done', meta: item.meta });
      quickNotes.push(`(A web task you started finished. Task: "${msg.task}". Result: ${text})`);
      if (msg.speak && (state === 'idle' || state === 'wake')) {
        // spoken: the first two sentences; the full result is in the window and the notification
        const short = text.split(/(?<=[.!?])\s+/).slice(0, 2).join(' ').trim();
        setState('speaking'); speaker.say(short); afterSpeech(turn, true);
      }
    } else if (msg.op === 'ask') ask(msg.text, Boolean(msg.voice));
    else if (msg.op === 'listen') startListening();
    else if (msg.op === 'warm') session.prewarm(V);
    else if (msg.op === 'stop') {
      turn++;
      speaker.stop();
      listening?.cancel(); listening = null;
      if (session.busy) session.cancel?.();
      setState('idle');
    } else if (msg.op === 'reset') {
      turn++;
      speaker.stop();
      session.reset();
      history.length = 0;
      quickNotes.length = 0;
      emit({ ev: 'history', items: history, state: 'idle' });
      setState('idle');
    }
    return false;
  }

  fs.mkdirSync(APP_DIR, { recursive: true });
  fs.rmSync(JARVIS_SOCK, { force: true });
  const server = net.createServer((c) => {
    let buf = '';
    c.on('error', () => subs.delete(c));
    c.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let msg = null;
        try { msg = JSON.parse(line); } catch {}
        if (!msg) continue;
        const keep = handle(msg, c);
        if (!keep) { c.end('ok\n'); return; }
      }
    });
  });
  server.listen(JARVIS_SOCK, () => log(`listening on ${JARVIS_SOCK}`));
  const quit = () => { speaker.stop(); session.close(); server.close(); fs.rmSync(JARVIS_SOCK, { force: true }); process.exit(0); };
  process.on('SIGTERM', quit);
  process.on('SIGINT', quit);
  process.on('uncaughtException', (e) => { log(`crashed: ${e.stack || e}`); process.exit(1); }); // launchd restarts it
}
