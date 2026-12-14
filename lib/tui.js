// Full-screen terminal dashboard.
import fs from 'node:fs';
import { prime, sampleFast, sampleProcs, sampleSlow, sampleStatic } from './collector.js';
import { loadConfig, PATHS, readJSON, writeJSON } from './config.js';
import { readRecentAlerts } from './alerts.js';
import { fmtPct, fmtMem, fmtSize, fmtRate, fmtDuration, fmtTime, fmtBytes, level } from './format.js';

import { bold, inverse, highlight, onBg, vbars, C, STATUS, levelColor, vlen, trunc, pad, padL, lr, ell, box, hjoin, gauge, braille, niceMax } from './ui/term.js';
import { sampleRemote, samplePm2, sampleDocker, sampleDockerStats, dockerLogs } from './sources.js';
import { refreshUsage, usageSummary, runningSessions } from './claude.js';
import { renderNetwork, networkKey, networkKeys, remoteLines } from './ui/tab-network.js';
import { renderPm2, pm2Key, pm2Keys, pm2Lines, pm2Summary } from './ui/tab-pm2.js';
import { renderClaude, claudeKeys } from './ui/tab-claude.js';
import { renderDocker, dockerKey, dockerKeys, dockerLines, dockerSummary } from './ui/tab-docker.js';
import path from 'node:path';
import { initAgent, renderAgent, agentKey, agentKeys, stopVoice, voiceRequest } from './ui/tab-agent.js';
import { openInbox, bringTerminalForward, wakeState } from './wake.js';
import { wakePhraseFor } from './wakeword.js';
import { closeApprovalSocket } from './assistant.js';


// ---------- state ----------
const S = {
  info: null, fast: null, procs: null, slow: null,
  hist: { cpu: [], rx: [], tx: [], read: [], write: [], gpu: [] },
  paused: false,
  sort: { key: 'cpu', dir: -1 },
  filter: '', filtering: false,
  sel: 0, selPid: null, offset: 0, picked: false,
  confirm: null, flash: null,
  help: false,
  cfg: loadConfig(),
  tab: 0,
  remote: null, pm2: null,
  docker: null, dockerStats: null, dockerAt: 0, dockerLog: null,
  claudeUsage: null, claudeSessions: null,
};
const HMAX = 600;
const pushHist = (k, v) => { const a = S.hist[k]; a.push(v); if (a.length > HMAX) a.shift(); };

// ---------- panels ----------
function cpuPanel(w, h) {
  const f = S.fast;
  const inner = w - 4;
  const th = S.cfg.rules.cpu?.threshold ?? 90;
  if (!f) return box('CPU', w, h, ['Sampling…']);
  const lvl = level(f.cpu.total, th - 15, th);
  const head = lr(
    `${bold(levelColor(lvl)(fmtPct(f.cpu.total)))}  ${C.dim('user')} ${fmtPct(f.cpu.user)}  ${C.dim('sys')} ${fmtPct(f.cpu.system)}${lvl !== 'good' ? '  ' + STATUS[lvl]() : ''}`,
    C.dim(`load ${f.cpu.loadavg.map((x) => x.toFixed(2)).join(' ')}`),
    inner,
  );
  const ch = h - 3;
  const axisW = 5;
  const chart = braille(S.hist.cpu, inner - axisW, ch, 100).map((l, i) => {
    const label = i === 0 ? '100%' : i === ch - 1 ? '  0%' : i === Math.floor((ch - 1) / 2) ? ' 50%' : '';
    return C.dim(padL(label, axisW - 1)) + ' ' + C.blue(l);
  });
  return box('CPU', w, h, [head, ...chart], C.dim(`last ${fmtDuration(Math.max(1, Math.min(S.hist.cpu.length, (inner - axisW) * 2)))}`));
}

function coresPanel(w, h) {
  const f = S.fast;
  const inner = w - 4;
  if (!f) return box('Cores', w, h, []);
  const eCount = S.info?.cpu.efficiencyCores || 0;
  const rows = h - 2;
  const n = f.cpu.cores.length;
  const ncols = Math.ceil(n / rows);
  const colW = Math.floor((inner - (ncols - 1) * 2) / ncols);
  const cell = (i) => {
    const isE = i < eCount; // Apple Silicon numbers efficiency cores first
    const label = eCount ? (isE ? `E${i + 1}` : `P${i - eCount + 1}`) : String(i + 1);
    const v = f.cpu.cores[i];
    const barW = Math.max(3, colW - 3 - 5);
    return pad(C.dim(label.padEnd(3)) + gauge(v, barW, isE ? C.aqua : C.blue) + padL(fmtPct(v), 5), colW);
  };
  const lines = [];
  for (let r = 0; r < rows; r++) {
    const parts = [];
    for (let c = 0; c < ncols; c++) { const i = c * rows + r; if (i < n) parts.push(cell(i)); }
    lines.push(parts.join('  '));
  }
  const sub = eCount ? `${S.info.cpu.performanceCores}P + ${eCount}E` : `${n} cores`;
  return box('Cores', w, h, lines, C.dim(sub));
}

