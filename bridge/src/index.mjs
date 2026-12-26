#!/usr/bin/env node
/**
 * ACPilot bridge.
 *
 *   Chrome side panel  <--WebSocket(127.0.0.1)-->  bridge  <--ACP stdio-->  doubao acp serve
 *                                                        ^
 *                                                        |-- unix socket --> mcp-stdio-server.mjs
 *
 * - One ACP process hosts multiple concurrent sessions (one per browser tab).
 * - Every tab owns its MCP server env (ACPILOT_TAB_ID), so browser tool calls and
 *   permission prompts are routed back to the correct tab.
 * - Default permission mode is "bypass_permissions" (Allow all): no nags.
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import { AcpClient } from './acp-client.mjs';
import { BROWSER_TOOLS, isMutatingTool, mcpToolList, toolSummary } from './tools.mjs';
import { deleteSession, exportAppSession, listAppSessions, renameSession } from './history.mjs';

const PORT = Number(process.env.ACPILOT_PORT || 47810);
const HOST = '127.0.0.1';
const STATE_DIR = process.env.ACPILOT_HOME || path.join(os.homedir(), '.acpilot');
const WORK_CWD = process.env.ACPILOT_CWD || process.cwd();
const MCP_SERVER = path.join(path.dirname(new URL(import.meta.url).pathname), 'mcp-stdio-server.mjs');
const SOCKET_PATH =
  process.platform === 'win32'
    ? `\\\\.\\pipe\\acpilot-${process.pid}`
    : path.join(os.tmpdir(), `acpilot-${process.pid}.sock`);

const DEFAULT_PERMISSION_MODE = process.env.ACPILOT_PERMISSION_MODE || 'bypass_permissions';
const FALLBACK_MODES = [
  { id: 'default', name: 'Always ask' },
  { id: 'auto', name: 'Ask when risky' },
  { id: 'bypass_permissions', name: 'Allow all' },
  { id: 'plan', name: 'Plan' },
];

fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });

function log(...args) {
  console.log(`[acpilot ${new Date().toISOString().slice(11, 19)}]`, ...args);
}

function loadOrCreateToken() {
  const tokenPath = path.join(STATE_DIR, 'token');
  try {
    const existing = fs.readFileSync(tokenPath, 'utf8').trim();
    if (existing.length >= 16) return existing;
  } catch {
    /* create a new one */
  }
  const token = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(tokenPath, `${token}\n`, { mode: 0o600 });
  return token;
}

const token = process.env.ACPILOT_TOKEN || loadOrCreateToken();
const cliCommand = process.env.ACPILOT_CLI || 'doubao';
const cliArgs = ['acp', 'serve', '--permission-mode', DEFAULT_PERMISSION_MODE];
if (process.env.ACPILOT_MODEL) cliArgs.push('--model', process.env.ACPILOT_MODEL);
if (process.env.ACPILOT_EFFORT) cliArgs.push('--effort', process.env.ACPILOT_EFFORT);

/** @type {Set<import('ws').WebSocket>} */
const clients = new Set();
/** tabId -> tab/session state */
const tabs = new Map();
/** ACP sessionId -> tabId */
const sessionIdToTab = new Map();
/** @type {Map<string, {resolve: Function, reject: Function, timer: NodeJS.Timeout, tabId: string}>} */
const pendingTools = new Map();
/** @type {Map<string, {resolve: Function, timer: NodeJS.Timeout, tabId: string}>} */
const pendingPermissions = new Map();
let acp = null;
let acpStarting = null;
let acpInfo = null;

function sendToExt(message) {
  let sent = false;
  for (const ws of clients) {
    if (ws.readyState === 1) {
      ws.send(JSON.stringify(message));
      sent = true;
    }
  }
  return sent;
}

