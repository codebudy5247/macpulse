// Remote connections and PM2 data sources.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { sh } from './collector.js';

// ---------- remote connections ----------

// Remote-access services macOS can expose, by listening port.
const SERVICES = {
  22: 'SSH (Remote Login)',
  5900: 'Screen Sharing',
  3283: 'Remote Management',
  445: 'File Sharing (SMB)',
  548: 'File Sharing (AFP)',
  3389: 'RDP',
};
const REMOTE_CLIENTS = /^(ssh|mosh-client|sftp|scp|rsync|autossh|AnyDesk|TeamViewer|Parsec|Screen Sharing|Microsoft Remote Desktop|Windows App|vncviewer|RustDesk)$/i;

// "192.168.1.4.22" / "*.22" / "::1.8021" -> { host, port }
function splitNetstatAddr(a) {
  const i = a.lastIndexOf('.');
  return { host: a.slice(0, i), port: Number(a.slice(i + 1)) };
}
// lsof "1.2.3.4:443" / "[::1]:443"
function splitLsofAddr(a) {
  const m = a.match(/^\[?(.*?)\]?:(\d+|\*)$/);
  return m ? { host: m[1], port: m[2] === '*' ? 0 : Number(m[2]) } : { host: a, port: 0 };
}

export function classifyHost(h) {
  if (!h || h === '*') return 'any';
  if (h === '127.0.0.1' || h === '::1' || h === 'localhost' || h.startsWith('127.')) return 'local';
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h) || h.startsWith('fd7a:115c:a1e0')) return 'tailscale';
  if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|fe80:|fd|fc)/i.test(h)) return 'lan';
  return 'internet';
}

async function processNames(pids) {
  if (!pids.length) return new Map();
  const out = await sh('ps', ['-o', 'pid=,comm=', '-p', pids.join(',')]);
  const map = new Map();
  for (const line of out.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(.+)$/);
    if (m) map.set(Number(m[1]), path.basename(m[2]));
  }
  return map;
}

async function tailscaleStatus() {
  const out = await sh('tailscale', ['status', '--json']);
  if (!out) return null;
  try {
    const d = JSON.parse(out);
    const peers = Object.values(d.Peer || {}).filter((p) => p.HostName !== 'funnel-ingress-node');
    return {
      state: d.BackendState,
      ip: d.Self?.TailscaleIPs?.[0] || null,
      peers: peers.length,
      online: peers.filter((p) => p.Online).length,
      active: peers.filter((p) => p.Active).map((p) => ({ name: p.HostName, os: p.OS, ip: p.TailscaleIPs?.[0], rx: p.RxBytes, tx: p.TxBytes })),
    };
  } catch {
    return null;
  }
}

