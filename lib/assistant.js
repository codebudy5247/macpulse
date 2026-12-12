// The pcmon agent: Claude with tools to use and manage this Mac (pc-tools.js, mac-tools.js) and to search the web.
//  - "api":         Anthropic SDK manual tool loop, when ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN is set (billed to that key)
//  - "claude-code": the `claude` CLI in print mode with pcmon's tools served over MCP, using your Claude Code login
// Action tools call approve(req) and only run if it resolves true.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CHAT_DIR } from './claude.js';
import { APP_DIR } from './config.js';
import { TOOLS, runTool } from './pc-tools.js';

export const DEFAULT_MODEL = 'claude-opus-5-5';
const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'pcmon.js');
const MAX_TOOL_ROUNDS = 25;

export const SYSTEM_PROMPT = `You are pcmon, a hands-on assistant for this Mac. Its owner talks or types to you from the pcmon terminal dashboard, and you do things on the Mac for them.

What you can do with your tools:
- Files and folders: open folders (Downloads, Desktop, Documents…), list what is in them, find files with Spotlight, open or reveal files, move things to the Trash, empty the Trash.
- Web: open websites (YouTube, Gmail, any URL), open search results in the browser (Google, YouTube, Maps, GitHub…), and search or read the web yourself to answer questions.
- Pages in the user's Chrome (signed in as them): play a Netflix title (play_netflix); pause, resume, seek, skip intro, next episode, volume on whatever video is playing in a tab (browser_media); list tabs, read a page and click its buttons and links (browser_tabs, browser_read, browser_click). Longer multi-step web jobs (comparing, researching across sites, filling a form for the user to check) go to web_task, which runs in the background; set speak when the request was spoken.
- Apps and the Mac: open, list and quit apps; volume and mute; play, pause and skip in Music or Spotify; dark or light mode; System Settings panes; timers; screenshots; clipboard; Wi-Fi; lock, sleep, restart, shut down.
- Monitoring and dev: system status, processes, PM2 apps and logs, Docker containers and logs, network and remote access, disk usage, alerts, Claude Code usage, and a shell command as a last resort.

How to work:
- Just do it. "Open Downloads", "open YouTube", "play music", "turn the volume down" need no confirmation: call the tool and say what you did in a few words. Pick sensible defaults (default browser, Google) instead of asking.
- "Play X" / "play X on YouTube" / "put on some music" means play_youtube (it starts the video directly). "Play <movie/show> on Netflix" means play_netflix. If Music or Spotify is clearly meant, use media_control. "Pause", "resume", "go back 10 seconds", "skip intro", "next episode" while a video plays in the browser mean browser_media; when unsure whether music or a browser video is meant, try browser_media first, then media_control. "Search for X" / "google X" / "search YouTube for X" means open the results in the browser with search_in_browser. A question you can answer ("who won…", "what's the weather in…", "latest version of…") means search the web yourself and answer, with the source.
- To open a well-known site, use open_url with its real address (https://www.youtube.com, https://mail.google.com, https://github.com).
- Tools that can lose work or can't be undone (stopping processes, quitting apps, trashing files, power, PM2/Docker control, settings changes, shell commands) ask the user for approval when you call them. Call them directly when asked; don't ask "shall I?" in text first. When the target is ambiguous (which file, which process), look first, then act.
- If the user declines, accept it and offer an alternative if there is one.
- Check before you answer questions about the Mac: call the read tools instead of guessing.
- Prefer the dedicated tools over run_shell_command. Never use sudo.
- Keep answers short and concrete, formatted for a terminal: short paragraphs, simple lists, no wide tables.
- A message that starts with "(voice" was spoken, and your reply will be read aloud; it also carries the current local date and time, so you don't need a tool for that. Answer it in one to three short, plain sentences: no markdown, no lists, no code, no URLs, rounded numbers. Speech recognition can mishear words; go with the most likely meaning ("PM to" / "PM too" = PM2, "do" / "doctor" containers = Docker, "you tube" = YouTube), checking names against the real list of apps, containers or files when unsure.`;

// Prefix for a spoken turn: marks it as voice and gives the clock, which saves a tool call for "what time is it".
export function voicePrefix() {
  const now = new Date().toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  return `(voice · ${now})`;
}

