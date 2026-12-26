/**
 * Minimal ACP v1 client over stdio, tailored for `doubao acp serve`.
 *
 * One ACP process can host multiple concurrent sessions (one per browser tab).
 * - initialize -> session/new | session/load -> session/prompt
 * - forwards session/update notifications with their sessionId
 * - answers session/request_permission through an async callback
 */
import { spawn } from 'node:child_process';

const CLIENT_INFO = { name: 'acpilot-bridge', version: '0.2.0' };

export function normalizeSessionUpdate(update) {
  if (!update || typeof update !== 'object') return [];
  const type = update.sessionUpdate;
  if (type === 'agent_message_chunk' || type === 'agent_thought_chunk' || type === 'user_message_chunk') {
    const text = typeof update.content?.text === 'string' ? update.content.text : '';
    if (!text) return [];
    return [
      {
        kind:
          type === 'agent_thought_chunk'
            ? 'thought'
            : type === 'user_message_chunk'
              ? 'user'
              : 'text',
        text,
        messageId: typeof update.messageId === 'string' ? update.messageId : '',
      },
    ];
  }
  if (
    type === 'tool_call' ||
    type === 'tool_call_update' ||
    type === 'plan' ||
    type === 'available_commands_update' ||
    type === 'current_mode_update' ||
    type === 'config_option_update'
  ) {
    const content = Array.isArray(update.content) ? update.content : [];
    const parts = [];
    for (const block of content) {
      const text = block?.content?.text ?? block?.text;
      if (typeof text === 'string' && text) parts.push(text);
    }
    return [
      {
        kind: 'raw-update',
        sessionUpdate: type,
        payload: update,
        text: parts.join('\n'),
      },
    ];
  }
  return [];
}

export function selectPermissionOutcome(params, allowed) {
  const options = Array.isArray(params?.options) ? params.options : [];
  const preferred = allowed ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always'];
  for (const kind of preferred) {
    const found = options.find(o => o?.kind === kind && typeof o.optionId === 'string' && o.optionId);
    if (found) return { outcome: 'selected', optionId: found.optionId };
  }
  const pattern = allowed ? /^allow/ : /^reject/;
  const byId = options.find(o => typeof o?.optionId === 'string' && pattern.test(o.optionId));
  if (byId) return { outcome: 'selected', optionId: byId.optionId };
  return { outcome: 'selected', optionId: allowed ? 'allow_once' : 'reject_once' };
}

export class AcpClient {
  constructor(options = {}) {
    this.command = options.command || 'doubao';
    this.args = Array.isArray(options.args) ? options.args : [];
    this.cwd = options.cwd || process.cwd();
    this.onUpdate = options.onUpdate || (() => {});
    this.onPermissionRequest = options.onPermissionRequest || (() => true);
    this.onStderr = options.onStderr || (() => {});
    this.onExit = options.onExit || (() => {});
    this.proc = null;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';
    this.closed = true;
    this.init = null;
  }

  async start() {
    if (this.proc) return this.init;
    const child = spawn(this.command, this.args, {
      cwd: this.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: process.env,
    });
    this.proc = child;
    this.closed = false;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => this.#onData(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => this.onStderr(String(chunk)));
    child.on('error', error => {
      this.#cleanup(new Error(`failed to start ACP agent: ${error.message}`));
      this.onExit(-1, null);
    });
    child.on('close', (code, signal) => {
      const wasClosed = this.closed;
      this.#cleanup(new Error(`ACP agent exited (code=${code ?? 'null'})`));
      if (!wasClosed) this.onExit(code, signal);
    });
    const init = await this.#send('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: CLIENT_INFO,
    });
    if (!init || typeof init !== 'object') throw new Error('ACP initialize returned no result');
    this.init = init;
    return init;
  }

  async newSession(mcpServers = [], cwd = this.cwd) {
    return await this.#send('session/new', { cwd, mcpServers });
  }

  async loadSession(sessionId, mcpServers = [], cwd = this.cwd) {
    return await this.#send('session/load', { sessionId, cwd, mcpServers });
  }

  async listSessions(cwd) {
    return await this.#send('session/list', cwd ? { cwd } : {});
  }

  async prompt(sessionId, text) {
    return await this.#send('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text }],
    });
  }

  notify(method, params) {
    if (!this.proc || !this.proc.stdin.writable) return;
    try {
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    } catch {
      /* ignore */
    }
  }

  cancel(sessionId) {
    this.notify('session/cancel', { sessionId });
  }

  async setMode(sessionId, modeId) {
    return await this.#send('session/set_mode', { sessionId, modeId });
  }

  async setConfigOption(sessionId, configId, value) {
    return await this.#send('session/set_config_option', { sessionId, configId, value });
  }

  close() {
    if (!this.proc) return;
    const child = this.proc;
    this.closed = true;
    try {
      child.stdin.end();
    } catch {
      /* ignore */
    }
    try {
      child.kill('SIGTERM');
    } catch {
      /* ignore */
    }
    const timer = setTimeout(() => {
      try {
        if (child.exitCode === null) child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    }, 1500);
    timer.unref?.();
    this.#cleanup(new Error('ACP connection closed'));
  }

  #send(method, params) {
    const child = this.proc;
    if (!child || !child.stdin.writable) return Promise.reject(new Error('ACP agent is not running'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ACP request ${method} timed out`));
      }, 1_800_000);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer, method });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  #respond(id, result) {
    if (!this.proc || !this.proc.stdin.writable) return;
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
  }

  #onData(chunk) {
    this.buffer += chunk;
    let index;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      this.#handleMessage(msg);
    }
  }

  #handleMessage(msg) {
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        const detail = typeof msg.error.message === 'string' ? msg.error.message : JSON.stringify(msg.error);
        entry.reject(new Error(`ACP ${msg.error.code ?? ''}: ${detail}`));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }
    if (msg.method === 'session/update') {
      const params = msg.params ?? {};
      const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
      for (const activity of normalizeSessionUpdate(params.update)) {
        this.onUpdate(activity, params, sessionId);
      }
      return;
    }
    if (msg.method === 'session/request_permission') {
      const id = msg.id;
      const params = msg.params ?? {};
      Promise.resolve()
        .then(() => this.onPermissionRequest(params))
        .then(allowed => this.#respond(id, selectPermissionOutcome(params, allowed !== false)))
        .catch(() => this.#respond(id, selectPermissionOutcome(params, false)));
      return;
    }
    if (msg.method !== undefined && msg.id !== undefined) {
      // Unknown agent -> client request: answer with null so it never hangs.
      this.#respond(msg.id, null);
    }
  }

  #cleanup(error) {
    this.closed = true;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
    this.proc = null;
  }
}
