// Claude tab: running Claude Code sessions and token usage from local transcripts.
import { C, bold, box, hjoin, lr, table, vbars } from './term.js';
import { fmtMem } from '../format.js';

const fmtTok = (n) => (n >= 1e9 ? (n / 1e9).toFixed(1) + 'B' : n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n));
const fmtUsd = (n) => (n >= 100 ? `$${n.toFixed(0)}` : `$${n.toFixed(2)}`);
const ago = (t) => {
  const s = Math.max(0, (Date.now() - t) / 1000);
  return s < 60 ? 'now' : s < 3600 ? `${Math.floor(s / 60)}m ago` : s < 86400 ? `${Math.floor(s / 3600)}h ago` : `${Math.floor(s / 86400)}d ago`;
};
// ps etime "[[dd-]hh:]mm:ss" -> "2d 4h" style
function etime(e) {
  const m = e.match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
  if (!m) return e;
  const [d, h, mi] = [Number(m[1] || 0), Number(m[2] || 0), Number(m[3])];
  return d ? `${d}d ${h}h` : h ? `${h}h ${mi}m` : `${mi}m`;
}

// "↑ 23%" / "↓ 8%" compared with the previous period
function trend(now, prev, label) {
  if (!prev) return '';
  const d = ((now - prev) / prev) * 100;
  if (Math.abs(d) < 1) return C.dim(`≈ ${label}`);
  return (d > 0 ? C.warning('↑') : C.good('↓')) + C.dim(` ${Math.abs(d).toFixed(0)}% vs ${label}`);
}

function statTile(title, s, w, h, sub = '', right = '') {
  const inner = w - 4;
  const lines = s
    ? [
        lr(bold(C.claude(fmtUsd(s.cost))), sub, inner),
        lr(`${bold(fmtTok(s.total))} ${C.dim('tokens')}`, `${bold(String(s.msgs))} ${C.dim('replies')}`, inner),
        lr(`${C.dim('out')} ${fmtTok(s.out)}  ${C.dim('in')} ${fmtTok(s.in)}`, `${C.dim('cache')} ${fmtTok(s.cr + s.cw)}`, inner),
      ]
    : [C.dim('Scanning transcripts…')];
  return box(title, w, h, lines, right);
}