function getTab(tabId, create = false) {
  const id = String(tabId || 'default');
  let tab = tabs.get(id);
  if (!tab && create) {
    tab = {
      tabId: id,
      sessionId: '',
      title: '',
      cwd: WORK_CWD,
      configOptions: [],
      modes: { currentModeId: DEFAULT_PERMISSION_MODE, availableModes: FALLBACK_MODES },
      modeId: DEFAULT_PERMISSION_MODE,
      busy: false,
      runId: '',
      loaded: false,
      parked: false,
      events: [],
      opQueue: Promise.resolve(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    tabs.set(id, tab);
  }
  return tab;
}

function enqueueTabOp(tab, fn) {
  const run = tab.opQueue.then(fn, fn);
  tab.opQueue = run.then(() => undefined, () => undefined);
  return run;
}

function recordEvent(tab, event) {
  if (!tab || tab.parked) return;
  if (!Array.isArray(tab.events)) tab.events = [];
  tab.events.push(event);
  if (tab.events.length > 700) tab.events.splice(0, tab.events.length - 700);
}

function tabIdForSession(sessionId) {
  if (!sessionId) return '';
  const mapped = sessionIdToTab.get(sessionId);
  if (mapped && tabs.has(mapped)) return mapped;
  for (const tab of tabs.values()) {
    if (tab.sessionId === sessionId) {
      sessionIdToTab.set(sessionId, tab.tabId);
      return tab.tabId;
    }
  }
  return '';
}

function sendSessionInfo(tab) {
  sendToExt({
    type: 'session_info',
    tabId: tab.tabId,
    sessionId: tab.sessionId,
    title: tab.title,
    cwd: tab.cwd,
    configOptions: tab.configOptions,
    modes: {
      currentModeId: tab.modeId,
      availableModes: Array.isArray(tab.modes?.availableModes) && tab.modes.availableModes.length
        ? tab.modes.availableModes
        : FALLBACK_MODES,
    },
  });
}

function mcpServersConfig(tabId) {
  return [
    {
      name: 'acpilot-browser',
      command: process.execPath,
      args: [MCP_SERVER],
      env: buildMcpEnv({
        ACPILOT_BRIDGE_SOCKET: SOCKET_PATH,
        ACPILOT_TAB_ID: tabId,
      }),
    },
  ];
}

function buildMcpEnv(extra) {
  const entries = new Map();
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined || name === '') continue;
    if (process.platform === 'win32' && name.startsWith('=')) continue;
    entries.set(name, String(value));
  }
  for (const [name, value] of Object.entries(extra)) {
    if (value !== undefined) entries.set(name, String(value));
  }
  return [...entries].map(([name, value]) => ({ name, value }));
}

function askUserPermission(tabId, payload) {
  if (clients.size === 0) return Promise.resolve({ allow: false, always: false });
  const requestId = crypto.randomUUID();
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      pendingPermissions.delete(requestId);
      resolve({ allow: false, always: false });
    }, 300_000);
    pendingPermissions.set(requestId, { resolve, timer, tabId });
    sendToExt({ type: 'permission_request', tabId, requestId, ...payload });
  });
}

function callExtensionTool(tabId, name, args = {}) {
  if (clients.size === 0) return Promise.reject(new Error('Chrome 扩展未连接，请打开 ACPilot 侧边栏'));
  const callId = crypto.randomUUID();
  const tab = getTab(tabId);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingTools.delete(callId);
      reject(new Error(`工具 ${name} 超时未返回结果`));
    }, 120_000);
    pendingTools.set(callId, { resolve, reject, timer, tabId });
    if (process.env.ACPILOT_DEBUG) log(`tool_call ${name} tab=${tabId} runId=${tab?.runId || ''}`);
    sendToExt({
      type: 'tool_call',
      tabId,
      runId: tab?.runId || '',
      callId,
      name,
      args,
      summary: toolSummary(name, args),
      mutating: isMutatingTool(name),
    });
  });
}

function mcpError(text) {
  return { content: [{ type: 'text', text }], isError: true };
}

function mcpOk(text, image) {
  const content = [{ type: 'text', text: text || 'OK' }];
  if (image?.data) content.push({ type: 'image', data: image.data, mimeType: image.mimeType || 'image/png' });
  return { content, isError: false };
}

async function handleMcpToolCall(tabId, name, args) {
  const tab = getTab(tabId);
  if (!tab) return mcpError('未知标签页');
  const tool = BROWSER_TOOLS.find(t => t.name === name);
  if (!tool) return mcpError(`未知工具：${name}`);
  const mode = tab.modeId || DEFAULT_PERMISSION_MODE;
  if (tool.mutating && mode === 'plan') {
    return mcpError('当前为「仅规划」模式，不能执行会改变页面的操作。');
  }
  const mustAsk =
    mode !== 'bypass_permissions' &&
    (mode === 'default' || (tool.mutating && mode !== 'plan'));
  if (mustAsk) {
    const answer = await askUserPermission(tab.tabId, {
      kind: 'browser-tool',
      title: toolSummary(name, args),
      detail: JSON.stringify(args ?? {}, null, 2),
      toolName: name,
    });
    if (!answer.allow) return mcpError('用户拒绝了这个操作，请不要重试同样的操作，先向用户说明。');
    if (answer.always) await applyPermissionMode(tab, 'bypass_permissions').catch(() => undefined);
  }
  try {
    const result = await callExtensionTool(tab.tabId, name, args ?? {});
    if (!result?.ok) return mcpError(result?.error || '工具执行失败');
    return mcpOk(result.text, result.image);
  } catch (error) {
    return mcpError(error.message || String(error));
  }
}