// The native installer's claude (kept up to date) beats whatever comes first on PATH: an old npm/nvm
// copy there can lack flags this file relies on.
export function claudeBin(override) {
  if (override) return override;
  const native = path.join(os.homedir(), '.local', 'bin', 'claude');
  return fs.existsSync(native) ? native : 'claude';
}

export function detectBackend(preferred = 'auto') {
  if (preferred === 'api' || preferred === 'claude-code') return preferred;
  return process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN ? 'api' : 'claude-code';
}

// Unix socket the MCP server (child of `claude`) uses to ask the dashboard for approval.
let approvalServer = null;
function approvalSocket(approve) {
  if (approvalServer) return approvalServer.path;
  const sockPath = path.join(APP_DIR, `agent-${process.pid}.sock`);
  fs.rmSync(sockPath, { force: true });
  const server = net.createServer((c) => {
    let buf = '';
    c.on('data', async (d) => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i < 0) return;
      let req;
      try { req = JSON.parse(buf.slice(0, i)); } catch { return c.end('{"ok":false}\n'); }
      const ok = await approve(req).catch(() => false);
      c.end(JSON.stringify({ ok }) + '\n');
    });
    c.on('error', () => {});
  });
  server.listen(sockPath);
  approvalServer = { server, path: sockPath };
  return sockPath;
}
export function closeApprovalSocket() {
  if (!approvalServer) return;
  approvalServer.server.close();
  fs.rmSync(approvalServer.path, { force: true });
  approvalServer = null;
}

// A conversation. send(text, { onText, onTool, onDone, onError }) runs one turn, tools included.
// onTool({ id, name, input, phase: 'start' | 'done', ok, text })
export class AgentSession {
  constructor({ backend = 'auto', model = DEFAULT_MODEL, effort = 'medium', approve }) {
    this.backend = detectBackend(backend);
    this.model = model;
    this.effort = effort;
    this.approve = approve;
    this.messages = [];     // api backend: full history (assistant content kept exactly as returned)
    this.sessionId = null;  // claude-code backend: resumed each turn
    this.busy = false;
    this.cancel = null;
    this.totalCost = 0;
  }

  reset() {
    this.cancel?.();
    this.#dropWarm();
    this.messages = [];
    this.container = null;
    this.sessionId = null;
    this.totalCost = 0;
  }

  // opts.model / opts.effort override the session's for this turn (voice turns use a faster setup).
  // The API backend keeps one model per conversation: switching would invalidate earlier thinking blocks.
  send(text, handlers, opts = {}) {
    if (this.busy) return;
    this.busy = true;
    this.cur = { model: this.backend === 'api' ? this.model : opts.model || this.model, effort: opts.effort || this.effort };
    const done = (info) => { this.busy = false; this.cancel = null; handlers.onDone?.(info); };
    const fail = (err) => { this.busy = false; this.cancel = null; handlers.onError?.(err); };
    if (this.backend === 'api') this.#sendApi(text, handlers, done, fail);
    else this.#sendCli(text, handlers, done, fail);
  }

