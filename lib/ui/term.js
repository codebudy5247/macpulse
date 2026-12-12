// Terminal drawing primitives: colour, ANSI-aware strings, boxes, gauges, braille charts.
// ---------- colour ----------
const NO_COLOR = 'NO_COLOR' in process.env || !process.stdout.isTTY;
const TRUECOLOR = /truecolor|24bit/i.test(process.env.COLORTERM || '') || process.env.TERM_PROGRAM === 'iTerm.app';

function colorCode(hex, layer = 38) {
  const n = parseInt(hex.slice(1), 16);
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  if (TRUECOLOR) return `\x1b[${layer};2;${r};${g};${b}m`;
  // xterm-256 fallback (Terminal.app): grays use the gray ramp, colours the 6×6×6 cube
  if (Math.abs(r - g) < 10 && Math.abs(g - b) < 10) return `\x1b[${layer};5;${232 + Math.min(23, Math.round((r / 255) * 23))}m`;
  const q = (v) => Math.round((v / 255) * 5);
  return `\x1b[${layer};5;${16 + 36 * q(r) + 6 * q(g) + q(b)}m`;
}
const fgCode = (hex) => colorCode(hex, 38);
const bgCode = (hex) => colorCode(hex, 48);
const RESET = '\x1b[0m';
const paint = (hex) => (s) => (NO_COLOR ? String(s) : fgCode(hex) + s + RESET);
const bold = (s) => (NO_COLOR ? s : `\x1b[1m${s}\x1b[22m`);
const inverse = (s) => (NO_COLOR ? s : `\x1b[7m${s}${RESET}`);
// background fill that survives inner colour resets
const onBg = (hex, fg) => (s) => {
  if (NO_COLOR) return `\x1b[7m${s}\x1b[27m`;
  const open = bgCode(hex) + (fg ? fgCode(fg) : '');
  return open + String(s).replaceAll(RESET, RESET + open) + RESET;
};
// selected row in any list
const highlight = onBg('#264f78', '#ffffff');

const C = {
  blue: paint('#338ced'),
  orange: paint('#e76624'),
  aqua: paint('#00a888'),
  yellow: paint('#d28e05'),
  magenta: paint('#e24d8b'),
  dim: paint('#8c8c8c'),
  border: paint('#4f4f4f'),
  track: paint('#333336'),
  text: paint('#d4d4d4'),
  accent: paint('#338ced'),
  claude: paint('#d97757'),
  good: paint('#0aac23'),
  warning: paint('#fbb315'),
  critical: paint('#dc3c3d'),
};
const STATUS = {
  good: (t = 'Normal') => C.good('●') + ' ' + t,
  warning: (t = 'High') => C.warning('●') + ' ' + t,
  critical: (t = 'Critical') => C.critical('●') + ' ' + t,
};
const levelColor = (lvl) => ({ good: C.blue, warning: C.warning, critical: C.critical })[lvl];

