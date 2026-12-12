// Tools the pcmon agent can use to inspect and manage this Mac.
// Each tool: { name, description, input_schema, action?: true, run(input, ctx) -> string }.
// Tools marked `action` change something; they call ctx.approve() first and do nothing unless the user says yes.
import { MAC_TOOLS } from './mac-tools.js';
import { BROWSER_TOOLS } from './browser-tools.js';
import fs from 'node:fs';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { prime, sampleFast, sampleProcs, sampleSlow, sampleStatic } from './collector.js';
import { loadConfig, readJSON, writeJSON, PATHS, snoozedUntil } from './config.js';
import { readRecentAlerts } from './alerts.js';
import { samplePm2, pm2Action, tailFile, sampleDocker, sampleDockerStats, dockerLogs, dockerAction, sampleRemote } from './sources.js';
import { refreshUsage, usageSummary } from './claude.js';
import { fmtMem, fmtSize, fmtRate, fmtPct, fmtDuration, fmtTime } from './format.js';

const OUT_MAX = 8000;
const clip = (s, n = OUT_MAX) => (s.length > n ? s.slice(0, n) + `\n…(${s.length - n} more characters cut)` : s);

let primed = null;
async function fast() {
  if (!primed) primed = prime().then(() => new Promise((r) => setTimeout(r, 1000)));
  await primed;
  return sampleFast();
}

function run(cmd, args, { timeout = 60_000, cwd } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, cwd, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ code: err ? (err.code ?? 1) : 0, out: String(stdout), err: String(stderr), timedOut: err?.killed }));
  });
}

async function procName(pid) {
  const r = await run('ps', ['-o', 'comm=', '-p', String(pid)]);
  return r.out.trim().split('/').pop() || null;
}

const denied = (what) => `The user declined: ${what}. Nothing was changed.`;