export async function sampleRemote() {
  const [netstat, lsofOut, whoOut, ts] = await Promise.all([
    sh('netstat', ['-an', '-p', 'tcp']),
    sh('lsof', ['-nP', '-iTCP', '-F', 'pnT']),
    sh('who'),
    tailscaleStatus(),
  ]);

  // all sockets (incl. system daemons) from netstat
  const listen = [];
  const established = [];
  for (const line of netstat.split('\n')) {
    const p = line.trim().split(/\s+/);
    if (!/^tcp[46]/.test(p[0]) || p.length < 6) continue;
    const local = splitNetstatAddr(p[3]);
    const remote = splitNetstatAddr(p[4]);
    if (p[5] === 'LISTEN') listen.push(local);
    else if (p[5] === 'ESTABLISHED') established.push({ local, remote });
  }
  const listenPorts = new Set(listen.map((l) => l.port));

  // per-process sockets (your own processes) from lsof
  const conns = [];
  const listening = [];
  let pid = 0;
  let name = '';
  for (const line of lsofOut.split('\n')) {
    const tag = line[0], val = line.slice(1);
    if (tag === 'p') pid = Number(val);
    else if (tag === 'n') name = val;
    else if (tag === 'T' && val.startsWith('ST=')) {
      const st = val.slice(3);
      if (st === 'LISTEN') {
        const a = splitLsofAddr(name);
        listening.push({ pid, host: a.host, port: a.port });
      } else if (st === 'ESTABLISHED' && name.includes('->')) {
        const [l, r] = name.split('->');
        const local = splitLsofAddr(l), remote = splitLsofAddr(r);
        conns.push({ pid, local, remote, inbound: listenPorts.has(local.port) && classifyHost(remote.host) !== 'local' });
      }
    }
  }
  const names = await processNames([...new Set([...conns, ...listening].map((c) => c.pid))]);
  for (const c of conns) c.process = names.get(c.pid) || String(c.pid);
  for (const l of listening) l.process = names.get(l.pid) || String(l.pid);

  // remote-access services: enabled = listening on a non-local address; sessions = established on that port
  const services = Object.entries(SERVICES)
    .map(([port, label]) => {
      port = Number(port);
      const enabled = listen.some((l) => l.port === port && classifyHost(l.host) !== 'local');
      const sessions = established.filter((e) => e.local.port === port && classifyHost(e.remote.host) !== 'local');
      return { port, label, enabled, sessions: sessions.map((s) => s.remote.host) };
    })
    .filter((s) => s.enabled || s.sessions.length);

  // terminal logins; remote ones show "(host)"
  const logins = whoOut.split('\n').filter(Boolean).map((l) => {
    const host = l.match(/\(([^)]+)\)\s*$/)?.[1] || null;
    const [user, tty] = l.trim().split(/\s+/);
    return { user, tty, host, remote: Boolean(host) && !/^:\d/.test(host) };
  });

  const external = conns.filter((c) => classifyHost(c.remote.host) !== 'local');
  const outboundSessions = external.filter((c) => REMOTE_CLIENTS.test(c.process));

  // connection counts per process (external only)
  const byProc = new Map();
  for (const c of external) byProc.set(c.process, (byProc.get(c.process) || 0) + 1);

  return {
    services,
    logins,
    remoteLogins: logins.filter((l) => l.remote),
    outboundSessions: outboundSessions.map((c) => ({ process: c.process, pid: c.pid, host: c.remote.host, port: c.remote.port })),
    tailscale: ts,
    established: external,
    establishedTotal: established.filter((e) => classifyHost(e.remote.host) !== 'local').length,
    byProcess: [...byProc.entries()].sort((a, b) => b[1] - a[1]),
    listening: dedupeListening(listening, listen),
  };
}

// one row per (port, address), with the owning process when lsof can see it
function dedupeListening(own, all) {
  const seen = new Map();
  for (const l of all) {
    const key = `${l.host}:${l.port}`;
    if (!seen.has(key)) seen.set(key, { host: l.host, port: l.port, process: SERVICES[l.port] ? SERVICES[l.port] : null, exposure: classifyHost(l.host) === 'local' ? 'local' : 'network' });
  }
  for (const l of own) {
    const host = l.host === '*' ? '*' : l.host;
    const row = seen.get(`${host}:${l.port}`) || [...seen.values()].find((r) => r.port === l.port);
    if (row) { row.process = l.process; row.pid = l.pid; }
  }
  return [...seen.values()].sort((a, b) => (a.exposure === b.exposure ? a.port - b.port : a.exposure === 'network' ? -1 : 1));
}

// ---------- PM2 ----------

let pm2Bin;
function findPm2() {
  if (pm2Bin !== undefined) return pm2Bin;
  const home = os.homedir();
  const candidates = [
    ...(process.env.PATH || '').split(':').map((d) => path.join(d, 'pm2')),
    path.join(home, 'Library/pnpm/pm2'),
    '/opt/homebrew/bin/pm2',
    '/usr/local/bin/pm2',
    path.join(home, '.npm-global/bin/pm2'),
    path.join(home, '.volta/bin/pm2'),
    path.join(home, '.bun/bin/pm2'),
  ];
  pm2Bin = candidates.find((p) => { try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; } }) || null;
  return pm2Bin;
}

// pm2 is a node script: make sure `node` resolves even under launchd's minimal PATH
const pm2Env = () => ({ ...process.env, PATH: `${path.dirname(process.execPath)}:${process.env.PATH || '/usr/bin:/bin'}` });

