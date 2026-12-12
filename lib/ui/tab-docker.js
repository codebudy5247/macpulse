// Docker tab: containers grouped by compose project, live stats, details, logs and actions.
import { C, bold, highlight, box, pad, ell, lr, table, wrapText, gauge, padL, levelColor } from './term.js';
import { dockerAction } from '../sources.js';
import { fmtMem, fmtSize, fmtPct, level } from '../format.js';

export function dockerDot(c) {
  if (c.state === 'running') return c.health === 'unhealthy' ? C.critical('●') : c.health === 'starting' ? C.warning('●') : C.good('●');
  return stateColor(c)(c.state === 'restarting' || c.state === 'paused' || c.state === 'dead' ? '●' : '○');
}

export function dockerSummary(d) {
  if (!d?.available || !d.running) return '';
  const cs = d.containers;
  const up = cs.filter((c) => c.state === 'running').length;
  const bad = cs.filter((c) => c.health === 'unhealthy' || c.state === 'restarting' || c.state === 'dead').length;
  return `${up}/${cs.length} running${bad ? ` · ${bad} unhealthy` : ''}`;
}

function stateColor(c) {
  if (c.state === 'running') return c.health === 'unhealthy' ? C.critical : c.health === 'starting' ? C.warning : (x) => x;
  if (c.state === 'restarting' || c.state === 'paused') return C.warning;
  if (c.state === 'dead' || (c.state === 'exited' && !/Exited \(0\)/.test(c.status))) return C.critical;
  return C.dim;
}

// short state text: "up 2 days", "exited (1) 3h ago", "unhealthy"
function stateText(c) {
  if (c.state === 'running') {
    const up = c.status.replace(/^Up\s+/, '').replace(/\s*\(.*\)$/, '');
    return c.health && c.health !== 'healthy' ? `${c.health} · ${up}` : `up ${up}`;
  }
  return c.status.replace(/^Exited/, 'exited').replace(/ ago$/, '');
}

// host ports only: "127.0.0.1:4614->5432/tcp, ..." -> "4614→5432"
function shortPorts(p) {
  const seen = new Set();
  return p.split(', ').filter(Boolean).map((x) => {
    const m = /(?:[\d.]+|\[::\]|::):(\d+(?:-\d+)?)->(\d+(?:-\d+)?)/.exec(x);
    return m ? `${m[1]}→${m[2]}` : x.replace('/tcp', '');
  }).filter((x) => !seen.has(x) && seen.add(x)).join(' ');
}

// Compact list for the Overview tab.
export function dockerLines(d, inner) {
  if (!d) return [C.dim('Loading…')];
  if (!d.available) return [C.dim('Docker not installed')];
  if (!d.running) return [C.warning('●') + ' ' + (d.error || 'Docker is not running')];
  if (!d.containers.length) return [C.dim('No containers')];
  const nameW = Math.max(8, inner - 20);
  return d.containers.map((c) => {
    const s = d.stats?.[c.id];
    const right = s ? padL(`${s.cpu.toFixed(0)}%`, 6) + padL(fmtMem(s.memUsed), 9) : padL(c.state === 'running' ? (c.health || 'up') : c.state, 15);
    return `${dockerDot(c)} ${pad(ell(c.name, nameW), nameW)}${stateColor(c)(right)}`;
  });
}

// Compact list (used by the chat snapshot and anywhere a one-liner is enough).
export function dockerText(d) {
  if (!d?.available) return 'Docker not installed';
  if (!d.running) return d.error || 'Docker not running';
  return d.containers.map((c) => {
    const s = d.stats?.[c.id];
    return `${c.name} (${c.image}) ${c.state}${c.health ? '/' + c.health : ''}${s ? ` cpu ${s.cpu.toFixed(0)}% mem ${fmtMem(s.memUsed)}` : ''}`;
  }).join('; ');
}

