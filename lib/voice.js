// Voice for the Agent tab: speech-to-text through the PcmonVoice helper app (Apple Speech,
// on-device when supported) and text-to-speech through macOS `say`.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { APP_DIR } from './config.js';
import { plist } from './launchd.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'voice', 'PcmonVoice.swift');
export const VOICE_APP = path.join(APP_DIR, 'PcmonVoice.app');
const EXEC = path.join(VOICE_APP, 'Contents', 'MacOS', 'PcmonVoice');

export function voiceAppReady() {
  try { return fs.statSync(EXEC).mtimeMs >= fs.statSync(SRC).mtimeMs; } catch { return false; }
}

// Compile the helper (takes ~10 s the first time). Resolves null on success or an error message.
export async function buildVoiceApp() {
  if (spawnSync('xcrun', ['--find', 'swiftc']).status !== 0) return 'Swift compiler not found — run `xcode-select --install`';
  fs.rmSync(VOICE_APP, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(EXEC), { recursive: true });
  try {
    await promisify(execFile)('xcrun', ['swiftc', '-O', '-swift-version', '5', '-o', EXEC, SRC], { maxBuffer: 8 * 1024 * 1024 });
  } catch (e) {
    return 'Voice helper build failed: ' + String(e.stderr || e.message).split('\n').slice(0, 3).join(' ');
  }
  fs.writeFileSync(path.join(VOICE_APP, 'Contents', 'Info.plist'), plist({
    CFBundleIdentifier: 'com.pcmon.voice',
    CFBundleName: 'PcmonVoice',
    CFBundleDisplayName: 'pcmon voice',
    CFBundleExecutable: 'PcmonVoice',
    CFBundlePackageType: 'APPL',
    CFBundleShortVersionString: '1.0',
    CFBundleVersion: '1',
    LSMinimumSystemVersion: '13.0',
    LSUIElement: true,
    NSMicrophoneUsageDescription: 'pcmon listens when you press Space in the Agent tab, so you can talk to it.',
    NSSpeechRecognitionUsageDescription: 'pcmon turns what you say into text for the Agent tab. Recognition runs on this Mac when supported.',
  }));
  await promisify(execFile)('codesign', ['--force', '--sign', '-', VOICE_APP]).catch(() => {});
  return null;
}

// One listening session. onEvent receives { type: 'ready'|'level'|'partial'|'final'|'error', ... }.
export function listen({ locale, silence = 1.6, onEvent }) {
  const file = path.join(APP_DIR, `voice-${process.pid}.jsonl`);
  fs.rmSync(file, { force: true });
  const args = ['-n', '-g', VOICE_APP, '--args', '--out', file, '--silence', String(silence)];
  if (locale) args.push('--locale', locale);
  spawn('open', args, { stdio: 'ignore' }).on('error', (e) => onEvent({ type: 'error', message: e.message }));

  let pos = 0, pid = null, done = false, started = Date.now();
  const end = () => { done = true; clearInterval(timer); fs.rmSync(file, { force: true }); };
  let lastAliveCheck = Date.now();
  const timer = setInterval(() => {
    // the helper died without a final line (crash, or killed by macOS privacy checks)
    if (pid && Date.now() - lastAliveCheck > 1000) {
      lastAliveCheck = Date.now();
      try { process.kill(pid, 0); } catch {
        setTimeout(() => { if (!done) { end(); onEvent({ type: 'error', message: 'Voice helper stopped unexpectedly. Check System Settings → Privacy & Security → Microphone / Speech Recognition for "pcmon voice".' }); } }, 300);
      }
    }
    let buf;
    try {
      const fd = fs.openSync(file, 'r');
      const size = fs.fstatSync(fd).size;
      buf = Buffer.alloc(size - pos);
      fs.readSync(fd, buf, 0, buf.length, pos);
      fs.closeSync(fd);
    } catch {
      if (Date.now() - started > 15_000) { end(); onEvent({ type: 'error', message: 'Voice helper did not start' }); }
      return;
    }
    const text = buf.toString('utf8');
    const lastNl = text.lastIndexOf('\n');
    if (lastNl < 0) return;
    pos += Buffer.byteLength(text.slice(0, lastNl + 1));
    for (const line of text.slice(0, lastNl).split('\n')) {
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      if (ev.type === 'pid') { pid = ev.pid; continue; }
      if (done) return;
      if (ev.type === 'final' || ev.type === 'error') end();
      onEvent(ev);
    }
  }, 60);

  return {
    // finish now and use what was heard
    stop() { if (pid && !done) try { process.kill(pid, 'SIGINT'); } catch {} },
    // throw it away
    cancel() {
      if (done) return;
      if (pid) try { process.kill(pid, 'SIGTERM'); } catch {}
      end();
    },
  };
}

