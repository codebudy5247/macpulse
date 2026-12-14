// Agent tab: talk to (or type at) Claude, which uses and manages this Mac through pcmon's tools and searches the web.
import { C, STATUS, bold, box, wrapText, vlen, ell, lr, padL, gauge, hjoin, levelColor, vbars } from './term.js';
import { fmtPct, fmtMem, fmtSize, fmtRate, fmtDuration, fmtTime, level } from '../format.js';
import { pm2Summary } from './tab-pm2.js';
import { dockerSummary } from './tab-docker.js';
import { AgentSession, voicePrefix } from '../assistant.js';
import { TOOLS } from '../pc-tools.js';
import { spawn } from 'node:child_process';
import { listen, voiceAppReady, buildVoiceApp, Speaker } from '../voice.js';
import { openFollowUp } from '../wake.js';
import { quickAnswer } from '../quick.js';

const EXAMPLES = [
  'Open my Downloads folder',
  'Play lofi hip hop on YouTube',
  "What's the weather in Delhi today?",
  'Open the PDF I downloaded yesterday',
  'Turn the volume down to 30 and switch to dark mode',
  "What's slowing my Mac down?",
  'Restart my-api in PM2',
  'Remind me in 20 minutes to stretch',
];

const HELP = [
  'Commands:',
  '  /new              start a new conversation',
  '  /voice            start listening (same as Space on an empty line)',
  '  /speak on|off|auto  read replies aloud: always, never, or only for spoken questions (default)',
  '  /model <id>       switch model (claude-opus-5-5, claude-sonnet-5-5, claude-haiku-5-5)',
  '  /tools            list what the agent can do',
  '  /allow reset      ask again for actions you allowed with "a"',
  'Keys: Enter send · Space (empty line) talk · Esc cancel / stop speaking · ↑↓ PgUp PgDn scroll · Ctrl-U clear',
].join('\n');

const ACTIONS = new Set(TOOLS.filter((t) => t.action).map((t) => t.name));
const EFFECTS = new Set(TOOLS.filter((t) => t.effect).map((t) => t.name)); // do something small without asking
const SPIN = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
const LEVELS = ' ▁▂▃▄▅▆▇█';

export function initAgent(S, cfg = {}, approve) {
  S.assistant = {
    session: new AgentSession({ backend: cfg.backend, model: cfg.model, effort: cfg.effort, approve }),
    log: [],
    input: '',
    scroll: 0,
    speak: cfg.speak || 'auto',
    speaker: new Speaker({ voice: cfg.voice, rate: cfg.rate, tts: cfg.tts }),
    voice: { state: 'idle', partial: '', levels: [], handle: null },
    voiceModel: cfg.voiceModel, voiceEffort: cfg.voiceEffort,
    locale: cfg.locale,
    silence: cfg.silenceSeconds || 1.0,
  };
}

function inline(s) {
  return s.replace(/\*\*([^*]+)\*\*/g, (_, t) => bold(t)).replace(/`([^`]+)`/g, (_, t) => C.yellow(t));
}

// Minimal markdown for a terminal: fenced code, headings, bullets, **bold**, `code`.
function renderMarkdown(text, w) {
  const out = [];
  let inCode = false;
  for (const raw of text.split('\n')) {
    if (/^\s*```/.test(raw)) { inCode = !inCode; continue; }
    if (inCode) { for (const l of wrapText(raw || ' ', w - 2)) out.push(C.dim('│ ') + C.aqua(l)); continue; }
    const h = raw.match(/^#{1,6}\s+(.*)$/);
    if (h) { out.push(bold(h[1])); continue; }
    const b = raw.match(/^(\s*)[-*]\s+(.*)$/);
    const wrapped = wrapText(b ? `${b[1]}• ${b[2]}` : raw, w);
    wrapped.forEach((l, i) => out.push(inline(b && i > 0 ? '  ' + l.trimStart() : l)));
  }
  return out;
}