const MEM_SEGS = [
  { key: 'app', label: 'App', color: C.blue },
  { key: 'wired', label: 'Wired', color: C.orange },
  { key: 'compressed', label: 'Compr', color: C.aqua },
  { key: 'cached', label: 'Cache', color: C.yellow },
  { key: 'free', label: 'Free', color: C.track },
];
function memPanel(w, h) {
  const f = S.fast;
  const inner = w - 4;
  if (!f) return box('Memory', w, h, []);
  const m = f.mem;
  const lines = [];
  lines.push(lr(`${bold(fmtMem(m.used))} ${C.dim('of')} ${fmtMem(m.total)}`, C.dim(`${fmtMem(m.available)} available`), inner));
  const b = m.breakdown;
  let legend = [];
  if (b) {
    const total = MEM_SEGS.reduce((s, x) => s + b[x.key], 0) || 1;
    // largest-remainder allocation so the bar is exactly `inner` wide
    const raw = MEM_SEGS.map((x) => (b[x.key] / total) * inner);
    const cells = raw.map(Math.floor);
    let left = inner - cells.reduce((a, c) => a + c, 0);
    raw.map((r, i) => [r - Math.floor(r), i]).sort((a, z) => z[0] - a[0]).forEach(([, i]) => { if (left-- > 0) cells[i]++; });
    lines.push(MEM_SEGS.map((x, i) => x.color('█'.repeat(cells[i]))).join(''));
    const items = MEM_SEGS.map((x) => `${x.color('■')} ${C.dim(x.label)} ${fmtBytes(b[x.key], 1024, 1).replace(/ ([KMGT])?B$/, '$1')}`);
    // wrap legend items onto as many lines as needed
    let line = '';
    for (const it of items) {
      if (line && vlen(line) + 2 + vlen(it) > inner) { legend.push(line); line = it; }
      else line = line ? `${line}  ${it}` : it;
    }
    if (line) legend.push(line);
  }
  const gauges = [];
  const gw = Math.max(6, inner - 9 - 22);
  const th = S.cfg.rules.memory?.threshold ?? 85;
  if (m.pressure != null) {
    const lvl = level(m.pressure, th - 20, th);
    gauges.push(`${C.dim('Pressure'.padEnd(9))}${gauge(m.pressure, gw, levelColor(lvl))} ${padL(fmtPct(m.pressure), 4)} ${lvl === 'good' ? STATUS.good() : STATUS[lvl]()}`);
  }
  if (m.swapTotal) {
    gauges.push(`${C.dim('Swap'.padEnd(9))}${gauge((m.swapUsed / m.swapTotal) * 100, gw, C.blue)} ${fmtMem(m.swapUsed)} ${C.dim('/')} ${fmtMem(m.swapTotal)}`);
  }
  // pressure and swap matter more than the legend when space is tight
  const room = h - 2 - lines.length - gauges.length;
  lines.push(...(legend.length <= room ? legend : legend.slice(0, Math.max(0, room))), ...gauges);
  return box('Memory', w, h, lines);
}

function ioPanel(title, w, h, upKey, downKey, upLabel, downLabel, upVal, downVal, floor) {
  const inner = w - 4;
  const ch = h - 3;
  const up = Math.ceil(ch / 2), down = ch - up;
  const visible = inner * 2;
  const max = niceMax(Math.max(...S.hist[upKey].slice(-visible), ...S.hist[downKey].slice(-visible), 0) * 1.1, floor);
  const head = lr(`${C.blue('▲')} ${upLabel} ${bold(fmtRate(upVal))}  ${C.orange('▼')} ${downLabel} ${bold(fmtRate(downVal))}`, C.dim(`max ${fmtRate(max)}`), inner);
  const lines = [
    head,
    ...braille(S.hist[upKey], inner, up, max).map(C.blue),
    ...braille(S.hist[downKey], inner, down, max, { fromTop: true }).map(C.orange),
  ];
  return box(title, w, h, lines);
}
const netPanel = (w, h) => ioPanel('Network', w, h, 'rx', 'tx', 'down', 'up', S.fast?.net.rx, S.fast?.net.tx, 10_000);
const diskPanel = (w, h) => ioPanel('Disk I/O', w, h, 'read', 'write', 'read', 'write', S.fast?.disk.read, S.fast?.disk.write, 100_000);

function sortedProcs() {
  if (!S.procs) return [];
  const q = S.filter.toLowerCase();
  let rows = S.procs.list;
  if (q) rows = rows.filter((r) => r.name.toLowerCase().includes(q) || String(r.pid).includes(q) || (r.user || '').toLowerCase().includes(q));
  const { key, dir } = S.sort;
  return [...rows].sort((a, b) => {
    const x = a[key], y = b[key];
    return (typeof x === 'string' ? x.localeCompare(y) : x - y) * dir;
  });
}

function procPanel(w, h) {
  const inner = w - 4;
  const rows = sortedProcs();
  const body = h - 3;
  // keep the selection on the same process across refreshes
  if (S.picked && S.selPid != null) {
    const i = rows.findIndex((r) => r.pid === S.selPid);
    if (i >= 0) S.sel = i;
  }
  S.sel = Math.max(0, Math.min(S.sel, rows.length - 1));
  S.selPid = rows[S.sel]?.pid ?? null;
  if (S.sel < S.offset) S.offset = S.sel;
  if (S.sel >= S.offset + body) S.offset = S.sel - body + 1;
  S.offset = Math.max(0, Math.min(S.offset, Math.max(0, rows.length - body)));

  const showUser = inner >= 70;
  const showBar = inner >= 56;
  const userW = showUser ? 14 : 0;
  const barW = showBar ? 10 : 0;
  const fixed = 7 + 7 + (showBar ? barW + 1 : 0) + 10 + (showUser ? userW + 1 : 0) + 1;
  const nameW = Math.max(8, inner - fixed);
  const arrow = (k) => (S.sort.key === k ? (S.sort.dir === -1 ? '↓' : '↑') : '');
  const header = C.dim(
    padL('PID' + arrow('pid'), 6) + ' ' + pad(' NAME' + arrow('name'), nameW + 1) + padL('CPU%' + arrow('cpu'), 7) +
      (showBar ? ' '.repeat(barW + 1) : '') + padL('MEM' + arrow('rss'), 10) + (showUser ? '  ' + pad('USER' + arrow('user'), userW - 1) : ''),
  );
  const lines = [header];
  const maxCpu = Math.max(100, ...rows.map((r) => r.cpu));
  for (let i = S.offset; i < Math.min(rows.length, S.offset + body); i++) {
    const r = rows[i];
    const selected = i === S.sel;
    const cpuTxt = padL(r.cpu.toFixed(1), 7);
    const plain = (bar) =>
      padL(String(r.pid), 6) + '  ' + pad(ell(r.name, nameW), nameW) + cpuTxt + (showBar ? ' ' + bar : '') +
      padL(fmtMem(r.rss), 10) + (showUser ? '  ' + pad(ell(r.user || '', userW - 1), userW - 1) : '');
    if (selected) {
      lines.push(highlight(pad(plain(' '.repeat(barW)), inner)));
    } else {
      const lvl = level(r.cpu, 50, 90);
      lines.push(plain(gauge((r.cpu / maxCpu) * 100, barW, lvl === 'good' ? C.blue : levelColor(lvl))));
    }
  }
  if (!rows.length) lines.push(C.dim(S.procs ? '  No matching processes' : '  Loading processes…'));
  const sortName = { cpu: 'CPU', rss: 'memory', pid: 'PID', name: 'name', user: 'user' }[S.sort.key];
  const title = S.procs ? `Processes ${C.dim(`${S.procs.all} total · ${S.procs.running} running`)}` : 'Processes';
  const right = S.filter || S.filtering ? `filter: ${S.filter}${S.filtering ? '▏' : ''}` : C.dim(`sorted by ${sortName}`);
  return box(title, w, h, lines, right);
}

