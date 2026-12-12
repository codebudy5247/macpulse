// Fast path for common spoken commands: matched with patterns and run directly, with no AI round trip.
// Only effect-free or plainly harmless actions (open, play, search, volume, media, time, Mac status) live here;
// anything unmatched, ambiguous or risky goes to the agent as before.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { runTool } from './pc-tools.js';
import { PATHS } from './config.js';

const HOME = os.homedir();
const FOLDER_WORDS = 'downloads?|desktop|documents?|pictures|photos|movies|videos|music|applications|apps|home|trash|icloud(?: drive)?';
const HOMEPAGES = {
  youtube: 'https://www.youtube.com', google: 'https://www.google.com', gmail: 'https://mail.google.com', mail: null,
  github: 'https://github.com', maps: 'https://www.google.com/maps', 'google maps': 'https://www.google.com/maps',
  netflix: 'https://www.netflix.com', twitter: 'https://x.com', x: 'https://x.com', reddit: 'https://www.reddit.com',
  linkedin: 'https://www.linkedin.com', instagram: 'https://www.instagram.com', facebook: 'https://www.facebook.com',
  wikipedia: 'https://en.wikipedia.org', amazon: 'https://www.amazon.com', chatgpt: 'https://chatgpt.com', claude: 'https://claude.ai',
  'stack overflow': 'https://stackoverflow.com', whatsapp: 'https://web.whatsapp.com', spotify: null,
};
const SEARCH_SITES = { google: 'google', youtube: 'youtube', 'you tube': 'youtube', maps: 'maps', 'google maps': 'maps', images: 'images', wikipedia: 'wikipedia', amazon: 'amazon', github: 'github', reddit: 'reddit' };

const osa = (script) => new Promise((resolve) => execFile('osascript', ['-e', script], { timeout: 4000 }, (e, out) => resolve(e ? null : out.trim())));

// installed apps by lower-case name, read once
let apps;
function findApp(name) {
  if (!apps) {
    apps = new Map();
    for (const dir of ['/Applications', '/System/Applications', '/System/Applications/Utilities', '/Applications/Utilities', path.join(HOME, 'Applications')]) {
      try { for (const f of fs.readdirSync(dir)) if (f.endsWith('.app')) apps.set(f.slice(0, -4).toLowerCase(), f.slice(0, -4)); } catch {}
    }
  }
  const n = name.toLowerCase().replace(/\s+app$/, '').trim();
  return apps.get(n) || apps.get(n.replace(/\s+/g, '')) || [...apps.entries()].find(([k]) => k.replace(/\s+/g, '') === n.replace(/\s+/g, ''))?.[1] || null;
}

function clean(raw) {
  return raw.toLowerCase()
    .replace(/^(hey |ok |okay |hi )?jarvis[\s,.!]*/, '')
    .replace(/^(please|can you|could you|would you|will you|jarvis)\s+/g, '')
    .replace(/^(please|can you|could you)\s+/g, '')
    .replace(/[\s,]*(please|for me|now|jarvis)[.!?]*$/g, '')
    .replace(/[.!?]+$/, '')
    .replace(/\byou tube\b/g, 'youtube')
    .trim();
}

let dry = null; // tests: record the planned call instead of running it
let lastCall = null;
const tool = async (name, input) => {
  lastCall = { name, input };
  if (dry) { dry.push(`${name} ${JSON.stringify(input)}`); return name === 'play_youtube' ? 'Playing “Test video” by X.' : 'ok'; }
  const r = await runTool(name, input, {});
  return r.ok ? r.text : null;
};
// the agent's status file (rewritten every few seconds); null when it is stale or missing
function liveStatus() {
  try {
    const s = JSON.parse(fs.readFileSync(PATHS.status, 'utf8'));
    return Date.now() - s.t < Math.max(20_000, (s.interval || 5) * 3000) ? s : null;
  } catch { return null; }
}
const gb = (b, unit = 1e9) => { const g = b / unit; // memory in binary units (8 GB of RAM), disk in decimal (as Finder shows)
  return g < 10 ? `${g.toFixed(1).replace(/\.0$/, "")} gigabytes` : `${Math.round(g)} gigabytes`; };
