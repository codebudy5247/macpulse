#!/usr/bin/env node
// pcmon — Mac monitoring from the terminal.
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { PATHS, loadConfig, readJSON, snoozedUntil, ensureDirs } from '../lib/config.js';
import { fmtPct, fmtMem, fmtSize, fmtRate, fmtDuration, fmtTime } from '../lib/format.js';

const [cmd = 'dash', ...args] = process.argv.slice(2);
const b = (s) => `\x1b[1m${s}\x1b[22m`;
const dim = (s) => `\x1b[2m${s}\x1b[22m`;

const HELP = `${b('pcmon')} — monitor this Mac from the terminal

${b('Usage')}
  pcmon                 live full-screen dashboard (press ? inside for keys)
  pcmon procs|net|pm2|docker|claude   open the dashboard on that tab
  pcmon ask             open the Agent tab (also: pcmon chat)
  pcmon kokoro setup [voice] a natural local voice for the assistant (Kokoro, ~250 MB); off | status | voices
  pcmon wake on|off|status   say "hey Jarvis …" anytime to talk to the agent (always listening, on-device);
  pcmon wake setup [model]   spot the wake word with a small local model (reliable; default hey_jarvis);
                             \`pcmon wake apple\` goes back to Apple's recognizer ("hey <agent.wake.name>")
                             the waveform icon in the menu bar opens the Jarvis window
  pcmon status          one-shot summary + background service state
  pcmon install         start alert agent + menu-bar app at login (launchd)
        --no-menubar    agent only
  pcmon uninstall       remove the login items (keeps settings and logs)
  pcmon alerts [-n N]   show recent alerts (default 20)
  pcmon test-alert      send a test notification
  pcmon config [edit]   show alert thresholds, or open them in a text editor
  pcmon snooze [MIN]    mute alerts for MIN minutes (default 60); \`pcmon snooze off\` to resume
  pcmon agent           run the alert agent in the foreground (used by launchd)
`;

async function status() {
  const { serviceState, LABELS } = await import('../lib/launchd.js');
  const st = readJSON(PATHS.status);
  let fresh = false;
  try { fresh = Date.now() - fs.statSync(PATHS.status).mtimeMs < 20_000; } catch {}

  let s = fresh ? st : null;
  if (!s) {
    // no agent: sample directly
    const c = await import('../lib/collector.js');
    const info = await c.sampleStatic();
    await c.prime();
    await new Promise((r) => setTimeout(r, 1000));
    const [f, slow, procs] = await Promise.all([c.sampleFast(), c.sampleSlow({ wifi: false }), c.sampleProcs(5)]);
    s = {
      host: info.hostname, chip: info.cpu.brand, cpu: f.cpu, mem: f.mem, gpu: f.gpu.utilization, net: f.net, disk: f.disk,
      volumes: slow.disks, battery: slow.battery, thermal: slow.thermal.state, uptime: f.uptime,
      topCpu: [...procs.list].sort((a, z) => z.cpu - a.cpu).slice(0, 5),
    };
  }
  console.log(`${b(s.host)} ${dim(`· ${s.chip} · up ${fmtDuration(s.uptime)}`)}\n`);
  const row = (k, v) => console.log(`  ${k.padEnd(10)} ${v}`);
  row('CPU', `${b(fmtPct(s.cpu.total))}  ${dim(`user ${fmtPct(s.cpu.user)} · sys ${fmtPct(s.cpu.system)} · load ${s.cpu.loadavg.map((x) => x.toFixed(2)).join(' ')}`)}`);
  row('Memory', `${b(fmtMem(s.mem.used))} of ${fmtMem(s.mem.total)}  ${dim(`pressure ${fmtPct(s.mem.pressure)} · swap ${fmtMem(s.mem.swapUsed)}`)}`);
  row('GPU', b(fmtPct(s.gpu)));
  row('Network', `↓ ${fmtRate(s.net.rx)}  ↑ ${fmtRate(s.net.tx)}`);
  row('Disk I/O', `read ${fmtRate(s.disk.read)}  write ${fmtRate(s.disk.write)}`);
  for (const v of s.volumes || []) row('Storage', `${v.name} ${b(fmtPct(v.pct))} used · ${fmtSize(v.available)} free`);
  if (s.battery) row('Battery', `${b(s.battery.percent + '%')} ${s.battery.charging ? 'charging' : s.battery.ac ? 'on AC' : 'on battery'} ${dim(`· health ${fmtPct(s.battery.health)}`)}`);
  row('Thermal', s.thermal || '—');
  if (s.topCpu?.length) row('Top CPU', s.topCpu.slice(0, 3).map((p) => `${p.name} ${dim(p.cpu.toFixed(0) + '%')}`).join(', '));

  console.log(`\n${b('Background services')}`);
  for (const [name, label] of Object.entries(LABELS)) {
    const x = serviceState(label);
    const txt = !x.installed ? dim('not installed — run `pcmon install`') : !x.loaded ? 'installed, not loaded' : `${x.state}${x.pid ? ` (pid ${x.pid})` : ''}`;
    console.log(`  ${name.padEnd(10)} ${txt}`);
  }
  if (fresh) {
    const active = st.alerts?.active || [];
    console.log(`  ${'alerts'.padEnd(10)} ${active.length ? active.map((a) => `⚠ ${a.title}`).join(', ') : 'all clear'}${snoozedUntil() ? dim(` · snoozed until ${fmtTime(snoozedUntil())}`) : ''}`);
  }
}