export function renderClaude(W, H, S) {
  const u = S.claudeUsage;
  const sessions = S.claudeSessions || [];

  // row 1: today / 7 days / 30 days + hourly activity
  const tileH = 5;
  const tileW = Math.floor(Math.min(W, 150) / 4);
  const actW = W - tileW * 3;
  const actInner = actW - 4;
  const act = [];
  if (u) {
    const now = new Date().getHours();
    const barW = Math.max(1, Math.floor(actInner / 24));
    const max = Math.max(1, ...u.hourly);
    // bars: past hours dim orange, current hour bright
    act.push(...vbars(u.hourly, 2, max, { barW, colorAt: (i) => (i === now ? C.claude : i > now ? C.track : C.orange) }));
    let axis = '';
    for (const hr of [0, 6, 12, 18]) axis = (axis + ' '.repeat(Math.max(0, hr * barW - axis.length))) + String(hr).padStart(2, '0');
    act.push(C.dim(axis));
  } else act.push(C.dim('Scanning…'));
  const d = u?.daily || [];
  const yesterday = d.length > 1 ? d[d.length - 2].cost : 0;
  const prevWeek = d.slice(0, Math.max(0, d.length - 7)).reduce((a, x) => a + x.cost, 0);
  const row1 = hjoin(
    statTile('Today', u?.today, tileW, tileH, u ? trend(u.today.cost, yesterday, 'yesterday') : '', C.dim(u ? `${u.sessionsToday} sessions` : '')),
    statTile('Last 7 days', u?.week, tileW, tileH, u ? trend(u.week.cost, prevWeek, 'prior 7d') : '', C.dim(u ? `${u.sessionsWeek} sessions` : '')),
    statTile('Last 30 days', u?.month, tileW, tileH, u ? C.dim(`${fmtUsd(u.month.cost / 30)}/day avg`) : ''),
    box('Output tokens by hour', actW, tileH, act, C.dim(u ? `peak ${fmtTok(Math.max(...u.hourly))}` : '')),
  );

  // row 2: running sessions
  const restH = H - tileH;
  const sessH = Math.max(5, Math.min(sessions.length + 3, Math.floor(restH * 0.5)));
  const si = W - 4;
  const st = table([
    { label: 'PID', w: 6, align: 'r' }, { label: 'SOURCE', w: 16 }, { label: 'PROJECT', w: Math.min(34, Math.max(16, Math.floor(si * 0.25))) }, { label: 'TITLE' },
    { label: 'MODEL', w: 9 }, { label: 'UP', w: 7, align: 'r' }, { label: 'CPU', w: 5, align: 'r' }, { label: 'MEM', w: 8, align: 'r' }, { label: 'COST', w: 8, align: 'r' }, { label: 'LAST', w: 8, align: 'r' },
  ], sessions.map((s) => [
    String(s.pid), s.source, s.cwd || '—', s.title || C.dim(s.sessionId ? s.sessionId.slice(0, 8) : '—'),
    s.model || s.usage?.model || '—', etime(s.etime), `${s.cpu.toFixed(0)}%`, fmtMem(s.rss),
    s.usage ? fmtUsd(s.usage.cost) : '—', s.usage ? ago(s.usage.last) : '—',
  ]), si);
  const sessLines = [st.header, ...st.rows];
  if (!sessions.length) sessLines.push(C.dim(S.claudeSessions ? 'No Claude Code sessions running' : 'Looking for sessions…'));
  const totalCpu = sessions.reduce((a, s) => a + s.cpu, 0), totalMem = sessions.reduce((a, s) => a + s.rss, 0);
  const sessBox = box(`Running sessions ${C.dim(String(sessions.length))}`, W, sessH, sessLines, C.dim(`${totalCpu.toFixed(0)}% CPU · ${fmtMem(totalMem)}`));

  // row 3: by project / by model (7 days)
  const r3H = restH - sessH;
  const projW = Math.floor(W * 0.65);
  const pi = projW - 4;
  const pt = table([{ label: 'PROJECT' }, { label: 'REPLIES', w: 8, align: 'r' }, { label: 'TOKENS', w: 8, align: 'r' }, { label: 'COST', w: 8, align: 'r' }, { label: 'LAST', w: 8, align: 'r' }],
    (u?.byProject || []).map((p) => [p.key || '—', String(p.msgs), fmtTok(p.total), fmtUsd(p.cost), ago(p.last)]), pi);
  const rw = W - projW;
  const mi = rw - 4;
  const mt = table([{ label: 'MODEL' }, { label: 'REPLIES', w: 8, align: 'r' }, { label: 'COST', w: 8, align: 'r' }],
    (u?.byModel || []).map((m) => [m.key, String(m.msgs), fmtUsd(m.cost)]), mi);
  const modelH = Math.min(r3H - 6, (u?.byModel?.length || 1) + 3);
  const chartH = r3H - modelH;
  const days = u?.daily || [];
  const dailyLines = [];
  if (days.length && chartH >= 6) {
    const step = Math.max(2, Math.floor(mi / days.length));
    const barW = step - 1;
    const dmax = Math.max(0.01, ...days.map((x) => x.cost));
    const rows = chartH - 4;
    const today = days.length - 1;
    dailyLines.push(...vbars(days.map((x) => x.cost), rows, dmax, { barW, gap: 1, colorAt: (i) => (i === today ? C.claude : C.blue) }));
    dailyLines.push(C.dim(days.map((x, i) => {
      const label = new Date(x.day).getDate().toString();
      return (i % (barW >= 2 ? 1 : 2) === 0 ? label : '').padEnd(step).slice(0, step);
    }).join('')));
  }
  return [
    ...row1,
    ...sessBox,
    ...hjoin(
      box('By project · 7 days', projW, r3H, [pt.header, ...pt.rows], C.dim('costs ≈ API list prices · not billed per token on Pro/Max')),
      [
        ...box('By model · 7 days', rw, modelH, [mt.header, ...mt.rows]),
        ...box('Daily cost · 14 days', rw, chartH, dailyLines, C.dim(days.length ? `peak ${fmtUsd(Math.max(...days.map((x) => x.cost)))}` : '')),
      ],
    ),
  ];
}

export const claudeKeys = [['r', 'rescan']];