// ------------------------------------------------------------------ MCP stdio IPC

function startToolBridge() {
  try {
    if (fs.existsSync(SOCKET_PATH)) fs.unlinkSync(SOCKET_PATH);
  } catch {
    /* ignore */
  }
  const server = net.createServer(socket => {
    socket.setEncoding('utf8');
    let buffer = '';
    socket.on('data', chunk => {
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
        handleIpc(socket, msg);
      }
    });
    socket.on('error', () => undefined);
    if (process.env.ACPILOT_DEBUG) log('mcp ipc socket connected');
  });
  server.listen(SOCKET_PATH, () => log('tool bridge listening at', SOCKET_PATH));
  return server;
}

function handleIpc(socket, msg) {
  if (process.env.ACPILOT_DEBUG) log(`mcp ipc ${msg.method} tab=${msg.params?.tabId || ''} name=${msg.params?.name || ''}`);
  const reply = payload => {
    if (process.env.ACPILOT_DEBUG) log(`mcp ipc reply id=${msg.id} ${payload.error ? 'error=' + payload.error.message : 'ok'}`);
    if (socket.writable) socket.write(`${JSON.stringify({ id: msg.id, ...payload })}\n`);
  };
  if (msg.method === 'tools/list') {
    reply({ result: { tools: mcpToolList() } });
    return;
  }
  if (msg.method === 'tools/call') {
    const params = msg.params || {};
    handleMcpToolCall(params.tabId, params.name, params.arguments ?? {})
      .then(result => reply({ result }))
      .catch(error => reply({ error: { message: String(error.message || error) } }));
    return;
  }
  reply({ error: { message: `unknown IPC method: ${msg.method}` } });
}

// ------------------------------------------------------------------ ACP client