function agentStatus() {
  try {
    const st = fs.statSync(PATHS.status);
    const data = readJSON(PATHS.status);
    const fresh = Date.now() - st.mtimeMs < Math.max(20_000, (data?.interval || 5) * 3000);
    return { running: fresh, data };
  } catch {
    return { running: false, data: null };
  }
}

function alertsLines(inner, max) {
  const ag = S.agent || { running: false };
  const lines = [];
  if (!ag.running) {
    lines.push(STATUS.warning('Agent not running'));
    lines.push(C.dim('Run `pcmon install` for alerts'));
  } else {
    const active = ag.data?.alerts?.active || [];
    const snooze = ag.data?.alerts?.snoozedUntil;
    if (snooze) lines.push(STATUS.warning(`Snoozed until ${fmtTime(snooze).slice(0, 5)}`));
    if (!active.length) lines.push(STATUS.good('All clear'));
    for (const a of active) lines.push(STATUS.critical(ell(a.title, inner - 10)) + C.dim(' ' + fmtDuration((Date.now() - a.since) / 1000)));
  }
  const recent = (S.recentAlerts || []).filter((e) => e.type === 'fired').slice(-Math.max(0, max - lines.length - 1)).reverse();
  if (recent.length) {
    lines.push(C.dim('Recent'));
    for (const e of recent) lines.push(`${C.dim(fmtTime(e.t).slice(0, 5))} ${ell(e.title, inner - 6)}`);
  }
  return lines.slice(0, max);
}

function sidePanels(w, h) {
  const inner = w - 4;
  const sl = S.slow, f = S.fast;
  const panels = [];

  // GPU
  if (f) {
    const g = f.gpu.utilization ?? 0;
    panels.push({
      title: 'GPU', right: C.dim(S.info?.gpu[0] ? `${S.info.gpu[0].cores || ''} cores` : ''),
      lines: [
        `${gauge(g, inner - 6, C.blue)} ${padL(fmtPct(g), 5)}`,
        C.blue(braille(S.hist.gpu, inner, 1, 100)[0]),
        C.dim(`memory in use ${fmtMem(f.gpu.memUsed)}`),
      ],
    });
  }
  // Storage
  if (sl) {
    const th = S.cfg.rules.disk?.threshold ?? 90;
    const lines = [];
    for (const d of sl.disks) {
      const lvl = level(d.pct, th - 10, th);
      lines.push(lr(ell(d.name, inner - 16), `${fmtSize(d.available)} free`, inner));
      lines.push(`${gauge(d.pct, inner - 6, levelColor(lvl))} ${padL(fmtPct(d.pct), 5)}`);
    }
    panels.push({ title: 'Storage', lines });
  }
  // Battery
  if (sl?.battery) {
    const b = sl.battery;
    const lvl = b.percent <= 10 ? 'critical' : b.percent <= 20 ? 'warning' : 'good';
    const state = b.charging ? 'charging' : b.ac ? 'on AC' : b.timeRemaining ? `${fmtDuration(b.timeRemaining * 60)} left` : 'on battery';
    panels.push({
      title: 'Battery',
      lines: [
        `${gauge(b.percent, inner - 6, levelColor(lvl))} ${padL(b.percent + '%', 5)}`,
        lr(state, C.dim(`health ${fmtPct(b.health)} · ${b.cycles} cycles`), inner),
      ],
    });
  }
  // Network
  if (sl) {
    const lines = [];
    if (sl.wifi) lines.push(lr(`Wi-Fi ${bold(ell(sl.wifi.ssid || 'hidden', inner - 22))}`, C.dim(`${sl.wifi.signal} dBm · ${sl.wifi.txRate} Mbps`), inner));
    for (const i of sl.interfaces) lines.push(lr(`${i.iface}${i.isDefault ? '*' : ''}`, C.dim(i.ip4), inner));
    panels.push({ title: 'Interfaces', lines });
  }

  // Alerts first, then as many other panels as fit; the last one stretches.
  const out = [];
  let remaining = h;
  const alertH = Math.min(remaining, Math.max(4, Math.min(8, h - panels.reduce((s, p) => s + p.lines.length + 2, 0))));
  const ag = alertsLines(inner, alertH - 2);
  out.push(...box('Alerts', w, alertH, ag));
  remaining -= alertH;
  for (let i = 0; i < panels.length; i++) {
    const p = panels[i];
    const need = p.lines.length + 2;
    if (need > remaining) break;
    const isLast = i === panels.length - 1 || panels[i + 1].lines.length + 2 > remaining - need;
    const ph = isLast ? remaining : need;
    out.push(...box(p.title, w, ph, p.lines, p.right || ''));
    remaining -= ph;
  }
  while (out.length < h) out.push(' '.repeat(w));
  return out.slice(0, h);
}


// ---------- overview-only panels ----------
function topProcsPanel(w, h) {
  const inner = w - 4;
  const rows = sortedProcs().slice(0, h - 3);
  const nameW = Math.max(8, inner - 6 - 7 - 9 - 2);
  const lines = [C.dim(padL('PID', 6) + '  ' + pad('NAME', nameW) + padL('CPU%', 7) + padL('MEM', 9))];
  for (const r of rows) {
    const lvl = level(r.cpu, 50, 90);
    const cpu = padL(r.cpu.toFixed(1), 7);
    lines.push(padL(String(r.pid), 6) + '  ' + pad(ell(r.name, nameW), nameW) + (lvl === 'good' ? cpu : levelColor(lvl)(cpu)) + padL(fmtMem(r.rss), 9));
  }
  if (!rows.length) lines.push(C.dim('Loading…'));
  const sortName = { cpu: 'CPU', rss: 'memory', pid: 'PID', name: 'name', user: 'user' }[S.sort.key];
  return box(`Top processes ${S.procs ? C.dim(`${S.procs.all}`) : ''}`, w, h, lines, C.dim(w >= 60 ? `by ${sortName} · tab 2 for all` : `by ${sortName}`));
}