// ---------- read-only ----------
const readTools = [
  {
    name: 'get_system_status',
    description: 'Current health of this Mac: CPU (total, per core, load), memory (used, pressure, swap, breakdown), GPU, disks, battery, thermal state, network and disk throughput, uptime. Call this first for any question about performance, slowness, heat, battery or storage.',
    input_schema: { type: 'object', properties: {} },
    async run() {
      // the background monitor rewrites status.json every few seconds: use it when fresh (instant vs ~2 s)
      const st = readJSON(PATHS.status);
      if (st?.t && Date.now() - st.t < 20_000 && st.cpu && st.mem) {
        const bt = st.battery;
        return [
          `Machine: ${st.model}, ${st.chip}, ${fmtMem(st.mem.total)} RAM, up ${fmtDuration(st.uptime)}`,
          `CPU: ${fmtPct(st.cpu.total)} (user ${fmtPct(st.cpu.user)}, system ${fmtPct(st.cpu.system)}), load ${st.cpu.loadavg.map((x) => x.toFixed(2)).join(' ')}`,
          `Memory: ${fmtMem(st.mem.used)} of ${fmtMem(st.mem.total)} used, pressure ${fmtPct(st.mem.pressure)}, swap ${fmtMem(st.mem.swapUsed)} of ${fmtMem(st.mem.swapTotal)}`,
          `GPU: ${fmtPct(st.gpu)}`,
          `Network: down ${fmtRate(st.net.rx)}, up ${fmtRate(st.net.tx)}. Disk I/O: read ${fmtRate(st.disk.read)}, write ${fmtRate(st.disk.write)}`,
          ...(st.volumes || []).map((d) => `Disk ${d.name}: ${fmtPct(d.pct)} used, ${fmtSize(d.available)} free`),
          bt ? `Battery: ${bt.percent}% ${bt.charging ? 'charging' : bt.ac ? 'on AC' : 'discharging'}, health ${fmtPct(bt.health)}, ${bt.cycles} cycles${bt.timeRemaining > 0 && !bt.ac ? `, about ${fmtDuration(bt.timeRemaining * 60)} left` : ''}` : 'Battery: none',
          `Thermal: ${st.thermal}`,
          `Top CPU: ${(st.topCpu || []).slice(0, 5).map((x) => `${x.name} ${x.cpu?.toFixed?.(0) ?? x.cpu}%`).join(', ')}`,
        ].join('\n');
      }
      const [f, sl, info] = await Promise.all([fast(), sampleSlow({ wifi: false }), sampleStatic()]);
      const b = f.mem.breakdown;
      const L = [
        `Machine: ${info.model}, ${info.cpu.brand}, ${fmtMem(info.memTotal)} RAM, ${info.os}, up ${fmtDuration(f.uptime)}`,
        `CPU: ${fmtPct(f.cpu.total)} (user ${fmtPct(f.cpu.user)}, system ${fmtPct(f.cpu.system)}), load ${f.cpu.loadavg.map((x) => x.toFixed(2)).join(' ')}, cores ${f.cpu.cores.map((c) => c.toFixed(0)).join('/')}%`,
        `Memory: ${fmtMem(f.mem.used)} of ${fmtMem(f.mem.total)} used, pressure ${fmtPct(f.mem.pressure)}, swap ${fmtMem(f.mem.swapUsed)} of ${fmtMem(f.mem.swapTotal)}` +
          (b ? ` (app ${fmtMem(b.app)}, wired ${fmtMem(b.wired)}, compressed ${fmtMem(b.compressed)}, cached ${fmtMem(b.cached)}, free ${fmtMem(b.free)})` : ''),
        `GPU: ${fmtPct(f.gpu.utilization)}, ${fmtMem(f.gpu.memUsed)} in use`,
        `Network: down ${fmtRate(f.net.rx)}, up ${fmtRate(f.net.tx)}. Disk I/O: read ${fmtRate(f.disk.read)}, write ${fmtRate(f.disk.write)}`,
        ...sl.disks.map((d) => `Disk ${d.name} (${d.mount}): ${fmtPct(d.pct)} used, ${fmtSize(d.available)} free of ${fmtSize(d.size)}`),
        sl.battery ? `Battery: ${sl.battery.percent}% ${sl.battery.charging ? 'charging' : sl.battery.ac ? 'on AC' : 'discharging'}, health ${fmtPct(sl.battery.health)}, ${sl.battery.cycles} cycles` : 'Battery: none',
        `Thermal: ${sl.thermal.state}`,
      ];
      return L.join('\n');
    },
  },
  {
    name: 'list_processes',
    description: 'List the top processes by CPU or memory, optionally filtered by name. Returns PID, name, CPU %, memory and user.',
    input_schema: {
      type: 'object',
      properties: {
        sort_by: { type: 'string', enum: ['cpu', 'memory'], description: 'Sort order (default cpu)' },
        limit: { type: 'integer', description: 'How many to return (default 15, max 60)' },
        name_filter: { type: 'string', description: 'Only processes whose name contains this text (case-insensitive)' },
      },
    },
    async run({ sort_by = 'cpu', limit = 15, name_filter }) {
      const p = await sampleProcs(200);
      let list = p.list;
      if (name_filter) list = list.filter((x) => x.name.toLowerCase().includes(name_filter.toLowerCase()));
      list = [...list].sort((a, b) => (sort_by === 'memory' ? b.rss - a.rss : b.cpu - a.cpu)).slice(0, Math.min(60, limit));
      return `${p.all} processes total, ${p.running} running. Showing ${list.length} by ${sort_by}:\n` +
        list.map((x) => `${x.pid}\t${x.name}\tcpu ${x.cpu.toFixed(1)}%\tmem ${fmtMem(x.rss)}\tuser ${x.user}`).join('\n');
    },
  },
  {
    name: 'process_info',
    description: 'Details for one process: full command line, parent, user, CPU, memory, run time, working directory and its network ports/connections.',
    input_schema: { type: 'object', properties: { pid: { type: 'integer' } }, required: ['pid'] },
    async run({ pid }) {
      const ps = await run('ps', ['-o', 'pid=,ppid=,user=,%cpu=,%mem=,rss=,etime=,state=,command=', '-p', String(pid)]);
      if (!ps.out.trim()) return `No process with PID ${pid}.`;
      const [, ppid, user, cpu, mem, rss, etime, state, ...cmd] = ps.out.trim().split(/\s+/);
      const cwd = (await run('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'])).out.split('\n').find((l) => l.startsWith('n'))?.slice(1);
      const net = (await run('lsof', ['-a', '-p', String(pid), '-iTCP', '-iUDP', '-nP'])).out.trim().split('\n').slice(1, 30)
        .map((l) => l.split(/\s+/).slice(7).join(' '));
      const parent = await procName(ppid);
      return [
        `PID ${pid}, parent ${ppid} (${parent || '?'}), user ${user}, state ${state}, running ${etime}`,
        `CPU ${cpu}%, memory ${fmtMem(Number(rss) * 1024)} (${mem}%)`,
        `Command: ${clip(cmd.join(' '), 1500)}`,
        `Working directory: ${cwd || 'unknown'}`,
        net.length ? `Network:\n${net.join('\n')}` : 'Network: none',
      ].join('\n');
    },
  },
  {
    name: 'list_pm2_apps',
    description: 'PM2 apps with status, PID, uptime, restart count, CPU, memory, script and log paths.',
    input_schema: { type: 'object', properties: {} },
    async run() {
      const p = await samplePm2();
      if (!p.available) return 'PM2 is not installed.';
      if (p.error) return `PM2 error: ${p.error}`;
      if (!p.apps.length) return 'No PM2 apps.';
      return p.apps.map((a) => `${a.name} (id ${a.id}): ${a.status}, pid ${a.pid || '-'}, up ${a.status === 'online' ? fmtDuration(a.uptime / 1000) : '-'}, ${a.restarts} restarts (${a.unstableRestarts} unstable), cpu ${a.cpu}%, mem ${fmtMem(a.memory)}, script ${a.script}, cwd ${a.cwd}`).join('\n');
    },
  },
  {
    name: 'pm2_logs',
    description: 'Last lines of a PM2 app\'s output or error log.',
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'App name or id' },
        stream: { type: 'string', enum: ['out', 'err'], description: 'out (default) or err' },
        lines: { type: 'integer', description: 'Default 40, max 200' },
      },
      required: ['name'],
    },
    async run({ name, stream = 'out', lines = 40 }) {
      const p = await samplePm2();
      const a = p.apps?.find((x) => x.name === name || String(x.id) === String(name));
      if (!a) return `No PM2 app named ${name}. Apps: ${(p.apps || []).map((x) => x.name).join(', ')}`;
      const out = tailFile(stream === 'err' ? a.errLog : a.outLog, Math.min(200, lines));
      return out.length ? clip(out.join('\n')) : '(log is empty)';
    },
  },
  {
    name: 'list_docker_containers',
    description: 'Docker containers (all states) with image, state, health, ports, compose project, and live CPU / memory / network for running ones.',
    input_schema: { type: 'object', properties: {} },
    async run() {
      const d = await sampleDocker();
      if (!d.available) return 'Docker is not installed.';
      if (!d.running) return d.error || 'Docker is not running.';
      // live stats take ~2.5 s: wait at most 1.2 s for them, the list matters more
      const stats = await Promise.race([sampleDockerStats(), new Promise((r) => setTimeout(() => r(null), 1200))]) || {};
      const head = d.info ? `Docker ${d.info.version}, VM ${d.info.cpus} CPUs / ${fmtMem(d.info.memTotal)}, ${d.info.images} images.\n` : '';
      return head + (d.containers.map((c) => {
        const s = stats[c.id];
        return `${c.name} [${c.project ? c.project + '/' + c.service : 'standalone'}] image ${c.image}: ${c.status}${c.ports ? `, ports ${c.ports}` : ''}` +
          (s ? `, cpu ${s.cpu.toFixed(1)}%, mem ${fmtMem(s.memUsed)} of ${fmtMem(s.memLimit)}, net ${fmtSize(s.netRx)}/${fmtSize(s.netTx)}` : '');
      }).join('\n') || 'No containers.');
    },
  },
  {
    name: 'docker_logs',
    description: 'Last lines of a Docker container\'s logs (stdout and stderr merged in order).',
    input_schema: {
      type: 'object',
      properties: { container: { type: 'string', description: 'Container name or id' }, lines: { type: 'integer', description: 'Default 60, max 300' } },
      required: ['container'],
    },
    async run({ container, lines = 60 }) {
      const r = await dockerLogs(container, Math.min(300, lines));
      if (r.error) return `Error: ${r.error}`;
      return r.lines.length ? clip(r.lines.map((l) => (l.err ? '[stderr] ' : '') + l.text).join('\n')) : '(no output)';
    },
  },
  {
    name: 'network_status',
    description: 'Remote access and network exposure: SSH / Screen Sharing / file sharing state and sessions, remote logins, Tailscale peers, outbound remote sessions, external connections by process, and ports reachable from the network.',
    input_schema: { type: 'object', properties: {} },
    async run() {
      const r = await sampleRemote();
      const L = [];
      L.push(`Remote services: ${r.services.map((s) => `${s.label} ${s.enabled ? 'on' : 'off'}${s.sessions.length ? ` (${s.sessions.length} sessions: ${s.sessions.map((x) => x.remote).join(', ')})` : ''}`).join('; ')}`);
      L.push(`Remote logins: ${r.remoteLogins.map((l) => `${l.user} from ${l.host}`).join(', ') || 'none'}`);
      L.push(`Outbound remote sessions: ${r.outboundSessions.map((o) => `${o.process} → ${o.host}:${o.port}`).join(', ') || 'none'}`);
      if (r.tailscale) L.push(`Tailscale: ${r.tailscale.state}, ip ${r.tailscale.ip}, ${r.tailscale.online}/${r.tailscale.peers} peers online`);
      L.push(`External connections: ${r.establishedTotal}. By process: ${Object.entries(r.byProcess || {}).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, v]) => `${k} ${v}`).join(', ')}`);
      L.push(`Ports open to the network: ${r.listening.filter((l) => l.exposure === 'network').map((l) => `${l.port} (${l.process || 'system'})`).join(', ') || 'none'}`);
      return L.join('\n');
    },
  },
  {
    name: 'disk_usage',
    description: 'Sizes of the items directly inside a folder, largest first. Use it to find what is filling the disk. Can take up to a minute on big folders.',
    input_schema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Folder (default: home folder). ~ is allowed.' }, limit: { type: 'integer', description: 'Default 15' } },
    },
    async run({ path: p = '~', limit = 15 }) {
      const dir = p.replace(/^~(?=$|\/)/, os.homedir());
      if (!fs.existsSync(dir)) return `No such folder: ${dir}`;
      const r = await run('du', ['-x', '-k', '-d', '1', dir], { timeout: 90_000 });
      const rows = r.out.trim().split('\n').map((l) => { const [k, ...n] = l.split('\t'); return { kb: Number(k), name: n.join('\t') }; })
        .filter((x) => x.name && x.name !== dir).sort((a, b) => b.kb - a.kb).slice(0, limit);
      const total = r.out.trim().split('\n').find((l) => l.endsWith('\t' + dir));
      return `${dir}: ${total ? fmtSize(Number(total.split('\t')[0]) * 1024) : '?'} total${r.timedOut ? ' (scan timed out, partial)' : ''}\n` +
        rows.map((x) => `${fmtSize(x.kb * 1024)}\t${x.name.replace(os.homedir(), '~')}`).join('\n');
    },
  },
  {
    name: 'alerts_status',
    description: 'pcmon alert rules and thresholds, active alerts, snooze state, and recent alert history.',
    input_schema: { type: 'object', properties: {} },
    async run() {
      const cfg = loadConfig();
      const st = readJSON(PATHS.status);
      const fresh = st && Date.now() - st.t < 30_000;
      const snooze = snoozedUntil();
      return [
        `Background agent: ${fresh ? 'running' : 'not running'}${snooze ? `, alerts snoozed until ${fmtTime(snooze)}` : ''}`,
        `Rules: ${Object.entries(cfg.rules).map(([k, r]) => `${k} ${r.enabled ? 'on' : 'off'}${r.threshold != null ? ` threshold ${r.threshold}` : ''}${r.forSeconds ? ` for ${r.forSeconds}s` : ''}`).join('; ')}`,
        `Active alerts: ${(st?.alerts?.active || []).map((a) => a.title).join(', ') || 'none'}`,
        `Recent: ${readRecentAlerts(10).filter((e) => e.type === 'fired').map((e) => `${fmtTime(e.t)} ${e.title}`).join('; ') || 'none'}`,
      ].join('\n');
    },
  },
  {
    name: 'claude_usage',
    description: 'Claude Code token usage and estimated cost (API list prices) for today, 7 and 30 days, by project and model.',
    input_schema: { type: 'object', properties: {} },
    async run() {
      await refreshUsage();
      const u = usageSummary();
      const f = (s) => `$${s.cost.toFixed(2)}, ${s.msgs} replies, ${(s.total / 1e6).toFixed(1)}M tokens`;
      return [`Today ${f(u.today)}`, `7 days ${f(u.week)}`, `30 days ${f(u.month)}`,
        `By project (7d): ${u.byProject.slice(0, 8).map((p) => `${p.key} $${p.cost.toFixed(2)}`).join(', ')}`,
        'Costs are estimates at API list prices; Pro/Max plans are not billed per token.'].join('\n');
    },
  },
];