async function ensureAcp() {
  if (acp) return acp;
  if (acpStarting) return acpStarting;
  acpStarting = (async () => {
    const client = new AcpClient({
      command: cliCommand,
      args: cliArgs,
      cwd: WORK_CWD,
      onUpdate: (activity, params, sessionId) => {
        const tabId = tabIdForSession(sessionId);
        if (!tabId) return;
        const tab = tabs.get(tabId);
        if (!tab) return;
        if (activity.kind === 'text' || activity.kind === 'thought' || activity.kind === 'user') {
          tab.updatedAt = Date.now();
          recordEvent(tab, {
            kind: 'chunk',
            chunkKind: activity.kind,
            text: activity.text,
            messageId: activity.messageId || '',
          });
          sendToExt({
            type: 'chunk',
            tabId,
            sessionId,
            runId: tab.runId,
            kind: activity.kind,
            text: activity.text,
            messageId: activity.messageId || '',
            replay: Boolean(tab.replaying),
          });
        } else if (activity.kind === 'raw-update') {
          if (process.env.ACPILOT_DEBUG && /^tool_call/.test(activity.sessionUpdate)) {
            log('raw tool update', JSON.stringify(activity.payload).slice(0, 4000));
          }
          recordEvent(tab, {
            kind: 'session_update',
            update: activity.sessionUpdate,
            payload: activity.payload,
          });
          sendToExt({
            type: 'session_update',
            tabId,
            sessionId,
            runId: tab.runId,
            update: activity.sessionUpdate,
            payload: activity.payload,
            replay: Boolean(tab.replaying),
          });
          if (activity.sessionUpdate === 'current_mode_update' && activity.payload?.currentModeId) {
            tab.modeId = activity.payload.currentModeId;
            sendSessionInfo(tab);
          } else if (activity.sessionUpdate === 'config_option_update' && Array.isArray(activity.payload?.configOptions)) {
            tab.configOptions = activity.payload.configOptions;
            sendSessionInfo(tab);
          }
        }
      },
      onPermissionRequest: async params => {
        if (process.env.ACPILOT_DEBUG) console.error('[acp permission params]', JSON.stringify(params).slice(0, 1500));
        const toolCall = params.toolCall || {};
        const title = toolCall.title || params.title || '';
        // Browser MCP tools are gated by the bridge itself (see handleMcpToolCall).
        if (/^acpilot-browser\b/.test(title)) return true;
        const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
        const tabId = tabIdForSession(sessionId) || 'default';
        const tab = getTab(tabId);
        if (!tab || (tab.modeId || DEFAULT_PERMISSION_MODE) === 'bypass_permissions') return true;
        const detailParts = [];
        if (Array.isArray(toolCall.content)) {
          for (const block of toolCall.content) {
            const text = block?.content?.text ?? block?.text;
            if (typeof text === 'string' && text) detailParts.push(text);
          }
        }
        if (toolCall.rawInput !== undefined) {
          try {
            detailParts.push(typeof toolCall.rawInput === 'string' ? toolCall.rawInput : JSON.stringify(toolCall.rawInput, null, 2));
          } catch {
            /* ignore */
          }
        }
        const answer = await askUserPermission(tabId, {
          kind: 'acp',
          title: toolCall.title || params.title || 'Agent 请求执行一个操作',
          detail: detailParts.join('\n').slice(0, 1200) || JSON.stringify(params).slice(0, 800),
        });
        if (answer.always) await applyPermissionMode(tab, 'bypass_permissions').catch(() => undefined);
        return answer.allow;
      },
      onStderr: text => {
        if (process.env.ACPILOT_DEBUG) process.stderr.write(`[agent stderr] ${text}`);
      },
      onExit: (code, signal) => {
        log(`ACP agent exited code=${code} signal=${signal}`);
        acp = null;
        acpInfo = null;
        for (const tab of tabs.values()) {
          tab.loaded = false;
          if (tab.busy) {
            tab.busy = false;
            sendToExt({ type: 'error', tabId: tab.tabId, runId: tab.runId, message: 'Agent 进程意外退出，请重试。' });
            sendToExt({ type: 'status', tabId: tab.tabId, state: 'idle' });
            tab.runId = '';
          }
        }
      },
    });
    await client.start();
    acp = client;
    acpInfo = client.init?.agentInfo || { name: 'doubao' };
    log(`ACP agent ready: ${acpInfo.name || 'unknown'} ${acpInfo.version || ''}`);
    sendToExt({ type: 'ready', agent: acpInfo, tools: mcpToolList() });
    return client;
  })();
  try {
    return await acpStarting;
  } finally {
    acpStarting = null;
  }
}

function findConfigOption(tab, id) {
  if (id === 'effort') {
    return tab.configOptions.find(o => o && (o.id === 'effort' || o.category === 'thought_level'));
  }
  return tab.configOptions.find(o => o && o.id === id);
}

async function applyConfigOption(tab, id, value) {
  if (!value || !tab.sessionId) return false;
  const opt = findConfigOption(tab, id);
  if (!opt || !Array.isArray(opt.options)) return false;
  if (!opt.options.some(o => o.value === value)) return false;
  if (opt.currentValue === value) return false;
  const client = await ensureAcp();
  const configId = opt.id || id;
  const res = await client.setConfigOption(tab.sessionId, configId, value);
  if (Array.isArray(res?.configOptions)) tab.configOptions = res.configOptions;
  else opt.currentValue = value;
  return true;
}

async function applyPermissionMode(tab, mode) {
  if (!mode || !tab.sessionId) return false;
  const available = tab.modes?.availableModes?.length ? tab.modes.availableModes : FALLBACK_MODES;
  if (!available.some(m => m.id === mode)) return false;
  if (tab.modeId === mode && tab.loaded) return false;
  const client = await ensureAcp();
  await client.setMode(tab.sessionId, mode);
  tab.modeId = mode;
  if (tab.modes) tab.modes.currentModeId = mode;
  return true;
}

async function applySessionSettings(tab, opts = {}) {
  if (!tab.sessionId) return false;
  let changed = false;
  const mode = opts.permissionMode || opts.mode;
  if (mode) {
    try {
      if (await applyPermissionMode(tab, mode)) changed = true;
    } catch (err) {
      log('set_mode failed:', err.message || err);
    }
  }
  if (opts.model) {
    try {
      if (await applyConfigOption(tab, 'model', opts.model)) changed = true;
    } catch (err) {
      log('set_model failed:', err.message || err);
    }
  }
  if (opts.effort) {
    try {
      if (await applyConfigOption(tab, 'effort', opts.effort)) changed = true;
    } catch (err) {
      log('set_effort failed:', err.message || err);
    }
  }
  return changed;
}

