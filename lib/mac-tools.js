// Everyday Mac control for the agent: folders, files, websites, apps, media, volume, appearance,
// timers, screenshots, clipboard, settings, power.
//   effect: true  -> changes something small and easy to undo; runs without asking
//   action: true  -> hard to undo or disruptive; calls ctx.approve() first
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';

const HOME = os.homedir();

function run(cmd, args, { timeout = 20_000, input } = {}) {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ code: err ? (err.code ?? 1) : 0, out: String(stdout), err: String(stderr).trim() }));
    if (input != null) { child.stdin.end(input); }
  });
}
// AppleScript with user text passed as argv (never spliced into the script)
const osa = (lines, ...argv) => run('osascript', [...lines.flatMap((l) => ['-e', l]), ...argv]);
const tilde = (p) => p.replace(HOME, '~');
const denied = (what) => `The user declined: ${what}. Nothing was changed.`;

const FOLDERS = {
  downloads: 'Downloads', desktop: 'Desktop', documents: 'Documents', home: '', pictures: 'Pictures', photos: 'Pictures',
  movies: 'Movies', videos: 'Movies', music: 'Music', applications: '/Applications', apps: '/Applications',
  trash: '.Trash', 'icloud drive': 'Library/Mobile Documents/com~apple~CloudDocs', icloud: 'Library/Mobile Documents/com~apple~CloudDocs',
};
// "Downloads", "~/Desktop/x", "/tmp" -> absolute path
function resolvePath(p) {
  const key = String(p || '').trim().toLowerCase().replace(/ folder$/, '');
  if (key in FOLDERS) { const f = FOLDERS[key]; return f.startsWith('/') ? f : path.join(HOME, f); }
  const expanded = String(p).trim().replace(/^~(?=$|\/)/, HOME);
  return path.isAbsolute(expanded) ? expanded : path.join(HOME, expanded);
}

const ago = (ms) => {
  const s = (Date.now() - ms) / 1000;
  return s < 3600 ? `${Math.max(1, Math.round(s / 60))}m ago` : s < 86400 ? `${Math.round(s / 3600)}h ago` : `${Math.round(s / 86400)}d ago`;
};
const size = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : b >= 1e6 ? `${(b / 1e6).toFixed(1)} MB` : b >= 1e3 ? `${(b / 1e3).toFixed(0)} kB` : `${b} B`);

const KINDS = {
  pdf: ['pdf'], image: ['png', 'jpg', 'jpeg', 'heic', 'gif', 'webp', 'tiff', 'svg'], video: ['mp4', 'mov', 'm4v', 'mkv', 'avi', 'webm'],
  audio: ['mp3', 'm4a', 'wav', 'aac', 'flac'], document: ['pdf', 'doc', 'docx', 'pages', 'txt', 'md', 'rtf', 'key', 'ppt', 'pptx', 'xls', 'xlsx', 'numbers', 'csv'],
  archive: ['zip', 'dmg', 'pkg', 'tar', 'gz', 'rar', '7z'], app: ['app'],
};
// opening these runs code or installs things
const RISKY_EXT = new Set(['app', 'command', 'sh', 'zsh', 'bash', 'tool', 'pkg', 'mpkg', 'terminal', 'workflow', 'scpt', 'applescript', 'jar', 'py', 'rb', 'pl', 'dmg']);

const SITES = {
  google: 'https://www.google.com/search?q=', youtube: 'https://www.youtube.com/results?search_query=', maps: 'https://www.google.com/maps/search/',
  images: 'https://www.google.com/search?tbm=isch&q=', news: 'https://news.google.com/search?q=', github: 'https://github.com/search?q=',
  wikipedia: 'https://en.wikipedia.org/w/index.php?search=', amazon: 'https://www.amazon.com/s?k=', stackoverflow: 'https://stackoverflow.com/search?q=',
  reddit: 'https://www.reddit.com/search/?q=', duckduckgo: 'https://duckduckgo.com/?q=', bing: 'https://www.bing.com/search?q=',
};

