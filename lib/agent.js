// Background agent: samples on a timer, raises notifications, and publishes
// a status file that the menu-bar app and the dashboard read.
import fs from 'node:fs';
import { loadConfig, PATHS, writeJSON, snoozedUntil, ensureDirs } from './config.js';
import { prime, sampleFast, sampleSlow, sampleProcs, sampleStatic } from './collector.js';
import { AlertEngine, notify, logAlert, readRecentAlerts } from './alerts.js';
import { samplePm2 } from './sources.js';

const log = (...a) => console.log(new Date().toISOString(), ...a);

export async function runAgent() {
  ensureDirs();
  let cfg = loadConfig();
  let cfgMtime = fs.statSync(PATHS.config).mtimeMs;
  let engine = new AlertEngine(cfg);

  const info = await sampleStatic();
  await prime();
  log(`agent started (pid ${process.pid}), interval ${cfg.intervalSeconds}s`);

  // last ~10 minutes of readings, so the dashboard opens with full charts
  const HIST_MAX = 120;
  const hist = { cpu: [], rx: [], tx: [], read: [], write: [], gpu: [] };
  const keep = (k, v) => { hist[k].push(Math.round(v * 10) / 10); if (hist[k].length > HIST_MAX) hist[k].shift(); };

  let slow = null, procs = null, pm2 = null, lastSlow = 0, lastProcs = 0, lastPm2 = 0, busy = false;

  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      // pick up threshold edits without a restart
      const m = fs.statSync(PATHS.config).mtimeMs;
      if (m !== cfgMtime) {
        cfgMtime = m;
        cfg = loadConfig();
        engine = Object.assign(new AlertEngine(cfg), { state: engine.state });
        log('config reloaded');
      }

      const now = Date.now();
      const fastP = sampleFast();
      if (now - lastProcs >= 15_000) { procs = await sampleProcs(10); lastProcs = now; }
      if (now - lastSlow >= 60_000) { slow = await sampleSlow({ wifi: false }); lastSlow = now; }
      if (now - lastPm2 >= 30_000) { pm2 = await samplePm2(); lastPm2 = now; }
      const fast = await fastP;
      keep('cpu', fast.cpu.total); keep('gpu', fast.gpu.utilization ?? 0);
      keep('rx', fast.net.rx); keep('tx', fast.net.tx); keep('read', fast.disk.read); keep('write', fast.disk.write);

      const { fired, resolved, active } = engine.evaluate({ fast, slow, procs, pm2: now === lastPm2 ? pm2 : null }, now);
      const muted = snoozedUntil();
      for (const a of fired) {
        logAlert({ t: now, type: 'fired', ...a, muted: Boolean(muted) });
        log('ALERT', a.title, '-', a.message, muted ? '(snoozed)' : '');
        if (!muted) await notify(a.title, a.message, { sound: cfg.sound, subtitle: info.hostname });
      }
      for (const r of resolved) {
        logAlert({ t: now, type: 'resolved', ...r });
        log('resolved', r.key);
      }

      writeJSON(PATHS.status, {
        t: now,
        pid: process.pid,
        interval: cfg.intervalSeconds,
        host: info.hostname,
        model: info.model,
        chip: info.cpu.brand,
        cpu: { total: fast.cpu.total, user: fast.cpu.user, system: fast.cpu.system, loadavg: fast.cpu.loadavg },
        mem: {
          total: fast.mem.total, used: fast.mem.used, pressure: fast.mem.pressure,
          swapUsed: fast.mem.swapUsed, swapTotal: fast.mem.swapTotal,
        },
        gpu: fast.gpu.utilization,
        net: { rx: fast.net.rx, tx: fast.net.tx },
        disk: { read: fast.disk.read, write: fast.disk.write },
        volumes: slow?.disks.map((d) => ({ name: d.name, pct: d.pct, available: d.available })) || [],
        battery: slow?.battery || null,
        thermal: slow?.thermal?.state || null,
        pm2: pm2?.available ? pm2.apps.map((a) => ({ name: a.name, status: a.status, cpu: a.cpu, memory: a.memory, restarts: a.restarts })) : null,
        uptime: fast.uptime,
        topCpu: procs ? [...procs.list].sort((a, b) => b.cpu - a.cpu).slice(0, 5).map((p) => ({ name: p.name, pid: p.pid, cpu: p.cpu })) : [],
        topMem: procs ? [...procs.list].sort((a, b) => b.rss - a.rss).slice(0, 5).map((p) => ({ name: p.name, pid: p.pid, rss: p.rss })) : [],
        alerts: { active, snoozedUntil: muted || null, recent: readRecentAlerts(8).filter((e) => e.type === 'fired').reverse() },
        history: { interval: cfg.intervalSeconds, end: now, ...hist },
        thresholds: Object.fromEntries(Object.entries(cfg.rules).map(([k, v]) => [k, v.enabled ? v.threshold ?? true : null])),
      });
    } catch (err) {
      log('tick failed:', err.stack || err.message);
    } finally {
      busy = false;
    }
  };

  await tick();
  const timer = setInterval(tick, Math.max(1, cfg.intervalSeconds) * 1000);
  const stop = () => { clearInterval(timer); log('agent stopped'); process.exit(0); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