export function renderDocker(W, H, S) {
  const d = S.docker;
  const cs = d?.containers || [];
  const stats = d?.stats || {};
  S.dockerSel = Math.max(0, Math.min(S.dockerSel || 0, cs.length - 1));
  const sel = cs[S.dockerSel];
  const inner = W - 4;

  // container list, with a project heading row whenever the compose project changes
  const listH = Math.min(Math.max(6, cs.length + new Set(cs.map((c) => c.project)).size + 3), Math.floor(H * 0.5));
  const wide = inner >= 110;
  const cols = [
    { label: 'NAME' }, { label: 'IMAGE', w: wide ? 26 : 18 }, { label: 'STATE', w: wide ? 22 : 16 },
    ...(wide ? [{ label: 'PORTS', w: 24 }] : []),
    { label: 'CPU', w: 7, align: 'r' }, { label: 'MEM', w: 10, align: 'r' }, ...(wide ? [{ label: 'NET ↓/↑', w: 17, align: 'r' }] : []),
  ];
  const cells = (c) => {
    const s = stats[c.id];
    const cpu = s ? `${s.cpu.toFixed(1)}%` : c.state === 'running' ? '…' : '—';
    const cpuLvl = s ? level(s.cpu, 50, 90) : 'good';
    return [
      `${dockerDot(c)} ${c.name}`,
      c.image,
      stateColor(c)(stateText(c)),
      ...(wide ? [shortPorts(c.ports)] : []),
      cpuLvl === 'good' ? cpu : levelColor(cpuLvl)(cpu),
      s ? fmtMem(s.memUsed) : '—',
      ...(wide ? [s ? `${fmtSize(s.netRx)}/${fmtSize(s.netTx)}` : '—'] : []),
    ];
  };
  const t = table(cols, cs.map(cells), inner);
  const listLines = [t.header];
  let lastProject;
  const body = listH - 3;
  // keep the selected row visible
  const rowsAll = [];
  cs.forEach((c, i) => {
    if (c.project !== lastProject) {
      lastProject = c.project;
      const n = cs.filter((x) => x.project === c.project);
      rowsAll.push({ line: C.dim(c.project ? `▾ ${bold(c.project)}  ${n.filter((x) => x.state === 'running').length}/${n.length} running${n[0].workdir ? ' · ' + n[0].workdir.replace(process.env.HOME, '~') : ''}` : '▾ standalone'), i: null });
    }
    rowsAll.push({ line: i === S.dockerSel ? highlight(pad(t.rows[i], inner)) : t.rows[i], i });
  });
  const selRow = rowsAll.findIndex((r) => r.i === S.dockerSel);
  S.dockerOff = Math.max(0, Math.min(S.dockerOff || 0, Math.max(0, rowsAll.length - body)));
  if (selRow >= 0 && selRow < S.dockerOff) S.dockerOff = Math.max(0, selRow - 1);
  if (selRow >= S.dockerOff + body) S.dockerOff = selRow - body + 1;
  const vis = rowsAll.slice(S.dockerOff, S.dockerOff + body);
  listLines.push(...vis.map((r) => r.line));
  S.hit?.(0, 2, W, vis.length, ({ y }) => { if (vis[y]?.i != null) S.dockerSel = vis[y].i; });

  if (!d) listLines.push(C.dim('Loading…'));
  else if (!d.available) listLines.push('Docker is not installed.');
  else if (!d.running) listLines.push(C.warning('●') + ' ' + (d.error || 'Docker is not running') + C.dim(' — start Docker Desktop'));
  else if (!cs.length) listLines.push(C.dim('No containers.'));

  const info = d?.info;
  const right = C.dim([dockerSummary(d), info ? `${info.cpus} CPU · ${fmtMem(info.memTotal)} VM · ${info.images} images · v${info.version}` : ''].filter(Boolean).join(' · '));
  const top = box('Docker containers', W, listH, listLines, right);
  if (!sel) return [...top, ...box('Details', W, H - listH, [])];

  // details + logs
  const bodyH = H - listH;
  const detailW = Math.min(50, Math.floor(W * 0.38));
  const di = detailW - 4;
  const kv = (k, v) => lr(C.dim(k), ell(String(v ?? '—'), di - k.length - 1), di);
  const s = stats[sel.id];
  const details = [
    kv('state', stateText(sel)),
    kv('image', sel.image),
    kv('id', sel.id),
    ...(sel.project ? [kv('compose', `${sel.project} / ${sel.service}`)] : []),
    kv('ports', shortPorts(sel.ports) || 'none'),
    kv('network', sel.networks),
    kv('mounts', sel.mounts || 'none'),
    kv('created', sel.runningFor),
    kv('size', sel.size),
  ];
  if (s) {
    const memPct = s.memLimit ? (s.memUsed / s.memLimit) * 100 : 0;
    details.push(
      '',
      lr(C.dim('cpu'), `${gauge(Math.min(100, s.cpu), di - 14, C.blue)} ${padL(fmtPct(s.cpu), 6)}`, di),
      lr(C.dim('mem'), `${gauge(memPct, di - 14, levelColor(level(memPct, 70, 90)))} ${padL(fmtMem(s.memUsed), 8)}`, di),
      kv('net ↓ ↑', `${fmtSize(s.netRx)} / ${fmtSize(s.netTx)}`),
      kv('disk r w', `${fmtSize(s.blockRead)} / ${fmtSize(s.blockWrite)}`),
      kv('pids', s.pids),
    );
  }
  details.push('', C.dim('r restart  s stop  t start'), C.dim('p pause / unpause'));

  const li = W - detailW - 4;
  const rows = bodyH - 2;
  const log = S.dockerLog?.id === sel.id ? S.dockerLog : null;
  let logLines;
  if (!log) logLines = [C.dim('Loading logs…')];
  else if (log.error) logLines = [C.critical('●') + ' ' + log.error];
  else {
    logLines = log.lines
      .flatMap((l) => wrapText(l.text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/\t/g, '  '), li).map((w) => (l.err ? C.critical(w) : w)))
      .slice(-rows);
    if (!logLines.length) logLines = [C.dim('(no output)')];
  }
  const logBox = box(`Logs ${C.dim(sel.name)}`, W - detailW, bodyH, logLines, C.dim('stderr in red'));
  const detailBox = box(`${dockerDot(sel)} ${bold(sel.name)}`, detailW, bodyH, details);
  return [...top, ...detailBox.map((l, i) => l + logBox[i])];
}