const argText = (input) => Object.entries(input || {}).filter(([k]) => k !== 'reason').map(([k, v]) => `${k}=${typeof v === 'string' ? JSON.stringify(v) : v}`).join(' ');

function toolLines(p, w) {
  const status = p.status === 'running' ? C.dim(SPIN[Math.floor(Date.now() / 100) % SPIN.length])
    : p.status === 'ok' ? C.good('✓') : p.status === 'denied' ? C.warning('✕ declined') : C.critical('✕');
  const head = `${C.dim('⚙')} ${ACTIONS.has(p.name) ? C.orange(p.name) : C.dim(p.name)} ${C.dim(ell(argText(p.input), Math.max(10, w - p.name.length - 14)))} ${status}`;
  const lines = [head];
  // results of actions are worth showing; read results would just be noise
  if (p.result && (ACTIONS.has(p.name) || EFFECTS.has(p.name) || p.status === 'error')) {
    const first = p.result.split('\n')[0];
    lines.push(C.dim('  ↳ ') + (p.status === 'error' ? C.critical : C.dim)(ell(first, w - 4)));
  }
  return lines;
}

// Live waveform from the mic level, a pulsing label and the words heard so far.
function listeningPanel(v, inner) {
  const n = Math.max(8, Math.min(40, Math.floor((inner - 2) / 2)));
  const remote = Boolean(v.remote) && v.state === 'idle';
  // the wake listener doesn't stream its mic level here: show a gentle moving wave instead
  const lv = remote ? Array.from({ length: n }, (_, i) => 0.25 + 0.2 * Math.sin(i / 2.2 + Date.now() / 180)) : v.levels.slice(-n);
  const vals = [...Array(n - lv.length).fill(0), ...lv].map((x) => 0.06 + Math.min(1, x) * 0.94);
  const bars = vbars(vals, 4, 1, { gap: 1, colorAt: (i) => (i >= n - 5 ? C.claude : i >= n - 18 ? C.orange : C.dim) });
  const center = (s) => ' '.repeat(Math.max(0, Math.floor((inner - vlen(s)) / 2))) + s;
  const pulse = ['○', '◎', '●', '◎'][Math.floor(Date.now() / 250) % 4];
  const label = remote
    ? `${C.critical(pulse)} ${bold('Listening')} ${C.dim(`· "${S.wake?.phrase || `hey ${S.cfg?.agent?.wake?.name || 'Atlas'}`}" heard, say your request`)}`
    : v.state === 'starting'
    ? C.dim(`${pulse} starting the microphone…`)
    : `${C.critical(pulse)} ${bold('Listening')} ${C.dim('· speak now, pause to send · Esc cancels')}`;
  const heard = !remote && v.partial ? wrapText(`“${v.partial}”`, inner - 6).slice(-2) : [C.dim(v.state === 'starting' ? '' : '…')];
  return ['', ...bars.map(center), '', center(label), ...heard.map(center), ''];
}

function welcome(ag, inner) {
  const s = ag.session;
  const lines = [bold('pcmon agent'), ''];
  lines.push(...wrapText('Tell it what to do on this Mac or ask it anything. It opens folders, files, apps and websites, searches the web, controls volume, music and settings, and watches over the system. It asks you first before anything that can lose work or can\'t be undone (quitting apps, trashing files, restarting, stopping processes, running a command).', inner));
  lines.push('');
  lines.push(C.dim('Try:'));
  for (const e of EXAMPLES) lines.push(C.dim('  › ') + e);
  lines.push('');
  lines.push(...wrapText(`Voice: press Space on an empty line and speak; it sends when you pause. Spoken questions get spoken answers. The first time, macOS asks you to allow the microphone and speech recognition for "pcmon voice".`, inner).map(C.dim));
  lines.push('');
  lines.push(...wrapText(s.backend === 'api'
    ? `Using the Anthropic API (ANTHROPIC_API_KEY) with ${s.model}. Usage is billed to that key.`
    : `Using your Claude Code login with ${s.model}. Usage counts toward your Claude plan. Set ANTHROPIC_API_KEY to use the API instead.`, inner).map(C.dim));
  lines.push(C.dim('Type /help for commands.'));
  return lines.filter((l, i, a) => !(l === '' && a[i - 1] === ''));
}

