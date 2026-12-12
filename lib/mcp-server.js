// MCP server (stdio, newline-delimited JSON-RPC) exposing pcmon's tools to the `claude` CLI.
// Started by the dashboard's agent as `pcmon mcp`. Approvals for action tools are sent back to the
// dashboard over the unix socket in PCMON_APPROVAL_SOCK; without it every action is declined.
import net from 'node:net';
import readline from 'node:readline';
import { TOOLS, runTool } from './pc-tools.js';

const VERSION = '1.0.0';

function askDashboard(req) {
  const sock = process.env.PCMON_APPROVAL_SOCK;
  if (!sock) return Promise.resolve(false);
  return new Promise((resolve) => {
    const c = net.createConnection(sock);
    let buf = '';
    const finish = (ok) => { c.destroy(); resolve(ok); };
    c.setTimeout(10 * 60_000, () => finish(false)); // nobody answered
    c.on('connect', () => c.write(JSON.stringify(req) + '\n'));
    c.on('data', (d) => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i >= 0) { try { finish(Boolean(JSON.parse(buf.slice(0, i)).ok)); } catch { finish(false); } }
    });
    c.on('error', () => finish(false));
    c.on('close', () => finish(false));
  });
}

export function runMcpServer() {
  const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  const ctx = { approve: askDashboard };
  const rl = readline.createInterface({ input: process.stdin });

  rl.on('line', async (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    const { id, method, params } = msg;
    if (id === undefined) return; // notifications (initialized, cancelled, …) need no reply
    try {
      switch (method) {
        case 'initialize':
          return send({ id, result: { protocolVersion: params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'pcmon', version: VERSION } } });
        case 'ping':
          return send({ id, result: {} });
        case 'tools/list':
          return send({ id, result: { tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.input_schema })) } });
        case 'tools/call': {
          const r = await runTool(params?.name, params?.arguments || {}, ctx);
          return send({ id, result: { content: [{ type: 'text', text: r.text }], isError: !r.ok } });
        }
        default:
          return send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
      }
    } catch (e) {
      send({ id, error: { code: -32603, message: e.message } });
    }
  });
  rl.on('close', () => process.exit(0));
}