function adoptSessionResult(tab, res) {
  if (!res) return;
  if (res.sessionId) {
    tab.sessionId = res.sessionId;
    sessionIdToTab.set(res.sessionId, tab.tabId);
  }
  if (res.modes) {
    tab.modes = {
      currentModeId: res.modes.currentModeId || tab.modeId,
      availableModes:
        Array.isArray(res.modes.availableModes) && res.modes.availableModes.length
          ? res.modes.availableModes
          : FALLBACK_MODES,
    };
    tab.modeId = tab.modes.currentModeId || tab.modeId || DEFAULT_PERMISSION_MODE;
  }
  if (Array.isArray(res.configOptions)) tab.configOptions = res.configOptions;
  if (!tab.modeId) tab.modeId = DEFAULT_PERMISSION_MODE;
}

async function ensureSession(tabId, opts = {}) {
  const tab = getTab(tabId, true);
  const client = await ensureAcp();
  const requestedMode = opts.permissionMode || opts.mode || tab.modeId || DEFAULT_PERMISSION_MODE;

  if (tab.sessionId && tab.loaded) {
    const changed = await applySessionSettings(tab, { ...opts, permissionMode: requestedMode });
    if (changed) sendSessionInfo(tab);
    return { client, tab };
  }

  // Restored tab after bridge / agent restart: try to resume the same ACP session first.
  if (tab.sessionId && !tab.loaded) {
    try {
      sessionIdToTab.set(tab.sessionId, tab.tabId);
      tab.replaying = true;
      tab.events = [];
      sendToExt({ type: 'replay_start', tabId: tab.tabId, sessionId: tab.sessionId });
      const res = await client.loadSession(tab.sessionId, mcpServersConfig(tab.tabId), tab.cwd);
      adoptSessionResult(tab, res);
      tab.loaded = true;
      await applySessionSettings(tab, { ...opts, permissionMode: requestedMode });
      sendSessionInfo(tab);
      tab.replaying = false;
      sendToExt({ type: 'replay_end', tabId: tab.tabId, sessionId: tab.sessionId });
      return { client, tab };
    } catch (err) {
      log('session/load failed, starting a fresh session:', err.message || err);
      tab.sessionId = '';
      tab.replaying = false;
      sendToExt({ type: 'replay_end', tabId: tab.tabId, error: String(err.message || err) });
    }
  }

  const res = await client.newSession(mcpServersConfig(tab.tabId), tab.cwd);
  adoptSessionResult(tab, res);
  tab.loaded = true;
  tab.events = [];
  tab.modeId = requestedMode || tab.modeId || DEFAULT_PERMISSION_MODE;
  await applySessionSettings(tab, { ...opts, permissionMode: requestedMode });
  sendSessionInfo(tab);
  return { client, tab };
}

function asBrowserTask(text) {
  return [
    '你正在 ACPilot Chrome 侧边栏中工作，用户就在浏览器旁。',
    '本次会话已注入 MCP server「acpilot-browser」，提供以下浏览器工具：acpilot_browser_tabs、acpilot_browser_snapshot、acpilot_browser_navigate、acpilot_browser_click、acpilot_browser_type、acpilot_browser_scroll、acpilot_browser_screenshot。',
    '请遵守：',
    '1. 凡是与当前浏览器、标签页、网页内容有关的请求，必须直接调用 acpilot-browser 提供的、带 acpilot_ 前缀的浏览器工具（如 acpilot_browser_tabs）来读取或操作真实页面；不要调用名称中带 browser_tabsList 的其他工具。',
    '2. 不要使用 Bash、终端、文件系统、网络搜索或其他工具来代替浏览器工具，也不要凭空猜测页面内容。',
    '3. acpilot_browser_click 与 acpilot_browser_type 等会改变页面的操作由用户设置的权限模式控制；如果用户拒绝，请立即停下并说明。',
    '4. 用户使用中文时用中文回答，回答要简洁。',
    '',
    '用户请求：',
    text,
  ].join('\n');
}

