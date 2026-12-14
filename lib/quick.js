// Fast path for common spoken commands: matched with patterns and run directly, with no AI round trip.
// Only effect-free or plainly harmless actions (open, play, search, volume, media, time, Mac status) live here;
// anything unmatched, ambiguous or risky goes to the agent as before.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { runTool } from './pc-tools.js';
import { PATHS, assistantName } from './config.js';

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

let nameRe = null;
function names() { // the wake word, as typed or heard; quick.js runs inside long-lived processes, so read the config once
  if (!nameRe) {
    let n = 'atlas';
    try { n = assistantName().toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); } catch {}
    nameRe = { lead: new RegExp(`^(hey |ok |okay |hi )?(${n}|jarvis)[\\s,.!]*`), mid: new RegExp(`^(please|can you|could you|would you|will you|${n}|jarvis)\\s+`, 'g'), tail: new RegExp(`[\\s,]*(please|for me|now|${n}|jarvis)[.!?]*$`, 'g') };
  }
  return nameRe;
}

function clean(raw) {
  const N = names();
  return raw.toLowerCase()
    .replace(N.lead, '')
    .replace(N.mid, '')
    .replace(/^(please|can you|could you)\s+/g, '')
    .replace(N.tail, '')
    .replace(/[.!?]+$/, '')
    .replace(/\byou tube\b/g, 'youtube')
    .trim();
}

let dry = null; // tests: record the planned call instead of running it
let lastCall = null;
const tool = async (name, input) => {
  lastCall = { name, input };
  if (dry) { dry.push(`${name} ${JSON.stringify(input)}`); return { play_youtube: 'Playing “Test video” by X.', play_netflix: `Playing “${input.title}” on Netflix.`, browser_media: 'netflix.com: playing at 1:00 of 40:00.' }[name] || 'ok'; }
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

// "pause", "resume", "skip intro", "next episode", "go back 10 seconds", "forward 2 minutes", "mute the video":
// done on the video playing in the browser. Pause / resume fall through to Music / Spotify when no browser video answers.
const NUM = { a: 1, an: 1, one: 1, two: 2, three: 3, five: 5, ten: 10, fifteen: 15, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, ninety: 90 };
async function browserVideo(t) {
  const plain = t.replace(/\b(the )?(video|movie|show|episode|film|netflix|youtube|it)\b/g, '').replace(/\s+/g, ' ').trim();
  let action = null, seconds, site = /\bnetflix\b/.test(t) ? 'netflix' : /\byoutube\b/.test(t) ? 'youtube' : undefined;
  let m;
  if (/^(pause|stop|hold on|wait)$/.test(plain)) action = 'pause';
  else if (/^(resume|continue|unpause|play|keep playing|carry on)$/.test(plain)) action = 'play';
  else if (/^skip (?:the )?(intro|recap|ad|ads|credits|opening)$/.test(t)) action = 'skip';
  else if (/^(?:play |go to |skip to )?(?:the )?next (episode|video)$/.test(t)) action = 'next';
  else if (/^(mute|unmute)$/.test(plain) && plain !== t) action = plain; // "mute the video" (plain "mute" is the Mac's volume)
  else if (/^(?:start (?:it )?over|restart|from the (?:start|beginning))$/.test(plain)) action = 'restart';
  else if ((m = t.match(/^(?:go |jump |skip |rewind |fast forward )?(back(?:ward)?|forward|ahead|rewind)(?: by)? (\d+|a|an|one|two|three|five|ten|fifteen|twenty|thirty|forty|fifty|sixty|ninety) (seconds?|secs?|minutes?|mins?)$/))) {
    action = /back|rewind/.test(m[1]) ? 'back' : 'forward';
    seconds = (Number(m[2]) || NUM[m[2]]) * (/^min/.test(m[3]) ? 60 : 1);
  } else if (/^(rewind|go back)$/.test(plain)) { action = 'back'; seconds = 10; }
  else if (/^(fast forward|skip ahead|go forward)$/.test(plain)) { action = 'forward'; seconds = 10; }
  if (!action) return null;
  const r = await tool('browser_media', { action, seconds, site });
  if (r && /: .*\b(playing|paused)\b/.test(r)) {
    if (/nothing to skip|no next button/.test(r)) return { text: /nothing to skip/.test(r) ? 'Nothing to skip right now.' : "There's no next episode button.", tool: 'browser_media', detail: r };
    const say = { pause: 'Paused.', play: 'Playing.', skip: 'Skipped.', next: 'Next one.', mute: 'Muted.', unmute: 'Unmuted.', restart: 'From the start.' }[action]
      || `${action === 'back' ? 'Back' : 'Forward'} ${seconds >= 60 && seconds % 60 === 0 ? `${seconds / 60} minute${seconds > 60 ? 's' : ''}` : `${seconds} seconds`}.`;
    return { text: say, tool: 'browser_media', detail: r };
  }
  // no browser video: pause / resume may mean Music or Spotify (handled below); the rest goes to the agent
  return null;
}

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

  // ---- Netflix and videos playing in the browser
  if ((m = t.match(/^(?:play|watch|put on|start|stream) (.+?) on netflix$/))) {
    const r = await tool('play_netflix', { title: m[1] });
    if (!r) return null;
    const name = r.match(/Playing “(.+?)” on Netflix/)?.[1];
    return name ? { text: `Playing ${name} on Netflix.`, tool: 'play_netflix', detail: r } : null; // problems go to the agent, which can explain
  }
  const video = await browserVideo(t);
  if (video) return video;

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