// ---------- actions (each asks the user first) ----------
const actionTools = [
  {
    name: 'kill_process',
    action: true,
    description: 'Stop a process by PID. Sends SIGTERM (graceful) by default; force=true sends SIGKILL. The user is asked to approve first. Prefer quit_app for normal Mac apps.',
    input_schema: {
      type: 'object',
      properties: { pid: { type: 'integer' }, force: { type: 'boolean', description: 'SIGKILL instead of SIGTERM' }, reason: { type: 'string', description: 'Why, shown to the user' } },
      required: ['pid'],
    },
    async run({ pid, force = false, reason }, ctx) {
      if (pid <= 1 || pid === process.pid || pid === process.ppid) return 'Refused: that process cannot be killed from here.';
      const name = await procName(pid);
      if (!name) return `No process with PID ${pid}.`;
      const what = `${force ? 'Force-kill' : 'Stop'} ${name} (PID ${pid})`;
      if (!(await ctx.approve({ tool: 'kill_process', title: what, detail: reason }))) return denied(what);
      try {
        process.kill(pid, force ? 'SIGKILL' : 'SIGTERM');
        return `Sent ${force ? 'SIGKILL' : 'SIGTERM'} to ${name} (${pid}).`;
      } catch (e) {
        return e.code === 'EPERM' ? `Permission denied: ${name} belongs to another user (needs sudo).` : `Failed: ${e.message}`;
      }
    },
  },
  {
    name: 'quit_app',
    action: true,
    description: 'Quit a Mac app gracefully by its name (like choosing Quit from its menu, so it can save work). The user is asked to approve first.',
    input_schema: { type: 'object', properties: { name: { type: 'string', description: 'App name, e.g. "Google Chrome"' }, reason: { type: 'string' } }, required: ['name'] },
    async run({ name, reason }, ctx) {
      const what = `Quit ${name}`;
      if (!(await ctx.approve({ tool: 'quit_app', title: what, detail: reason }))) return denied(what);
      const r = await run('osascript', ['-e', 'on run argv', '-e', 'tell application (item 1 of argv) to quit', '-e', 'end run', name], { timeout: 20_000 });
      return r.code === 0 ? `Asked ${name} to quit.` : `Failed: ${r.err.trim() || 'unknown error'}`;
    },
  },
  {
    name: 'pm2_control',
    action: true,
    description: 'Restart, reload, stop or start a PM2 app. The user is asked to approve first.',
    input_schema: {
      type: 'object',
      properties: { action: { type: 'string', enum: ['restart', 'reload', 'stop', 'start'] }, name: { type: 'string', description: 'App name or id' }, reason: { type: 'string' } },
      required: ['action', 'name'],
    },
    async run({ action, name, reason }, ctx) {
      const what = `PM2 ${action} ${name}`;
      if (!(await ctx.approve({ tool: 'pm2_control', title: what, detail: reason }))) return denied(what);
      const r = await pm2Action(action, name);
      return r.ok ? `${what}: done.` : `${what} failed: ${r.err}`;
    },
  },
  {
    name: 'docker_control',
    action: true,
    description: 'Start, stop, restart, pause or unpause a Docker container. The user is asked to approve first.',
    input_schema: {
      type: 'object',
      properties: { action: { type: 'string', enum: ['start', 'stop', 'restart', 'pause', 'unpause'] }, container: { type: 'string' }, reason: { type: 'string' } },
      required: ['action', 'container'],
    },
    async run({ action, container, reason }, ctx) {
      const what = `Docker ${action} ${container}`;
      if (!(await ctx.approve({ tool: 'docker_control', title: what, detail: reason }))) return denied(what);
      const r = await dockerAction(action, container);
      return r.ok ? `${what}: done.` : `${what} failed: ${r.err}`;
    },
  },
  {
    name: 'update_alert_rule',
    action: true,
    description: 'Change a pcmon alert rule: turn it on/off, set its threshold (percent; for battery the low level), or how long it must hold (seconds). Rules: cpu, memory, disk, battery, thermal, pm2. The background agent picks up the change within seconds. The user is asked to approve first.',
    input_schema: {
      type: 'object',
      properties: {
        rule: { type: 'string', enum: ['cpu', 'memory', 'disk', 'battery', 'thermal', 'pm2'] },
        enabled: { type: 'boolean' },
        threshold: { type: 'number' },
        for_seconds: { type: 'integer' },
      },
      required: ['rule'],
    },
    async run({ rule, enabled, threshold, for_seconds }, ctx) {
      const file = readJSON(PATHS.config) || {};
      const cur = { ...(loadConfig().rules[rule] || {}) };
      const next = { ...cur, ...(enabled != null && { enabled }), ...(threshold != null && { threshold }), ...(for_seconds != null && { forSeconds: for_seconds }) };
      const what = `Alert rule "${rule}": ${['enabled', 'threshold', 'forSeconds'].filter((k) => next[k] !== cur[k]).map((k) => `${k} ${cur[k]} → ${next[k]}`).join(', ') || 'no change'}`;
      if (!(await ctx.approve({ tool: 'update_alert_rule', title: what }))) return denied(what);
      file.rules = { ...(file.rules || {}), [rule]: next };
      writeJSON(PATHS.config, file);
      return `Saved. ${what}.`;
    },
  },
  {
    name: 'snooze_alerts',
    action: true,
    description: 'Mute pcmon alert notifications for some minutes, or resume them with minutes = 0. The user is asked to approve first.',
    input_schema: { type: 'object', properties: { minutes: { type: 'integer' } }, required: ['minutes'] },
    async run({ minutes }, ctx) {
      const what = minutes > 0 ? `Snooze alerts for ${minutes} min` : 'Resume alerts';
      if (!(await ctx.approve({ tool: 'snooze_alerts', title: what }))) return denied(what);
      if (minutes > 0) fs.writeFileSync(PATHS.snooze, String(Date.now() + minutes * 60_000));
      else fs.rmSync(PATHS.snooze, { force: true });
      return `${what}: done.`;
    },
  },
  {
    name: 'run_shell_command',
    action: true,
    description: 'Run a shell command (zsh, in the home folder, 60 s limit) and return its output. Use it only when no other tool fits, e.g. brew, launchctl, log show, mdfind, defaults read. Never use sudo. The user sees the exact command and must approve every run.',
    input_schema: {
      type: 'object',
      properties: { command: { type: 'string' }, reason: { type: 'string', description: 'One line: why this command is needed' } },
      required: ['command', 'reason'],
    },
    async run({ command, reason }, ctx) {
      if (/(^|[\s;&|])sudo(\s|$)/.test(command)) return 'Refused: sudo is not available here. Tell the user the command to run themselves.';
      if (!(await ctx.approve({ tool: 'run_shell_command', title: `Run: ${command}`, detail: reason, always: false }))) return denied(`run "${command}"`);
      const r = await run('/bin/zsh', ['-lc', command], { timeout: 60_000, cwd: os.homedir() });
      const out = (r.out + (r.err ? `\n[stderr]\n${r.err}` : '')).trim();
      return `exit ${r.timedOut ? 'timeout after 60s' : r.code}\n${clip(out || '(no output)')}`;
    },
  },
];