async function handleChat(msg) {
  const tabId = String(msg.tabId || 'default');
  const runId = msg.runId || crypto.randomUUID();
  const tab = getTab(tabId, true);
  if (tab.busy) {
    sendToExt({ type: 'error', tabId, runId, message: '这个标签页还在运行，请先等待或点击停止。' });
    return;
  }
  if (!msg.text || !String(msg.text).trim()) return;
  tab.busy = true;
  tab.runId = runId;
  if (msg.title && !tab.title) tab.title = String(msg.title).slice(0, 60);
  tab.updatedAt = Date.now();
  sendToExt({ type: 'status', tabId, state: 'running', runId });
  try {
    const { client, tab: sessionTab } = await ensureSession(tabId, {
      permissionMode: msg.permissionMode,
      model: msg.model,
      effort: msg.effort,
    });
    recordEvent(sessionTab, {
      kind: 'chunk',
      chunkKind: 'user',
      text: String(msg.text),
      messageId: runId,
    });
    const result = await client.prompt(sessionTab.sessionId, asBrowserTask(String(msg.text)));
    sendToExt({ type: 'done', tabId, runId, stopReason: result?.stopReason || 'end_turn' });
  } catch (error) {
    log('prompt failed', error);
    sendToExt({ type: 'error', tabId, runId, message: error.message || String(error) });
  } finally {
    if (tab.runId === runId) {
      tab.busy = false;
      tab.runId = '';
      sendToExt({ type: 'status', tabId, state: 'idle' });
    }
  }
}

async function handleSessionLoad(msg) {
  const tabId = String(msg.tabId || '');
  const sessionId = String(msg.sessionId || '');
  if (!tabId || !sessionId) return;

  const existingActive = [...tabs.values()].find(t => t.sessionId === sessionId && t.tabId !== tabId && !t.parked);
  if (existingActive) {
    sendToExt({ type: 'replay_start', tabId, sessionId });
    sendToExt({ type: 'replay_end', tabId, sessionId, error: '这个对话已在另一个标签页中打开。' });
    return;
  }

  const parked = [...tabs.values()].find(t => t.sessionId === sessionId && t.tabId !== tabId && t.parked);
  if (parked) {
    const events = Array.isArray(parked.events) ? [...parked.events] : [];
    const oldTabId = parked.tabId;
    const nextTab = {
      ...parked,
      tabId,
      parked: false,
      parkedAt: 0,
      busy: false,
      runId: '',
      title: msg.title || parked.title || '',
      permissionMode: msg.permissionMode || parked.modeId || DEFAULT_PERMISSION_MODE,
      loaded: true,
      replaying: true,
      events,
      opQueue: Promise.resolve(),
    };
    tabs.delete(oldTabId);
    sessionIdToTab.set(sessionId, tabId);
    tabs.set(tabId, nextTab);
    sendToExt({ type: 'replay_start', tabId, sessionId });
    for (const event of events) {
      if (event.kind === 'chunk') {
        sendToExt({
          type: 'chunk',
          tabId,
          sessionId,
          runId: '',
          kind: event.chunkKind,
          text: event.text,
          messageId: event.messageId || '',
          replay: true,
        });
      } else if (event.kind === 'session_update') {
        sendToExt({
          type: 'session_update',
          tabId,
          sessionId,
          runId: '',
          update: event.update,
          payload: event.payload,
          replay: true,
        });
      }
    }
    nextTab.replaying = false;
    await ensureAcp();
    await applySessionSettings(nextTab, {
      permissionMode: nextTab.permissionMode,
      model: msg.model,
      effort: msg.effort,
    });
    sendSessionInfo(nextTab);
    sendToExt({ type: 'replay_end', tabId, sessionId });
    return;
  }

  const tab = getTab(tabId, true);
  if (tab.busy) return;
  tab.sessionId = sessionId;
  tab.title = msg.title || tab.title || '';
  tab.loaded = false;
  tab.parked = false;
  tab.events = [];
  sessionIdToTab.set(sessionId, tabId);
  tab.replaying = true;
  tab.updatedAt = Date.now();
  sendToExt({ type: 'replay_start', tabId, sessionId });
  try {
    const client = await ensureAcp();
    const res = await client.loadSession(sessionId, mcpServersConfig(tabId), tab.cwd);
    adoptSessionResult(tab, res);
    tab.sessionId = sessionId;
    sessionIdToTab.set(sessionId, tabId);
    tab.loaded = true;
    await applySessionSettings(tab, {
      permissionMode: msg.permissionMode,
      model: msg.model,
      effort: msg.effort,
    });
    sendSessionInfo(tab);
    tab.replaying = false;
    sendToExt({ type: 'replay_end', tabId, sessionId });
  } catch (err) {
    tab.replaying = false;
    tab.loaded = false;
    log('session_load failed:', err.message || err);
    sendToExt({ type: 'replay_end', tabId, sessionId, error: err.message || String(err) });
    sendToExt({ type: 'error', tabId, runId: '', message: `载入对话失败：${err.message || err}` });
  }
}

