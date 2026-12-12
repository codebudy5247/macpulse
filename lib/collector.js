// System metric samplers shared by the dashboard and the background agent.
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import si from 'systeminformation';

const run = promisify(execFile);

export async function sh(cmd, args = []) {
  try {
    const { stdout } = await run(cmd, args, { timeout: 5000, maxBuffer: 8 * 1024 * 1024 });
    return stdout;
  } catch {
    return '';
  }
}

// ---------- macOS-specific readings ----------

// GPU utilisation from the accelerator driver (no sudo needed).
async function gpuStats() {
  const out = await sh('ioreg', ['-r', '-d', '1', '-w', '0', '-c', 'IOAccelerator']);
  const num = (key) => {
    const m = out.match(new RegExp(`"${key}"=(\\d+)`));
    return m ? Number(m[1]) : null;
  };
  return {
    utilization: num('Device Utilization %'),
    renderer: num('Renderer Utilization %'),
    tiler: num('Tiler Utilization %'),
    memUsed: num('In use system memory'),
  };
}

// Activity-Monitor style memory breakdown.
async function vmStat() {
  const out = await sh('vm_stat');
  if (!out) return null;
  const page = Number(out.match(/page size of (\d+)/)?.[1] || 16384);
  const get = (label) => {
    const m = out.match(new RegExp(`${label}:\\s+(\\d+)`));
    return m ? Number(m[1]) * page : 0;
  };
  const anonymous = get('Anonymous pages');
  const purgeable = get('Pages purgeable');
  return {
    app: Math.max(0, anonymous - purgeable),
    wired: get('Pages wired down'),
    compressed: get('Pages occupied by compressor'),
    cached: get('File-backed pages') + purgeable,
    free: get('Pages free'),
  };
}

// % of memory macOS considers under pressure (100 - "free percentage").
async function memoryPressure() {
  const out = await sh('memory_pressure', ['-Q']);
  const m = out.match(/free percentage:\s*(\d+)%/);
  return m ? 100 - Number(m[1]) : null;
}

async function thermalState() {
  const out = await sh('pmset', ['-g', 'therm']);
  const limit = out.match(/CPU_Speed_Limit\s*=\s*(\d+)/);
  if (limit && Number(limit[1]) < 100) return { state: 'throttled', speedLimit: Number(limit[1]) };
  const warn = out.match(/thermal warning level[^\d\n]*(\d+)/i);
  if (warn && Number(warn[1]) > 0) return { state: 'warning', speedLimit: null };
  return { state: 'nominal', speedLimit: 100 };
}

// ---------- samplers ----------

export async function sampleStatic() {
  const [cpu, system, osInfo, graphics, mem, computerName] = await Promise.all([
    si.cpu(), si.system(), si.osInfo(), si.graphics(), si.mem(), sh('scutil', ['--get', 'ComputerName']),
  ]);
  return {
    hostname: computerName.trim() || os.hostname(),
    model: system.model,
    os: `${osInfo.distro} ${osInfo.release}`,
    build: osInfo.build,
    kernel: osInfo.kernel,
    arch: osInfo.arch,
    cpu: {
      brand: `${cpu.manufacturer} ${cpu.brand}`.trim(),
      cores: cpu.cores,
      performanceCores: cpu.performanceCores,
      efficiencyCores: cpu.efficiencyCores,
    },
    gpu: graphics.controllers.map((c) => ({ model: c.model, cores: c.cores })),
    memTotal: mem.total,
  };
}

// Call once at startup so the first real sample has valid per-second rates.
export async function prime() {
  await Promise.all([si.currentLoad(), si.networkStats('*'), si.fsStats()]);
}