async function alerts() {
  const { readRecentAlerts } = await import('../lib/alerts.js');
  const n = Number(args[args.indexOf('-n') + 1]) || 20;
  const list = readRecentAlerts(n);
  if (!list.length) return console.log(dim('No alerts yet.'));
  for (const e of list) {
    const when = new Date(e.t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
    if (e.type === 'fired') console.log(`${dim(when)}  \x1b[31m●\x1b[0m ${b(e.title)}  ${e.message}${e.muted ? dim(' (snoozed)') : ''}`);
    else console.log(`${dim(when)}  \x1b[32m●\x1b[0m ${dim(`resolved: ${e.title}`)}`);
  }
}

function config() {
  const cfg = loadConfig();
  if (args[0] === 'edit') {
    const editor = process.env.VISUAL || process.env.EDITOR;
    const r = editor
      ? spawnSync(editor, [PATHS.config], { stdio: 'inherit', shell: false })
      : spawnSync('open', ['-t', PATHS.config], { stdio: 'inherit' });
    return process.exit(r.status ?? 0);
  }
  console.log(`${b('Alert thresholds')} ${dim(PATHS.config)}\n`);
  for (const [k, r] of Object.entries(cfg.rules)) {
    const th = r.threshold != null ? `${k === 'battery' ? '≤' : '≥'} ${r.threshold}%` : '';
    const hold = r.forSeconds ? ` for ${fmtDuration(r.forSeconds)}` : '';
    console.log(`  ${r.enabled ? '\x1b[32m●\x1b[0m' : dim('○')} ${k.padEnd(8)} ${(th + hold).padEnd(18)} ${dim(r.description || '')}`);
  }
  console.log(`\n  ${dim(`sampled every ${cfg.intervalSeconds}s · ${cfg.cooldownMinutes} min cooldown · sound ${cfg.sound ? 'on' : 'off'}`)}`);
  console.log(`  ${dim('Edit with `pcmon config edit` — the agent picks up changes automatically.')}`);
}

function snooze() {
  ensureDirs();
  if (args[0] === 'off') {
    fs.rmSync(PATHS.snooze, { force: true });
    return console.log('Alerts resumed.');
  }
  const min = Number(args[0]) || 60;
  const until = Date.now() + min * 60_000;
  fs.writeFileSync(PATHS.snooze, String(until));
  console.log(`Alerts snoozed until ${fmtTime(until)}. \`pcmon snooze off\` to resume.`);
}

async function wake() {
  const w = await import('../lib/wake.js');
  const sub = args[0] || 'status';
  const { wakePhraseFor, installWakeword, BUILTIN } = await import('../lib/wakeword.js');
  const wcfg = loadConfig().agent?.wake || {};
  const name = wcfg.name || 'Atlas';
  const phrase = wakePhraseFor(wcfg);
  if (sub === 'setup' || sub === 'apple') { // switch how the wake word is spotted
    const raw = readJSON(PATHS.config) || {};
    raw.agent = raw.agent || {};
    const cur = raw.agent.wake || {};
    if (sub === 'setup') {
      const model = args[1] || cur.model || 'hey_jarvis';
      if (!model.endsWith('.onnx') && !BUILTIN[model]) { console.error(`Unknown model "${model}". Built in: ${Object.keys(BUILTIN).join(', ')}, or the path of an .onnx file.`); process.exitCode = 1; return; }
      console.log('Installing the wake word detector (openWakeWord, ~110 MB with onnxruntime)…');
      try { installWakeword(model); } catch (e) { console.error(`Setup failed: ${e.message}`); process.exitCode = 1; return; }
      raw.agent.wake = { ...cur, engine: 'openwakeword', model };
    } else raw.agent.wake = { ...cur, engine: 'apple' };
    fs.writeFileSync(PATHS.config, JSON.stringify(raw, null, 2) + '\n');
    if (!w.wakeState().installed) return console.log(`Done. Turn it on with \`pcmon wake on\`, then say "${wakePhraseFor(raw.agent.wake)}".`);
  }
  if (sub === 'on' || sub === 'setup' || sub === 'apple') {
    try {
      const n = await w.wakeOn();
      console.log(`Listening for "${n}" — on-device, starts at login.`);
      console.log(dim(`Say "${n}, open my downloads folder". The first time, macOS may ask to allow the microphone and speech recognition for "pcmon voice".`));
      console.log(dim('Wake word model: `pcmon wake setup [hey_jarvis|alexa|hey_mycroft|file.onnx]`; Apple\'s recognizer (says "hey <agent.wake.name>", less reliable): `pcmon wake apple`. Off: `pcmon wake off`.'));
    } catch (e) { console.error(`Could not start the wake listener: ${e.message}`); process.exitCode = 1; }
  } else if (sub === 'off') {
    w.wakeOff();
    console.log('Wake word off. The microphone is no longer used in the background.');
  } else {
    const st = w.wakeState();
    console.log(!st.installed ? `Wake word off. Turn on with \`pcmon wake on\` (then say "${phrase}").`
      : st.running ? `Listening for "${phrase}" (pid ${st.pid}).` : 'Wake word is on but the listener is not running. Recent log:');
    if (st.installed) for (const l of w.wakeLogTail(st.running ? 3 : 6)) console.log(dim('  ' + l));
    const j = (await import('../lib/jarvisd.js')).jarvisState();
    console.log(!j.installed ? `${name} helper not installed (run \`pcmon install\`).` : j.running ? `${name} helper running (pid ${j.pid}).` : `${name} helper installed but not running: see ~/Library/Logs/pcmon/jarvis.log`);
  }
}

async function main() {
  switch (cmd) {
    case 'dash': case 'dashboard': case 'top':
      return (await import('../lib/tui.js')).runDashboard();
    case 'mcp':
      return (await import('../lib/mcp-server.js')).runMcpServer();
    case 'procs': case 'processes': case 'net': case 'network': case 'pm2': case 'docker': case 'claude': case 'chat': case 'ask':
      process.env.PCMON_TAB = { procs: 'processes', net: 'network', chat: 'agent', ask: 'agent' }[cmd] || cmd;
      return (await import('../lib/tui.js')).runDashboard();
    case 'status': return status();
    case 'wake': return wake();
    case 'heard': { // run by the wake listener with what it heard after "hey Jarvis"
      const { deliver, deliverStatus } = await import('../lib/wake.js');
      if (args[0] === '--woke' || args[0] === '--idle') return void (await deliverStatus(args[0].slice(2)));
      return void (await deliver(args.join(' ').trim()));
    }
    case 'kokoro': return (await import('../lib/kokoro.js')).kokoroCli(args[0], args[1]); // local neural voice (lib/kokoro.js)
    case 'webtask-run': return (await import('../lib/webtask.js')).runWebTask(args[0]); // a detached web task (see lib/webtask.js)
    case 'jarvisd': return (await import('../lib/jarvisd.js')).runJarvisd(); // run by launchd (com.pcmon.jarvis)
    case 'agent': return (await import('../lib/agent.js')).runAgent();
    case 'install': return (await import('../lib/launchd.js')).install({ menubar: !args.includes('--no-menubar') });
    case 'uninstall': return (await import('../lib/launchd.js')).uninstall();
    case 'alerts': return alerts();
    case 'test-alert': {
      const { notify } = await import('../lib/alerts.js');
      const sent = await notify('pcmon test alert', 'Notifications are working.', { sound: loadConfig().sound });
      return console.log(sent ? 'Sent. If nothing appeared, allow notifications for "Script Editor" in System Settings → Notifications.' : 'Failed to send notification.');
    }
    case 'config': return config();
    case 'snooze': return snooze();
    case 'help': case '-h': case '--help': return console.log(HELP);
    default:
      console.error(`Unknown command: ${cmd}\n`);
      console.log(HELP);
      process.exit(1);
  }
}

main().catch((e) => { console.error(e.stack || e.message); process.exit(1); });