// Chat on the left (~70%), agent status / activity / this Mac on the right (~30%) when the terminal is wide enough.
export function renderAgent(W, H, S) {
  if (W < 96) return renderChat(W, H, S);
  const sideW = Math.max(32, Math.round(W * 0.3));
  return hjoin(renderChat(W - sideW, H, S), renderSide(sideW, H, S));
}

function renderChat(W, H, S) {
  const ag = S.assistant;
  const sess = ag.session;
  const inputH = 3;
  const logH = H - inputH;
  const inner = W - 4;

  const lines = ag.log.length ? [] : welcome(ag, inner);
  for (const m of ag.log) {
    if (m.role === 'user') {
      lines.push(bold(C.blue('You')) + (m.voice ? C.dim('  (spoken)') : ''));
      lines.push(...wrapText(m.text, inner));
    } else if (m.role === 'assistant') {
      lines.push(bold(C.claude('pcmon agent')) + C.dim(m.meta ? '  ' + m.meta : m.streaming ? '  ' + SPIN[Math.floor(Date.now() / 100) % SPIN.length] : ''));
      if (!m.parts.length) lines.push(C.dim(m.streaming ? 'thinking…' : '(no reply)'));
      for (const p of m.parts) lines.push(...(p.type === 'tool' ? toolLines(p, inner) : renderMarkdown(p.text, inner)));
    } else {
      lines.push(...wrapText(m.text, inner).map(m.error ? C.critical : m.warn ? C.warning : C.dim));
    }
    lines.push('');
  }

  const listening = ag.voice.state === 'listening' || ag.voice.state === 'starting' || Boolean(ag.voice.remote);
  const anim = listening && logH >= 14 ? listeningPanel(ag.voice, inner) : [];
  const visible = logH - 2 - anim.length;
  ag.scroll = Math.max(0, Math.min(ag.scroll, Math.max(0, lines.length - visible)));
  const end = lines.length - ag.scroll;
  // the welcome text reads top-down; a conversation sticks to its latest lines
  let shown = ag.log.length ? lines.slice(Math.max(0, end - visible), end) : lines.slice(0, visible);
  if (anim.length) shown = [...shown, ...Array(Math.max(0, visible - shown.length)).fill(''), ...anim];
  const speakTag = ag.speaker.speaking ? C.claude('◉ speaking · Esc stops') + C.dim(' · ') : '';
  const right = speakTag + C.dim(`${sess.backend === 'api' ? 'API' : 'Claude Code'} · ${sess.model}${sess.totalCost ? ` · $${sess.totalCost.toFixed(3)}` : ''}${ag.scroll ? ` · ↑${ag.scroll}` : ''}`);
  const logBox = box('Agent', W, logH, shown, right);

  // input line: text, or the microphone state
  const v = ag.voice;
  let line, hint;
  if (v.state === 'listening' || v.state === 'starting') {
    const meter = v.levels.slice(-8).map((x) => LEVELS[Math.round(x * 8)]).join('').padStart(8, ' ');
    const label = v.state === 'starting' ? C.dim('starting microphone…') : v.partial ? v.partial : C.dim('listening… speak now');
    line = `${C.critical('●')} ${C.claude(meter)} ${label}`;
    hint = 'pause or Enter to send · Esc cancel';
  } else if (v.state === 'building') {
    line = C.dim(`${SPIN[Math.floor(Date.now() / 100) % SPIN.length]} setting up voice (one time, ~10 s)…`);
    hint = '';
  } else if (sess.busy) {
    line = C.dim(`${SPIN[Math.floor(Date.now() / 100) % SPIN.length]} working… Esc to cancel`);
    hint = '';
  } else {
    const text = ag.input;
    const avail = inner - 3;
    line = `${C.blue('›')} ${text ? (vlen(text) > avail ? '…' + [...text].slice(-(avail - 1)).join('') : text) + '▏' : '▏' + C.dim('ask or tell pcmon what to do · Space to talk')}`;
    hint = 'Enter send · /help';
  }
  const mic = v.state === 'idle' && !sess.busy;
  const inputRight = [hint && C.dim(hint), mic && C.claude('● mic')].filter(Boolean).join(C.dim(' · '));
  const inputBox = box(v.state === 'listening' ? 'Listening' : 'Message', W, inputH, [line], inputRight);
  // click the "● mic" label (right end of the input box's top border) to talk
  S.hit?.(W - 9, logH, 8, 1, () => { if (v.state === 'idle') startVoice(S, S.agentCtx); else v.handle?.stop(); });
  return [...logBox, ...inputBox];
}

