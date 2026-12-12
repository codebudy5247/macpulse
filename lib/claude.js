// Claude Code monitoring: running sessions and token usage from local transcripts.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { sh } from './collector.js';
import { PATHS } from './config.js';

const PROJECTS = path.join(os.homedir(), '.claude', 'projects');
const CHAT_DIR = path.join(PATHS.appDir, 'chat');
const WINDOW_DAYS = 30;

// ---------- pricing (USD per million tokens, Anthropic API list prices) ----------
// Used for an API-equivalent cost estimate. On a Claude subscription you don't pay per token.
// [input, output, cache read]; cache writes are 1.25× input (5 min) or 2× input (1 h).
const PRICES = [
  ['fable-5-2', 8, 40, 0.2], ['mythos-5-2', 8, 40, 0.2],
  ['fable-5-1', 10, 50, 1], ['mythos-5-1', 10, 50, 1], ['fable-5', 10, 50, 1], ['mythos-5', 10, 50, 1],
  ['opus-5-5', 4, 20, 0.2],
  ['opus-5', 5, 25, 0.5], ['opus-4-8', 5, 25, 0.5], ['opus-4-7', 5, 25, 0.5], ['opus-4-6', 5, 25, 0.5], ['opus-4-5', 5, 25, 0.5],
  ['opus-4', 15, 75, 1.5],
  ['sonnet-5-5', 2, 10, 0.1], ['sonnet-5', 2, 10, 0.2],
  ['sonnet-4', 3, 15, 0.3], ['sonnet-3', 3, 15, 0.3],
  ['haiku-5-5', 0.1, 0.5, 0.01], ['haiku-4-5', 1, 5, 0.1], ['haiku-3-5', 0.8, 4, 0.08],
];
function priceFor(model) {
  const p = PRICES.find(([k]) => model.includes(k));
  return p ? { input: p[1], output: p[2], cacheRead: p[3] } : null;
}
export function costOf(e) {
  const p = priceFor(e.model);
  if (!p) return null;
  return (e.in * p.input + e.out * p.output + e.cr * p.cacheRead + e.cw5 * p.input * 1.25 + e.cw1h * p.input * 2) / 1e6;
}
export const shortModel = (m) => m.replace(/^claude-/, '').replace(/-\d{8}$/, '');

// ---------- usage index (incremental) ----------
const files = new Map();   // file -> { offset, partial }
const seen = new Set();    // message id + request id (a message can span several lines)
const entries = [];        // { t, model, in, out, cr, cw5, cw1h, project, session }
const titles = new Map();  // sessionId -> title
const sessionFile = new Map(); // sessionId -> transcript path
const sessionRoot = new Map(); // sessionId -> folder the session started in
let scanning = null;
let lastScan = 0;

async function listTranscripts() {
  const cutoff = Date.now() - WINDOW_DAYS * 86400_000;
  const out = [];
  async function walk(dir, depth) {
    let items;
    try { items = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const it of items) {
      const p = path.join(dir, it.name);
      if (it.isDirectory() && depth < 3) await walk(p, depth + 1);
      else if (it.name.endsWith('.jsonl')) {
        try {
          const st = await fsp.stat(p);
          if (st.mtimeMs >= cutoff) out.push({ path: p, size: st.size, mtime: st.mtimeMs });
        } catch {}
      }
    }
  }
  await walk(PROJECTS, 0);
  return out;
}

function ingestLine(line, file) {
  if (line.includes('"ai-title"')) {
    try { const d = JSON.parse(line); if (d.aiTitle) titles.set(d.sessionId, d.aiTitle); } catch {}
    return;
  }
  if (!line.includes('"usage"') || !line.includes('"assistant"')) return;
  let d;
  try { d = JSON.parse(line); } catch { return; }
  if (d.type !== 'assistant' || !d.message?.usage) return;
  const model = d.message.model || '';
  if (!model || model === '<synthetic>') return;
  const key = `${d.message.id}:${d.requestId || ''}`;
  if (seen.has(key)) return;
  seen.add(key);
  const u = d.message.usage;
  const cw1h = u.cache_creation?.ephemeral_1h_input_tokens || 0;
  const cwTotal = u.cache_creation_input_tokens || 0;
  if (d.sessionId && !sessionFile.has(d.sessionId) && !file.includes('/subagents/')) sessionFile.set(d.sessionId, file);
  if (d.sessionId && d.cwd && !sessionRoot.has(d.sessionId)) sessionRoot.set(d.sessionId, d.cwd);
  entries.push({
    t: Date.parse(d.timestamp) || 0,
    model,
    in: u.input_tokens || 0,
    out: u.output_tokens || 0,
    cr: u.cache_read_input_tokens || 0,
    cw1h,
    cw5: Math.max(0, cwTotal - cw1h),
    project: d.cwd || '',
    session: d.sessionId || '',
  });
}

async function readNew(f) {
  const st = files.get(f.path) || { offset: 0, partial: '' };
  if (f.size < st.offset) { st.offset = 0; st.partial = ''; } // file was rewritten
  if (f.size === st.offset) return;
  const fh = await fsp.open(f.path, 'r');
  try {
    const len = f.size - st.offset;
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, st.offset);
    const text = st.partial + buf.toString('utf8');
    const lines = text.split('\n');
    st.partial = lines.pop();
    for (const line of lines) ingestLine(line, f.path);
    st.offset = f.size;
    files.set(f.path, st);
  } finally {
    await fh.close();
  }
}

