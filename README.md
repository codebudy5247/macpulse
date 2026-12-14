# pcmon

Mac monitoring from the terminal, plus a menu-bar app and threshold alerts that start at login.

```bash
npm install
ln -sf "$PWD/bin/pcmon.js" ~/.local/bin/pcmon   # or: npm link
pcmon              # live dashboard
pcmon install      # alerts agent + menu bar, start at login
```

## Commands

| Command | What it does |
|---|---|
| `pcmon` | Full-screen live dashboard (needs ≥ 80×24) |
| `pcmon procs\|net\|pm2\|docker\|claude` | Open the dashboard on that tab |
| `pcmon ask` | Open the Agent tab (`pcmon chat` works too) |
| `pcmon wake on\|off\|status` | "Hey Atlas" wake word: always listening in the background (on-device) |
| `pcmon wake setup [model]` | spot the wake word with a small local model instead (reliable; "hey Jarvis" by default) |
| `pcmon status` | One-shot summary + state of background services |
| `pcmon install [--no-menubar]` | Install launchd login items: alert agent + menu-bar app |
| `pcmon uninstall` | Remove login items (keeps settings and logs) |
| `pcmon alerts [-n N]` | Recent alerts |
| `pcmon test-alert` | Send a test notification |
| `pcmon config [edit]` | Show / edit alert thresholds |
| `pcmon snooze [MIN \| off]` | Mute alerts (default 60 min) |
| `pcmon agent` | Run the agent in the foreground (what launchd runs) |

### Tabs

`Tab` / `Shift-Tab` cycle, `1`–`7` jump (except in Agent). `q` quits (in Agent: `ctrl-c`). `?` help.

**Mouse:** click a tab, a list row, or an Overview panel (CPU, memory, network, a process, PM2, Docker, remote) to jump to its detail tab; the wheel scrolls lists, logs and the agent conversation. Mouse mode captures drags, so hold **⌥ Option** to select text, or set `"ui": { "mouse": false }` in the config.

Tabs show live badges: active alerts on Overview, remote sessions on Network, `online/total` on PM2 (red if any app is down), running containers on Docker (red if unhealthy), running Claude sessions, and on Agent a spinner while it works, `● mic` while listening and `? approve` when it is waiting for you. The dashboard reopens on the last tab and sort you used. Charts open pre-filled with the last 10 minutes when the background agent is running.

| # | Tab | Shows | Keys |
|---|---|---|---|
| 1 | Overview | CPU history, P/E cores, memory breakdown + pressure + swap, network, disk I/O, top processes, **PM2 apps**, **remote connections**, alerts, GPU, storage, battery, interfaces | `space` pause · `c m p n u` sort |
| 2 | Processes | full process list | `↑↓ PgUp PgDn g G` select · `/` filter · `k` kill (`y` SIGTERM, `K` SIGKILL) |
| 3 | Network | throughput, remote access (SSH / Screen Sharing / SMB / Remote Management sessions, remote logins, Tailscale, outbound ssh/VNC), every external connection by process, listening ports (orange = reachable from the network) | `↑↓` scroll |
| 4 | PM2 | all apps with status, uptime, restarts, CPU, memory, details and live out/err log | `↑↓` select · `r` restart · `s` stop · `t` start (asks) · `e` out/err log |
| 5 | Docker | containers grouped by compose project: state and health, ports, live CPU / memory / network, details, logs (stderr in red), Docker VM size | `↑↓` select · `r` restart · `s` stop · `t` start · `p` pause/unpause (asks) |
| 6 | Claude | Claude Code usage today / 7 d / 30 d, hourly activity, 14-day cost, running sessions (source, project, title, model, cost), usage by project and model | `r` rescan |
| 7 | Agent | Claude with tools to inspect and manage this Mac, by text or voice (see below) | `Enter` send · `Space` talk · `Esc` cancel / stop speaking · `/help` |

### Agent tab

A hands-on assistant for this Mac. Type or talk: *"Open my Downloads folder"*, *"Play lofi hip hop on YouTube"*, *"Search YouTube for cooking videos"*, *"Open YouTube"*, *"What's the weather in Delhi?"*, *"Open the PDF I downloaded yesterday"*, *"Volume 30 and dark mode"*, *"Remind me in 20 minutes to stretch"*, *"What's slowing my Mac down?"*, *"Restart my-api in PM2"*.