// ---------- voice ----------
export async function startVoice(S, ctx) {
  const ag = S.assistant, v = ag.voice;
  if (v.state !== 'idle' || ag.session.busy) return;
  ag.speaker.stop();
  if (!voiceAppReady()) {
    v.state = 'building';
    ctx.render();
    const err = await buildVoiceApp();
    if (err) { v.state = 'idle'; ag.log.push({ role: 'system', text: err, error: true }); return ctx.render(); }
  }
  v.state = 'starting';
  v.partial = '';
  v.levels = [];
  ctx.render();
  // keep the listening animation moving between mic events
  const tick = setInterval(() => { if (v.state === 'starting' || v.state === 'listening') ctx.render(); else clearInterval(tick); }, 150);
  v.handle = listen({
    locale: ag.locale,
    silence: ag.silence,
    onEvent: (ev) => {
      if (ev.type === 'ready') {
        v.state = 'listening';
        // soft cue: the mic is live, speak now
        spawn('afplay', ['-v', '0.4', '/System/Library/Sounds/Tink.aiff'], { stdio: 'ignore' }).on('error', () => {});
      }
      else if (ev.type === 'level') { v.levels.push(ev.value); if (v.levels.length > 64) v.levels.shift(); }
      else if (ev.type === 'partial') v.partial = ev.text;
      else if (ev.type === 'final') {
        v.state = 'idle'; v.handle = null;
        // drop a leading "hey Jarvis" if you said it to the dashboard's mic too
        const wake = (S.cfg?.agent?.wake?.name || 'Atlas').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const text = ev.text.trim().replace(new RegExp(`^(?:(?:hey|hi|ok|okay)[\\s,]*)?(?:${wake}|jarvis)\\b[\\s,.!?]*`, 'i'), '').trim();
        if (text) submit(S, ctx, text.replace(/^./, (c) => c.toUpperCase()), { voice: true });
        else if (/\S/.test(ev.text)) { /* only the wake word: nothing to do */ }
        else {
          const why = ev.peakDb != null && ev.peakDb < -50
            ? 'the microphone only heard silence. Check the input device in System Settings → Sound → Input, and that "pcmon voice" is allowed under Privacy & Security → Microphone.'
            : ev.error && !/No speech detected/i.test(ev.error)
              ? `speech recognition said: ${ev.error}`
              : 'no words were recognized. Wait for the "listening" cue (a soft tink), then speak close to the Mac.';
          ag.log.push({ role: 'system', text: `Didn't catch anything — ${why}`, warn: true });
        }
      } else if (ev.type === 'error') {
        v.state = 'idle'; v.handle = null;
        if (ev.message !== 'cancelled') ag.log.push({ role: 'system', text: `Voice: ${ev.message}`, error: true });
      }
      ctx.render();
    },
  });
}