function runPm2(args, timeout = 10000) {
  const bin = findPm2();
  if (!bin) return Promise.resolve({ ok: false, out: '', err: 'pm2 not found' });
  return new Promise((resolve) => {
    execFile(bin, args, { timeout, env: pm2Env(), maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: stdout, err: err ? (stderr || err.message).trim() : '' }),
    );
  });
}

export async function samplePm2() {
  if (!findPm2()) return { available: false, apps: [] };
  const r = await runPm2(['jlist']);
  if (!r.ok) return { available: true, error: r.err, apps: [] };
  let list;
  try {
    // pm2 can print warnings before the JSON
    list = JSON.parse(r.out.slice(r.out.indexOf('[')));
  } catch {
    return { available: true, error: 'could not parse pm2 output', apps: [] };
  }
  return {
    available: true,
    apps: list.map((p) => ({
      id: p.pm_id,
      name: p.name,
      pid: p.pid,
      status: p.pm2_env?.status,
      cpu: p.monit?.cpu ?? 0,
      memory: p.monit?.memory ?? 0,
      restarts: p.pm2_env?.restart_time ?? 0,
      unstableRestarts: p.pm2_env?.unstable_restarts ?? 0,
      uptime: p.pm2_env?.pm_uptime ? Date.now() - p.pm2_env.pm_uptime : 0,
      mode: p.pm2_env?.exec_mode?.replace('_mode', ''),
      instances: p.pm2_env?.instances,
      cwd: p.pm2_env?.pm_cwd,
      script: p.pm2_env?.pm_exec_path,
      outLog: p.pm2_env?.pm_out_log_path,
      errLog: p.pm2_env?.pm_err_log_path,
      node: p.pm2_env?.node_version,
      version: p.pm2_env?.version,
      watch: Boolean(p.pm2_env?.watch),
    })),
  };
}

export const pm2Action = (action, id) => runPm2([action, String(id)], 30000);

// last N lines of a log file without reading the whole thing
export function tailFile(file, lines = 50, maxBytes = 64 * 1024) {
  try {
    const fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    return buf.toString('utf8').split('\n').filter((l) => l.length).slice(-lines);
  } catch {
    return [];
  }
}

// ---------- Docker ----------

let dockerBin;
function findDocker() {
  if (dockerBin !== undefined) return dockerBin;
  const candidates = [
    ...(process.env.PATH || '').split(':').map((d) => path.join(d, 'docker')),
    '/usr/local/bin/docker',
    '/opt/homebrew/bin/docker',
    path.join(os.homedir(), '.docker/bin/docker'),
    '/Applications/Docker.app/Contents/Resources/bin/docker',
    path.join(os.homedir(), '.orbstack/bin/docker'),
  ];
  dockerBin = candidates.find((p) => { try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; } }) || null;
  return dockerBin;
}

function runDocker(args, timeout = 10000) {
  const bin = findDocker();
  if (!bin) return Promise.resolve({ ok: false, out: '', err: 'docker not found' });
  return new Promise((resolve) => {
    execFile(bin, args, { timeout, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, PATH: `${path.dirname(bin)}:/usr/local/bin:/opt/homebrew/bin:${process.env.PATH || '/usr/bin:/bin'}` } },
      (err, stdout, stderr) => resolve({ ok: !err, out: stdout, stderr, err: err ? (stderr || err.message).trim() : '' }));
  });
}

const jsonLines = (s) => s.split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });

// "74.92MiB", "1.06GB", "0B" -> bytes
export function parseSize(s) {
  const m = /^([\d.]+)\s*([kKMGTP]?i?B)?$/.exec(String(s || '').trim());
  if (!m) return 0;
  const unit = (m[2] || 'B').replace(/^k/, 'K');
  const pow = { B: 0, KB: 1, KiB: 1, MB: 2, MiB: 2, GB: 3, GiB: 3, TB: 4, TiB: 4, PB: 5, PiB: 5 }[unit] ?? 0;
  return parseFloat(m[1]) * (unit.includes('i') ? 1024 : 1000) ** pow;
}
const pair = (s) => String(s || '').split(' / ').map(parseSize);