export function dockerKey(k, S, ctx) {
  const cs = S.docker?.containers || [];
  const sel = cs[S.dockerSel || 0];
  const move = (n) => { S.dockerSel = Math.max(0, Math.min(cs.length - 1, (S.dockerSel || 0) + n)); ctx.refreshDockerLogs(); };
  switch (k) {
    case '\x1b[A': case '\x1bOA': move(-1); return true;
    case '\x1b[B': case '\x1bOB': move(1); return true;
    case 'r': case 's': case 't': case 'p': {
      if (!sel) return true;
      const action = k === 'p' ? (sel.state === 'paused' ? 'unpause' : 'pause') : { r: 'restart', s: 'stop', t: 'start' }[k];
      ctx.confirm(`${action[0].toUpperCase() + action.slice(1)} container "${sel.name}"?`, async () => {
        ctx.flash(`${action} ${sel.name}…`, 60000);
        const res = await dockerAction(action, sel.id);
        ctx.flash(res.ok ? `${C.good('●')} ${sel.name}: ${action} done` : `${C.critical('●')} ${action} failed: ${res.err.split('\n')[0]}`);
        await ctx.refreshDocker();
      });
      return true;
    }
    default: return false;
  }
}

export const dockerKeys = [['↑↓', 'select'], ['r', 'restart'], ['s', 'stop'], ['t', 'start'], ['p', 'pause']];