// A request heard by the "hey Jarvis" listener: send it as a spoken question (or just start listening).
export function voiceRequest(S, ctx, text) {
  const ag = S.assistant;
  if (!text) { // only the wake word: listen here, unless something is already going on
    if (ag.voice.state === 'idle' && !ag.session.busy && !ag.speaker.speaking) startVoice(S, ctx);
    return;
  }
  ag.speaker.stop(); // a new request interrupts the one being read out
  const go = () => {
    if (ag.session.busy || ag.voice.state !== 'idle') return setTimeout(go, 300); // after the current reply
    submit(S, ctx, text, { voice: true });
    ctx.render();
  };
  go();
}

export function stopVoice(S) {
  S.assistant?.voice.handle?.cancel();
  if (S.assistant) { S.assistant.voice.state = 'idle'; S.assistant.voice.handle = null; }
}

// ---------- sending ----------
function submit(S, ctx, raw, { voice = false } = {}) {
  const ag = S.assistant;
  const sess = ag.session;
  const text = raw.trim();
  if (!text) return;

  if (text.startsWith('/')) {
    const [cmd, ...rest] = text.split(/\s+/);
    const arg = rest.join(' ');
    switch (cmd) {
      case '/help': ag.log.push({ role: 'system', text: HELP }); return;
      case '/new': case '/clear': sess.reset(); ag.speaker.stop(); ag.log = []; ag.scroll = 0; return;
      case '/voice': startVoice(S, ctx); return;
      case '/tools':
        ag.log.push({ role: 'system', text: 'Does right away: ' + TOOLS.filter((t) => !t.action).map((t) => t.name).concat('web_search', 'web_fetch').join(', ') + '\nAsks first: ' + TOOLS.filter((t) => t.action).map((t) => t.name).join(', ') + '\n(open_file, open_url and wifi also ask before opening scripts or installers, odd links, or turning Wi-Fi off.)' });
        return;
      case '/speak':
        if (['on', 'off', 'auto'].includes(arg)) { ag.speak = arg; if (arg === 'off') ag.speaker.stop(); }
        ag.log.push({ role: 'system', text: `Speak replies: ${ag.speak}${ag.speak === 'auto' ? ' (only answers to spoken questions)' : ''}` });
        return;
      case '/model':
        if (arg) sess.model = arg;
        ag.log.push({ role: 'system', text: `Model: ${sess.model}` });
        return;
      case '/allow':
        if (arg === 'reset') S.agentAllow.clear();
        ag.log.push({ role: 'system', text: S.agentAllow.size ? `Allowed without asking this session: ${[...S.agentAllow].join(', ')}` : 'Every action asks first.' });
        return;
      default:
        ag.log.push({ role: 'system', text: `Unknown command ${cmd} — try /help`, error: true });
        return;
    }
  }

  const speakIt = ag.speak === 'on' || (ag.speak === 'auto' && voice);
  ag.speaker.stop();
  ag.lastTurnVoice = voice;
  ag.log.push({ role: 'user', text, voice });
  const reply = { role: 'assistant', parts: [], streaming: true };
  ag.log.push(reply);
  ag.scroll = 0;
  const lastText = () => {
    const p = reply.parts[reply.parts.length - 1];
    if (p?.type === 'text') return p;
    const n = { type: 'text', text: '' };
    reply.parts.push(n);
    return n;
  };
  // the agent hears about commands that were run directly, so "play the next one" still makes sense
  const notes = ag.quickNotes?.splice(0).map((n) => `(Earlier, handled directly without you: "${n.text}" → ${n.did})`).join('\n');
  const send = () => sess.send((notes ? notes + '\n' : '') + (voice ? `${voicePrefix()} ${text}` : text), {
    onText: (d) => { lastText().text += d; if (speakIt) ag.speaker.push(d); ctx.render(); },
    onTool: (t) => {
      if (t.phase === 'start') {
        if (speakIt) ag.speaker.flush();
        reply.parts.push({ type: 'tool', id: t.id, name: t.name, input: t.input, status: 'running', at: Date.now() });
      } else {
        const p = reply.parts.find((x) => x.type === 'tool' && x.id === t.id);
        if (p) { p.result = t.text; p.ms = Date.now() - p.at; p.status = !t.ok ? 'error' : /^The user declined/.test(t.text || '') ? 'denied' : 'ok'; }
      }
      ctx.render();
    },
    onDone: (info) => {
      reply.streaming = false;
      if (speakIt) ag.speaker.flush();
      if (voice && speakIt) followUpAfterSpeech(ag);
      const bits = [];
      if (info?.note) bits.push(info.note);
      if (info?.cost) bits.push(`$${info.cost.toFixed(4)}`);
      if (info?.ms) bits.push(`${(info.ms / 1000).toFixed(1)}s`);
      reply.meta = bits.join(' · ');
      ctx.render();
    },
    onError: (err) => {
      reply.streaming = false;
      if (!reply.parts.length) ag.log.splice(ag.log.indexOf(reply), 1);
      ag.log.push({ role: 'system', text: `Error: ${err.message}`, error: true });
      if (speakIt) ag.speaker.say('Sorry, something went wrong.');
      ctx.render();
    },
  }, voice ? { model: ag.voiceModel, effort: ag.voiceEffort } : {});

  // common commands (open a folder/app/site, play, search, volume, music, time): run directly, no AI round trip
  const t0 = Date.now();
  quickAnswer(text).then((q) => {
    if (!q) return send();
    if (q.call) reply.parts.push({ type: 'tool', id: 'quick', name: q.call.name, input: q.call.input, status: 'ok', result: q.detail, at: t0, ms: Date.now() - t0 });
    reply.parts.push({ type: 'text', text: q.text });
    reply.streaming = false;
    reply.meta = `instant · ${((Date.now() - t0) / 1000).toFixed(1)}s`;
    (ag.quickNotes ||= []).push({ text, did: q.detail || q.text });
    if (speakIt) ag.speaker.say(q.text);
    if (voice && speakIt) followUpAfterSpeech(ag);
    ctx.render();
  }, () => send());
}