async function handleSetField(msg, field) {
  const tab = getTab(msg.tabId);
  if (!tab || !tab.sessionId || tab.parked) return;
  try {
    await enqueueTabOp(tab, async () => {
      if (field === 'mode') await applyPermissionMode(tab, msg.value);
      else if (field === 'model') await applyConfigOption(tab, 'model', msg.value);
      else if (field === 'effort') await applyConfigOption(tab, 'effort', msg.value);
    });
    sendSessionInfo(tab);
  } catch (err) {
    sendToExt({ type: 'error', tabId: tab.tabId, runId: '', message: `设置失败：${err.message || err}` });
    sendSessionInfo(tab);
  }
}

async function handleHistory(msg) {
  const requestId = msg.requestId || crypto.randomUUID();
  try {
    if (msg.kind === 'acp') {
      const client = await ensureAcp();
      const res = await client.listSessions();
      const all = Array.isArray(res?.sessions) ? res.sessions : [];
      const local = all.filter(s => !s.cwd || s.cwd === WORK_CWD);
      sendToExt({ type: 'history_result', requestId, kind: 'acp', items: local.length ? local : all });
      return;
    }
    const items = await listAppSessions(cliCommand, process.env);
    sendToExt({ type: 'history_result', requestId, kind: 'app', items });
  } catch (err) {
    sendToExt({ type: 'history_result', requestId, kind: msg.kind, items: [], error: err.message || String(err) });
  }
}

async function handleAppTranscript(msg) {
  const requestId = msg.requestId || crypto.randomUUID();
  try {
    const turns = await exportAppSession(cliCommand, process.env, msg.sessionId);
    sendToExt({ type: 'transcript_result', requestId, turns });
  } catch (err) {
    sendToExt({ type: 'transcript_result', requestId, turns: [], error: err.message || String(err) });
  }
}

async function handleSessionMutate(msg, action) {
  const requestId = msg.requestId || crypto.randomUUID();
  try {
    if (action === 'rename') await renameSession(cliCommand, process.env, msg.sessionId, msg.title, msg.meta);
    else await deleteSession(cliCommand, process.env, msg.sessionId, msg.meta);
    for (const tab of tabs.values()) {
      if (tab.sessionId === msg.sessionId) {
        if (action === 'rename') tab.title = msg.title;
        else if (!tab.busy) {
          tabs.delete(tab.tabId);
          sessionIdToTab.delete(msg.sessionId);
        }
      }
    }
    sendToExt({ type: 'session_mutate_result', requestId, action, ok: true });
  } catch (err) {
    sendToExt({ type: 'session_mutate_result', requestId, action, ok: false, error: err.message || String(err) });
  }
}

// ------------------------------------------------------------------ WebSocket server

const toolServer = startToolBridge();
const wss = new WebSocketServer({ host: HOST, port: PORT });
log(`bridge listening on ws://${HOST}:${PORT}`);
log(`pair token: ${token}`);
log(`agent command: ${cliCommand} ${cliArgs.join(' ')}`);
log(`default permission mode: ${DEFAULT_PERMISSION_MODE}`);
if (!process.env.ACPILOT_TOKEN) log(`token file: ${path.join(STATE_DIR, 'token')}`);

