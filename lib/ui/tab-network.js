// Network tab: remote access, live connections, listening ports.
import { C, STATUS, bold, highlight, box, hjoin, lr, pad, ell, table } from './term.js';
import { classifyHost } from '../sources.js';

const KIND = {
  internet: (s) => C.orange(s),
  lan: (s) => C.blue(s),
  tailscale: (s) => C.aqua(s),
  local: (s) => C.dim(s),
  any: (s) => s,
};

export const SHORT_SERVICE = {
  22: 'SSH', 5900: 'Screen Sharing', 3283: 'Remote Mgmt', 445: 'SMB', 548: 'AFP', 3389: 'RDP',
};

// Compact summary used on the Overview tab and at the top of the Network tab.
export function remoteLines(r, inner) {
  if (!r) return [C.dim('Scanning connections…')];
  const lines = [];
  const ts = r.tailscale;
  if (ts) {
    const on = ts.state === 'Running';
    lines.push(lr(`${on ? C.good('●') : C.dim('○')} Tailscale ${on ? C.dim(ts.ip || '') : C.dim(ts.state)}`, on ? C.dim(`${ts.active.length} active · ${ts.online}/${ts.peers} online`) : '', inner));
  }
  for (const s of r.services) {
    const n = s.sessions.length;
    lines.push(lr(`${n ? C.warning('●') : C.good('●')} ${SHORT_SERVICE[s.port] || s.label} ${C.dim('on')}`, n ? bold(`${n} connected`) + C.dim(` ${s.sessions.slice(0, 2).join(', ')}`) : C.dim('no sessions'), inner));
  }
  if (r.remoteLogins.length) {
    for (const l of r.remoteLogins) lines.push(STATUS.warning(`${l.user} logged in from ${l.host} (${l.tty})`));
  }
  for (const o of r.outboundSessions.slice(0, 3)) {
    lines.push(`${C.blue('→')} ${o.process} ${C.dim('to')} ${o.host}${o.port !== 22 ? ':' + o.port : ''}`);
  }
  lines.push(C.dim(`${r.establishedTotal} external connections · ${r.listening.filter((l) => l.exposure === 'network').length} ports open to network`));
  return lines;
}

export function renderNetwork(W, H, S, ioPanel) {
  const r = S.remote;
  const topH = Math.min(Math.max(8, (r ? remoteLines(r, 40).length : 3) + 2), Math.floor(H * 0.4));
  const leftW = Math.floor(W * 0.5);
  const top = hjoin(ioPanel(leftW, topH), box('Remote access', W - leftW, topH, remoteLines(r, W - leftW - 4)));

  const bodyH = H - topH;
  const connW = Math.floor(W * 0.6);
  const listenW = W - connW;

  // established connections (your processes)
  const ci = connW - 4;
  const conns = r ? [...r.established].sort((a, b) => a.process.localeCompare(b.process) || a.remote.host.localeCompare(b.remote.host)) : [];
  const t = table([
    { label: 'PROCESS' }, { label: 'PID', w: 6, align: 'r' }, { label: 'REMOTE', w: Math.min(40, Math.max(18, Math.floor(ci * 0.4))) }, { label: 'TYPE', w: 9 }, { label: 'DIR', w: 3 },
  ], conns.map((c) => [
    c.process, String(c.pid), `${c.remote.host}:${c.remote.port}`, KIND[classifyHost(c.remote.host)](classifyHost(c.remote.host)), c.inbound ? C.warning('in') : C.dim('out'),
  ]), ci);
  const visible = bodyH - 3;
  S.netSel = Math.max(0, Math.min(S.netSel || 0, conns.length - 1));
  S.netOff = Math.max(0, Math.min(S.netOff || 0, Math.max(0, conns.length - visible)));
  if (S.netSel < S.netOff) S.netOff = S.netSel;
  if (S.netSel >= S.netOff + visible) S.netOff = S.netSel - visible + 1;
  const connLines = [t.header];
  for (let i = S.netOff; i < Math.min(conns.length, S.netOff + visible); i++) {
    connLines.push(i === S.netSel ? highlight(pad(t.rows[i], ci)) : t.rows[i]);
  }
  if (!conns.length) connLines.push(C.dim(r ? 'No external connections' : 'Loading…'));
  S.hit?.(0, topH + 2, connW, visible, ({ y }) => { S.netSel = S.netOff + y; });
  const connBox = box(`Connections ${C.dim(`${conns.length} from your apps`)}`, connW, bodyH, connLines, C.dim(r ? `${r.establishedTotal} system-wide` : ''));

  // listening ports
  const li = listenW - 4;
  const ports = r?.listening || [];
  const lt = table([{ label: 'PORT', w: 6, align: 'r' }, { label: 'ADDR', w: 9 }, { label: 'PROCESS' }], ports.map((p) => [
    String(p.port), p.exposure === 'network' ? C.orange(ell(p.host === '*' ? 'all' : p.host, 9)) : C.dim(ell(p.host, 9)), p.process || C.dim('system'),
  ]), li);
  const listenBox = box(`Listening ${C.dim(`${ports.length}`)}`, listenW, bodyH, [lt.header, ...lt.rows], C.dim('orange = reachable from network'));
  return [...top, ...hjoin(connBox, listenBox)];
}

export function networkKey(k, S) {
  if (k === '\x1b[A') { S.netSel = Math.max(0, (S.netSel || 0) - 1); return true; }
  if (k === '\x1b[B') { S.netSel = (S.netSel || 0) + 1; return true; }
  if (k === '\x1b[5~') { S.netSel = Math.max(0, (S.netSel || 0) - 10); return true; }
  if (k === '\x1b[6~') { S.netSel = (S.netSel || 0) + 10; return true; }
  return false;
}

export const networkKeys = [['↑↓', 'scroll']];