// a spoken answer: once it has been read out, "hey Jarvis" listens for a follow-up without the wake word
function followUpAfterSpeech(ag) {
  const turn = ag.log.length;
  const t = setInterval(() => {
    if (ag.speaker.speaking) return;
    clearInterval(t);
    if (ag.log.length === turn && !ag.session.busy) openFollowUp();
  }, 150);
}

export function agentKey(k, S, ctx) {
  const ag = S.assistant;
  const v = ag.voice;
  const page = Math.max(1, (process.stdout.rows || 24) - 10);

  // while listening: Enter/Space finish now, Esc throws it away
  if (v.state === 'listening' || v.state === 'starting') {
    if (k === '\r' || k === ' ') v.handle?.stop();
    else if (k === '\x1b') stopVoice(S);
    return true;
  }
  switch (k) {
    case '\r': if (!ag.session.busy) { const t = ag.input; ag.input = ''; submit(S, ctx, t); } return true;
    case ' ':
      if (!ag.input && !ag.session.busy) { startVoice(S, ctx); return true; }
      ag.input += ' ';
      return true;
    case '\x7f': case '\b': ag.input = [...ag.input].slice(0, -1).join(''); return true;
    case '\x15': ag.input = ''; return true;
    case '\x1b':
      if (ag.speaker.speaking) ag.speaker.stop();
      else if (ag.session.busy) ag.session.cancel?.();
      return true;
    case '\x1b[A': case '\x1bOA': ag.scroll += 1; return true;
    case '\x1b[B': case '\x1bOB': ag.scroll = Math.max(0, ag.scroll - 1); return true;
    case '\x1b[5~': ag.scroll += page; return true;
    case '\x1b[6~': ag.scroll = Math.max(0, ag.scroll - page); return true;
    default: {
      if (k.startsWith('\x1b')) return true; // other escape sequences
      if (/[\x00-\x08\x0b-\x1f]/.test(k.replace(/[\r\n]/g, ''))) return true;
      // typed or pasted text; a paste ending in Enter sends
      const sendAfter = /[\r\n]$/.test(k);
      ag.input += k.replace(/[\r\n]+$/, '').replace(/[\r\n]+/g, ' ');
      if (sendAfter && !ag.session.busy) { const t = ag.input; ag.input = ''; submit(S, ctx, t); }
      return true;
    }
  }
}