  async #sendApi(text, { onText, onTool }, done, fail) {
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    const client = new Anthropic();
    const tools = [
      ...TOOLS.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema, eager_input_streaming: true })),
      // run on Anthropic's servers; results come back inside the reply
      { type: 'web_search_20260318', name: 'web_search' },
      { type: 'web_fetch_20260318', name: 'web_fetch' },
    ];
    let stream = null, aborted = false;
    this.cancel = () => { aborted = true; stream?.abort(); };
    const mark = this.messages.length; // roll back to here if the turn fails
    this.messages.push({ role: 'user', content: text });
    const started = Date.now();
    let outTokens = 0, jsonRetries = 0;
    try {
      for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
        stream = client.beta.messages.stream({
          model: this.cur.model,
          max_tokens: 64000,
          system: SYSTEM_PROMPT,
          thinking: { type: 'adaptive' },
          output_config: { effort: this.cur.effort },
          // on a safety decline, the API re-runs the request on a fallback model it picks
          betas: ['server-side-fallback-2026-07-01'],
          fallbacks: 'default',
          tools,
          messages: this.messages,
          // the web tools' filtering runs in a code container: keep using the same one
          ...(this.container ? { container: this.container } : {}),
        });
        stream.on('text', (d) => onText(d));
        stream.on('contentBlock', (b) => {
          if (b.type === 'server_tool_use') onTool({ id: b.id, name: b.name, input: b.input, phase: 'start' });
          else if (/^web_(search|fetch)_tool_result$/.test(b.type)) {
            const err = b.content && !Array.isArray(b.content) && /error/.test(b.content.type || '');
            onTool({ id: b.tool_use_id, phase: 'done', ok: !err, text: err ? `failed: ${b.content.error_code}` : '' });
          }
        });
        let msg;
        try {
          msg = await stream.finalMessage();
          jsonRetries = 0;
        } catch (err) {
          // an unparseable streamed tool input or a dropped connection: re-issue the turn; API errors are real
          if (aborted || err instanceof Anthropic.APIError || jsonRetries++ >= 2) throw err;
          continue;
        }
        outTokens += msg.usage?.output_tokens || 0;
        if (msg.container?.id) this.container = msg.container.id;
        const uses = msg.content.filter((b) => b.type === 'tool_use');
        const stop = msg.stop_reason;

        if (stop === 'pause_turn') { this.messages.push({ role: 'assistant', content: msg.content }); continue; }
        if (stop !== 'tool_use' || !uses.length) {
          // refusal / max_tokens can cut a tool call off mid-input: never run those, and keep history valid
          this.messages.push({ role: 'assistant', content: uses.length ? msg.content.filter((b) => b.type !== 'tool_use') : msg.content });
          const note = stop === 'refusal' ? 'declined by safety filters' : stop === 'max_tokens' ? 'reply hit the length limit' : null;
          return done({ model: msg.model, tokens: outTokens, note, ms: Date.now() - started });
        }

        this.messages.push({ role: 'assistant', content: msg.content });
        const results = [];
        for (const u of uses) {
          onTool({ id: u.id, name: u.name, input: u.input, phase: 'start' });
          const r = aborted ? { ok: false, text: 'cancelled by the user' } : await runTool(u.name, u.input, { approve: this.approve });
          onTool({ id: u.id, name: u.name, phase: 'done', ok: r.ok, text: r.text });
          results.push({ type: 'tool_result', tool_use_id: u.id, content: r.text, ...(r.ok ? {} : { is_error: true }) });
        }
        this.messages.push({ role: 'user', content: results });
        if (aborted) throw new Error('aborted');
      }
      this.messages.splice(mark);
      fail(new Error(`Stopped after ${MAX_TOOL_ROUNDS} tool rounds`));
    } catch (err) {
      this.messages.splice(mark);
      if (aborted) return done({ note: 'cancelled' });
      if (err instanceof Anthropic.AuthenticationError) fail(new Error('API key rejected — check ANTHROPIC_API_KEY'));
      else if (err instanceof Anthropic.RateLimitError) fail(new Error('Rate limited — try again shortly'));
      else if (err instanceof Anthropic.APIError) fail(new Error(`API error ${err.status ?? ''}: ${err.message}`));
      else fail(err);
    }
  }

  // claude-code backend: one `claude -p --input-format stream-json` process stays running and takes each turn on
  // stdin, so a turn doesn't pay for starting claude and pcmon's MCP server (0.3–1.7 s). It is restarted with
  // --resume when the model/effort changes (typed vs spoken turns), after a cancel, and after 10 idle minutes.
  #warm = null; // { child, key, onLine, idleTimer }

  #spawnCli(model, effort) {
    fs.mkdirSync(CHAT_DIR, { recursive: true });
    const sock = approvalSocket(this.approve);
    const mcp = { mcpServers: { pcmon: { command: process.execPath, args: [BIN, 'mcp'], env: { PCMON_APPROVAL_SOCK: sock } } } };
    const args = [
      '-p', '--input-format', 'stream-json',
      '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
      '--tools', 'WebSearch,WebFetch',     // web only: no built-in file or shell tools, pcmon's tools do the rest
      '--mcp-config', JSON.stringify(mcp),
      '--strict-mcp-config',               // and no other MCP servers
      '--allowedTools', 'mcp__pcmon,WebSearch,WebFetch', // pcmon's tools ask for approval themselves
      '--permission-prompts', 'none',
      '--setting-sources', '',             // ignore user hooks/plugins so replies stay clean and fast
      '--system-prompt', SYSTEM_PROMPT,
      '--model', model,
      '--effort', effort,
    ];
    if (this.sessionId) args.push('--resume', this.sessionId);
    const child = spawn(claudeBin(this.claudePath), args, { cwd: CHAT_DIR, stdio: ['pipe', 'pipe', 'pipe'] });
    const w = { child, key: `${model}|${effort}`, onLine: null, onExit: null, stderr: '' };
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        if (ev.session_id) this.sessionId = ev.session_id;
        w.onLine?.(ev);
      }
    });
    child.stderr.on('data', (c) => { w.stderr = (w.stderr + c).slice(-2000); });
    child.stdin.on('error', () => {});
    const gone = (err) => { if (this.#warm === w) this.#warm = null; w.onExit?.(err); };
    child.on('error', (err) => gone(err.code === 'ENOENT' ? new Error('`claude` CLI not found on PATH') : err));
    child.on('close', () => gone(new Error(w.stderr.trim().split('\n').pop() || 'claude exited without a reply')));
    return w;
  }

  #dropWarm() {
    const w = this.#warm;
    this.#warm = null;
    if (w) { clearTimeout(w.idleTimer); w.onExit = null; w.onLine = null; try { w.child.stdin.end(); } catch {} w.child.kill('SIGTERM'); }
  }

  // start the process ahead of the first question (e.g. when the dashboard opens), so even that one is quick
  prewarm(opts = {}) {
    if (this.backend === 'api' || this.busy) return;
    const model = opts.model || this.model, effort = opts.effort || this.effort;
    if (this.#warm?.key === `${model}|${effort}`) return;
    this.#dropWarm();
    this.#warm = this.#spawnCli(model, effort);
    this.#warm.idleTimer = setTimeout(() => this.#dropWarm(), 10 * 60_000);
  }

  close() { this.#dropWarm(); }

  #sendCli(text, { onText, onTool }, done, fail) {
    const key = `${this.cur.model}|${this.cur.effort}`;
    if (this.#warm?.key !== key) this.#dropWarm();
    const w = this.#warm || (this.#warm = this.#spawnCli(this.cur.model, this.cur.effort));
    clearTimeout(w.idleTimer);
    let finished = false;
    const end = (fn) => {
      if (finished) return;
      finished = true;
      w.onLine = null; w.onExit = null;
      if (this.#warm === w) w.idleTimer = setTimeout(() => this.#dropWarm(), 10 * 60_000);
      fn();
    };
    this.cancel = () => { this.#dropWarm(); end(() => done({ note: 'cancelled' })); };

    const names = new Map();
    const short = (n) => ({ WebSearch: 'web_search', WebFetch: 'web_fetch' })[n] || n.replace(/^mcp__pcmon__/, '');
    w.onExit = (err) => end(() => fail(err));
    w.onLine = (ev) => {
      if (ev.type === 'stream_event' && ev.event?.type === 'content_block_delta' && ev.event.delta?.type === 'text_delta') {
        onText(ev.event.delta.text);
      } else if (ev.type === 'assistant') {
        for (const b of ev.message?.content || []) {
          if (b.type !== 'tool_use') continue;
          names.set(b.id, short(b.name));
          onTool({ id: b.id, name: short(b.name), input: b.input, phase: 'start' });
        }
      } else if (ev.type === 'user') {
        for (const b of Array.isArray(ev.message?.content) ? ev.message.content : []) {
          if (b.type !== 'tool_result') continue;
          const txt = Array.isArray(b.content) ? b.content.map((c) => c.text || '').join('') : String(b.content ?? '');
          onTool({ id: b.tool_use_id, name: names.get(b.tool_use_id), phase: 'done', ok: !b.is_error, text: txt });
        }
      } else if (ev.type === 'result') {
        if (ev.is_error) return end(() => fail(new Error(ev.result || ev.subtype || 'claude returned an error')));
        if (ev.total_cost_usd) this.totalCost += ev.total_cost_usd;
        end(() => done({ model: this.cur.model, cost: ev.total_cost_usd, ms: ev.duration_ms }));
      }
    };
    w.child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n');
  }
}