function labelsOf(s) {
  const out = {};
  // labels are comma-joined; values can contain commas, so only split before "key="
  for (const part of String(s || '').split(/,(?=[\w.\/-]+=)/)) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i)] = part.slice(i + 1);
  }
  return out;
}

let dockerInfo = null, dockerInfoAt = 0;
export async function sampleDocker() {
  if (!findDocker()) return { available: false, containers: [] };
  const ps = await runDocker(['ps', '-a', '--format', '{{json .}}']);
  if (!ps.ok) {
    const down = /Cannot connect|Is the docker daemon running|docker.sock/i.test(ps.err);
    return { available: true, running: false, error: down ? 'Docker is not running' : ps.err.split('\n')[0], containers: [] };
  }
  if (Date.now() - dockerInfoAt > 60_000) {
    const r = await runDocker(['info', '--format', '{{json .}}']);
    if (r.ok) {
      try {
        const d = JSON.parse(r.out);
        dockerInfo = { version: d.ServerVersion, cpus: d.NCPU, memTotal: d.MemTotal, images: d.Images, os: d.OperatingSystem, name: d.Name };
      } catch {}
    }
    dockerInfoAt = Date.now();
  }
  const containers = jsonLines(ps.out).map((c) => {
    const labels = labelsOf(c.Labels);
    const health = /\((healthy|unhealthy|health: starting)\)/.exec(c.Status)?.[1]?.replace('health: ', '') || null;
    return {
      id: c.ID,
      name: c.Names,
      image: c.Image,
      state: c.State, // running | exited | paused | restarting | created | dead
      status: c.Status,
      health,
      ports: c.Ports || '',
      networks: c.Networks || '',
      mounts: c.Mounts || '',
      created: c.CreatedAt,
      runningFor: c.RunningFor,
      size: c.Size,
      command: c.Command?.replace(/^"|"$/g, ''),
      project: labels['com.docker.compose.project'] || null,
      service: labels['com.docker.compose.service'] || null,
      workdir: labels['com.docker.compose.project.working_dir'] || null,
    };
  });
  // compose projects together, running first within each
  const rank = (c) => (c.state === 'running' ? 0 : c.state === 'restarting' || c.state === 'paused' ? 1 : 2);
  containers.sort((a, b) => (a.project ? 0 : 1) - (b.project ? 0 : 1) || (a.project || '').localeCompare(b.project || '') || rank(a) - rank(b) || a.name.localeCompare(b.name));
  return { available: true, running: true, info: dockerInfo, containers };
}

// live CPU / memory / IO for running containers (takes ~2 s: docker samples over an interval)
export async function sampleDockerStats() {
  const r = await runDocker(['stats', '--no-stream', '--format', '{{json .}}'], 20000);
  if (!r.ok) return null;
  const out = {};
  for (const s of jsonLines(r.out)) {
    const [memUsed, memLimit] = pair(s.MemUsage);
    const [netRx, netTx] = pair(s.NetIO);
    const [blockRead, blockWrite] = pair(s.BlockIO);
    out[s.ID] = { cpu: parseFloat(s.CPUPerc) || 0, memUsed, memLimit, memPct: parseFloat(s.MemPerc) || 0, netRx, netTx, blockRead, blockWrite, pids: Number(s.PIDs) || 0 };
  }
  return out;
}

export async function dockerLogs(id, lines = 200) {
  // timestamps let us merge stdout and stderr back into the order they were written
  const r = await runDocker(['logs', '--tail', String(lines), '--timestamps', id], 10000);
  if (!r.ok && !r.out && !r.stderr) return { error: r.err, lines: [] };
  const tag = (txt, err) => txt.split('\n').filter(Boolean).map((l) => ({ t: l.slice(0, 30), text: l.replace(/^\S+Z\s?/, ''), err }));
  const all = [...tag(r.out, false), ...tag(r.stderr || '', true)].sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
  return { lines: all.slice(-lines) };
}

export const dockerAction = (action, id) => runDocker([action, id], 60000);