function pm2Panel(w, h) {
  return box('PM2', w, h, pm2Lines(S.pm2, w - 4), C.dim(pm2Summary(S.pm2)));
}

function remotePanel(w, h) {
  return box('Remote connections', w, h, remoteLines(S.remote, w - 4), C.dim(w >= 60 ? 'tab 3 for details' : ''));
}

function dockerPanel(w, h) {
  return box('Docker', w, h, dockerLines(S.docker, w - 4), C.dim(dockerSummary(S.docker)));
}

// Stack panels vertically: each gets its minimum, then spare rows go to panels in order up to
// what they need; the last panel takes whatever is left. Clicking a panel opens its tab.
function stackPanels(x, y, w, h, list) {
  const items = [];
  let used = 0;
  for (const p of list) {
    if (used + p.min > h) break;
    items.push({ ...p, h: p.min });
    used += p.min;
  }
  if (!items.length) return Array(h).fill(' '.repeat(w));
  let spare = h - used;
  for (const it of items) {
    const add = Math.min(spare, Math.max(0, it.need - it.h));
    it.h += add; spare -= add;
  }
  items[items.length - 1].h += spare;
  const out = [];
  let yy = y;
  for (const it of items) {
    out.push(...it.draw(w, it.h));
    if (it.tab) S.hit(x, yy, w, it.h, goTab(it.tab));
    yy += it.h;
  }
  return out;
}

function middleStack(x, y, w, h, withSide) {
  const list = [
    { min: 3, need: (S.pm2?.apps?.length || 1) + 2, draw: pm2Panel, tab: 'PM2' },
    { min: 3, need: Math.min(10, (S.docker?.containers?.length || 1) + 2), draw: dockerPanel, tab: 'Docker' },
    { min: 4, need: (S.remote ? remoteLines(S.remote, w - 4).length : 1) + 2, draw: remotePanel, tab: 'Network' },
  ];
  // too short for all three: Docker gives way (its tab is one keypress away)
  if (h < 10) list.splice(1, 1);
  if (withSide) list.push({ min: 8, need: Infinity, draw: sidePanels });
  return stackPanels(x, y, w, h, list);
}

const tabIndex = (name) => TABS.findIndex((t) => t.name === name);
const goTab = (name, before) => () => { before?.(); switchTab(tabIndex(name)); };
const sortBy = (key) => () => { S.sort = { key, dir: key === 'name' || key === 'user' ? 1 : -1 }; S.sel = 0; S.selPid = null; S.offset = 0; S.picked = false; };

// ---------- tabs ----------
const TABS = [
  { name: 'Overview', render: overviewTab },
  { name: 'Processes', render: (W, H) => {
    const b = procPanel(W, H);
    S.hit(0, 2, W, H - 3, ({ y }) => { S.sel = S.offset + y; S.selPid = null; S.picked = true; });
    return b;
  } },
  { name: 'Network', render: (W, H) => renderNetwork(W, H, S, (w, h) => netPanel(w, h)), key: (k) => networkKey(k, S), keys: networkKeys },
  { name: 'PM2', render: (W, H) => renderPm2(W, H, S), key: (k) => pm2Key(k, S, ctx), keys: pm2Keys },
  { name: 'Docker', render: (W, H) => renderDocker(W, H, S), key: (k) => dockerKey(k, S, ctx), keys: dockerKeys },
  { name: 'Claude', render: (W, H) => renderClaude(W, H, S), key: (k) => (k === 'r' ? (scanClaude(true), true) : false), keys: claudeKeys },
  { name: 'Agent', render: (W, H) => renderAgent(W, H, S), key: (k) => agentKey(k, S, ctx), keys: agentKeys, typing: true },
];

function overviewTab(W, H) {
  const nCores = S.fast?.cpu.cores.length || 8;
  const hA = Math.max(6, Math.min(nCores + 2, Math.floor(H * 0.28)));
  const hB = Math.max(7, Math.min(8, Math.floor(H * 0.25)));
  const hC = H - hA - hB;
  const coresW = Math.min(40, Math.max(28, Math.floor(W * 0.28)));
  const rowA = hjoin(cpuPanel(W - coresW, hA), coresPanel(coresW, hA));
  S.hit(0, 0, W, hA, goTab('Processes', sortBy('cpu')));

  let rowB;
  const memW = W >= 110 ? Math.floor(W * 0.38) : Math.floor(W / 2);
  if (W >= 110) {
    const netW = Math.floor((W - memW) / 2);
    rowB = hjoin(memPanel(memW, hB), netPanel(netW, hB), diskPanel(W - memW - netW, hB));
  } else {
    rowB = hjoin(memPanel(memW, hB), netPanel(W - memW, hB));
  }
  S.hit(0, hA, memW, hB, goTab('Processes', sortBy('rss')));
  S.hit(memW, hA, W >= 110 ? Math.floor((W - memW) / 2) : W - memW, hB, goTab('Network'));

  const yC = hA + hB;
  const wide = W >= 150;
  const sideW = wide ? Math.min(44, Math.max(34, Math.floor(W * 0.24))) : 0;
  const procW = Math.floor((W - sideW) * 0.5);
  const procs = topProcsPanel(procW, hC);
  const shown = sortedProcs().slice(0, hC - 3);
  S.hit(0, yC, procW, hC, ({ y }) => {
    const r = shown[y - 2];
    if (r) { S.selPid = r.pid; S.picked = true; }
    switchTab(tabIndex('Processes'));
  });
  const mid = middleStack(procW, yC, W - sideW - procW, hC, !wide && W >= 110);
  const rowC = wide ? hjoin(procs, mid, sidePanels(sideW, hC)) : hjoin(procs, mid);
  return [...rowA, ...rowB, ...rowC];
}

