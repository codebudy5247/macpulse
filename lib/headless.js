// Answer a "hey Jarvis" request with no dashboard open: run the agent in the background, speak the reply,
// show it as a notification, and ask for approvals with a macOS dialog.
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { APP_DIR, loadConfig, readJSON, writeJSON } from './config.js';
import { AgentSession, closeApprovalSocket, voicePrefix } from './assistant.js';
import { Speaker, listen, speakable } from './voice.js';
import { openFollowUp } from './wake.js';
import { quickAnswer } from './quick.js';
import { notify } from './alerts.js';

const LOCK = path.join(APP_DIR, 'heard.pid');
const STATE = path.join(APP_DIR, 'heard-session.json');
const FOLLOW_UP_MS = 5 * 60_000; // a new request within 5 minutes continues the same conversation

const cue = () => spawn('afplay', ['-v', '0.5', '/System/Library/Sounds/Tink.aiff'], { stdio: 'ignore' }).on('error', () => {});

// Return / Esc deny: the dialog takes focus, so a keystroke meant for another app must never approve an action
function dialog(title, detail) {
  const script = [
    'on run argv',
    'try',
    'set r to display dialog (item 2 of argv) with title "pcmon agent" buttons {"Deny", "Allow"} default button "Deny" cancel button "Deny" with icon caution giving up after 90',
    'if gave up of r then return "no"',
    'if button returned of r is "Allow" then return "yes"',
    'end try',
    'return "no"',
    'end run',
  ];
  const text = `Allow: ${title}?${detail ? `\n\n${detail}` : ''}`;
  return new Promise((resolve) => execFile('osascript', [...script.flatMap((l) => ['-e', l]), title, text], { timeout: 100_000 }, (err, out) => resolve(!err && String(out).trim() === 'yes')));
}

function waitSpoken(speaker) {
  return new Promise((resolve) => { const t = setInterval(() => { if (!speaker.speaking) { clearInterval(t); resolve(); } }, 150); });
}

function listenOnce(cfg) {
  return new Promise((resolve) => {
    listen({
      locale: cfg.locale,
      silence: cfg.silenceSeconds || 1.6,
      onEvent: (ev) => {
        if (ev.type === 'ready') cue();
        else if (ev.type === 'final') resolve(ev.text.trim());
        else if (ev.type === 'error') resolve('');
      },
    });
  });
}

export async function answerInBackground(text) {
  // one answer at a time: a new request interrupts the previous one
  const prev = Number(readJSON(LOCK));
  if (prev && prev !== process.pid) try { process.kill(prev, 'SIGTERM'); } catch {}
  writeJSON(LOCK, process.pid);

  const cfg = loadConfig().agent || {};
  const speaker = new Speaker({ voice: cfg.voice, rate: cfg.rate, tts: cfg.tts });
  let session = null;
  const finish = (code = 0) => {
    speaker.stop();
    session?.cancel?.();
    session?.close?.();
    closeApprovalSocket();
    if (Number(readJSON(LOCK)) === process.pid) fs.rmSync(LOCK, { force: true });
    process.exit(code);
  };
  process.on('SIGTERM', () => finish(0));
  setTimeout(() => finish(0), 3 * 60_000).unref(); // never linger in the background

  // only "hey Jarvis" was heard: listen for the request now
  if (!text) text = await listenOnce(cfg);
  if (!text) { speaker.say("Sorry, I didn't catch that."); await waitSpoken(speaker); return finish(0); }

  // common commands run directly, without starting the agent
  const quick = await quickAnswer(text);
  if (quick) {
    speaker.say(quick.text);
    await waitSpoken(speaker);
    openFollowUp();
    return finish(0);
  }

  session = new AgentSession({
    backend: cfg.backend, model: cfg.model, effort: cfg.effort,
    approve: async (req) => {
      speaker.flush();
      speaker.say(`I need your OK to ${req.title.replace(/^./, (c) => c.toLowerCase())}.`);
      return dialog(req.title, req.detail);
    },
  });
  const st = readJSON(STATE);
  if (st && Date.now() - st.t < FOLLOW_UP_MS && st.backend === session.backend) {
    session.sessionId = st.sessionId || null;
    if (Array.isArray(st.messages)) session.messages = st.messages;
  }

  let reply = '';
  await new Promise((resolve) => session.send(`${voicePrefix()} ${text}`, {
    onText: (d) => { reply += d; speaker.push(d); },
    onTool: () => speaker.flush(),
    onDone: resolve,
    onError: (e) => { reply = `Sorry, that didn't work: ${e.message}`; speaker.say(reply); resolve(); },
  }, { model: cfg.voiceModel, effort: cfg.voiceEffort }));
  speaker.flush();
  writeJSON(STATE, { t: Date.now(), backend: session.backend, sessionId: session.sessionId, messages: session.backend === 'api' ? session.messages : undefined });

  const shown = speakable(reply).replace(/\s+/g, ' ').trim();
  if (shown) notify(`“${text.length > 60 ? text.slice(0, 59) + '…' : text}”`, shown.length > 220 ? shown.slice(0, 219) + '…' : shown, { sound: false, subtitle: 'pcmon agent' });
  await waitSpoken(speaker);
  openFollowUp(); // the wake listener takes a follow-up question without "hey Jarvis"
  finish(0);
}
