// Number formatting shared by CLI, dashboard and agent.

export const fmtPct = (v, d = 0) => (v == null || Number.isNaN(v) ? '—' : `${v.toFixed(d)}%`);

export function fmtBytes(b, base = 1024, d = 1) {
  if (b == null || Number.isNaN(b)) return '—';
  const units = base === 1024 ? ['B', 'KB', 'MB', 'GB', 'TB'] : ['B', 'kB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (Math.abs(b) >= base && i < units.length - 1) { b /= base; i++; }
  return `${b.toFixed(i === 0 ? 0 : b >= 100 ? 0 : d)} ${units[i]}`;
}
export const fmtMem = (b) => fmtBytes(b, 1024, 1);
export const fmtSize = (b) => fmtBytes(b, 1000, 1);
export const fmtRate = (b) => `${fmtBytes(b, 1000, 1)}/s`;

export function fmtDuration(sec) {
  sec = Math.floor(sec);
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
  if (d) return `${d}d ${h}h ${m}m`;
  if (h) return `${h}h ${m}m`;
  if (m) return sec % 60 ? `${m}m ${sec % 60}s` : `${m}m`;
  return `${sec}s`;
}

export function fmtTime(t) {
  return new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

export function level(pct, warn = 75, crit = 90) {
  if (pct == null) return 'good';
  return pct >= crit ? 'critical' : pct >= warn ? 'warning' : 'good';
}