export const agentKeys = [['Enter', 'send'], ['Space', 'talk'], ['Esc', 'cancel / stop voice'], ['↑↓', 'scroll'], ['/help', 'commands']];

// ---------- side panel ----------
const spin = () => SPIN[Math.floor(Date.now() / 100) % SPIN.length];
const clock = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });

function toolParts(ag) {
  const out = [];
  for (const m of ag.log) if (m.role === 'assistant') for (const p of m.parts) if (p.type === 'tool') out.push(p);
  return out;
}

function statusLines(S, inner) {
  const ag = S.assistant, sess = ag.session, v = ag.voice;
  const tools = toolParts(ag);
  const running = tools.findLast((p) => p.status === 'running');
  let state;
  if (S.confirm?.agent) state = C.warning('? Waiting for your approval');
  else if (v.state === 'listening' || v.state === 'starting' || v.remote) state = C.critical('● Listening');
  else if (v.state === 'building') state = C.claude(`${spin()} Setting up voice`);
  else if (sess.busy) state = C.claude(`${spin()} ${running ? `Running ${running.name}` : 'Thinking'}`);
  else if (ag.speaker.speaking) state = C.claude('◉ Speaking');
  else state = C.good('● Ready');
  const lines = [state];
  if (S.confirm?.agent) lines.push(...wrapText(S.confirm.text.replace(/^Allow agent: /, ''), inner).slice(0, 2).map(C.warning), C.dim('y allow · a always · n deny'));
  const turns = ag.log.filter((m) => m.role === 'user').length;
  const denied = tools.filter((p) => p.status === 'denied').length;
  lines.push(lr(C.dim('Model'), ell(sess.model.replace(/^claude-/, ''), inner - 8), inner));
  lines.push(lr(C.dim('Via'), sess.backend === 'api' ? 'Anthropic API' : 'Claude Code login', inner));
  lines.push(lr(C.dim('Session'), `${turns} asks · ${tools.length} steps${denied ? ` · ${denied} declined` : ''}`, inner));
  if (sess.totalCost) lines.push(lr(C.dim('Cost'), `$${sess.totalCost.toFixed(3)}`, inner));
  lines.push(lr(C.dim('Voice'), `speak ${ag.speak}${v.state === 'idle' ? '' : ` · mic ${v.state}`}`, inner));
  if (S.wake?.installed) lines.push(lr(C.dim('Wake'), S.wake.running ? C.good(`"${S.wake.phrase}"`) : C.warning('listener stopped'), inner));
  if (S.agentAllow?.size) lines.push(...wrapText(`${C.dim('Always allowed:')} ${[...S.agentAllow].join(', ')}`, inner));
  return lines;
}

function activityLines(S, inner, max) {
  const tools = toolParts(S.assistant).slice(-max).reverse();
  if (!tools.length) return [C.dim('Nothing yet. Steps the agent'), C.dim('takes show up here.')];
  return tools.map((p) => {
    const icon = p.status === 'running' ? C.claude(spin()) : p.status === 'ok' ? C.good('✓') : p.status === 'denied' ? C.warning('✕') : C.critical('✕');
    const name = ACTIONS.has(p.name) ? C.orange(p.name) : EFFECTS.has(p.name) ? p.name : C.dim(p.name);
    const arg = argText(p.input).replace(/^\w+=/, '').replace(/^"|"$/g, '');
    const head = `${C.dim(clock(p.at || Date.now()))} ${icon} ${name}`;
    return head + ' ' + C.dim(ell(arg, Math.max(0, inner - vlen(head) - 1)));
  });
}