// Top videos for a YouTube search, read from the public results page (no API key).
export async function youtubeSearch(query, n = 5) {
  const res = await fetch('https://www.youtube.com/results?search_query=' + encodeURIComponent(query), {
    headers: { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36', 'accept-language': 'en' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`YouTube answered ${res.status}`);
  const html = await res.text();
  const m = html.match(/var ytInitialData = (\{.*?\});<\/script>/s);
  if (!m) throw new Error('could not read YouTube results');
  const out = [];
  const walk = (o) => {
    if (out.length >= n || !o || typeof o !== 'object') return;
    if (o.videoRenderer?.videoId) {
      const v = o.videoRenderer;
      const live = (v.badges || []).some((b) => /LIVE/.test(JSON.stringify(b))) || !v.lengthText;
      out.push({ id: v.videoId, title: v.title?.runs?.map((r) => r.text).join('') || '', channel: v.ownerText?.runs?.[0]?.text || '', length: v.lengthText?.simpleText || (live ? 'live' : ''), views: v.shortViewCountText?.simpleText || '' });
      return;
    }
    for (const k in o) walk(o[k]);
  };
  walk(JSON.parse(m[1]));
  return out;
}

const SETTINGS = {
  wifi: 'com.apple.wifi-settings-extension', bluetooth: 'com.apple.BluetoothSettings', sound: 'com.apple.Sound-Settings.extension',
  displays: 'com.apple.Displays-Settings.extension', battery: 'com.apple.Battery-Settings.extension', notifications: 'com.apple.Notifications-Settings.extension',
  focus: 'com.apple.Focus-Settings.extension', privacy: 'com.apple.settings.PrivacySecurity.extension', general: 'com.apple.systempreferences.GeneralSettings',
  network: 'com.apple.Network-Settings.extension', keyboard: 'com.apple.Keyboard-Settings.extension', trackpad: 'com.apple.Trackpad-Settings.extension',
  wallpaper: 'com.apple.Wallpaper-Settings.extension', appearance: 'com.apple.Appearance-Settings.extension', storage: 'com.apple.settings.Storage',
  users: 'com.apple.Users-Groups-Settings.extension', software_update: 'com.apple.Software-Update-Settings.extension', lock_screen: 'com.apple.Lock-Screen-Settings.extension',
};

export const MAC_TOOLS = [
  // ---------- files & folders ----------
  {
    name: 'open_folder',
    effect: true,
    description: 'Open a folder in Finder. Accepts names like Downloads, Desktop, Documents, Pictures, Movies, Music, Applications, Home, Trash, iCloud Drive, or any path (~ allowed).',
    input_schema: { type: 'object', properties: { folder: { type: 'string' } }, required: ['folder'] },
    async run({ folder }) {
      const p = resolvePath(folder);
      if (!fs.existsSync(p)) return `No such folder: ${tilde(p)}`;
      const r = await run('open', [p]);
      return r.code === 0 ? `Opened ${tilde(p)} in Finder.` : `Failed: ${r.err}`;
    },
  },
  {
    name: 'list_folder',
    description: 'List what is in a folder (name, size, when modified), newest first by default. Same folder names as open_folder. Use it for "what did I download", "latest file on my desktop", etc.',
    input_schema: {
      type: 'object',
      properties: {
        folder: { type: 'string' },
        sort: { type: 'string', enum: ['recent', 'name', 'size'] },
        limit: { type: 'integer', description: 'Default 20' },
      },
      required: ['folder'],
    },
    async run({ folder, sort = 'recent', limit = 20 }) {
      const p = resolvePath(folder);
      let names;
      try { names = fs.readdirSync(p); } catch (e) { return `Cannot read ${tilde(p)}: ${e.code}`; }
      const items = names.filter((n) => !n.startsWith('.')).map((n) => {
        try { const st = fs.statSync(path.join(p, n)); return { n, dir: st.isDirectory(), size: st.size, m: st.mtimeMs }; } catch { return null; }
      }).filter(Boolean);
      items.sort(sort === 'name' ? (a, b) => a.n.localeCompare(b.n) : sort === 'size' ? (a, b) => b.size - a.size : (a, b) => b.m - a.m);
      return `${tilde(p)}: ${items.length} items\n` + items.slice(0, limit).map((x) => `${x.n}${x.dir ? '/' : ''}\t${x.dir ? '' : size(x.size)}\t${ago(x.m)}`).join('\n');
    },
  },
  {
    name: 'find_files',
    description: 'Find files and folders by name with Spotlight, optionally limited to a folder, a kind, and how recently they changed. Returns full paths, newest first.',
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Part of the file name; may be empty when kind or days narrow it down' },
        folder: { type: 'string', description: 'Only inside this folder (default: home)' },
        kind: { type: 'string', enum: ['any', 'pdf', 'image', 'video', 'audio', 'document', 'archive', 'app', 'folder'] },
        modified_within_days: { type: 'integer' },
        limit: { type: 'integer', description: 'Default 20' },
      },
    },
    async run({ name = '', folder = 'home', kind = 'any', modified_within_days, limit = 20 }) {
      const dir = resolvePath(folder);
      if (!fs.existsSync(dir)) return `No such folder: ${tilde(dir)}`;
      const needle = name.toLowerCase();
      const exts = KINDS[kind];
      const since = modified_within_days ? Date.now() - modified_within_days * 86400_000 : 0;
      const skip = (p) => /\/(Library|node_modules|\.[^/]*)(\/|$)/.test(p.slice(HOME.length));
      const wanted = (p, isDir) => {
        const base = path.basename(p).toLowerCase();
        if (needle && !base.includes(needle)) return false;
        if (kind === 'folder') return isDir;
        if (exts) return exts.includes(path.extname(base).slice(1));
        return true;
      };
      // Spotlight first (fast, whole tree); it needs a name or an extension to match on
      const clauses = [];
      if (needle) clauses.push(`kMDItemFSName == "*${name.replace(/["\\*]/g, '')}*"cd`);
      if (exts) clauses.push('(' + exts.map((e) => `kMDItemFSName == "*.${e}"c`).join(' || ') + ')');
      if (kind === 'folder') clauses.push('kMDItemContentType == "public.folder"');
      let paths = [];
      if (clauses.length) {
        const r = await run('mdfind', ['-onlyin', dir, clauses.join(' && ')], { timeout: 30_000 });
        paths = r.out.split('\n').filter((p) => p && !skip(p));
      }
      // not indexed (or nothing to match on): walk the folder, bounded
      if (!paths.length) {
        const stack = [[dir, 0]];
        let seen = 0;
        while (stack.length && seen < 60_000) {
          const [d, depth] = stack.pop();
          let ents;
          try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
          for (const e of ents) {
            seen++;
            const p = path.join(d, e.name);
            if (e.name.startsWith('.') || skip(p)) continue;
            if (wanted(p, e.isDirectory())) paths.push(p);
            if (e.isDirectory() && !e.name.endsWith('.app') && depth < 8) stack.push([p, depth + 1]);
          }
        }
      }
      const rows = paths.slice(0, 3000).map((p) => { try { const st = fs.statSync(p); return { p, m: st.mtimeMs, s: st.size, d: st.isDirectory() }; } catch { return null; } })
        .filter((x) => x && x.m >= since && wanted(x.p, x.d)).sort((a, b) => b.m - a.m).slice(0, limit);
      if (!rows.length) return `Nothing found in ${tilde(dir)}.`;
      return rows.map((x) => `${tilde(x.p)}${x.d ? '/' : ''}\t${x.d ? '' : size(x.s)}\t${ago(x.m)}`).join('\n');
    },
  },
  {
    name: 'open_file',
    effect: true,
    description: 'Open a file with its default app, or with a named app. Opening scripts, apps or installers asks the user first.',
    input_schema: { type: 'object', properties: { path: { type: 'string' }, app: { type: 'string', description: 'Optional app name, e.g. Preview' } }, required: ['path'] },
    async run({ path: p, app }, ctx) {
      const file = resolvePath(p);
      if (!fs.existsSync(file)) return `No such file: ${tilde(file)}`;
      const ext = path.extname(file).slice(1).toLowerCase();
      if (RISKY_EXT.has(ext) && !(await ctx.approve({ tool: 'open_file', title: `Open ${tilde(file)} (it can run code or install software)`, always: false }))) return denied(`open ${tilde(file)}`);
      const r = await run('open', app ? ['-a', app, file] : [file]);
      return r.code === 0 ? `Opened ${tilde(file)}${app ? ` in ${app}` : ''}.` : `Failed: ${r.err}`;
    },
  },
  {
    name: 'reveal_in_finder',
    effect: true,
    description: 'Show a file or folder selected in a Finder window.',
    input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    async run({ path: p }) {
      const file = resolvePath(p);
      if (!fs.existsSync(file)) return `Not found: ${tilde(file)}`;
      const r = await run('open', ['-R', file]);
      return r.code === 0 ? `Revealed ${tilde(file)} in Finder.` : `Failed: ${r.err}`;
    },
  },
  {
    name: 'move_to_trash',
    action: true,
    description: 'Move a file or folder to the Trash (it can be put back from the Trash). The user is asked to approve first.',
    input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    async run({ path: p }, ctx) {
      const file = resolvePath(p);
      if (!fs.existsSync(file)) return `Not found: ${tilde(file)}`;
      if ([HOME, '/', '/Applications', '/System', '/Users'].includes(file.replace(/\/$/, '')) || Object.values(FOLDERS).some((f) => f && path.join(HOME, f) === file)) return 'Refused: that is a system or top-level folder.';
      if (!(await ctx.approve({ tool: 'move_to_trash', title: `Move ${tilde(file)} to the Trash` }))) return denied(`trash ${tilde(file)}`);
      const r = await osa(['on run argv', 'tell application "Finder" to delete (POSIX file (item 1 of argv) as alias)', 'end run'], file);
      return r.code === 0 ? `Moved ${tilde(file)} to the Trash.` : `Failed: ${r.err}`;
    },
  },
  {
    name: 'empty_trash',
    action: true,
    description: 'Permanently delete everything in the Trash. Cannot be undone; the user is asked to approve first.',
    input_schema: { type: 'object', properties: {} },
    async run(_, ctx) {
      let n = 0;
      try { n = fs.readdirSync(path.join(HOME, '.Trash')).length; } catch {}
      if (!(await ctx.approve({ tool: 'empty_trash', title: `Empty the Trash permanently${n ? ` (${n} items)` : ''}`, always: false }))) return denied('empty the Trash');
      const r = await osa(['tell application "Finder" to empty trash']);
      return r.code === 0 ? 'Emptied the Trash.' : `Failed: ${r.err}`;
    },
  },

  // ---------- web & apps ----------
  {
    name: 'open_url',
    effect: true,
    description: 'Open a web page (http/https) in the default browser, or in a named browser (Safari, Google Chrome, Firefox, Arc…). Other kinds of links ask the user first. For well-known sites use their real address, e.g. https://www.youtube.com.',
    input_schema: { type: 'object', properties: { url: { type: 'string' }, browser: { type: 'string' } }, required: ['url'] },
    async run({ url, browser }, ctx) {
      let u = url.trim();
      if (!/^[a-z][a-z0-9+.-]*:/i.test(u)) u = 'https://' + u;
      if (!/^https?:\/\//i.test(u) && !(await ctx.approve({ tool: 'open_url', title: `Open link ${u}`, always: false }))) return denied(`open ${u}`);
      const r = await run('open', browser ? ['-a', browser, u] : [u]);
      return r.code === 0 ? `Opened ${u}${browser ? ` in ${browser}` : ''}.` : `Failed: ${r.err}`;
    },
  },
  {
    name: 'search_in_browser',
    effect: true,
    description: 'Open a search results page in the browser: Google (default), YouTube, Maps, Images, News, GitHub, Wikipedia, Amazon, Stack Overflow, Reddit, DuckDuckGo or Bing. Use this when the user wants to see results themselves ("search YouTube for…", "google …", "find … on Maps").',
    input_schema: {
      type: 'object',
      properties: { query: { type: 'string' }, site: { type: 'string', enum: Object.keys(SITES) }, browser: { type: 'string' } },
      required: ['query'],
    },
    async run({ query, site = 'google', browser }) {
      const u = SITES[site] + encodeURIComponent(query);
      const r = await run('open', browser ? ['-a', browser, u] : [u]);
      return r.code === 0 ? `Opened ${site} results for "${query}".` : `Failed: ${r.err}`;
    },
  },
  {
    name: 'play_youtube',
    effect: true,
    description: 'Play a YouTube video directly: finds the best match for the query and opens it playing in the browser. Use for "play X on YouTube", "play some lofi music", "put on <song>". pick=2 plays the second result (e.g. when the user says "not that one"). Pass a YouTube URL as query to play that exact video.',
    input_schema: {
      type: 'object',
      properties: { query: { type: 'string' }, pick: { type: 'integer', description: '1 = top result (default)' }, browser: { type: 'string' } },
      required: ['query'],
    },
    async run({ query, pick = 1, browser }) {
      let url, label;
      const direct = query.match(/(?:youtube\.com\/(?:watch\?v=|shorts\/|live\/)|youtu\.be\/)([\w-]{11})/);
      if (direct) { url = `https://www.youtube.com/watch?v=${direct[1]}`; label = url; }
      else {
        let vids;
        try { vids = await youtubeSearch(query, Math.max(5, pick)); } catch (e) { return `Could not search YouTube (${e.message}). Use search_in_browser with site=youtube instead.`; }
        const v = vids[Math.max(1, pick) - 1];
        if (!v) return `No YouTube videos found for "${query}".`;
        url = `https://www.youtube.com/watch?v=${v.id}`;
        label = `"${v.title}" by ${v.channel}${v.length ? ` (${v.length})` : ''}`;
        const others = vids.filter((x) => x !== v).slice(0, 4).map((x) => `  ${x.title} — ${x.channel}${x.length ? ` (${x.length})` : ''}: https://youtu.be/${x.id}`).join('\n');
        if (others) label += `\nOther results (to switch, call play_youtube with one of these links as the query):\n${others}`;
      }
      const r = await run('open', browser ? ['-a', browser, url] : [url]);
      return r.code === 0 ? `Playing ${label}` : `Failed: ${r.err}`;
    },
  },
  {
    name: 'open_app',
    effect: true,
    description: 'Open (or bring forward) a Mac app by name.',
    input_schema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    async run({ name }) {
      const r = await run('open', ['-a', name]);
      return r.code === 0 ? `Opened ${name}.` : `Could not open "${name}": ${r.err}`;
    },
  },
  {
    name: 'list_running_apps',
    description: 'The apps currently open (with windows in the Dock), and which one is in front.',
    input_schema: { type: 'object', properties: {} },
    async run() {
      const r = await osa(['tell application "System Events" to set a to name of every application process whose background only is false',
        'tell application "System Events" to set f to name of first application process whose frontmost is true', 'set AppleScript\'s text item delimiters to ", "', 'return (f as text) & "|" & (a as text)']);
      if (r.code !== 0) return `Failed: ${r.err}`;
      const [front, all] = r.out.trim().split('|');
      return `Frontmost: ${front}\nOpen: ${all}`;
    },
  },

  // ---------- sound, media, appearance ----------
  {
    name: 'set_volume',
    effect: true,
    description: 'Set the output volume (0–100), or mute / unmute. Returns the new level.',
    input_schema: { type: 'object', properties: { level: { type: 'integer' }, mute: { type: 'boolean' } } },
    async run({ level, mute }) {
      if (level != null) await osa([`set volume output volume ${Math.max(0, Math.min(100, level))}`]);
      if (mute != null) await osa([`set volume output muted ${mute ? 'true' : 'false'}`]);
      const r = await osa(['set s to get volume settings', 'return (output volume of s as text) & " " & (output muted of s as text)']);
      const [v, m] = r.out.trim().split(' ');
      return `Volume ${v}%${m === 'true' ? ', muted' : ''}.`;
    },
  },
  {
    name: 'media_control',
    effect: true,
    description: 'Control Music or Spotify: play, pause, play/pause, next, previous, or tell what is playing. Picks whichever is running when app is not given. (For YouTube, open it with search_in_browser.)',
    input_schema: {
      type: 'object',
      properties: { action: { type: 'string', enum: ['play', 'pause', 'playpause', 'next', 'previous', 'now_playing'] }, app: { type: 'string', enum: ['Music', 'Spotify'] } },
      required: ['action'],
    },
    async run({ action, app }) {
      if (!app) {
        const r = await osa(['tell application "System Events" to return (exists process "Spotify") as text']);
        app = r.out.trim() === 'true' ? 'Spotify' : 'Music';
      }
      if (action === 'now_playing') {
        const r = await osa([`if application "${app}" is not running then return "${app} is not running"`,
          `tell application "${app}" to return (player state as text) & ": " & (name of current track) & " — " & (artist of current track)`]);
        return r.code === 0 ? `${app} ${r.out.trim()}` : `${app}: nothing playing`;
      }
      const cmd = { play: 'play', pause: 'pause', playpause: 'playpause', next: 'next track', previous: 'previous track' }[action];
      const r = await osa([`tell application "${app}" to ${cmd}`]);
      return r.code === 0 ? `${app}: ${action} done.` : `Failed: ${r.err}`;
    },
  },
  {
    name: 'set_appearance',
    effect: true,
    description: 'Switch the Mac between dark mode and light mode, or toggle.',
    input_schema: { type: 'object', properties: { mode: { type: 'string', enum: ['dark', 'light', 'toggle'] } }, required: ['mode'] },
    async run({ mode }) {
      const val = mode === 'toggle' ? 'not dark mode' : mode === 'dark' ? 'true' : 'false';
      const r = await osa([`tell application "System Events" to tell appearance preferences to set dark mode to ${val}`,
        'tell application "System Events" to tell appearance preferences to return dark mode as text']);
      return r.code === 0 ? `${r.out.trim() === 'true' ? 'Dark' : 'Light'} mode is on.` : `Failed: ${r.err}`;
    },
  },
  {
    name: 'open_system_settings',
    effect: true,
    description: 'Open a System Settings pane.',
    input_schema: { type: 'object', properties: { pane: { type: 'string', enum: Object.keys(SETTINGS) } }, required: ['pane'] },
    async run({ pane }) {
      const r = await run('open', [`x-apple.systempreferences:${SETTINGS[pane]}`]);
      return r.code === 0 ? `Opened System Settings → ${pane.replace('_', ' ')}.` : `Failed: ${r.err}`;
    },
  },

  // ---------- timers, screenshots, clipboard ----------
  {
    name: 'set_timer',
    effect: true,
    description: 'Show a notification with a sound after some minutes (a timer or simple reminder). Keeps running even if pcmon is closed.',
    input_schema: { type: 'object', properties: { minutes: { type: 'number' }, message: { type: 'string' } }, required: ['minutes', 'message'] },
    async run({ minutes, message }) {
      const secs = Math.max(1, Math.round(minutes * 60));
      const script = 'sleep "$1"; osascript -e "on run argv" -e "display notification (item 1 of argv) with title \\"pcmon timer\\" sound name \\"Glass\\"" -e "end run" "$2"';
      spawn('/bin/sh', ['-c', script, 'sh', String(secs), message], { detached: true, stdio: 'ignore' }).unref();
      const at = new Date(Date.now() + secs * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      return `Timer set: "${message}" at ${at}.`;
    },
  },
  {
    name: 'take_screenshot',
    effect: true,
    description: 'Take a screenshot and save it to the Desktop: the whole screen, a window (user clicks one), or a selection (user drags an area).',
    input_schema: { type: 'object', properties: { mode: { type: 'string', enum: ['screen', 'window', 'selection'] } } },
    async run({ mode = 'screen' }) {
      const stamp = new Date().toISOString().replace(/[:T]/g, '.').slice(0, 19);
      const file = path.join(HOME, 'Desktop', `Screenshot ${stamp}.png`);
      const args = mode === 'window' ? ['-w', file] : mode === 'selection' ? ['-i', file] : [file];
      const r = await run('screencapture', args, { timeout: 120_000 });
      if (!fs.existsSync(file)) return r.code === 0 ? 'Screenshot cancelled.' : `Failed: ${r.err || 'screen recording may not be allowed for this terminal app'}`;
      return `Saved ${tilde(file)}.`;
    },
  },
  {
    name: 'get_clipboard',
    description: 'Read the text currently on the clipboard. Only use it when the user asks about their clipboard.',
    input_schema: { type: 'object', properties: {} },
    async run() {
      const r = await run('pbpaste', []);
      return r.out ? (r.out.length > 4000 ? r.out.slice(0, 4000) + '…' : r.out) : '(clipboard has no text)';
    },
  },
  {
    name: 'set_clipboard',
    effect: true,
    description: 'Put text on the clipboard so the user can paste it.',
    input_schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    async run({ text }) {
      const r = await run('pbcopy', [], { input: text });
      return r.code === 0 ? `Copied ${text.length} characters to the clipboard.` : `Failed: ${r.err}`;
    },
  },

  // ---------- power & network ----------
  {
    name: 'lock_screen',
    effect: true,
    description: 'Turn the display off, which locks the Mac when a password is required after sleep.',
    input_schema: { type: 'object', properties: {} },
    async run() {
      const r = await run('pmset', ['displaysleepnow']);
      return r.code === 0 ? 'Display turned off.' : `Failed: ${r.err}`;
    },
  },
  {
    name: 'power',
    action: true,
    description: 'Put the Mac to sleep, restart it, or shut it down. Apps get the chance to save. The user is asked to approve first.',
    input_schema: { type: 'object', properties: { action: { type: 'string', enum: ['sleep', 'restart', 'shutdown'] } }, required: ['action'] },
    async run({ action }, ctx) {
      const what = { sleep: 'Put the Mac to sleep', restart: 'Restart the Mac', shutdown: 'Shut down the Mac' }[action];
      if (!(await ctx.approve({ tool: 'power', title: what, always: false }))) return denied(what);
      const r = await osa([`tell application "System Events" to ${action === 'shutdown' ? 'shut down' : action}`]);
      return r.code === 0 ? `${what}: requested.` : `Failed: ${r.err}`;
    },
  },
  {
    name: 'wifi',
    effect: true,
    description: 'Turn Wi-Fi on or off, or report its state. Turning it off asks the user first (it disconnects this Mac).',
    input_schema: { type: 'object', properties: { state: { type: 'string', enum: ['on', 'off', 'status'] } }, required: ['state'] },
    async run({ state }, ctx) {
      const dev = (await run('networksetup', ['-listallhardwareports'])).out.match(/Hardware Port: Wi-Fi\nDevice: (\S+)/)?.[1] || 'en0';
      if (state === 'off' && !(await ctx.approve({ tool: 'wifi', title: 'Turn Wi-Fi off (this disconnects the Mac)' }))) return denied('turn Wi-Fi off');
      if (state !== 'status') await run('networksetup', ['-setairportpower', dev, state]);
      return (await run('networksetup', ['-getairportpower', dev])).out.trim() || 'Unknown Wi-Fi state.';
    },
  },
];