const SHORT = { Overview: 'Home', Processes: 'Procs', Network: 'Net' };
const SPIN = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';

// small live status next to each tab name
function tabBadge(name) {
  switch (name) {
    case 'Overview': {
      const n = S.agent?.data?.alerts?.active?.length || 0;
      return n ? C.critical(`▲${n}`) : '';
    }
    case 'Network': {
      const r = S.remote;
      const n = r ? r.services.reduce((a, s) => a + s.sessions.length, 0) + r.remoteLogins.length : 0;
      return n ? C.warning(`●${n}`) : '';
    }
    case 'PM2': {
      const apps = S.pm2?.apps || [];
      if (!apps.length) return '';
      const on = apps.filter((a) => a.status === 'online').length;
      return on === apps.length ? C.good(`${on}/${apps.length}`) : C.critical(`${on}/${apps.length}`);
    }
    case 'Docker': {
      const cs = S.docker?.containers || [];
      if (!cs.length) return '';
      const up = cs.filter((c) => c.state === 'running').length;
      const bad = cs.some((c) => c.health === 'unhealthy' || c.state === 'restarting' || c.state === 'dead');
      return bad ? C.critical(`●${up}`) : C.dim(String(up));
    }
    case 'Claude': return S.claudeSessions?.length ? C.claude(String(S.claudeSessions.length)) : '';
    case 'Agent': {
      const a = S.assistant;
      if (!a) return '';
      if (a.voice.state === 'listening' || a.voice.state === 'starting') return C.critical('● mic');
      if (S.confirm?.agent) return C.warning('? approve');
      return a.session.busy || a.voice.state === 'building' ? C.claude(SPIN[Math.floor(Date.now() / 100) % SPIN.length]) : '';
    }
    default: return '';
  }
}