function macLines(S, inner) {
  const f = S.fast, sl = S.slow, rules = S.cfg?.rules || {};
  const lines = [];
  const bar = (label, pct, lvl, right) => `${C.dim(label.padEnd(5))}${gauge(pct, Math.max(4, inner - 11), levelColor(lvl))} ${padL(right ?? fmtPct(pct), 5)}`;
  if (f) {
    const cpuTh = rules.cpu?.threshold ?? 90;
    lines.push(bar('CPU', f.cpu.total, level(f.cpu.total, cpuTh - 20, cpuTh)));
    const m = f.mem, memPct = m.pressure ?? (m.used / m.total) * 100, memTh = rules.memory?.threshold ?? 85;
    lines.push(bar('Mem', (m.used / m.total) * 100, level(memPct, memTh - 20, memTh)));
  }
  const d = sl?.disks?.[0];
  if (d) { const th = rules.disk?.threshold ?? 90; lines.push(bar('Disk', d.pct, level(d.pct, th - 10, th))); }
  const b = sl?.battery;
  if (b) lines.push(bar('Batt', b.percent, b.percent <= 10 ? 'critical' : b.percent <= 20 ? 'warning' : 'good', `${b.charging ? '+' : ''}${b.percent}%`));
  if (f || d) lines.push(lr(C.dim('Free'), [f && `${fmtMem(f.mem.available)} RAM`, d && `${fmtSize(d.available)} disk`].filter(Boolean).join(' · '), inner));
  if (f) lines.push(lr(C.dim('Net'), `↓ ${fmtRate(f.net.rx)}  ↑ ${fmtRate(f.net.tx)}`, inner));
  if (sl) lines.push(lr(C.dim('Wi-Fi'), sl.wifi ? ell(sl.wifi.ssid || 'hidden', inner - 8) : C.dim('off'), inner));
  // alerts, apps, containers, remote access
  const al = S.agent?.data?.alerts;
  if (!S.agent?.running) lines.push(lr(C.dim('Alerts'), C.warning('agent off'), inner));
  else if (al?.active?.length) for (const a of al.active.slice(0, 2)) lines.push(C.critical('▲ ') + ell(a.title, inner - 2));
  else lines.push(lr(C.dim('Alerts'), al?.snoozedUntil ? C.warning(`snoozed to ${fmtTime(al.snoozedUntil).slice(0, 5)}`) : C.good('all clear'), inner));
  const pm = pm2Summary(S.pm2);
  if (pm) lines.push(lr(C.dim('PM2'), /errored/.test(pm) ? C.critical(pm) : pm, inner));
  const dk = S.docker?.containers?.length ? dockerSummary(S.docker) : '';
  if (dk) lines.push(lr(C.dim('Docker'), ell(dk, inner - 8), inner));
  const r = S.remote;
  const remote = r ? r.services.reduce((a, s) => a + s.sessions.length, 0) + r.remoteLogins.length : 0;
  if (remote) lines.push(lr(C.dim('Remote'), C.warning(`${remote} session${remote > 1 ? 's' : ''}`), inner));
  if (f?.uptime) lines.push(lr(C.dim('Up'), fmtDuration(f.uptime), inner));
  return lines;
}

function renderSide(W, H, S) {
  const inner = W - 4;
  const status = statusLines(S, inner);
  let mac = macLines(S, inner);
  // Status and This Mac keep their size; Activity takes what is left (at least 3 rows)
  const room = H - (status.length + 2) - 2 - 3;
  if (mac.length > room) mac = mac.slice(0, Math.max(0, room));
  const actH = H - (status.length + 2) - (mac.length ? mac.length + 2 : 0);
  const tools = toolParts(S.assistant);
  return [
    ...box('Status', W, status.length + 2, status),
    ...box('Activity', W, actH, activityLines(S, inner, actH - 2), tools.length ? C.dim(`${tools.length} steps`) : ''),
    ...(mac.length ? box('This Mac', W, mac.length + 2, mac) : []),
  ];
}