export async function sampleFast() {
  const [load, mem, net, io, gpu, vm, pressure] = await Promise.all([
    si.currentLoad(), si.mem(), si.networkStats('*'), si.fsStats(), gpuStats(), vmStat(), memoryPressure(),
  ]);
  const active = net.filter((n) => n.operstate === 'up' && n.iface !== 'lo0');
  return {
    t: Date.now(),
    cpu: {
      total: load.currentLoad,
      user: load.currentLoadUser,
      system: load.currentLoadSystem,
      cores: load.cpus.map((c) => c.load),
      loadavg: os.loadavg(),
    },
    mem: {
      total: mem.total,
      used: mem.total - mem.available,
      available: mem.available,
      swapUsed: mem.swapused,
      swapTotal: mem.swaptotal,
      pressure,
      breakdown: vm,
    },
    gpu,
    net: {
      rx: active.reduce((s, n) => s + (n.rx_sec || 0), 0),
      tx: active.reduce((s, n) => s + (n.tx_sec || 0), 0),
      ifaces: active
        .filter((n) => (n.rx_sec || 0) + (n.tx_sec || 0) > 0)
        .map((n) => ({ iface: n.iface, rx: n.rx_sec || 0, tx: n.tx_sec || 0 })),
    },
    disk: { read: io?.rx_sec || 0, write: io?.wx_sec || 0 },
    uptime: os.uptime(),
  };
}

export async function sampleProcs(limit = 60) {
  const p = await si.processes();
  const slim = p.list.map((x) => ({
    pid: x.pid, name: x.name, cpu: x.cpu, mem: x.mem, rss: x.memRss * 1024, user: x.user, state: x.state,
  }));
  // top by CPU ∪ top by memory, so either sort is accurate
  const byCpu = [...slim].sort((a, b) => b.cpu - a.cpu).slice(0, limit);
  const byMem = [...slim].sort((a, b) => b.rss - a.rss).slice(0, limit);
  const list = [...new Map([...byCpu, ...byMem].map((x) => [x.pid, x])).values()];
  return { all: p.all, running: p.running, list };
}

// Wi-Fi details come from system_profiler, which is CPU-heavy — refresh at most once a minute.
let wifiCache = { at: 0, value: null };
async function wifiInfo() {
  if (Date.now() - wifiCache.at > 60000) {
    const w = (await si.wifiConnections().catch(() => []))[0];
    wifiCache = {
      at: Date.now(),
      value: w ? { ssid: w.ssid, channel: w.channel, frequency: w.frequency, signal: w.signalLevel, quality: w.quality, txRate: w.txRate } : null,
    };
  }
  return wifiCache.value;
}

export async function sampleSlow({ wifi = true } = {}) {
  const [fsSize, battery, wifiData, thermal, ifaces] = await Promise.all([
    si.fsSize(), si.battery(), wifi ? wifiInfo() : null, thermalState(), si.networkInterfaces(),
  ]);

  // APFS volumes share a container: one row for the main disk, plus external volumes.
  const disks = [];
  for (const f of fsSize) {
    const isMain = f.mount === '/System/Volumes/Data';
    const isExternal = f.mount.startsWith('/Volumes/');
    if (!isMain && !isExternal) continue;
    disks.push({
      name: isMain ? 'Macintosh HD' : path.basename(f.mount),
      mount: isMain ? '/' : f.mount,
      type: f.type,
      size: f.size,
      used: f.size - f.available,
      available: f.available,
      pct: ((f.size - f.available) / f.size) * 100,
    });
  }

  return {
    disks,
    battery: battery.hasBattery
      ? {
          percent: battery.percent,
          charging: battery.isCharging,
          ac: battery.acConnected,
          cycles: battery.cycleCount,
          health: battery.designedCapacity ? (battery.maxCapacity / battery.designedCapacity) * 100 : null,
          timeRemaining: battery.timeRemaining,
        }
      : null,
    wifi: wifiData,
    thermal,
    interfaces: ifaces
      .filter((i) => i.ip4 && i.iface !== 'lo0')
      .map((i) => ({ iface: i.iface, ip4: i.ip4, type: i.type, isDefault: i.default })),
  };
}