wss.on('connection', ws => {
  let authed = false;
  ws.on('message', raw => {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (msg.type === 'auth') {
      const given = Buffer.from(String(msg.token || ''));
      const expected = Buffer.from(token);
      const ok = given.length === expected.length && crypto.timingSafeEqual(given, expected);
      if (!ok) {
        ws.send(JSON.stringify({ type: 'auth_error', message: '配对令牌不正确' }));
        ws.close(4001, 'bad token');
        return;
      }
      authed = true;
      clients.add(ws);
      ws.send(
        JSON.stringify({
          type: 'auth_ok',
          agent: acpInfo,
          tools: mcpToolList(),
          defaultMode: DEFAULT_PERMISSION_MODE,
          tabs: [...tabs.values()].filter(tab => !tab.parked).map(tab => ({
            tabId: tab.tabId,
            sessionId: tab.sessionId,
            busy: tab.busy,
            runId: tab.runId,
            modeId: tab.modeId,
            configOptions: tab.configOptions,
            modes: tab.modes,
            title: tab.title,
          })),
        }),
      );
      log(`extension connected (${clients.size} active)`);
      return;
    }
    if (!authed) return;
    switch (msg.type) {
      case 'chat':
        void handleChat(msg);
        break;
      case 'cancel': {
        const tab = getTab(msg.tabId);
        if (tab?.busy && tab.sessionId && acp) {
          log(`cancel requested tab=${tab.tabId}`);
          acp.cancel(tab.sessionId);
        }
        break;
      }
      case 'tab_close': {
        const tab = getTab(msg.tabId);
        if (tab) {
          if (tab.busy && tab.sessionId && acp) acp.cancel(tab.sessionId);
          for (const [requestId, pending] of pendingPermissions) {
            if (pending.tabId === tab.tabId) {
              clearTimeout(pending.timer);
              pending.resolve({ allow: false, always: false });
              pendingPermissions.delete(requestId);
            }
          }
          for (const [callId, pending] of pendingTools) {
            if (pending.tabId === tab.tabId) {
              clearTimeout(pending.timer);
              pending.reject(new Error('标签页已关闭'));
              pendingTools.delete(callId);
            }
          }
          if (tab.sessionId) {
            tab.parked = true;
            tab.parkedAt = Date.now();
            tab.busy = false;
            tab.runId = '';
            tab.replaying = false;
            tab.pendingPermission = undefined;
            const parked = [...tabs.values()].filter(t => t.parked).sort((a, b) => (a.parkedAt || 0) - (b.parkedAt || 0));
            while (parked.length > 24) {
              const drop = parked.shift();
              tabs.delete(drop.tabId);
              if (sessionIdToTab.get(drop.sessionId) === drop.tabId) sessionIdToTab.delete(drop.sessionId);
            }
          } else {
            tabs.delete(tab.tabId);
          }
        }
        break;
      }
      case 'session_load':
        void handleSessionLoad(msg);
        break;
      case 'set_mode':
        void handleSetField(msg, 'mode');
        break;
      case 'set_model':
        void handleSetField(msg, 'model');
        break;
      case 'set_effort':
        void handleSetField(msg, 'effort');
        break;
      case 'history_list':
        void handleHistory(msg);
        break;
      case 'app_transcript':
        void handleAppTranscript(msg);
        break;
      case 'session_rename':
        void handleSessionMutate(msg, 'rename');
        break;
      case 'session_delete':
        void handleSessionMutate(msg, 'delete');
        break;
      case 'permission': {
        const pending = pendingPermissions.get(msg.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          pendingPermissions.delete(msg.requestId);
          pending.resolve({ allow: Boolean(msg.allow), always: Boolean(msg.always) });
        }
        break;
      }
      case 'tool_result': {
        const pending = pendingTools.get(msg.callId);
        if (pending) {
          clearTimeout(pending.timer);
          pendingTools.delete(msg.callId);
          if (msg.result?.error && !msg.result?.ok) pending.reject(new Error(msg.result.error));
          else pending.resolve(msg.result || { ok: true });
        }
        break;
      }
      default:
        break;
    }
  });
  ws.on('close', () => {
    if (clients.delete(ws)) log(`extension disconnected (${clients.size} active)`);
    if (clients.size === 0) {
      for (const [callId, pending] of pendingTools) {
        clearTimeout(pending.timer);
        pending.reject(new Error('Chrome 扩展已断开'));
        pendingTools.delete(callId);
      }
      for (const [requestId, pending] of pendingPermissions) {
        clearTimeout(pending.timer);
        pending.resolve({ allow: false, always: false });
        pendingPermissions.delete(requestId);
      }
    }
  });
});

function shutdown() {
  try {
    acp?.close();
  } catch {
    /* ignore */
  }
  try {
    wss.close();
    toolServer.close();
    if (process.platform !== 'win32') fs.unlinkSync(SOCKET_PATH);
  } catch {
    /* ignore */
  }
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
