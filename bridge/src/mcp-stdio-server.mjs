#!/usr/bin/env node
/**
 * Minimal stdio MCP server spawned by the ACP agent (doubao_mcp_helper).
 *
 * It implements just enough MCP for tool discovery/calls and forwards both to the
 * bridge over a local Unix socket. The ACP agent clears the host environment when
 * starting MCP helpers, so ACPILOT_BRIDGE_SOCKET is passed explicitly in env.
 */
import net from 'node:net';

const SOCKET = process.env.ACPILOT_BRIDGE_SOCKET || '';
const TAB_ID = process.env.ACPILOT_TAB_ID || '';
let socket;
let connecting;
let buffer = '';
let nextId = 1;
const pending = new Map();

function connectBridge() {
  if (socket) return Promise.resolve(socket);
  if (connecting) return connecting;
  connecting = new Promise((resolve, reject) => {
    if (!SOCKET) {
      connecting = undefined;
      reject(new Error('ACPILOT_BRIDGE_SOCKET is missing'));
      return;
    }
    const sock = net.createConnection(SOCKET);
    sock.setEncoding('utf8');
    sock.on('connect', () => {
      socket = sock;
      resolve(sock);
    });
    sock.on('data', chunk => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        const entry = pending.get(msg.id);
        if (!entry) continue;
        pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message || 'bridge error'));
        else entry.resolve(msg.result);
      }
    });
    const fail = error => {
      connecting = undefined;
      if (socket === sock) socket = undefined;
      for (const entry of pending.values()) entry.reject(error);
      pending.clear();
      reject(error);
    };
    sock.on('error', fail);
    sock.on('close', () => {
      connecting = undefined;
      if (socket === sock) socket = undefined;
      for (const entry of pending.values()) entry.reject(new Error('tool bridge closed'));
      pending.clear();
    });
  });
  return connecting;
}

async function bridgeCall(method, params) {
  const sock = await connectBridge();
  return await new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    sock.write(`${JSON.stringify({ id, method, params })}\n`);
  });
}

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function handleMessage(msg) {
  const method = typeof msg.method === 'string' ? msg.method : '';
  // Non-standard Doubao discovery probe: fail it so the helper falls back to standard MCP.
  if (method === 'server/discover') {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
    return;
  }
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'acpilot-browser-tools', version: '0.1.0' },
      },
    });
    return;
  }
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') return;
  if (method === 'ping') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (method === 'tools/list') {
    bridgeCall('tools/list', { tabId: TAB_ID })
      .then(result => send({ jsonrpc: '2.0', id: msg.id, result }))
      .catch(error => send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: String(error.message || error) } }));
    return;
  }
  if (method === 'tools/call') {
    bridgeCall('tools/call', { ...(msg.params || {}), tabId: TAB_ID })
      .then(result => send({ jsonrpc: '2.0', id: msg.id, result }))
      .catch(error => send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: String(error.message || error) } }));
    return;
  }
  if (msg.id !== undefined) {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

let stdinBuffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  stdinBuffer += chunk;
  let index;
  while ((index = stdinBuffer.indexOf('\n')) >= 0) {
    const line = stdinBuffer.slice(0, index).trim();
    stdinBuffer = stdinBuffer.slice(index + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    handleMessage(msg);
  }
});
process.stdin.on('end', () => process.exit(0));