| Does right away | Asks you first |
|---|---|
| **Files:** open folders (Downloads, Desktop, Documents, iCloud Drive, any path), list a folder, find files (Spotlight, by name / kind / date), open or reveal a file<br>**Web:** play a YouTube video directly, open sites, open search results (Google, YouTube, Maps, Images, News, GitHub, Wikipedia, Amazon, Reddit…), search the web and read pages to answer you<br>**Mac:** open apps, list running apps, volume / mute, Music & Spotify play / pause / skip, dark / light mode, System Settings panes, timers, screenshots, clipboard, Wi-Fi on, lock screen<br>**Monitoring:** system status, processes, PM2 & Docker status and logs, network, disk usage, alerts, Claude usage | quit an app, stop a process, move to Trash, empty Trash, sleep / restart / shut down, Wi-Fi off, PM2 restart / reload / stop / start, Docker start / stop / restart / pause, change an alert rule, snooze alerts, run a shell command, open a script / installer or a non-web link |

On terminals 96+ columns wide, the right 30% of the tab shows **Status** (ready / thinking / running a tool / listening / speaking / waiting for approval, model, steps, cost, always-allowed actions), **Activity** (every step the agent took, newest first, with ✓ / ✕) and **This Mac** (CPU, memory, disk, battery, free space, network, Wi-Fi, alerts, PM2, Docker, remote sessions, uptime).

Approval prompts appear in the footer (with a bell): `y` allow, `a` allow that kind of action for the rest of the session (not offered for shell commands, power, emptying the Trash or risky files), `n` or anything else to deny. `sudo` is refused, and the agent has no other file or shell access. Each step shows as `⚙ tool …` with ✓ / ✕; `/tools` lists them all.

**Voice.** Press `Space` on an empty line (or click `● mic`), speak, and pause — it sends by itself (`Enter` sends early, `Esc` cancels). Spoken questions get short spoken answers, read sentence by sentence while they stream. Speech recognition is Apple's, on this Mac when the language supports it; replies use macOS `say`. The first time, macOS asks you to allow the microphone and speech recognition for **pcmon voice** (a small helper app built into `~/Library/Application Support/pcmon/PcmonVoice.app` on first use). `/speak on|off|auto` changes when replies are read aloud.

**"Hey Atlas".** The assistant is called Atlas; to rename it, set `agent.wake.name` in the config and run `pcmon wake on` (the wake word, the menu-bar window and the dashboard all follow). A real word or name of 2–3 syllables works best with on-device recognition. `pcmon wake on` starts a background listener (launchd, starts at login) so you can say *"Hey Atlas, open my downloads folder"* any time, without the dashboard. A soft *tink* means it heard you; say the request and pause. If a dashboard is open, the request goes to its Agent tab (and the terminal comes to the front). Otherwise it is answered in the background: the reply is spoken and shown as a notification, and anything that needs approval opens a macOS dialog. Only a click on **Allow** approves; Return, Esc or no answer within 90 s denies. Saying just "Hey Atlas" and pausing starts listening for the request. Follow-ups within 5 minutes continue the same conversation.
**Wake word model (recommended): `pcmon wake setup`.** Apple's recognizer often drops a short name after "hey" ("Hey Atlas, what time is it" comes out as "What time is it"), and macOS sometimes removes its on-device speech model for a while (the listener then waits and restarts by itself). `pcmon wake setup` switches to a small dedicated wake word model ([openWakeWord](https://github.com/dscripka/openWakeWord), Apache-2.0): a Python venv with onnxruntime (~110 MB) plus ~4 MB of models in `~/Library/Application Support/pcmon/wakeword`. The voice helper keeps the microphone and pipes 16 kHz audio to it; Apple's recognizer only runs after the wake word, to transcribe the request. The ready-made phrase is **"hey Jarvis"** (others: `pcmon wake setup alexa|hey_mycroft`, or the path of your own `.onnx` model trained for another name); the assistant is still called by `agent.wake.name` everywhere else. In tests it woke 24 of 24 times across four voices with no false wakes, using ~6 % of one core. After the chime, say the request; there is no spoken "Yes?" in this mode. Settings: `agent.wake.threshold` (0.5; lower wakes more easily), `agent.wake.debug` (logs scores and transcripts, testing only). `pcmon wake apple` goes back to the recognizer ("hey <name>").

Recognition is **on-device only** in this mode: the listener refuses to run if your language has no on-device model, so audio never leaves the Mac, and nothing is recorded or logged except that it woke. macOS shows the orange microphone dot while it runs. It uses ~0.5 % CPU plus Apple's speech service (~3 %). `pcmon wake off` stops it; `pcmon wake status` shows its state; change the name with `agent.wake.name` in the config, then run `pcmon wake on` again. Log: `~/Library/Logs/pcmon/wake.log`.