// Turn markdown-ish reply text into something pleasant to hear.
export function speakable(s) {
  return s
    .replace(/```[\s\S]*?(```|$)/g, ' ')          // code blocks are not read aloud
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+/g, 'a link')
    .replace(/\*\*|__|(?<=\s|^)[*_]|[*_](?=\s|$|[.,!?])/g, '')
    .replace(/[#>|]+/g, ' ')
    .replace(/^\s*[-•]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// Speaks text as it streams in, so speech starts before the reply ends.
//
// tts.provider "system": macOS `say`, one sentence at a time.
// tts.provider "gateway": your AI Gateway's /v1/audio/speech.
//   stream (default, needs ffplay): the first sentence is sent as soon as it arrives, so the first sound comes
//     quickly; everything that arrives meanwhile goes in one request (no gaps between sentences). Audio is
//     streamed ("stream": true, WAV) into one ffplay process, after a buffer sized to how fast the audio is arriving.
//   stream: false: one MP3 per sentence, fetched ahead and played with afplay.
// The gateway is used only while its voice model is loaded ("ready"); otherwise, or after any failure, `say`
// speaks instead (a loaded-but-idle model is woken in the background for next time, at most every 5 minutes).
const gw = { ready: false, downUntil: 0, checkedAt: 0, warmedAt: 0 };
let cachedKey;
function gatewayKey() {
  if (cachedKey === undefined) {
    const r = spawnSync('security', ['find-generic-password', '-a', 'pcmon', '-s', 'pcmon voice api', '-w'], { encoding: 'utf8' });
    cachedKey = r.status === 0 ? r.stdout.trim() : process.env.PCMON_VOICE_API_KEY || null;
  }
  return cachedKey;
}
const gwUrl = (tts, p) => tts.url.replace(/\/$/, '') + p;
// a voice server on this Mac (Kokoro) needs no key
const isLocal = (tts) => /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/.test(tts.url || '');
let localTts = false;
const gwHeaders = () => ({ ...(localTts ? {} : { authorization: `Bearer ${gatewayKey()}` }), 'content-type': 'application/json' });
const gatewayUsable = () => gw.ready && Date.now() > gw.downUntil;

async function refreshGateway(tts, force = false) {
  localTts = isLocal(tts);
  if ((!localTts && !gatewayKey()) || (!force && Date.now() - gw.checkedAt < 20_000)) return;
  gw.checkedAt = Date.now();
  try {
    const j = await (await fetch(gwUrl(tts, '/v1/status'), { headers: gwHeaders(), signal: AbortSignal.timeout(3000) })).json();
    const v = j?.services?.voice;
    gw.ready = v?.ok !== false && v?.model_state === 'ready';
    // load the model now, so it is ready next time (a local one loads in about a second, so it may be warmed often)
    if (v?.ok !== false && v?.model_state && !['ready', 'loading'].includes(v.model_state) && Date.now() - gw.warmedAt > (localTts ? 10_000 : 5 * 60_000)) {
      gw.warmedAt = Date.now();
      fetch(gwUrl(tts, '/v1/audio/speech'), { method: 'POST', headers: gwHeaders(), body: JSON.stringify({ input: 'Hi.', response_format: 'wav', ...(tts.voice ? { voice: tts.voice } : {}) }), signal: AbortSignal.timeout(180_000) })
        .then(async (r) => { await r.arrayBuffer(); if (r.ok) { gw.ready = true; gw.checkedAt = Date.now(); } }).catch(() => {});
    }
  } catch { gw.ready = false; }
}

let ffplayPath;
function ffplay() {
  if (ffplayPath === undefined) {
    const r = spawnSync('/bin/sh', ['-c', 'command -v ffplay || ls /opt/homebrew/bin/ffplay /usr/local/bin/ffplay 2>/dev/null | head -1'], { encoding: 'utf8' });
    ffplayPath = r.stdout.trim().split('\n')[0] || null;
  }
  return ffplayPath;
}

// RIFF/WAVE header → raw sample format for ffplay; null until the "data" chunk has arrived
function parseWav(buf) {
  if (buf.length < 12) return null;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') throw new Error('not a WAV stream');
  let off = 12, fmt = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === 'fmt ') {
      if (off + 24 > buf.length) return null;
      const code = buf.readUInt16LE(off + 8), ch = buf.readUInt16LE(off + 10), rate = buf.readUInt32LE(off + 12), bits = buf.readUInt16LE(off + 22);
      const f = code === 3 ? (bits === 64 ? 'f64le' : 'f32le') : ({ 8: 'u8', 16: 's16le', 24: 's24le', 32: 's32le' })[bits];
      if (!f) throw new Error(`unsupported WAV format ${code}/${bits}`);
      fmt = { f, ch, rate, bytesPerSec: rate * ch * (bits / 8) };
    } else if (id === 'data') {
      return fmt ? { fmt, dataStart: off + 8 } : null;
    }
    off += 8 + size + (size % 2);
  }
  return null;
}

export class Speaker {
  constructor({ voice, rate, tts } = {}) {
    this.voice = voice;
    this.rate = rate;
    this.tts = (tts?.provider === 'gateway' || tts?.provider === 'kokoro') && tts.url ? tts : null;
    this.stream = Boolean(this.tts && tts.stream !== false && ffplay());
    this.pending = '';
    this.inCode = false;
    this.gen = 0;          // bumped by stop(), so late audio is dropped
    this.mode = null;      // per reply: 'stream' | 'files' | 'say'
    this.queue = [];       // say / files mode: { text, audio: Promise<file|null> | null }
    this.child = null;     // say / afplay process
    this.waiting = false;  // files mode: waiting for the next sentence's audio
    this.sq = [];          // stream mode: sentences not yet sent
    this.pumping = false;  // stream mode: a request is in progress
    this.cur = null;       // stream mode: the request being played
    this.nextReq = null;   // stream mode: the request queued behind it
    this.flushed = false;  // the reply is complete
    this.player = null;    // stream mode: ffplay, fed raw audio on stdin
    this.aborts = new Set();
    if (this.tts) refreshGateway(this.tts);
  }
  // "hey Jarvis" heard: get the voice model loaded while the request is still being spoken
  warm() {
    if (!this.tts) return;
    if (!isLocal(this.tts)) return refreshGateway(this.tts, true);
    fetch(gwUrl(this.tts, '/v1/warm'), { method: 'POST', signal: AbortSignal.timeout(15_000) })
      .then((r) => { if (r.ok) { gw.ready = true; gw.downUntil = 0; gw.checkedAt = Date.now(); } }).catch(() => {});
  }
  get speaking() {
    return Boolean(this.child) || this.waiting || this.queue.length > 0 || this.pumping || this.sq.length > 0 || Boolean(this.player);
  }

  push(delta) {
    this.pending += delta;
    // only cut at sentence ends outside code blocks
    for (;;) {
      const m = this.pending.match(/^([\s\S]*?(?:[.!?](?=\s)|\n\n|```))/);
      if (!m) break;
      this.pending = this.pending.slice(m[1].length);
      this.#enqueue(m[1]);
    }
  }
  flush() {
    if (this.pending.trim()) this.#enqueue(this.pending);
    this.pending = '';
    this.flushed = true;
    if (this.mode === 'stream') { if (this.sq.length) this.#pump(); else if (!this.pumping) this.#endPlayer(); }
  }

  say(text) { this.#enqueue(text); this.flushed = true; }

  stop() {
    this.gen++;
    for (const item of this.queue) item.audio?.then((f) => f && fs.rm(f, () => {}));
    this.queue = [];
    this.sq = [];
    this.nextReq = null;
    this.cur = null;
    this.pending = '';
    this.inCode = false;
    this.waiting = false;
    this.pumping = false;
    this.mode = null;
    clearTimeout(this.endTimer);
    clearTimeout(this.holdTimer);
    for (const a of this.aborts) a.abort();
    this.aborts.clear();
    if (this.child) { this.child.kill('SIGTERM'); this.child = null; }
    if (this.player) { this.player.kill('SIGTERM'); this.player = null; }
  }

  #enqueue(chunk) {
    // track ``` fences across chunks and drop anything inside them
    const parts = chunk.split('```');
    let keep = '';
    parts.forEach((p, i) => {
      if (i > 0) this.inCode = !this.inCode;
      if (!this.inCode) keep += p;
    });
    const t = speakable(keep);
    if (!t) return;
    if (!this.speaking) { // a new reply: pick how to speak it, and keep that until it's done (no overlapping voices)
      this.flushed = false;
      this.replyAt = Date.now();
      this.mode = this.tts && gatewayUsable() ? (this.stream ? 'stream' : 'files') : 'say';
      if (this.tts) refreshGateway(this.tts);
    }
    clearTimeout(this.endTimer);
    if (this.mode === 'stream') { this.sq.push(t); this.#sendNext(); this.#pump(); return; }
    this.queue.push({ text: t, audio: this.mode === 'files' ? this.#synthesize(t) : null });
    this.#next();
  }

  // ---------- stream mode ----------
  // The engine works on one request at a time, and each new one starts with a delay, so a reply goes in as few requests as
  // possible: the first waits up to 1 s for the rest of the reply. Once it starts producing audio, anything written since
  // goes in one more request, which then waits on the server instead of being sent late.
  // Each request downloads into memory as it arrives; #play feeds them to one ffplay in order.
  async #pump() {
    if (this.pumping || !this.sq.length) return;
    // a reply's first request waits up to 1 s for the rest of it: one request plays without a pause between parts
    // (not for a voice server on this Mac: it's several times faster than real time, so the next part is ready in time)
    const wait = isLocal(this.tts) ? 0 : this.replyAt + 1000 - Date.now();
    if (!this.flushed && !this.player && wait > 0) {
      clearTimeout(this.holdTimer);
      this.holdTimer = setTimeout(() => this.#pump(), wait);
      return;
    }
    clearTimeout(this.holdTimer);
    this.pumping = true;
    const gen = this.gen;
    while (gen === this.gen) {
      const req = this.nextReq ?? (this.sq.length ? this.#request(this.sq.splice(0).join(' '), gen) : null);
      this.nextReq = null;
      if (!req) break;
      this.cur = req;
      const r = await this.#play(req, gen);
      if (gen !== this.gen) return;
      if (r !== 'ok') { // speak the rest with `say`, after whatever already played
        gw.downUntil = Date.now() + 60_000;
        this.mode = 'say';
        const rest = [...(r === 'none' ? [req.text] : []), ...(this.nextReq ? [this.nextReq.text] : []), ...this.sq.splice(0)];
        this.nextReq?.ac.abort();
        this.nextReq = null;
        for (const t of rest) this.queue.push({ text: t, audio: null });
        this.#endPlayer();
        break;
      }
    }
    this.cur = null;
    this.pumping = false;
    if (this.mode === 'say') return this.#next();
    // close the player once the reply is complete, or after a quiet moment (e.g. a one-off say())
    this.endTimer = setTimeout(() => this.#endPlayer(), this.flushed ? 0 : 2500);
  }

  #sendNext() {
    if (this.pumping && this.cur?.firstAt && !this.nextReq && this.sq.length) this.nextReq = this.#request(this.sq.splice(0).join(' '), this.gen);
  }

  #request(text, gen) {
    const req = { text, sentAt: Date.now(), giveUp: false, chunks: [], done: false, failed: false, firstAt: 0, head: false, notify: null, timer: null, ac: new AbortController() };
    this.aborts.add(req.ac);
    req.arm = (ms) => { clearTimeout(req.timer); req.timer = setTimeout(() => req.ac.abort(), ms); };
    const poke = () => { const f = req.notify; req.notify = null; f?.(); };
    (async () => {
      try {
        const res = await fetch(gwUrl(this.tts, '/v1/audio/speech'), {
          method: 'POST', headers: gwHeaders(), signal: req.ac.signal,
          body: JSON.stringify({ input: text, stream: true, response_format: 'wav', ...(this.tts.voice ? { voice: this.tts.voice } : {}), speed: this.tts.speed || 1.0 }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        for await (const v of res.body) {
          if (gen !== this.gen) break;
          if (req.head) req.arm(10_000); // stalled mid-stream
          req.chunks.push(Buffer.from(v));
          if (!req.firstAt) { req.firstAt = Date.now(); this.#sendNext(); }
          poke();
        }
      } catch {
        req.failed = true;
      } finally {
        req.done = true;
        clearTimeout(req.timer);
        this.aborts.delete(req.ac);
        poke();
      }
    })();
    return req;
  }

  // → 'ok' | 'none' (no audio played: speak this text another way) | 'partial' (failed midway)
  async #play(req, gen) {
    req.head = true;
    if (!req.done) req.arm(req.firstAt ? 10_000 : 5000); // no audio within 5 s of its turn: give up and let `say` speak it
    let i = 0, head = Buffer.alloc(0), wav = null, held = [], flowing = false, played = false, gotBytes = 0;
    // silence budget: when the rig is too slow to start speaking within 3.5 s of the request, `say` speaks this reply
    const budget = this.player ? null : setTimeout(() => { if (!flowing) { req.giveUp = true; req.ac.abort(); } }, Math.max(0, req.sentAt + 3500 - Date.now()));
    try {
    // Hold audio until playback can't run dry. The engine's speed varies with the rig's GPU load (from ~0.4x to ~1.8x
    // playback speed), so measure how fast audio arrives and estimate the clip's length (~16 characters per second of speech).
    // Playing from R seconds queued, with L seconds left to play and audio arriving at speed s, never stalls when
    // R >= L * (1 - s). R and L include what's still queued in the player from the previous part of the reply.
    const estSecs = Math.max(1, req.text.length / 16);
    const ahead = (key) => (this.player && !this.player.ended && this.player.fmtKey === key ? Math.max(0, this.player.until - Date.now()) / 1000 : 0);
    const readyToPlay = (fmt) => {
      const got = gotBytes / fmt.bytesPerSec, dt = (Date.now() - req.firstAt) / 1000, A = ahead(JSON.stringify(fmt));
      if (got < 0.3) return false;
      if (dt < 0.4 && got < 1) return false; // too early to judge the speed
      const speed = 0.9 * got / Math.max(dt, 0.05), L = A + estSecs; // 0.9: arrival often slows later in a clip
      return A + got >= Math.min(L, Math.max(0.3, L * (1 - speed) + 0.6));
    };
    const write = (b) => {
      if (!b.length) return;
      this.player.stdin.write(b);
      this.player.until = Math.max(Date.now(), this.player.until) + (b.length / wav.fmt.bytesPerSec) * 1000;
      played = true;
    };
    for (;;) {
      if (gen !== this.gen) return 'ok';
      if (i >= req.chunks.length) {
        if (req.done) break;
        await new Promise((r) => { req.notify = r; });
        continue;
      }
      let b = req.chunks[i++];
      if (!wav) {
        head = Buffer.concat([head, b]);
        wav = parseWav(head);
        if (!wav) { if (head.length > 65536) { req.ac.abort(); return 'none'; } continue; }
        b = head.subarray(wav.dataStart);
      }
      gotBytes += b.length;
      if (flowing) { write(b); continue; }
      held.push(b);
      if (readyToPlay(wav.fmt)) {
        await this.#startPlayer(wav.fmt, gen); // no-op when the reply's player is already running
        if (gen !== this.gen) return 'ok';
        write(Buffer.concat(held)); held = []; flowing = true;
      }
    }
    if (req.giveUp && !played) return 'none';
    if (held.length && wav) { await this.#startPlayer(wav.fmt, gen); if (gen !== this.gen) return 'ok'; write(Buffer.concat(held)); }
    if (req.failed) return played ? 'partial' : 'none';
    return played ? 'ok' : 'none';
    } finally {
      clearTimeout(budget);
    }
  }

  async #startPlayer(fmt, gen) {
    const key = JSON.stringify(fmt);
    if (this.player && !this.player.ended && this.player.fmtKey === key) return;
    if (this.player) { this.#endPlayer(); await new Promise((r) => this.player ? this.player.once('exit', r) : r()); }
    if (gen !== this.gen) return;
    const p = spawn(ffplay(), ['-nodisp', '-autoexit', '-loglevel', 'error', '-f', fmt.f, '-ar', String(fmt.rate), '-ch_layout', fmt.ch === 1 ? 'mono' : 'stereo', '-i', 'pipe:0'],
      { stdio: ['pipe', 'ignore', 'ignore'] });
    p.fmtKey = key;
    p.until = Date.now(); // when the audio written so far will have finished playing
    p.stdin.on('error', () => {});
    p.on('error', () => {});
    p.on('exit', () => { if (this.player === p) this.player = null; this.#next(); });
    this.player = p;
  }

  #endPlayer() {
    clearTimeout(this.endTimer);
    const p = this.player;
    if (p && !p.ended) {
      p.ended = true;
      p.stdin.end();
      // a stuck audio device can hang the player: give it until its audio should have finished, plus 5 s
      setTimeout(() => { if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL'); }, Math.max(0, p.until - Date.now()) + 5000).unref();
    }
  }

  // ---------- say / files mode ----------
  async #synthesize(text) {
    if (!localTts && !gatewayKey()) return null;
    const ac = new AbortController();
    this.aborts.add(ac);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ac.abort(); }, 12_000);
    try {
      const res = await fetch(gwUrl(this.tts, '/v1/audio/speech'), {
        method: 'POST', headers: gwHeaders(), signal: ac.signal,
        body: JSON.stringify({ input: text, ...(this.tts.voice ? { voice: this.tts.voice } : {}), response_format: 'mp3', speed: this.tts.speed || 1.0 }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const file = path.join(os.tmpdir(), `pcmon-tts-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mp3`);
      fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
      return file;
    } catch {
      if (timedOut || !ac.signal.aborted) gw.downUntil = Date.now() + 60_000; // not when stop() cancelled it
      return null;
    } finally {
      clearTimeout(timer);
      this.aborts.delete(ac);
    }
  }

  async #next() {
    if (this.child || this.waiting || this.player || !this.queue.length) return;
    const gen = this.gen;
    const item = this.queue.shift();
    let file = null;
    if (item.audio) {
      this.waiting = true;
      file = await item.audio;
      this.waiting = false;
      if (gen !== this.gen) { if (file) fs.rm(file, () => {}); return; } // stopped meanwhile
    }
    let child;
    if (file) child = spawn('afplay', [file], { stdio: 'ignore' });
    else {
      const args = [];
      if (this.voice) args.push('-v', this.voice);
      if (this.rate) args.push('-r', String(this.rate));
      args.push('--', item.text);
      child = spawn('say', args, { stdio: 'ignore' });
    }
    this.child = child;
    // a stuck audio device can hang a player: never let one sentence block the queue for long
    const guard = setTimeout(() => child.kill('SIGKILL'), 10_000 + item.text.length * 150);
    const done = () => {
      clearTimeout(guard);
      if (file) fs.rm(file, () => {});
      if (this.child === child) { this.child = null; this.#next(); }
    };
    child.on('exit', done);
    child.on('error', done);
  }
}
