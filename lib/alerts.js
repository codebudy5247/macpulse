// Threshold alerts: a rule fires once its condition has held for `forSeconds`,
// clears with a little hysteresis, then stays quiet for `cooldownMinutes`.
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { PATHS, ensureDirs } from './config.js';
import { fmtMem, fmtPct, fmtSize, fmtDuration } from './format.js';

const HYSTERESIS = 5; // percentage points below threshold before an alert clears

// Send a macOS notification. Text is passed as argv, never spliced into the script.
export function notify(title, message, { sound = true, subtitle = '' } = {}) {
  const script = [
    'on run argv',
    sound
      ? 'display notification (item 2 of argv) with title (item 1 of argv) subtitle (item 3 of argv) sound name "Funk"'
      : 'display notification (item 2 of argv) with title (item 1 of argv) subtitle (item 3 of argv)',
    'end run',
  ];
  return new Promise((resolve) => {
    execFile('osascript', [...script.flatMap((l) => ['-e', l]), title, message, subtitle], { timeout: 5000 }, (err) =>
      resolve(!err),
    );
  });
}

export function logAlert(entry) {
  ensureDirs();
  fs.appendFileSync(PATHS.alertsLog, JSON.stringify(entry) + '\n');
}

export function readRecentAlerts(n = 20) {
  try {
    const lines = fs.readFileSync(PATHS.alertsLog, 'utf8').trim().split('\n');
    return lines.slice(-n).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch {
    return [];
  }
}

const topBy = (procs, key) => (procs?.list?.length ? [...procs.list].sort((a, b) => b[key] - a[key])[0] : null);

const pm2History = new Map(); // app name -> [{ t, restarts }]

// Build the list of checks from the latest readings.
function checks(cfg, fast, slow, procs, pm2, now = Date.now()) {
  const r = cfg.rules;
  const out = [];
  if (r.cpu?.enabled && fast) {
    const v = fast.cpu.total;
    const top = topBy(procs, 'cpu');
    out.push({
      key: 'cpu', rule: r.cpu, value: v,
      breach: v >= r.cpu.threshold, clear: v < r.cpu.threshold - HYSTERESIS,
      title: 'High CPU usage',
      message: `CPU at ${fmtPct(v)} for over ${fmtDuration(r.cpu.forSeconds)}${top ? ` · top: ${top.name} (${top.cpu.toFixed(0)}%)` : ''}`,
    });
  }
  if (r.memory?.enabled && fast?.mem.pressure != null) {
    const v = fast.mem.pressure;
    const top = topBy(procs, 'rss');
    out.push({
      key: 'memory', rule: r.memory, value: v,
      breach: v >= r.memory.threshold, clear: v < r.memory.threshold - HYSTERESIS,
      title: 'High memory pressure',
      message: `Memory pressure ${fmtPct(v)}, swap ${fmtMem(fast.mem.swapUsed)}${top ? ` · top: ${top.name} (${fmtMem(top.rss)})` : ''}`,
    });
  }
  if (r.disk?.enabled && slow) {
    for (const d of slow.disks) {
      out.push({
        key: `disk:${d.mount}`, rule: r.disk, value: d.pct,
        breach: d.pct >= r.disk.threshold, clear: d.pct < r.disk.threshold - 1,
        title: 'Disk almost full',
        message: `${d.name} is ${fmtPct(d.pct)} full · ${fmtSize(d.available)} free`,
      });
    }
  }
  if (r.battery?.enabled && slow?.battery) {
    const b = slow.battery;
    const discharging = !b.charging && !b.ac;
    out.push({
      key: 'battery', rule: r.battery, value: b.percent,
      breach: discharging && b.percent <= r.battery.threshold,
      clear: !discharging || b.percent > r.battery.threshold + HYSTERESIS,
      title: 'Battery low',
      message: `Battery at ${b.percent}%${b.timeRemaining ? ` · about ${fmtDuration(b.timeRemaining * 60)} left` : ''} — plug in the charger`,
    });
  }
  if (r.pm2?.enabled && pm2?.apps) {
    const windowMs = (r.pm2.windowMinutes || 5) * 60_000;
    for (const a of pm2.apps) {
      const hist = (pm2History.get(a.name) || []).filter((h) => h.t >= now - windowMs);
      hist.push({ t: now, restarts: a.restarts });
      pm2History.set(a.name, hist);
      const recent = a.restarts - hist[0].restarts;
      const looping = recent >= (r.pm2.restarts || 3);
      out.push({
        key: `pm2:${a.name}`, rule: { ...r.pm2, forSeconds: 0 }, value: recent,
        breach: a.status === 'errored' || looping,
        clear: a.status === 'online' && !looping,
        title: a.status === 'errored' ? `PM2 app errored: ${a.name}` : `PM2 app crash-looping: ${a.name}`,
        message: a.status === 'errored' ? `${a.name} is in errored state (${a.restarts} restarts total)` : `${a.name} restarted ${recent}× in ${r.pm2.windowMinutes || 5} min`,
      });
    }
  }
  if (r.thermal?.enabled && slow?.thermal) {
    const t = slow.thermal;
    out.push({
      key: 'thermal', rule: r.thermal, value: t.speedLimit,
      breach: t.state !== 'nominal', clear: t.state === 'nominal',
      title: 'Mac is thermally throttled',
      message: t.speedLimit ? `CPU limited to ${t.speedLimit}% speed` : 'macOS reported a thermal warning',
    });
  }
  return out;
}

export class AlertEngine {
  constructor(cfg) {
    this.cfg = cfg;
    this.state = new Map(); // key -> { since, active, firedAt, resolvedAt, title, message }
  }

  // Returns { fired, resolved, active } for this tick.
  evaluate({ fast, slow, procs, pm2 }, now = Date.now()) {
    const fired = [], resolved = [];
    const cooldown = (this.cfg.cooldownMinutes ?? 15) * 60_000;
    const list = checks(this.cfg, fast, slow, procs, pm2, now);
    // a volume that was unmounted while alerting: clear it
    if (slow) {
      const seen = new Set(list.map((c) => c.key));
      for (const [key, s] of this.state) {
        if ((key.startsWith('disk:') || (pm2 && key.startsWith('pm2:'))) && !seen.has(key)) this.state.delete(key);
      }
    }
    for (const c of list) {
      const s = this.state.get(c.key) || { since: null, active: false, firedAt: 0, resolvedAt: 0 };
      const hold = (c.rule.forSeconds || 0) * 1000;
      if (c.breach) {
        s.since ??= now;
        const coolingDown = s.resolvedAt && now - s.resolvedAt < cooldown;
        if (!s.active && now - s.since >= hold && !coolingDown) {
          Object.assign(s, { active: true, firedAt: now, title: c.title, message: c.message });
          fired.push({ key: c.key, title: c.title, message: c.message, value: c.value });
        }
        if (s.active) s.message = c.message; // keep the live message fresh
      } else {
        s.since = null;
        if (s.active && c.clear) {
          Object.assign(s, { active: false, resolvedAt: now });
          resolved.push({ key: c.key, title: c.title, value: c.value });
        }
      }
      this.state.set(c.key, s);
    }
    const active = [...this.state.entries()]
      .filter(([, s]) => s.active)
      .map(([key, s]) => ({ key, title: s.title, message: s.message, since: s.firedAt }));
    return { fired, resolved, active };
  }
}