**Atlas window and helper.** `pcmon install` also loads `com.pcmon.jarvis`, a resident helper (`pcmon jarvisd`, log `~/Library/Logs/pcmon/jarvis.log`). With no dashboard open, it answers "hey Atlas" requests itself using an agent that stays warm: claude is started the moment the wake word is heard, while you are still talking. The menu bar gets a second icon (an orb) that opens the Atlas window: an orb that breathes when idle, follows your voice when listening, spins while thinking and pulses while speaking; the conversation; a text box; a mic button; and a stop button. The icon shows what Atlas is doing: a blue glow circling the ring and a breathing dot when idle, red ripples when it hears "hey Atlas", red bars that follow your voice while listening, a spinning purple ring while thinking, green bars while speaking, and a gray ring when the helper isn't running. The idle animation runs in Core Animation, so it costs almost no CPU; with Reduce Motion on the icon stays still; and the window opens on its own when you say "hey Atlas". Spoken answers are read aloud; typed ones aren't. Requests go to an open dashboard first, then to the helper.

**Instant commands.** Common requests run directly, with no AI round trip, and answer in well under a second: open a folder ("open my downloads"), an app ("open Safari") or a site ("open YouTube"); "play … (on YouTube)"; "search (YouTube for) …"; volume ("volume 30", "turn it up", "mute"); music ("pause", "next song"); "what time is it" / "what's the date"; and Mac status from the agent's status file ("how much battery do I have", "how much memory is free", "CPU usage", "how full is my disk"). Questions about *which* app or *why* still go to the agent. Anything else goes to the agent, which is told about these commands so follow-ups still make sense (lib/quick.js).

**Follow-ups.** After a spoken reply, Atlas listens about 8 s more without the wake word (soft Tink; a Pop when it stops).

**Netflix and videos in the browser.** Atlas can control pages in your own Chrome, signed in as you: *"play Stranger Things on Netflix"* searches Netflix and starts the top match (a series continues where your profile left off); *"pause"*, *"resume"*, *"go back 10 seconds"*, *"forward 2 minutes"*, *"skip intro"*, *"next episode"*, *"mute the video"* act on whatever video is playing in a tab (Netflix, YouTube, Prime Video, Hotstar, any site). The agent can also list tabs, read a page and click its buttons and links; clicks that could buy, send, post, delete or sign out ask you first. One-time setup: in Chrome turn on **View → Developer → Allow JavaScript from Apple Events**, and allow pcmon to control Chrome when macOS asks. Note that this Chrome setting lets any app you've allowed to control Chrome run scripts in your pages. Fullscreen can't be triggered this way (lib/browser-tools.js).

**Longer web tasks (Claude in Chrome).** For multi-step jobs (*"compare AirPods prices on Amazon and Flipkart"*, *"find a vegetarian restaurant near me that's open now"*, *"fill in this form for me to check"*) Atlas hands the job to a separate Claude that drives your Chrome through the Claude in Chrome extension (`claude -p --chrome`), in its own tab group and in the background. Atlas says it's on it; when it finishes (usually 15 s to a few minutes, 10 min at most) you get a notification, the result appears in the Atlas window, and a spoken request gets a spoken summary. You can ask about the result afterwards. The browsing Claude is told never to buy, pay, book, send, post, delete, sign in or submit personal data: it stops and leaves those to you. One task at a time; "cancel the web task" stops it. Model: `agent.webTaskModel` (default `claude-sonnet-5-5`). Needs the Claude in Chrome extension installed and signed in. Log: `~/Library/Logs/pcmon/webtasks.log` (lib/webtask.js).