const TAB_ACTIVE = onBg('#338ced', '#ffffff');
function tabBar(W) {
  const hint = C.dim(TABS[S.tab].typing ? 'Tab ⇄ switch ' : `Tab ⇄ · 1-${TABS.length} `);
  const build = (short, badges) => TABS.map((t, i) => {
    const name = short ? SHORT[t.name] || t.name : t.name;
    let badge = badges ? tabBadge(t.name) : '';
    if (i === S.tab) badge = badge.replace(/\x1b\[[0-9;]*m/g, ''); // plain on the highlighted tab
    const body = ` ${i === S.tab ? bold(String(i + 1)) : C.dim(String(i + 1))} ${name}${badge ? ' ' + badge : ''} `;
    return i === S.tab ? TAB_ACTIVE(bold(body)) : body;
  });
  // shrink until it fits: full → short names → no badges
  let parts;
  for (const [short, badges] of [[false, true], [true, true], [true, false]]) {
    parts = build(short, badges);
    if (parts.reduce((a, p) => a + vlen(p), 0) + parts.length + 1 <= W) break;
  }
  let x = 1;
  parts.forEach((p, i) => { hits.push({ x, y: 1, w: vlen(p), h: 1, fn: () => switchTab(i) }); x += vlen(p) + 1; });
  const left = ' ' + parts.join(C.border('│'));
  return vlen(left) + vlen(hint) + 1 <= W ? lr(left, hint, W) : pad(left, W);
}

// ---------- frame ----------
function header(W) {
  const i = S.info;
  const left = ` ${bold(C.blue('pcmon'))}  ${i ? `${bold(i.hostname)} ${C.dim(`· ${i.cpu.brand} · ${i.os}`)}` : 'starting…'}`;
  const live = S.paused ? STATUS.warning('PAUSED') : STATUS.good('LIVE');
  const agent = S.agent?.running ? C.dim('agent ') + C.good('●') : C.dim('agent ') + C.dim('○');
  const right = `${S.fast ? C.dim('up ' + fmtDuration(S.fast.uptime)) : ''}  ${fmtTime(Date.now())}  ${live}  ${agent} `;
  // right side (clock, live state) wins; the machine description gets truncated
  return lr(trunc(left, Math.max(10, W - vlen(right) - 1)), right, W);
}

function footer(W) {
  if (S.confirm) return pad(onBg('#7a4a00', '#ffffff')(bold(` ${S.confirm.text} `)) + '  ' + C.dim(S.confirm.hint || 'y = yes · any other key = cancel'), W);
  if (S.flash && Date.now() < S.flash.until) return pad(onBg('#2d2d30', '#e0e0e0')(` ${S.flash.text} `), W);
  if (S.filtering) return pad(` ${bold('Filter:')} ${S.filter}▏   ${C.dim('enter apply · esc clear')}`, W);
  const k = (key, label) => `${bold(key)} ${C.dim(label)}`;
  const tab = TABS[S.tab];
  let keys;
  if (tab.typing) keys = [...tab.keys.map(([a, b]) => k(a, b)), k('ctrl-c', 'quit')];
  else if (S.tab <= 1) keys = [k('q', 'quit'), k('space', 'pause'), ...(S.tab === 1 ? [k('↑↓', 'select'), k('/', 'filter'), k('k', 'kill'), k('c m p n', 'sort')] : [k('click', 'open panel'), k('c m p n', 'sort')]), k('?', 'help')];
  else keys = [k('q', 'quit'), ...(tab.keys || []).map(([a, b]) => k(a, b)), k('?', 'help')];
  return pad(' ' + keys.join('   '), W);
}

function helpScreen(W, H) {
  const lines = [
    bold('pcmon — keys'), '',
    `${bold('Tab')} / ${bold('Shift-Tab')}  next / previous tab    ${bold('1-7')} jump to tab (not in Agent)`,
    `${bold('q')} / ctrl-c      quit (in Agent: ctrl-c)`,
    `${bold('space')}           pause / resume updates`,
    `${bold('mouse')}           click a tab, a row, or an Overview panel to open it · wheel scrolls`,
    `                hold ${bold('⌥ Option')} while dragging to select text (or set ui.mouse: false)`,
    '',
    bold('Processes'),
    `${bold('↑ ↓ PgUp PgDn g G')}  select    ${bold('c m p n u')}  sort by CPU / memory / PID / name / user`,
    `${bold('/')}  filter    ${bold('esc')}  clear filter    ${bold('k')}  kill selected (asks first)`,
    '',
    bold('Network'), `${bold('↑ ↓')}  scroll connections`,
    bold('PM2'), `${bold('↑ ↓')}  select app    ${bold('r')} restart  ${bold('s')} stop  ${bold('t')} start (asks first)    ${bold('e')} output / error log`,
    bold('Docker'), `${bold('↑ ↓')}  select container    ${bold('r')} restart  ${bold('s')} stop  ${bold('t')} start  ${bold('p')} pause (asks first)`,
    bold('Claude'), `${bold('r')}  rescan transcripts`,
    bold('Agent'), `${bold('Enter')} send   ${bold('Space')} talk (empty line)   ${bold('Esc')} cancel / stop speaking   ${bold('/help')} commands`,
    `      actions ask first: ${bold('y')} allow · ${bold('a')} always this session · ${bold('n')} deny`,
    '',
    C.dim(`pcmon install · uninstall · alerts · config — settings in ${PATHS.config.replace(process.env.HOME, '~')}`),
  ];
  const w = Math.min(W - 4, 96), h = Math.min(H - 2, lines.length + 2);
  const b = box('Help', w, h, lines);
  const top = Math.max(0, Math.floor((H - h) / 2));
  const leftPad = ' '.repeat(Math.max(0, Math.floor((W - w) / 2)));
  return Array.from({ length: H }, (_, i) => (i >= top && i < top + h ? leftPad + b[i - top] : ''));
}

function frame() {
  const W = process.stdout.columns || 80;
  const H = process.stdout.rows || 24;
  if (W < 80 || H < 24) {
    const msg = `Terminal is ${W}×${H} — pcmon needs at least 80×24. Resize or press q.`;
    return Array.from({ length: H }, (_, i) => (i === Math.floor(H / 2) ? pad(' ' + msg, W) : ''));
  }
  hits = [];
  if (S.help) return helpScreen(W, H);
  const body = TABS[S.tab].render(W, H - 3);
  return [header(W), tabBar(W), ...body.slice(0, H - 3), footer(W)];
}

// clickable regions, rebuilt every frame; S.hit takes body-relative coordinates
let hits = [];
S.hit = (x, y, w, h, fn) => hits.push({ x, y: y + 2, w, h, fn });

let renderQueued = false;
function render() {
  if (renderQueued) return;
  renderQueued = true;
  setImmediate(() => {
    renderQueued = false;
    const W = process.stdout.columns || 80;
    const lines = frame().map((l) => pad(l, W));
    // synchronized update (no flicker on terminals that support it)
    process.stdout.write('\x1b[?2026h\x1b[H' + lines.join('\n') + '\x1b[J\x1b[?2026l');
  });
}

// ---------- shared context for tabs ----------
function flash(text, ms = 3000) { S.flash = { text, until: Date.now() + ms }; render(); }
const ctx = {
  render,
  flash,
  confirm: (text, run) => { S.confirm = { text, onKey: (k) => (k === 'y' ? run() : flash('Cancelled', 1500)) }; render(); },
  refreshPm2: async () => { S.pm2 = await samplePm2(); render(); },
  refreshDocker: async () => { await pollDocker(true); render(); },
  refreshDockerLogs: () => { pollDockerLogs(); },
  approve: (req) => approveAction(req),
};

// Agent tool approvals: one footer prompt at a time, with a bell (and a spoken cue for voice turns).
S.agentAllow = new Set();
let approvalChain = Promise.resolve();
function approveAction(req) {
  const always = req.always !== false;
  if (always && S.agentAllow.has(req.tool)) return Promise.resolve(true);
  const ask = () => new Promise((resolve) => {
    S.confirm = {
      agent: true,
      text: `Allow agent: ${req.title}?`,
      hint: `${req.detail ? req.detail + ' · ' : ''}y allow${always ? ' · a always (this session)' : ''} · n deny`,
      onKey: (k) => {
        if (k === 'a' && always) { S.agentAllow.add(req.tool); resolve(true); }
        else resolve(k === 'y' || k === 'Y');
      },
    };
    process.stdout.write('\x07');
    if (S.assistant?.lastTurnVoice) S.assistant.speaker.say(`Approval needed: ${req.title}. Press Y to allow.`);
    render();
  });
  const p = approvalChain.then(ask);
  approvalChain = p.catch(() => {});
  return p;
}

// ---------- input ----------
function setSort(key) {
  S.sort = S.sort.key === key ? { key, dir: -S.sort.dir } : { key, dir: key === 'name' || key === 'user' ? 1 : -1 };
  S.sel = 0; S.selPid = null; S.offset = 0;
  saveUi();
}

// remember tab, sort order and log choice between runs
const UI_FILE = path.join(PATHS.appDir, 'ui.json');
function saveUi() {
  try { writeJSON(UI_FILE, { tab: TABS[S.tab].name, sort: S.sort, pm2Log: S.pm2Log || 'out' }); } catch {}
}
function loadUi() {
  const u = readJSON(UI_FILE);
  if (!u) return;
  const i = tabIndex(u.tab);
  if (i >= 0 && !TABS[i].typing) S.tab = i;
  if (u.sort?.key) S.sort = u.sort;
  if (u.pm2Log) S.pm2Log = u.pm2Log;
}

function switchTab(i) {
  S.tab = (i + TABS.length) % TABS.length;
  const name = TABS[S.tab].name;
  saveUi();
  if (name === 'Claude') scanClaude();
  if (name === 'Docker') { pollDocker(true).then(() => { pollDockerLogs(); pollDockerStats(); }); }
}

// ---------- Docker data (polled fast only while the tab is open) ----------
const onDockerTab = () => TABS[S.tab].name === 'Docker';
async function pollDocker(force = false) {
  const maxAge = onDockerTab() ? 0 : TABS[S.tab].name === 'Overview' ? 5_000 : 30_000;
  if (!force && Date.now() - S.dockerAt < maxAge) return;
  S.dockerAt = Date.now();
  S.docker = { ...(await sampleDocker()), stats: S.dockerStats };
  if (onDockerTab() && !S.dockerStats) pollDockerStats();
  if (onDockerTab() && !S.dockerLog) pollDockerLogs();
  render();
}
let statsBusy = false, statsAt = 0;
async function pollDockerStats() {
  if (statsBusy || !S.docker?.running) return;
  // every tick on the Docker tab, every 10 s on Overview, otherwise not at all (docker stats is costly)
  if (!onDockerTab() && !(TABS[S.tab].name === 'Overview' && Date.now() - statsAt > 10_000)) return;
  statsBusy = true;
  statsAt = Date.now();
  try {
    S.dockerStats = await sampleDockerStats();
    if (S.docker) S.docker.stats = S.dockerStats;
    render();
  } finally { statsBusy = false; }
}
let logsBusy = false;
async function pollDockerLogs() {
  const c = S.docker?.containers?.[S.dockerSel || 0];
  if (logsBusy || !onDockerTab() || !c) return;
  logsBusy = true;
  try {
    const r = await dockerLogs(c.id, 300);
    S.dockerLog = { id: c.id, ...r };
    render();
  } finally { logsBusy = false; }
}

function processKey(k, quit) {
  const page = Math.max(1, (process.stdout.rows || 24) - 10);
  switch (k) {
    case 'q': return quit();
    case ' ': S.paused = !S.paused; break;
    case '?': case 'h': S.help = true; break;
    case 'c': setSort('cpu'); break;
    case 'm': setSort('rss'); break;
    case 'p': setSort('pid'); break;
    case 'n': setSort('name'); break;
    case 'u': setSort('user'); break;
    default:
      if (S.tab !== 1) break;
      switch (k) {
        case '\x1b[A': case '\x1bOA': S.sel = Math.max(0, S.sel - 1); S.selPid = null; S.picked = true; break;
        case '\x1b[B': case '\x1bOB': S.sel++; S.selPid = null; S.picked = true; break;
        case '\x1b[5~': S.sel = Math.max(0, S.sel - page); S.selPid = null; S.picked = true; break;
        case '\x1b[6~': S.sel += page; S.selPid = null; S.picked = true; break;
        case 'g': S.sel = 0; S.selPid = null; S.picked = true; break;
        case 'G': S.sel = 1e9; S.selPid = null; S.picked = true; break;
        case '/': S.filtering = true; break;
        case '\x1b': S.filter = ''; break;
        case 'k': {
          const r = sortedProcs()[S.sel];
          if (r) {
            S.confirm = {
              text: `Kill ${r.name} (PID ${r.pid})?`,
              hint: 'y = SIGTERM · K = SIGKILL · any other key = cancel',
              onKey: (key) => {
                if (key !== 'y' && key !== 'K') return flash('Kill cancelled', 1500);
                try {
                  process.kill(r.pid, key === 'K' ? 'SIGKILL' : 'SIGTERM');
                  flash(C.good('●') + ` Sent ${key === 'K' ? 'SIGKILL' : 'SIGTERM'} to ${r.name} (${r.pid})`);
                } catch (err) {
                  flash(C.critical('●') + ` Could not kill ${r.name}: ${err.code === 'EPERM' ? 'permission denied (owned by another user)' : err.message}`);
                }
              },
            };
          }
          break;
        }
        default: break;
      }
  }
}

// SGR mouse reports: ESC [ < button ; col ; row M
function onMouse(k) {
  const tab = TABS[S.tab];
  for (const m of k.matchAll(/\x1b\[<(\d+);(\d+);(\d+)([Mm])/g)) {
    if (m[4] !== 'M') continue;
    const b = Number(m[1]), x = Number(m[2]) - 1, y = Number(m[3]) - 1;
    if (S.help) { S.help = false; continue; }
    if (S.confirm || S.filtering) continue;
    if (b & 64) {
      // wheel = arrow keys, three lines per notch
      const arrow = b & 1 ? '\x1b[B' : '\x1b[A';
      for (let i = 0; i < 3; i++) if (!(tab.key && tab.key(arrow)) && S.tab === tabIndex('Processes')) processKey(arrow, () => {});
    } else if ((b & 3) === 0 && !(b & 32)) {
      const h = [...hits].reverse().find((r) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h);
      if (h) h.fn({ x: x - h.x, y: y - h.y });
      if (onDockerTab()) pollDockerLogs();
    }
  }
  render();
}

function onKey(buf, quit) {
  const k = buf.toString();
  const tab = TABS[S.tab];
  if (k.startsWith('\x1b[<')) return onMouse(k);

  if (k === '\x03') {
    // ctrl-c denies a pending approval / cancels a running agent turn first, quits otherwise
    if (S.confirm?.agent) { const c = S.confirm; S.confirm = null; c.onKey('n'); }
    if (tab.typing && S.assistant?.session.busy) { S.assistant.session.cancel?.(); return render(); }
    return quit();
  }
  if (S.confirm) {
    const c = S.confirm;
    S.confirm = null;
    c.onKey(k);
    return render();
  }
  if (S.filtering) {
    if (k === '\r') S.filtering = false;
    else if (k === '\x1b') { S.filtering = false; S.filter = ''; }
    else if (k === '\x7f' || k === '\b') S.filter = S.filter.slice(0, -1);
    else if (!/[\x00-\x1f\x7f]/.test(k)) S.filter += k; // typed or pasted text
    S.sel = 0; S.selPid = null; S.offset = 0;
    return render();
  }
  if (S.help) { S.help = false; return render(); }

  // tab switching works everywhere; digits only where you aren't typing
  if (k === '\t') { switchTab(S.tab + 1); return render(); }
  if (k === '\x1b[Z') { switchTab(S.tab - 1); return render(); }
  if (!tab.typing && /^[1-9]$/.test(k) && Number(k) <= TABS.length) { switchTab(Number(k) - 1); return render(); }

  if (tab.key && tab.key(k)) return render();
  if (!tab.typing) processKey(k, quit);
  render();
}

// ---------- Claude data (loaded on first visit to the tab) ----------
let claudeStarted = false;
async function scanClaude(force = false) {
  if (claudeStarted && !force) return;
  claudeStarted = true;
  if (force) flash('Rescanning Claude transcripts…', 1500);
  S.claudeSessions = await runningSessions();
  render();
  await refreshUsage();
  S.claudeUsage = usageSummary();
  S.claudeSessions = await runningSessions(); // now with titles and per-session cost
  render();
}

// Pre-fill charts from the background agent's recent readings (5 s apart -> 1 s steps).
function seedHistory() {
  const st = readJSON(PATHS.status);
  const h = st?.history;
  if (!h || Date.now() - h.end > 30_000) return;
  const rep = Math.max(1, Math.round(h.interval || 5));
  for (const k of Object.keys(S.hist)) {
    if (!Array.isArray(h[k])) continue;
    S.hist[k] = h[k].flatMap((v) => Array(rep).fill(v)).slice(-HMAX);
  }
}

// ---------- main ----------
export async function runDashboard() {
  if (!process.stdout.isTTY || !process.stdin.isTTY) {
    console.error('pcmon dashboard needs an interactive terminal. Try `pcmon status` for a one-shot summary.');
    process.exit(1);
  }
  const out = process.stdout;
  out.write('\x1b[?1049h\x1b[?25l\x1b[H\x1b[2J');
  out.write('\n  Starting pcmon…');

  let timers = [];
  let closeInbox = null;
  const quit = (code = 0, err) => {
    timers.forEach(clearInterval);
    S.assistant?.session.cancel?.();
    S.assistant?.session.close?.();
    S.assistant?.speaker.stop();
    stopVoice(S);
    closeApprovalSocket();
    closeInbox?.();
    saveUi();
    out.write('\x1b[?1000l\x1b[?1006l\x1b[?2026l\x1b[0m\x1b[?25h\x1b[?1049l');
    try { process.stdin.setRawMode(false); } catch {}
    if (err) console.error(err);
    process.exit(code);
  };
  process.on('SIGTERM', () => quit());
  process.on('SIGHUP', () => quit()); // terminal window closed
  process.on('uncaughtException', (e) => quit(1, e));
  process.on('unhandledRejection', (e) => quit(1, e));

  if (S.cfg.ui?.mouse !== false) out.write('\x1b[?1000h\x1b[?1006h'); // clicks + wheel (hold ⌥ to select text)
  initAgent(S, S.cfg.agent || {}, (req) => approveAction(req));
  // "hey Jarvis" on: have the spoken-question setup running before the first question
  if (S.cfg.agent?.wake?.enabled) setTimeout(() => S.assistant.session.prewarm({ model: S.assistant.voiceModel, effort: S.assistant.voiceEffort }), 1500);
  S.agentCtx = ctx;
  loadUi();
  if (process.env.PCMON_TAB) {
    const want = process.env.PCMON_TAB.toLowerCase();
    const name = want === 'chat' || want === 'ask' ? 'agent' : want;
    const i = /^\d+$/.test(name) ? Number(name) - 1 : TABS.findIndex((t) => t.name.toLowerCase() === name);
    if (i >= 0 && i < TABS.length) S.tab = i;
  }

  // requests heard by the "hey Jarvis" listener come in here
  const agentTab = TABS.findIndex((t) => t.name === 'Agent');
  const heard = (text) => { if (S.tab !== agentTab) switchTab(agentTab); bringTerminalForward(); voiceRequest(S, ctx, text); render(); };
  // "hey Jarvis" heard: show the listening animation here while the wake listener takes the request
  const wokeStatus = (st) => {
    const v = S.assistant.voice;
    if (st === 'woke') {
      if (S.tab !== agentTab) switchTab(agentTab);
      bringTerminalForward();
      v.remote = Date.now();
      const tick = setInterval(() => { if (v.remote && Date.now() - v.remote < 20_000) render(); else { v.remote = 0; clearInterval(tick); render(); } }, 150);
    } else v.remote = 0;
    render();
  };
  closeInbox = openInbox((text) => { S.assistant.voice.remote = 0; heard(text); }, wokeStatus);

  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on('data', (b) => onKey(b, () => quit()));
  out.on('resize', render);

  seedHistory();
  S.info = await sampleStatic();
  await prime();

  const loop = (fn, ms, { whenPaused = false } = {}) => {
    let busy = false;
    const tick = async () => {
      if (busy || (S.paused && !whenPaused)) return;
      busy = true;
      try { await fn(); render(); } catch (e) { flash(C.critical('●') + ' ' + e.message); } finally { busy = false; }
    };
    tick();
    timers.push(setInterval(tick, ms));
  };

  loop(async () => {
    const f = await sampleFast();
    S.fast = f;
    pushHist('cpu', f.cpu.total);
    pushHist('rx', f.net.rx); pushHist('tx', f.net.tx);
    pushHist('read', f.disk.read); pushHist('write', f.disk.write);
    pushHist('gpu', f.gpu.utilization ?? 0);
  }, 1000);
  loop(async () => { S.procs = await sampleProcs(80); }, 2000);
  loop(async () => { S.slow = await sampleSlow(); }, 15000);
  loop(async () => { S.pm2 = await samplePm2(); }, 3000);
  loop(async () => { S.remote = await sampleRemote(); }, 5000);
  loop(() => pollDocker(), 3000);
  loop(() => pollDockerStats(), 4000);
  loop(() => pollDockerLogs(), 2000);
  if (TABS[S.tab].name === 'Claude') scanClaude();
  loop(async () => { S.agent = agentStatus(); S.recentAlerts = readRecentAlerts(10); }, 5000);
  loop(async () => { S.wake = { ...wakeState(), name: S.cfg.agent?.wake?.name || 'Atlas', phrase: wakePhraseFor(S.cfg.agent?.wake) }; }, 15000, { whenPaused: true });
  loop(async () => {
    if (!claudeStarted) return;
    S.claudeSessions = await runningSessions();
    await refreshUsage();
    S.claudeUsage = usageSummary();
  }, 10000);
  timers.push(setInterval(render, 1000)); // keep the clock ticking while paused
}
