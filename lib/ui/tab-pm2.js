// PM2 tab: app list, details, log tail and actions.
import { C, bold, highlight, box, pad, padL, lr, ell, table, wrapText } from './term.js';
import { pm2Action, tailFile } from '../sources.js';
import { fmtMem, fmtDuration } from '../format.js';

const STATUS_DOT = {
  online: () => C.good('●'),
  launching: () => C.warning('●'),
  'waiting restart': () => C.warning('●'),
  stopping: () => C.warning('●'),
  stopped: () => C.dim('○'),
  errored: () => C.critical('●'),
};
export const pm2Dot = (status) => (STATUS_DOT[status] || (() => C.dim('?')))();

// Compact list for the Overview tab.
export function pm2Lines(p, inner) {
  if (!p) return [C.dim('Loading…')];
  if (!p.available) return [C.dim('pm2 not installed')];
  if (p.error) return [C.critical('●') + ' ' + ell(p.error, inner - 2)];
  if (!p.apps.length) return [C.dim('No apps — `pm2 start app.js`')];
  const nameW = Math.max(8, inner - 26);
  return p.apps.map((a) =>
    `${pm2Dot(a.status)} ${pad(ell(a.name, nameW), nameW)}${padL(a.status === 'online' ? a.cpu.toFixed(0) + '%' : a.status, 8)}${padL(fmtMem(a.memory), 9)}${padL(a.restarts ? '↺' + a.restarts : '', 6)}`,
  );
}

export function pm2Summary(p) {
  if (!p?.available || !p.apps) return '';
  const online = p.apps.filter((a) => a.status === 'online').length;
  const bad = p.apps.filter((a) => a.status === 'errored').length;
  return `${online}/${p.apps.length} online${bad ? ` · ${bad} errored` : ''}`;
}

export function renderPm2(W, H, S) {
  const p = S.pm2;
  const apps = p?.apps || [];
  S.pm2Sel = Math.max(0, Math.min(S.pm2Sel || 0, apps.length - 1));
  const sel = apps[S.pm2Sel];

  const listH = Math.min(Math.max(5, apps.length + 3), Math.floor(H * 0.45));
  const inner = W - 4;
  const t = table([
    { label: 'ID', w: 3, align: 'r' }, { label: 'NAME' }, { label: 'STATUS', w: 9 }, { label: 'MODE', w: 7 }, { label: 'PID', w: 7, align: 'r' },
    { label: 'UPTIME', w: 9, align: 'r' }, { label: '↺', w: 4, align: 'r' }, { label: 'CPU', w: 6, align: 'r' }, { label: 'MEM', w: 9, align: 'r' },
  ], apps.map((a) => [
    String(a.id), a.name, `${pm2Dot(a.status)} ${a.status}`, a.mode + (a.instances > 1 ? `×${a.instances}` : ''), a.pid ? String(a.pid) : '—',
    a.status === 'online' ? fmtDuration(a.uptime / 1000) : '—', String(a.restarts), `${a.cpu.toFixed(0)}%`, fmtMem(a.memory),
  ]), inner);
  const listLines = [t.header];
  apps.forEach((a, i) => {
    listLines.push(i === S.pm2Sel
      ? highlight(pad(t.rows[i], inner))
      : t.rows[i]);
  });
  if (!p) listLines.push(C.dim('Loading…'));
  else if (!p.available) listLines.push('pm2 is not installed (npm i -g pm2).');
  else if (p.error) listLines.push(C.critical('●') + ' ' + p.error);
  else if (!apps.length) listLines.push(C.dim('No PM2 apps running.'));
  S.hit?.(0, 2, W, Math.min(apps.length, listH - 3), ({ y }) => { S.pm2Sel = y; });
  const top = box('PM2 apps', W, listH, listLines, C.dim(pm2Summary(p)));
  if (!sel) return [...top, ...box('Details', W, H - listH, [])];

  // details + log tail
  const bodyH = H - listH;
  const detailW = Math.min(46, Math.floor(W * 0.36));
  const di = detailW - 4;
  const kv = (k, v) => lr(C.dim(k), ell(String(v ?? '—'), di - k.length - 1), di);
  const details = [
    kv('status', `${sel.status}${sel.unstableRestarts ? ` (${sel.unstableRestarts} unstable)` : ''}`),
    kv('script', sel.script?.replace(process.env.HOME, '~')),
    kv('cwd', sel.cwd?.replace(process.env.HOME, '~')),
    kv('mode', `${sel.mode}${sel.instances > 1 ? ` × ${sel.instances}` : ''}`),
    kv('node', sel.node),
    kv('version', sel.version),
    kv('watch', sel.watch ? 'yes' : 'no'),
    kv('restarts', sel.restarts),
    '',
    C.dim('r restart  s stop  t start'),
    C.dim('e toggle out / error log'),
  ];
  const which = S.pm2Log === 'err' ? 'err' : 'out';
  const logFile = which === 'err' ? sel.errLog : sel.outLog;
  const li = W - detailW - 4;
  const rows = bodyH - 2;
  const raw = tailFile(logFile, rows * 2);
  const wrapped = raw.flatMap((l) => wrapText(l.replace(/\x1b\[[0-9;]*m/g, ''), li)).slice(-rows);
  const logLines = wrapped.map((l) => (which === 'err' ? C.critical(l) : l));
  if (!logLines.length) logLines.push(C.dim('(empty log)'));
  const logBox = box(`${which === 'err' ? 'Error' : 'Output'} log ${C.dim(sel.name)}`, W - detailW, bodyH, logLines, C.dim(ell(logFile?.replace(process.env.HOME, '~') || '', 40)));
  const detailBox = box(`${pm2Dot(sel.status)} ${bold(sel.name)}`, detailW, bodyH, details);
  return [...top, ...detailBox.map((l, i) => l + logBox[i])];
}

export function pm2Key(k, S, ctx) {
  const apps = S.pm2?.apps || [];
  const sel = apps[S.pm2Sel || 0];
  switch (k) {
    case '\x1b[A': S.pm2Sel = Math.max(0, (S.pm2Sel || 0) - 1); return true;
    case '\x1b[B': S.pm2Sel = Math.min(apps.length - 1, (S.pm2Sel || 0) + 1); return true;
    case 'e': S.pm2Log = S.pm2Log === 'err' ? 'out' : 'err'; return true;
    case 'r': case 's': case 't': {
      if (!sel) return true;
      const action = { r: 'restart', s: 'stop', t: 'start' }[k];
      ctx.confirm(`${action[0].toUpperCase() + action.slice(1)} PM2 app "${sel.name}"?`, async () => {
        ctx.flash(`${action}ing ${sel.name}…`);
        const res = await pm2Action(action, sel.id);
        ctx.flash(res.ok ? `${C.good('●')} ${sel.name}: ${action} done` : `${C.critical('●')} ${action} failed: ${res.err}`);
        await ctx.refreshPm2();
      });
      return true;
    }
    default: return false;
  }
}

export const pm2Keys = [['↑↓', 'select'], ['r', 'restart'], ['s', 'stop'], ['t', 'start'], ['e', 'out/err log']];