// ---------- ANSI-aware string helpers ----------
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
const vlen = (s) => [...String(s).replace(ANSI, '')].length;
function trunc(s, w) {
  s = String(s);
  if (vlen(s) <= w) return s;
  let out = '', n = 0;
  for (const part of s.split(/(\x1b\[[0-9;?]*[A-Za-z])/)) {
    if (part.startsWith('\x1b[')) { out += part; continue; }
    for (const ch of part) {
      if (n >= w) return out + (NO_COLOR ? '' : RESET);
      out += ch; n++;
    }
  }
  return out;
}
const pad = (s, w) => { s = trunc(s, w); return s + ' '.repeat(Math.max(0, w - vlen(s))); };
const padL = (s, w) => { s = trunc(s, w); return ' '.repeat(Math.max(0, w - vlen(s))) + s; };
const lr = (l, r, w) => { const gap = w - vlen(l) - vlen(r); return gap >= 1 ? l + ' '.repeat(gap) + r : pad(l, w); };
const ell = (s, w) => ([...s].length > w ? [...s].slice(0, Math.max(0, w - 1)).join('') + '…' : s);

// ---------- drawing primitives ----------
function box(title, w, h, lines, right = '') {
  const inner = w - 4;
  const t = ` ${bold(trunc(title, Math.max(1, w - 8)))} `;
  const r = right ? ` ${trunc(right, Math.max(0, w - vlen(t) - 6))} ` : '';
  const fill = Math.max(0, w - 3 - vlen(t) - vlen(r));
  const out = [C.border('╭─') + t + C.border('─'.repeat(fill)) + r + C.border('╮')];
  for (let i = 0; i < h - 2; i++) out.push(C.border('│') + ' ' + pad(lines[i] ?? '', inner) + ' ' + C.border('│'));
  out.push(C.border('╰' + '─'.repeat(w - 2) + '╯'));
  return out;
}
const hjoin = (...cols) => cols[0].map((_, i) => cols.map((c) => c[i] ?? '').join(''));

const EIGHTHS = ['', '▏', '▎', '▍', '▌', '▋', '▊', '▉'];
function gauge(pct, w, color = C.blue) {
  pct = Math.max(0, Math.min(100, pct || 0));
  const cells = (pct / 100) * w;
  const full = Math.floor(cells);
  const part = EIGHTHS[Math.round((cells - full) * 8)] || '';
  const used = full + (part ? 1 : 0);
  if (NO_COLOR) return '█'.repeat(full) + (part ? part : '') + '·'.repeat(Math.max(0, w - used));
  // partial cell sits on the track colour so the bar ends cleanly
  const partCell = part ? bgCode('#333336') + color(part).replace(RESET, '') + RESET : '';
  return color('█'.repeat(full)) + partCell + C.track('█'.repeat(Math.max(0, w - used)));
}

// Braille area chart: each cell is 2 samples wide and 4 dots tall.
const DOTS = [[0x01, 0x08], [0x02, 0x10], [0x04, 0x20], [0x40, 0x80]];
function braille(values, w, h, max, { fromTop = false } = {}) {
  const need = w * 2;
  const v = values.slice(-need);
  const offset = need - v.length;
  const rows = h * 4;
  const heightOf = (x) => {
    const i = x - offset;
    if (i < 0 || v[i] == null) return 0;
    const n = Math.round((Math.min(v[i], max) / max) * rows);
    return v[i] > 0 ? Math.max(1, n) : 0;
  };
  const out = [];
  for (let row = 0; row < h; row++) {
    let line = '';
    for (let col = 0; col < w; col++) {
      let code = 0x2800;
      for (let sub = 0; sub < 2; sub++) {
        const n = heightOf(col * 2 + sub);
        for (let d = 0; d < 4; d++) {
          const r = row * 4 + d; // dot row from top
          const filled = fromTop ? r < n : r >= rows - n;
          if (filled) code |= DOTS[d][sub];
        }
      }
      line += String.fromCharCode(code);
    }
    out.push(line);
  }
  return out;
}
function niceMax(v, floor) {
  v = Math.max(v, floor);
  const p = 10 ** Math.floor(Math.log10(v));
  const n = v / p;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * p;
}
// Word-wrap plain text (no ANSI) to `w` columns; long words are hard-split.
function wrapText(text, w) {
  const out = [];
  for (const para of String(text).split('\n')) {
    if (!para.trim()) { out.push(''); continue; }
    const indent = para.match(/^\s*/)[0];
    let line = '';
    for (const word of para.trim().split(/\s+/)) {
      let wd = word;
      while ([...wd].length > w - indent.length) {
        if (line) { out.push(indent + line); line = ''; }
        out.push(indent + [...wd].slice(0, w - indent.length).join(''));
        wd = [...wd].slice(w - indent.length).join('');
      }
      if (!wd) continue;
      if (!line) line = wd;
      else if ([...line].length + 1 + [...wd].length <= w - indent.length) line += ' ' + wd;
      else { out.push(indent + line); line = wd; }
    }
    if (line) out.push(indent + line);
  }
  return out;
}

// Vertical bar chart: one bar per value, `h` rows tall, eighth-block precision.
// Returns h lines of width values.length * (barW + gap).
function vbars(values, h, max, { barW = 1, gap = 0, color = C.blue, colorAt } = {}) {
  max = max || Math.max(1e-9, ...values);
  const lines = [];
  for (let row = h - 1; row >= 0; row--) {
    let line = '';
    for (const [i, v] of values.entries()) {
      const paintBar = colorAt ? colorAt(i) : color;
      const cells = (Math.max(0, v) / max) * h; // bar height in rows
      const fill = cells - row;
      const ch = fill >= 1 ? '█' : fill > 0 ? EIGHTHS_V[Math.max(1, Math.round(fill * 8))] : v > 0 && row === 0 ? '▁' : ' ';
      line += paintBar(ch.repeat(barW)) + ' '.repeat(gap);
    }
    lines.push(line);
  }
  return lines;
}
const EIGHTHS_V = ['', '▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];

// Simple fixed-column table: cols = [{ label, w, align: 'l'|'r' }]; widths of 0 share the leftover space.
function table(cols, rows, width) {
  const fixed = cols.reduce((s, c) => s + (c.w || 0), 0) + cols.length - 1;
  const flex = cols.filter((c) => !c.w);
  const each = flex.length ? Math.max(4, Math.floor((width - fixed) / flex.length)) : 0;
  const ws = cols.map((c) => c.w || each);
  const cell = (v, i) => {
    const s = typeof v === 'string' ? v : String(v ?? '');
    const plainLen = vlen(s);
    const fitted = plainLen > ws[i] && !s.includes('\x1b[') ? ell(s, ws[i]) : s;
    return cols[i].align === 'r' ? padL(fitted, ws[i]) : pad(fitted, ws[i]);
  };
  return {
    header: C.dim(cols.map((c, i) => (c.align === 'r' ? padL(c.label, ws[i]) : pad(c.label, ws[i]))).join(' ')),
    rows: rows.map((r) => r.map(cell).join(' ')),
    plain: (r) => r.map((v, i) => cell(String(v ?? '').replace(ANSI, ''), i)).join(' '),
  };
}

export { NO_COLOR, RESET, paint, bold, inverse, onBg, highlight, vbars, C, STATUS, levelColor, ANSI, vlen, trunc, pad, padL, lr, ell, box, hjoin, gauge, braille, niceMax, wrapText, table };