// Refresh the index (only new bytes are read). Safe to call often.
export function refreshUsage() {
  if (scanning) return scanning;
  scanning = (async () => {
    const list = await listTranscripts();
    for (const f of list) {
      await readNew(f);
      await new Promise((r) => setImmediate(r)); // keep the UI responsive during the first scan
    }
    lastScan = Date.now();
  })().finally(() => { scanning = null; });
  return scanning;
}
export const usageReady = () => lastScan > 0;

const startOfDay = (t = Date.now()) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };

function sum(list) {
  const s = { in: 0, out: 0, cr: 0, cw: 0, cost: 0, msgs: list.length, unpriced: 0 };
  for (const e of list) {
    s.in += e.in; s.out += e.out; s.cr += e.cr; s.cw += e.cw5 + e.cw1h;
    const c = costOf(e);
    if (c == null) s.unpriced++; else s.cost += c;
  }
  s.total = s.in + s.out + s.cr + s.cw;
  return s;
}

function groupBy(list, keyFn) {
  const m = new Map();
  for (const e of list) { const k = keyFn(e); if (!m.has(k)) m.set(k, []); m.get(k).push(e); }
  return [...m.entries()].map(([k, l]) => ({ key: k, ...sum(l), last: Math.max(...l.map((e) => e.t)) })).sort((a, b) => b.cost - a.cost);
}

export function usageSummary() {
  const now = Date.now();
  const today = startOfDay(now);
  const day = entries.filter((e) => e.t >= today);
  const week = entries.filter((e) => e.t >= today - 6 * 86400_000);
  const month = entries.filter((e) => e.t >= now - WINDOW_DAYS * 86400_000);

  // hourly output tokens today, and daily cost for the last 14 days
  const hourly = Array(24).fill(0);
  for (const e of day) hourly[new Date(e.t).getHours()] += e.out;
  const daily = [];
  for (let i = 13; i >= 0; i--) {
    const from = today - i * 86400_000, to = from + 86400_000;
    daily.push({ day: from, ...sum(entries.filter((e) => e.t >= from && e.t < to)) });
  }
  const projectName = (p) => (p === CHAT_DIR ? 'pcmon chat' : p.replace(os.homedir(), '~'));
  return {
    today: sum(day),
    week: sum(week),
    month: sum(month),
    hourly,
    daily,
    byModel: groupBy(week, (e) => shortModel(e.model)),
    byProject: groupBy(week, (e) => projectName(sessionRoot.get(e.session) || e.project)),
    sessionsToday: new Set(day.map((e) => e.session)).size,
    sessionsWeek: new Set(week.map((e) => e.session)).size,
    files: files.size,
  };
}

// ---------- running sessions ----------

function sessionUsage(sessionId) {
  if (!sessionId) return null;
  const list = entries.filter((e) => e.session === sessionId);
  return list.length ? { ...sum(list), model: shortModel(list[list.length - 1].model), last: list[list.length - 1].t } : null;
}

function latestTranscriptFor(cwd) {
  const dir = path.join(PROJECTS, cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  try {
    const best = fs.readdirSync(dir)
      .filter((f) => f.endsWith('.jsonl'))
      .map((f) => ({ f, m: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.m - a.m)[0];
    return best ? path.basename(best.f, '.jsonl') : null;
  } catch {
    return null;
  }
}

export async function runningSessions() {
  const out = await sh('ps', ['-axo', 'pid=,ppid=,etime=,%cpu=,rss=,tty=,comm=']);
  const procs = [];
  for (const line of out.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(.+)$/);
    if (!m || path.basename(m[7]) !== 'claude') continue;
    procs.push({ pid: Number(m[1]), ppid: Number(m[2]), etime: m[3], cpu: Number(m[4]), rss: Number(m[5]) * 1024, tty: m[6], exe: m[7] });
  }
  if (!procs.length) return [];
  const pids = procs.map((p) => p.pid).join(',');
  const [argsOut, cwdOut] = await Promise.all([
    sh('ps', ['-o', 'pid=,args=', '-p', pids]),
    sh('lsof', ['-a', '-d', 'cwd', '-Fn', '-p', pids]),
  ]);
  const args = new Map();
  for (const l of argsOut.split('\n')) { const m = l.trim().match(/^(\d+)\s+(.*)$/); if (m) args.set(Number(m[1]), m[2]); }
  const cwds = new Map();
  let cur = 0;
  for (const l of cwdOut.split('\n')) {
    if (l[0] === 'p') cur = Number(l.slice(1));
    else if (l[0] === 'n') cwds.set(cur, l.slice(1));
  }
  return procs.map((p) => {
    const a = args.get(p.pid) || '';
    const cwd = cwds.get(p.pid) || '';
    const sessionId = a.match(/--(?:resume|session-id)[= ]([0-9a-f-]{36})/)?.[1] || (cwd ? latestTranscriptFor(cwd) : null);
    const source = cwd === CHAT_DIR ? 'pcmon chat'
      : p.tty !== '??' ? `terminal ${p.tty}`
      : /Claude\.app|Application Support\/Claude/.test(p.exe) ? 'Claude app'
      : a.includes(' -p ') || a.includes('--print') ? 'headless' : 'background';
    const model = a.match(/--model[= ](\S+)/)?.[1];
    return {
      ...p,
      cwd: cwd.replace(os.homedir(), '~'),
      source,
      sessionId,
      title: sessionId ? titles.get(sessionId) : null,
      model: model ? shortModel(model) : null,
      usage: sessionUsage(sessionId),
    };
  }).sort((a, b) => b.cpu - a.cpu);
}

export { CHAT_DIR };