// everyday Mac control (folders, web, apps, media, settings…) lives in mac-tools.js
export const TOOLS = [...readTools, ...MAC_TOOLS, ...BROWSER_TOOLS, ...actionTools];
export const toolByName = (n) => TOOLS.find((t) => t.name === n);

// Minimal JSON-schema check for our flat schemas (types, enums, required).
export function validateInput(tool, input) {
  const s = tool.input_schema;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return 'input must be an object';
  for (const r of s.required || []) if (input[r] == null) return `missing required field "${r}"`;
  for (const [k, v] of Object.entries(input)) {
    const p = s.properties?.[k];
    if (!p) continue;
    const ok = p.type === 'integer' ? Number.isInteger(v) : p.type === 'number' ? typeof v === 'number' : p.type === 'array' ? Array.isArray(v) : typeof v === p.type;
    if (!ok) return `"${k}" must be ${p.type}`;
    if (p.enum && !p.enum.includes(v)) return `"${k}" must be one of ${p.enum.join(', ')}`;
  }
  return null;
}

export async function runTool(name, input, ctx) {
  const tool = toolByName(name);
  if (!tool) return { ok: false, text: `Unknown tool ${name}` };
  const bad = validateInput(tool, input);
  if (bad) return { ok: false, text: `Invalid input: ${bad}` };
  try {
    return { ok: true, text: await tool.run(input, ctx) };
  } catch (e) {
    return { ok: false, text: `Tool failed: ${e.message}` };
  }
}