**Natural voice (Kokoro).** `pcmon kokoro setup` gives Atlas a natural-sounding voice that runs on your Mac, offline and free: [Kokoro](https://github.com/thewh1teagle/kokoro-onnx), served on 127.0.0.1:8880 by a small launchd job (`com.pcmon.kokoro`, voice/kokoro_server.py). It installs into `~/Library/Application Support/pcmon/kokoro` (a Python 3.10–3.13 venv plus the 88 MB int8 model and 26 MB voice pack, ~250 MB in all). On an M1 a short reply's audio starts in about 0.5 s (6× faster than real time); it uses ~300 MB of memory while loaded, frees it after 15 idle minutes (`agent.kokoro.idleMinutes`, 0 keeps it), and reloads when you say "hey Atlas". Default voice `bm_george` (British male); `pcmon kokoro voices` lists the others, `pcmon kokoro setup bm_fable` switches. `agent.kokoro.model: "full"` uses the 310 MB model (slightly richer, half as fast). If the server is ever unavailable Atlas speaks with the macOS voice; `pcmon kokoro off` switches back for good. Log: `~/Library/Logs/pcmon/kokoro.log`.

**Interrupting.** Say "hey Atlas" while it's talking: it goes quiet at once and listens. Then ask something new, or say "stop" (or "never mind", "thanks") to just end it.

**End of turn.** A request ends after a 0.6 s pause when it already sounds complete, or after `silenceSeconds` (1.0 s) when it trails off on a word like "the" or "play".

**Kept-alive agent.** The dashboard keeps one `claude` process running and sends each question to it, instead of starting `claude` and pcmon's tool server every turn. When "hey Atlas" is on, it starts the spoken-question setup as the dashboard opens. A warm question without tools starts answering in about 0.7 s. Switching between typed (Opus) and spoken (Sonnet) questions restarts it with the conversation kept; it stops after 10 idle minutes.

**Faster spoken replies.** Spoken questions use `agent.voiceModel` (default `claude-haiku-5-5`) at `agent.voiceEffort` (`low`): with the agent kept warm, the first words come about 0.7 s after the request for questions it can answer directly, and about 2 s when it has to look something up. Typed questions keep `model` / `effort`. The current time is sent with each spoken question, so "what time is it" needs no tool call.

**Reply voice.** `agent.tts.provider` `"system"` uses macOS `say`. `"gateway"` uses an AI Gateway's `/v1/audio/speech` (`agent.tts.url`, optional `voice` from its `/v1/voices` and `speed`). With `stream: true` (default; needs `ffplay`, from `brew install ffmpeg`) a reply goes in as few requests as possible: the first waits up to 1 s for the rest of the reply, and anything written after that goes in one more request, sent as soon as the first starts producing audio. Audio plays through one player once enough is buffered that it won't run dry: pcmon measures how fast audio is arriving (the Spark's speed varies with its GPU load) and holds more when it's slow. If the voice can't start within 3.5 s of the request, that reply is spoken with `say`, and the gateway is skipped for a minute. The gateway is used only while its voice model is loaded; otherwise `say` speaks, and the model is woken in the background for next time (at most every 5 minutes, only while you're using Atlas). Any other failure also switches the rest of that reply to `say` and skips the gateway for a minute. The key is read from the macOS Keychain (item "pcmon voice api", account `pcmon`), never from the config file:
`security add-generic-password -U -a pcmon -s "pcmon voice api" -w '<key>'`

**Backend.** Uses your Claude Code login (`claude -p` with pcmon's tools served over MCP by `pcmon mcp`; counts toward your Claude plan) unless `ANTHROPIC_API_KEY` is set, in which case it calls the API directly (billed to that key). Settings under `agent` in the config file: `backend` (`auto` / `api` / `claude-code`), `model`, `effort`, `speak`, `voice` and `rate` (a `say -v ?` voice and words per minute; `voice` is also used for the "Yes?" after the wake word, so run `pcmon wake on` again after changing it), `locale` (e.g. `en-US`), `silenceSeconds`.

**Claude costs** are estimates at Anthropic API list prices, read from `~/.claude/projects/**/*.jsonl`. On a Pro/Max plan you aren't billed per token — read them as relative usage.

## Alerts

The agent samples every 5 s and sends a macOS notification when a rule holds:

| Rule | Default |
|---|---|
| CPU | ≥ 90 % for 60 s |
| Memory pressure | ≥ 85 % for 30 s |
| Disk used (any volume) | ≥ 90 % |
| Battery (discharging) | ≤ 15 % |
| Thermal | CPU throttled |
| PM2 | app errored, or restarted ≥ 3× within 5 min |

An alert clears 5 points below its threshold and won't repeat for 15 minutes (`cooldownMinutes`). Edit `~/Library/Application Support/pcmon/config.json` (or `pcmon config edit`); the agent reloads it automatically.

Notifications are sent via `osascript`, so macOS lists them under **Script Editor** in System Settings → Notifications. Allow them there if `pcmon test-alert` shows nothing.

## Menu bar

Shows a live icon and `CPU nn%  MEM nn%`. The icon is a CPU sparkline that slides each new sample in, plus CPU and memory bars that ease to their new level (green under 60%, orange under 85%, red above). While an alert is active the text turns red with ⚠︎ and the chart gets a red outline that pulses for a few seconds when the alert first appears. The menu lists CPU, load, memory, pressure, swap, GPU, network, disk, volumes, battery, thermal state, PM2 apps, top processes, active and recent alerts, snooze, **Open Dashboard** and **Ask pcmon Agent** (in Terminal) and **Edit Alert Thresholds**. It reads the agent's status file and samples nothing itself. **Quit** keeps it closed until next login.

Built from `menubar/PcmonBar.swift` with `swiftc` during `pcmon install` (needs Xcode Command Line Tools).

## Files

| Path | Purpose |
|---|---|
| `~/Library/LaunchAgents/com.pcmon.{agent,menubar}.plist` | login items |
| `~/Library/Application Support/pcmon/` | config, status file, menu-bar app |
| `~/Library/Logs/pcmon/` | `alerts.log` (JSON lines), agent and menu-bar logs |

launchd pins the absolute `node` path and this folder's location: after switching Node versions or moving the folder, run `pcmon install` again.

Apple Silicon CPU temperatures need root access, so pcmon reports the thermal/throttling state instead.