// "how much battery", "what's my memory usage", "how full is my disk": plain status questions, not "which app…" ones
const ASKS = /^(how much|how many|how's|how is|how full|how busy|what's|what is|whats|tell me|check|show me|is|are|do i have|my|the|current)\b|\b(left|free|available|usage|used|level|status|percent(age)?|full|busy|load)$/;
const DEEPER = /\b(which|what app|what process|who|why|using|top|largest|biggest|clean|clear|free up|health|cycle|settings|saver|low power|history|graph|over time|kill|quit|close|close)\b/;

const timeNow = () => new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });

// Returns { text } with a short spoken reply when handled, or null to hand the request to the agent.
export async function quickAnswer(raw, { dryRun } = {}) {
  dry = dryRun || null;
  lastCall = null;
  const r = await match(raw);
  if (r && lastCall) r.call = lastCall;
  return r;
}

async function match(raw) {
  const t = clean(raw || '');
  if (!t || t.length > 120) return null;
  let m;

  // ---- time & date
  if (/^(what('?s| is) the time|what time is it|tell me the time|time)( now| right now)?$/.test(t)) return { text: `It's ${timeNow()}.` };
  if (/^(what('?s| is) (the |today'?s )?date( today)?|what day is (it|today)|what('?s| is) today)$/.test(t)) {
    return { text: `It's ${new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' })}.` };
  }

  // ---- Mac status, answered from the status file
  if (t.length < 60 && ASKS.test(t) && !DEEPER.test(t)) {
    const s = liveStatus();
    if (s && /\bbattery\b|\bcharging\b|\bcharged\b/.test(t) && s.battery?.percent != null) {
      const b = s.battery;
      return { text: `${b.percent} percent${b.charging ? ', and charging' : b.ac ? ', plugged in' : ''}.`, detail: `battery ${b.percent}%` };
    }
    if (s && /\b(memory|ram)\b/.test(t) && s.mem?.total) {
      const free = s.mem.total - s.mem.used;
      return { text: `About ${gb(free, 2 ** 30)} free of ${gb(s.mem.total, 2 ** 30)}, memory pressure ${Math.round(s.mem.pressure ?? 0)} percent.`, detail: `memory ${gb(free, 2 ** 30)} free` };
    }
    if (s && /\b(cpu|processor)\b/.test(t) && s.cpu?.total != null) {
      return { text: `CPU is at ${Math.round(s.cpu.total)} percent.`, detail: `cpu ${Math.round(s.cpu.total)}%` };
    }
    if (s && /\b(disk|storage|space|hard drive|drive)\b/.test(t) && s.volumes?.length) {
      const v = s.volumes[0];
      return { text: `Your disk is ${Math.round(v.pct)} percent full, with ${gb(v.available)} free.`, detail: `disk ${Math.round(v.pct)}% full` };
    }
  }

  // ---- folders: "open (my) downloads (folder)"
  if ((m = t.match(new RegExp(`^(?:open|show|go to)(?: up)?(?: my| the)? (${FOLDER_WORDS})(?: folder)?$`)))) {
    const folder = m[1].replace(/s?$/, (s) => s).replace(/^download$/, 'downloads').replace(/^document$/, 'documents');
    const r = await tool('open_folder', { folder });
    return r && !r.startsWith('No such') ? { text: `Opening ${folder[0].toUpperCase() + folder.slice(1)}.`, tool: 'open_folder', detail: r } : null;
  }

  // ---- "play X (on youtube)"
  if ((m = t.match(/^play (?:me )?(?:some |the )?(.+?)(?: on youtube| video| song)?$/)) && !/^(music|spotify)$/.test(m[1])) {
    const r = await tool('play_youtube', { query: m[1] });
    if (!r) return null;
    const title = r.match(/Playing [“"]?(.+?)[”"]?(?: by | on |\.|\n|$)/)?.[1];
    return { text: title ? `Playing ${title}.` : `Playing ${m[1]} on YouTube.`, tool: 'play_youtube', detail: r };
  }

  // ---- "search (google|youtube) for X", "google X", "search X on youtube"
  if ((m = t.match(/^(?:search|look up|find)(?: (google|youtube|maps|google maps|images|wikipedia|amazon|github|reddit))?(?: for)? (.+?)(?: on (google|youtube|maps|google maps|wikipedia|amazon|github|reddit))?$/))
      || (m = t.match(/^(google|youtube) (.+)$/))) {
    const site = SEARCH_SITES[m[1] || m[3] || 'google'] || 'google';
    const r = await tool('search_in_browser', { query: m[2], site });
    return r ? { text: `Searching ${site === 'google' ? 'Google' : site[0].toUpperCase() + site.slice(1)} for ${m[2]}.`, tool: 'search_in_browser', detail: r } : null;
  }

  // ---- "open youtube" / "open safari"
  if ((m = t.match(/^(?:open|launch|start|go to)(?: up)? (.+?)(?: app| website| site| dot com)?$/))) {
    const what = m[1].replace(/^the /, '');
    const app = findApp(what);
    if (app) {
      const r = await tool('open_app', { name: app });
      return r && !/fail|not found|unable/i.test(r) ? { text: `Opening ${app}.`, tool: 'open_app', detail: r } : null;
    }
    if (HOMEPAGES[what]) {
      const r = await tool('open_url', { url: HOMEPAGES[what] });
      return r ? { text: `Opening ${what[0].toUpperCase() + what.slice(1)}.`, tool: 'open_url', detail: r } : null;
    }
    return null;
  }

  // ---- volume
  if ((m = t.match(/^(?:set (?:the )?)?(?:volume|sound)(?: to)? (\d{1,3})(?: percent| %)?$/))) {
    const level = Math.min(100, +m[1]);
    return (await tool('set_volume', { level })) ? { text: `Volume ${level}.`, tool: 'set_volume' } : null;
  }
  if ((m = t.match(/^(?:turn (?:the )?(?:volume|sound|it) (up|down)|(?:volume|sound) (up|down)|(louder|quieter|softer))$/))) {
    const up = (m[1] || m[2]) === 'up' || m[3] === 'louder';
    const cur = Number(await osa('output volume of (get volume settings)'));
    const level = Math.max(0, Math.min(100, (Number.isFinite(cur) ? cur : 50) + (up ? 15 : -15)));
    return (await tool('set_volume', { level })) ? { text: `Volume ${level}.`, tool: 'set_volume' } : null;
  }
  if (/^(mute|unmute)( (the )?(volume|sound|mac))?$/.test(t)) {
    const mute = t.startsWith('mute');
    return (await tool('set_volume', { mute })) ? { text: mute ? 'Muted.' : 'Unmuted.', tool: 'set_volume' } : null;
  }

  // ---- music (Music / Spotify)
  const media = { pause: 'pause', 'pause (the )?music': 'pause', stop: 'pause', 'stop (the )?music': 'pause', resume: 'play', 'resume (the )?music': 'play',
    'play music': 'play', 'next( song| track)?': 'next', 'skip( (this )?(song|track))?': 'next', 'previous( song| track)?': 'previous', 'last (song|track)': 'previous' };
  for (const [re, action] of Object.entries(media)) {
    if (new RegExp(`^(?:${re})$`).test(t)) {
      const r = await tool('media_control', { action });
      return r && !/not running|no player|nothing/i.test(r) ? { text: { pause: 'Paused.', play: 'Playing.', next: 'Next track.', previous: 'Previous track.' }[action], tool: 'media_control', detail: r } : null;
    }
  }
  return null;
}
