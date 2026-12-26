import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { executeTool, type ToolResult } from '../../lib/browser-tools';

// ----------------------------------------------------------------------------- types

type ConnState = 'loading' | 'onboarding' | 'connecting' | 'connected' | 'disconnected';
type ToolStatus = 'running' | 'done' | 'error';
type HistoryKind = 'acp' | 'app';

interface ToolItem {
  id: string;
  type: 'tool';
  callId: string;
  name: string;
  summary: string;
  args?: Record<string, unknown>;
  status: ToolStatus;
  result?: string;
}
interface PlanEntry {
  content?: string;
  status?: string;
  priority?: string;
}
interface PlanItem {
  id: string;
  type: 'plan';
  entries: PlanEntry[];
}
type Entry =
  | { id: string; type: 'text'; text: string }
  | { id: string; type: 'thought'; text: string }
  | { id: string; type: 'error'; text: string }
  | ToolItem
  | PlanItem;

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text?: string;
  runId?: string;
  replayMessageId?: string;
  items?: Entry[];
  createdAt: number;
}
interface PermissionAsk {
  requestId: string;
  kind: string;
  title: string;
  detail: string;
  toolName?: string;
}
interface ConfigOption {
  id: string;
  name?: string;
  category?: string;
  currentValue?: string;
  options?: Array<{ value: string; name?: string; description?: string }>;
}
interface ModeOption {
  id: string;
  name?: string;
  description?: string;
}
interface TabState {
  tabId: string;
  title: string;
  sessionId: string;
  messages: ChatMessage[];
  busy: boolean;
  draft: string;
  configOptions: ConfigOption[];
  modes: ModeOption[];
  permissionMode: string;
  model: string;
  effort: string;
  replaying?: boolean;
  pendingPermission?: PermissionAsk;
}
interface Prefs {
  permissionMode: string;
  model: string;
  effort: string;
}
interface AcpSessionInfo {
  sessionId: string;
  title?: string;
  updatedAt?: string;
  cwd?: string;
}
interface AppSessionInfo {
  session_id: string;
  title?: string;
  updated_at?: string;
}
interface AppTurn {
  query?: string;
  response?: string;
  [key: string]: unknown;
}

const STORAGE_TOKEN = 'acpilot.token';
const STORAGE_UI = 'acpilot.ui.v2';
const BRIDGE_URL = 'ws://127.0.0.1:47810';
const DEFAULT_MODE = 'bypass_permissions';
const FALLBACK_MODES: ModeOption[] = [
  { id: 'default', name: 'Always ask' },
  { id: 'auto', name: 'Ask when risky' },
  { id: 'bypass_permissions', name: 'Allow all' },
  { id: 'plan', name: 'Plan' },
];

const MODE_META: Record<string, { label: string; desc: string; icon: string }> = {
  default: { label: '总是询问', desc: '每个操作前都先确认', icon: 'hand' },
  auto: { label: '风险时询问', desc: '仅点击、输入等操作需要确认', icon: 'shield' },
  bypass_permissions: { label: '全部允许', desc: '不打断，自动执行所有操作', icon: 'fast' },
  plan: { label: '仅规划', desc: '只给出步骤，不操作页面', icon: 'plan' },
};

const EFFORT_LABELS: Record<string, string> = {
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '最大',
};

const SUGGESTIONS = [
  { icon: 'fileText', label: '总结当前页面', prompt: '总结当前页面的主要内容，提炼出 3 个要点。' },
  { icon: 'search', label: '找出关键信息', prompt: '看看当前页面，找出最重要的信息或数据，并简要说明。' },
  { icon: 'pointer', label: '看看能做什么', prompt: '读取当前页面，告诉我这里有哪些可以操作的地方。' },
  { icon: 'layout', label: '对比打开的标签页', prompt: '列出当前打开的标签页，并简要说明每个标签页在做什么。' },
  { icon: 'camera', label: '截一张图', prompt: '给当前页面截一张图，并简单描述你看到了什么。' },
  { icon: 'scroll', label: '往下翻一页', prompt: '把当前页面往下滚动一屏，然后告诉我新看到了什么。' },
];

const BROWSER_TOOL_LABELS: Record<string, { label: string; icon: string }> = {
  browser_tabs: { label: '查看标签页', icon: 'globe' },
  browser_snapshot: { label: '读取页面', icon: 'eye' },
  browser_navigate: { label: '打开网页', icon: 'globe' },
  browser_click: { label: '点击页面元素', icon: 'pointer' },
  browser_type: { label: '输入文字', icon: 'keyboard' },
  browser_scroll: { label: '滚动页面', icon: 'scroll' },
  browser_screenshot: { label: '截取页面', icon: 'camera' },
};
const BROWSER_RE = /acpilot-browser|(?:acpilot_)?browser_(tabs|snapshot|navigate|click|type|scroll|screenshot)\b/i;

// ----------------------------------------------------------------------------- helpers

function uid() {
  return crypto.randomUUID();
}

function makeTab(prefs: Prefs, overrides: Partial<TabState> = {}): TabState {
  return {
    tabId: uid(),
    title: '',
    sessionId: '',
    messages: [],
    busy: false,
    draft: '',
    configOptions: [],
    modes: FALLBACK_MODES,
    permissionMode: prefs.permissionMode || DEFAULT_MODE,
    model: prefs.model || '',
    effort: prefs.effort || '',
    ...overrides,
  };
}

function modeMeta(id: string) {
  return MODE_META[id] || { label: id || '权限模式', desc: '', icon: 'hand' };
}

function findOption(configOptions: ConfigOption[], id: 'model' | 'effort') {
  if (id === 'effort') {
    return configOptions.find(o => o.id === 'effort' || o.category === 'thought_level');
  }
  return configOptions.find(o => o.id === 'model');
}

function modelLabelOf(tab: TabState): string {
  const opt = findOption(tab.configOptions, 'model');
  const value = opt?.currentValue || tab.model || '';
  const found = opt?.options?.find(o => o.value === value);
  if (found?.name) return found.name;
  if (!value) return '默认模型';
  return value.includes(':') ? value.split(':').slice(1).join(':') : value;
}

function effortLabelOf(tab: TabState): string {
  const opt = findOption(tab.configOptions, 'effort');
  const value = opt?.currentValue || tab.effort || '';
  return EFFORT_LABELS[value] || opt?.options?.find(o => o.value === value)?.name || (value ? value : '推理强度');
}

function formatDate(value?: string | number): string {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (d.toDateString() === now.toDateString()) return `今天 ${hh}:${mm}`;
  const yest = new Date(now.getTime() - 86400000);
  if (d.toDateString() === yest.toDateString()) return `昨天 ${hh}:${mm}`;
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日`;
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

function extractToolText(payload: any): string {
  const parts: string[] = [];
  if (Array.isArray(payload?.content)) {
    for (const block of payload.content) {
      const text = block?.content?.text ?? block?.text;
      if (typeof text === 'string' && text) parts.push(text);
    }
  }
  if (!parts.length && payload?.rawOutput !== undefined) {
    if (typeof payload.rawOutput === 'string') parts.push(payload.rawOutput);
    else {
      try {
        parts.push(JSON.stringify(payload.rawOutput));
      } catch {
        /* ignore */
      }
    }
  }
  return parts.join('\n').slice(0, 4000);
}

function cleanToolName(title: string): string {
  const matched = /(?:acpilot_)?browser_(tabs|snapshot|navigate|click|type|scroll|screenshot)\b/i.exec(title);
  if (matched) return matched[0].toLowerCase();
  const withoutPrefix = title.replace(/^acpilot-browser\s*[:·./-]?\s*/i, '').trim();
  return withoutPrefix || title || '工具';
}

function toolDisplay(item: ToolItem): { label: string; icon: string; detail: string } {
  const known = BROWSER_TOOL_LABELS[item.name.replace(/^acpilot_/, '')];
  if (known) return { label: known.label, icon: known.icon, detail: item.summary || '' };
  return { label: item.name || '工具', icon: 'tool', detail: item.summary && item.summary !== item.name ? item.summary : '' };
}

// ----------------------------------------------------------------------------- pure message reducers

function appendChunk(tab: TabState, msg: any): TabState {
  const text = typeof msg.text === 'string' ? msg.text : '';
  if (!text) return tab;
  const replay = Boolean(msg.replay);
  const kind = msg.kind as 'text' | 'thought' | 'user';
  const messages = tab.messages;

  if (kind === 'user') {
    if (!replay) return tab;
    const last = messages[messages.length - 1];
    const id = msg.messageId ? `ru-${msg.messageId}` : last?.role === 'user' ? last.id : `ru-${uid()}`;
    const existing = messages.find(m => m.id === id);
    if (existing) {
      return { ...tab, messages: messages.map(m => (m.id === id ? { ...m, text: `${m.text || ''}${text}` } : m)) };
    }
    return {
      ...tab,
      messages: [...messages, { id, role: 'user', text, createdAt: Date.now() }],
    };
  }

  let targetId = '';
  let created: ChatMessage | null = null;
  if (!replay) {
    targetId = `asst-${msg.runId || 'live'}`;
    if (!messages.some(m => m.id === targetId)) {
      created = { id: targetId, role: 'assistant', runId: msg.runId || '', items: [], createdAt: Date.now() };
    }
  } else {
    const last = messages[messages.length - 1];
    if (last && last.role === 'assistant' && (last.replayMessageId || '') === (msg.messageId || '')) {
      targetId = last.id;
    } else {
      targetId = `ra-${uid()}`;
      created = {
        id: targetId,
        role: 'assistant',
        replayMessageId: msg.messageId || '',
        items: [],
        createdAt: Date.now(),
      };
    }
  }

  const base = created ? [...messages, created] : messages;
  return {
    ...tab,
    messages: base.map(m => {
      if (m.id !== targetId) return m;
      const items = [...(m.items || [])];
      const lastItem = items[items.length - 1];
      if (kind === 'thought') {
        if (lastItem && lastItem.type === 'thought') {
          items[items.length - 1] = { ...lastItem, text: lastItem.text + text };
        } else {
          items.push({ id: uid(), type: 'thought', text });
        }
      } else if (lastItem && lastItem.type === 'text') {
        items[items.length - 1] = { ...lastItem, text: lastItem.text + text };
      } else {
        items.push({ id: uid(), type: 'text', text });
      }
      return { ...m, items };
    }),
  };
}

function appendToolCall(tab: TabState, msg: any): TabState {
  const callId = String(msg.callId || uid());
  const messages = [...tab.messages];
  let targetIndex = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === 'assistant') {
      targetIndex = i;
      break;
    }
  }
  const item: ToolItem = {
    id: callId,
    type: 'tool',
    callId,
    name: String(msg.name || '工具'),
    summary: String(msg.summary || ''),
    args: msg.args && typeof msg.args === 'object' ? (msg.args as Record<string, unknown>) : undefined,
    status: 'running',
  };
  if (targetIndex < 0) {
    messages.push({
      id: `asst-${msg.runId || tab.tabId}-${uid()}`,
      role: 'assistant',
      runId: String(msg.runId || ''),
      items: [item],
      createdAt: Date.now(),
    });
  } else {
    const target = messages[targetIndex];
    messages[targetIndex] = { ...target, items: [...(target.items || []), item] };
  }
  return { ...tab, messages };
}

function finishToolCall(tab: TabState, callId: string, result: ToolResult): TabState {
  const status: ToolStatus = result.ok ? 'done' : 'error';
  const text = result.ok ? result.text || '' : result.error || result.text || '执行失败';
  return {
    ...tab,
    messages: tab.messages.map(m => {
      if (m.role !== 'assistant' || !m.items) return m;
      let changed = false;
      const items = m.items.map(it => {
        if (it.type === 'tool' && it.callId === callId) {
          changed = true;
          return { ...it, status, result: text.slice(0, 4000) };
        }
        return it;
      });
      return changed ? { ...m, items } : m;
    }),
  };
}

function appendRawUpdate(tab: TabState, msg: any): TabState {
  const update = msg.update as string;
  const payload = msg.payload || {};
  if (update === 'config_option_update' && Array.isArray(payload.configOptions)) {
    return { ...tab, configOptions: payload.configOptions as ConfigOption[] };
  }
  if (update === 'current_mode_update') {
    return tab;
  }
  if (update === 'tool_call' || update === 'tool_call_update') {
    const toolCallId = payload.toolCallId ? String(payload.toolCallId) : '';
    if (!toolCallId) return tab;
    const rawTitle = String(payload.title || payload.kind || '工具');
    const isBrowser = BROWSER_RE.test(rawTitle);
    // Live browser tools are already rendered from the bridge's tool_call event (with a nicer summary).
    if (!msg.replay && isBrowser) return tab;
    const name = isBrowser ? cleanToolName(rawTitle) : rawTitle;
    const toolId = `acp-${toolCallId}`;
    const status: ToolStatus =
      payload.status === 'completed' ? 'done' : payload.status === 'failed' ? 'error' : 'running';
    const text = extractToolText(payload);

    let found = false;
    const updated = tab.messages.map(m => {
      if (m.role !== 'assistant' || !m.items) return m;
      const idx = m.items.findIndex(it => it.type === 'tool' && it.callId === toolId);
      if (idx < 0) return m;
      found = true;
      const old = m.items[idx] as ToolItem;
      const items = [...m.items];
      items[idx] = { ...old, name, summary: old.summary || '', status, result: text || old.result };
      return { ...m, items };
    });
    if (found) return { ...tab, messages: updated };

    const item: ToolItem = {
      id: toolId,
      type: 'tool',
      callId: toolId,
      name,
      summary: '',
      args: payload.rawInput && typeof payload.rawInput === 'object' ? payload.rawInput : undefined,
      status,
      result: text || undefined,
    };
    const messages = [...updated];
    let targetIndex = -1;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i].role === 'assistant') {
        targetIndex = i;
        break;
      }
    }
    if (targetIndex < 0) {
      messages.push({
        id: `ra-${uid()}`,
        role: 'assistant',
        runId: msg.replay ? '' : String(msg.runId || ''),
        items: [item],
        createdAt: Date.now(),
      });
    } else {
      const target = messages[targetIndex];
      messages[targetIndex] = { ...target, items: [...(target.items || []), item] };
    }
    return { ...tab, messages };
  }
  if (update === 'plan') {
    const entries: PlanEntry[] = Array.isArray(payload.entries) ? payload.entries : [];
    const messages = [...tab.messages];
    let targetIndex = -1;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i].role === 'assistant') {
        targetIndex = i;
        break;
      }
    }
    const planItem: PlanItem = { id: 'plan', type: 'plan', entries };
    if (targetIndex < 0) {
      messages.push({ id: `ra-${uid()}`, role: 'assistant', items: [planItem], createdAt: Date.now() });
    } else {
      const target = messages[targetIndex];
      const items = [...(target.items || [])];
      const existing = items.findIndex(it => it.type === 'plan');
      if (existing >= 0) items[existing] = planItem;
      else items.push(planItem);
      messages[targetIndex] = { ...target, items };
    }
    return { ...tab, messages };
  }
  return tab;
}

function appendError(tab: TabState, msg: any): TabState {
  const text = String(msg.message || '发生未知错误');
  const runId = typeof msg.runId === 'string' ? msg.runId : '';
  const messages = [...tab.messages];
  let index = -1;
  if (runId) index = messages.findIndex(m => m.id === `asst-${runId}`);
  if (index < 0) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i].role === 'assistant') {
        index = i;
        break;
      }
    }
  }
  const errItem: Entry = { id: uid(), type: 'error', text };
  if (index < 0) {
    messages.push({ id: `err-${uid()}`, role: 'assistant', items: [errItem], createdAt: Date.now() });
  } else {
    const target = messages[index];
    messages[index] = { ...target, items: [...(target.items || []), errItem] };
  }
  return { ...tab, messages, busy: runId ? false : tab.busy };
}

// ----------------------------------------------------------------------------- icons

function Icon({ name, size = 16, strokeWidth = 1.7, className }: { name: string; size?: number; strokeWidth?: number; className?: string }) {
  const common = {
    className,
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true,
  };
  switch (name) {
    case 'history':
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="8.5" />
          <path d="M12 7.5V12l3 1.8" />
        </svg>
      );
    case 'plus':
      return (
        <svg {...common}>
          <path d="M12 5v14M5 12h14" />
        </svg>
      );
    case 'x':
      return (
        <svg {...common}>
          <path d="M6 6l12 12M18 6 6 18" />
        </svg>
      );
    case 'chevron-down':
      return (
        <svg {...common}>
          <path d="m6 9 6 6 6-6" />
        </svg>
      );
    case 'chevron-left':
      return (
        <svg {...common}>
          <path d="m15 6-6 6 6 6" />
        </svg>
      );
    case 'arrow-up':
      return (
        <svg {...common} strokeWidth={2}>
          <path d="M12 19V5M6 11l6-6 6 6" />
        </svg>
      );
    case 'stop':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden>
          <rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" />
        </svg>
      );
    case 'search':
      return (
        <svg {...common}>
          <circle cx="11" cy="11" r="7" />
          <path d="m20 20-3.5-3.5" />
        </svg>
      );
    case 'pencil':
      return (
        <svg {...common}>
          <path d="M12 20h9" />
          <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
        </svg>
      );
    case 'trash':
      return (
        <svg {...common}>
          <path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v6M14 11v6" />
        </svg>
      );
    case 'check':
      return (
        <svg {...common}>
          <path d="m5 12 4 4L19 6" />
        </svg>
      );
    case 'hand':
      return (
        <svg {...common}>
          <path d="M18 11V6a2 2 0 0 0-4 0v5" />
          <path d="M14 10V4a2 2 0 0 0-4 0v2" />
          <path d="M10 10.5V6a2 2 0 0 0-4 0v8" />
          <path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15" />
        </svg>
      );
    case 'shield':
      return (
        <svg {...common}>
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" />
          <path d="m9 12 2 2 4-4" />
        </svg>
      );
    case 'fast':
      return (
        <svg {...common}>
          <path d="m5 6 6 6-6 6M13 6l6 6-6 6" />
        </svg>
      );
    case 'plan':
      return (
        <svg {...common}>
          <path d="M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01" />
        </svg>
      );
    case 'cpu':
      return (
        <svg {...common}>
          <rect x="6" y="6" width="12" height="12" rx="2" />
          <path d="M9 1.5V6M15 1.5V6M9 18v4.5M15 18v4.5M1.5 9H6M1.5 15H6M18 9h4.5M18 15h4.5" />
          <rect x="10" y="10" width="4" height="4" rx="0.6" />
        </svg>
      );
    case 'bars':
      return (
        <svg {...common}>
          <path d="M5 20v-6M10 20V10M15 20V6M20 20V3" />
        </svg>
      );
    case 'globe':
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="9" />
          <path d="M3 12h18M12 3c2.5 2.5 3.5 5.5 3.5 9s-1 6.5-3.5 9c-2.5-2.5-3.5-5.5-3.5-9S9.5 5.5 12 3Z" />
        </svg>
      );
    case 'eye':
      return (
        <svg {...common}>
          <path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12Z" />
          <circle cx="12" cy="12" r="2.5" />
        </svg>
      );
    case 'pointer':
      return (
        <svg {...common}>
          <path d="M5 3l14 8-6 1.5L10 19 5 3Z" />
        </svg>
      );
    case 'keyboard':
      return (
        <svg {...common}>
          <rect x="2" y="6" width="20" height="12" rx="2" />
          <path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M8 14h8" />
        </svg>
      );
    case 'scroll':
      return (
        <svg {...common}>
          <path d="M12 4v16M6 10l6-6 6 6M6 14l6 6 6-6" />
        </svg>
      );
    case 'camera':
      return (
        <svg {...common}>
          <path d="M4 8h3l1.5-2h7L17 8h3v11H4V8Z" />
          <circle cx="12" cy="13" r="3" />
        </svg>
      );
    case 'fileText':
      return (
        <svg {...common}>
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" />
          <path d="M14 2v6h6M8 13h8M8 17h5" />
        </svg>
      );
    case 'layout':
      return (
        <svg {...common}>
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <path d="M3 9h18M9 9v11" />
        </svg>
      );
    case 'tool':
      return (
        <svg {...common}>
          <path d="M14.5 6.5a4 4 0 0 0-5.6 5.2L4 16.6V20h3.4l4.9-4.9a4 4 0 0 0 5.2-5.6l-2.6 2.6-2.3-.7-.7-2.3 2.6-2.6Z" />
        </svg>
      );
    case 'refresh':
      return (
        <svg {...common}>
          <path d="M21 12a9 9 0 1 1-2.6-6.4M21 3v6h-6" />
        </svg>
      );
    case 'alert':
      return (
        <svg {...common}>
          <path d="M12 3 2.5 20h19L12 3Z" />
          <path d="M12 9v5M12 17h.01" />
        </svg>
      );
    case 'lock':
      return (
        <svg {...common}>
          <rect x="4" y="10" width="16" height="11" rx="2" />
          <path d="M8 10V7a4 4 0 0 1 8 0v3" />
        </svg>
      );
    default:
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="8" />
        </svg>
      );
  }
}

function LogoBadge({ size = 24 }: { size?: number }) {
  return (
    <span className="logo-badge" style={{ width: size, height: size }}>
      <img src="/moebius.png" alt="ACPilot" draggable={false} />
    </span>
  );
}

// ----------------------------------------------------------------------------- rich text

/** Minimal, safe Markdown renderer: headings, bullets, code blocks, inline code and bold. */
function RichText({ text }: { text: string }) {
  const blocks = useMemo(() => {
    const out: Array<{ type: 'code' | 'text'; content: string }> = [];
    const fence = /```[^\n]*\n?([\s\S]*?)```/g;
    let last = 0;
    let match: RegExpExecArray | null;
    while ((match = fence.exec(text))) {
      if (match.index > last) out.push({ type: 'text', content: text.slice(last, match.index) });
      out.push({ type: 'code', content: match[1].replace(/\n$/, '') });
      last = match.index + match[0].length;
    }
    if (last < text.length) out.push({ type: 'text', content: text.slice(last) });
    return out;
  }, [text]);

  const inline = (line: string) => {
    const parts: Array<string | JSX.Element> = [];
    const regex = /(`[^`]+`|\*\*[^*]+\*\*)/g;
    let last = 0;
    let m: RegExpExecArray | null;
    let k = 0;
    while ((m = regex.exec(line))) {
      if (m.index > last) parts.push(line.slice(last, m.index));
      const token = m[0];
      if (token.startsWith('`')) parts.push(<code key={k++}>{token.slice(1, -1)}</code>);
      else parts.push(<strong key={k++}>{token.slice(2, -2)}</strong>);
      last = m.index + token.length;
    }
    if (last < line.length) parts.push(line.slice(last));
    return parts;
  };

  return (
    <div className="rich">
      {blocks.map((block, i) => {
        if (block.type === 'code') {
          return (
            <pre key={i} className="codeblock">
              {block.content}
            </pre>
          );
        }
        const lines = block.content.split('\n');
        const nodes: JSX.Element[] = [];
        let list: string[] = [];
        let listType: 'ul' | 'ol' | null = null;
        const flushList = (key: string) => {
          if (!list.length) return;
          const items = list.map((item, idx) => <li key={idx}>{inline(item)}</li>);
          nodes.push(listType === 'ol' ? <ol key={key}>{items}</ol> : <ul key={key}>{items}</ul>);
          list = [];
          listType = null;
        };
        lines.forEach((raw, idx) => {
          const line = raw.trimEnd();
          const heading = /^(#{1,4})\s+(.*)$/.exec(line);
          const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
          const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
          if (bullet) {
            if (listType !== 'ul') flushList(`l-${idx}`);
            listType = 'ul';
            list.push(bullet[1]);
            return;
          }
          if (numbered) {
            if (listType !== 'ol') flushList(`l-${idx}`);
            listType = 'ol';
            list.push(numbered[1]);
            return;
          }
          flushList(`l-${idx}`);
          if (!line.trim()) return;
          if (heading) {
            const level = heading[1].length;
            if (level <= 2) nodes.push(<h3 key={idx}>{inline(heading[2])}</h3>);
            else nodes.push(<h4 key={idx}>{inline(heading[2])}</h4>);
            return;
          }
          nodes.push(<p key={idx}>{inline(line)}</p>);
        });
        flushList(`l-end-${i}`);
        return <div key={i}>{nodes}</div>;
      })}
    </div>
  );
}

// ----------------------------------------------------------------------------- small components

function ToolCard({ item, defaultOpen }: { item: ToolItem; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(Boolean(defaultOpen) || item.status === 'error');
  useEffect(() => {
    if (item.status === 'error') setOpen(true);
  }, [item.status]);
  const display = toolDisplay(item);
  const hasResult = Boolean(item.result);
  return (
    <div className={`toolcard ${item.status}`}>
      <button
        type="button"
        className="toolhead"
        onClick={() => hasResult && setOpen(v => !v)}
        aria-expanded={hasResult ? open : undefined}
      >
        <span className="tool-icon">
          <Icon name={display.icon} size={14} />
        </span>
        <span className="tool-label">{display.label}</span>
        {display.detail && <span className="tool-sum">{display.detail}</span>}
        <span className="tool-status">
          {item.status === 'running' ? (
            <span className="spinner" aria-label="执行中" />
          ) : item.status === 'done' ? (
            <Icon name="check" size={13} />
          ) : (
            <Icon name="x" size={13} />
          )}
        </span>
        {hasResult && <Icon name="chevron-down" size={13} className={open ? 'rot' : ''} />}
      </button>
      {hasResult && open && <pre className="tool-result">{item.result}</pre>}
    </div>
  );
}

function PlanCard({ item }: { item: PlanItem }) {
  return (
    <div className="plancard">
      <div className="plan-head">
        <Icon name="plan" size={14} />
        <span>执行计划</span>
      </div>
      {item.entries.map((entry, idx) => (
        <div key={idx} className={`plan-row ${entry.status || 'pending'}`}>
          <span className="plan-dot" />
          <span>{entry.content}</span>
        </div>
      ))}
    </div>
  );
}

function MessageView({ msg, busy }: { msg: ChatMessage; busy: boolean }) {
  if (msg.role === 'user') {
    return (
      <div className="msg user">
        <div className="user-bubble">{msg.text}</div>
      </div>
    );
  }
  const items = msg.items || [];
  const last = items[items.length - 1];
  const showTyping = busy && (!last || last.type !== 'text');
  return (
    <div className="msg assistant">
      <div className="assistant-body">
        {items.map(item => {
          if (item.type === 'text') return <RichText key={item.id} text={item.text} />;
          if (item.type === 'thought') {
            return (
              <details key={item.id} className="thought">
                <summary>思考过程</summary>
                <div className="thought-body">{item.text}</div>
              </details>
            );
          }
          if (item.type === 'tool') return <ToolCard key={item.id} item={item} />;
          if (item.type === 'plan') return <PlanCard key={item.id} item={item} />;
          if (item.type === 'error') {
            return (
              <div key={item.id} className="error-item">
                <Icon name="alert" size={14} />
                <span>{item.text}</span>
              </div>
            );
          }
          return null;
        })}
        {showTyping && (
          <div className="typing" aria-label="正在思考">
            <i />
            <i />
            <i />
          </div>
        )}
      </div>
    </div>
  );
}

// ----------------------------------------------------------------------------- App

export default function App() {
  const [hydrated, setHydrated] = useState(false);
  const [conn, setConn] = useState<ConnState>('loading');
  const [authError, setAuthError] = useState('');
  const [tokenInput, setTokenInput] = useState('');
  const [tabs, setTabs] = useState<TabState[]>([]);
  const [activeId, setActiveId] = useState('');
  const [prefs, setPrefsState] = useState<Prefs>({ permissionMode: DEFAULT_MODE, model: '', effort: '' });
  const [page, setPage] = useState<{ title: string; url: string; fav: string }>({ title: '', url: '', fav: '' });
  const [menu, setMenu] = useState<'permission' | 'model' | 'effort' | null>(null);
  const [toast, setToast] = useState('');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [historyTab, setHistoryTab] = useState<HistoryKind>('acp');
  const [historyQuery, setHistoryQuery] = useState('');
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const [acpHistory, setAcpHistory] = useState<AcpSessionInfo[]>([]);
  const [appHistory, setAppHistory] = useState<AppSessionInfo[]>([]);
  const [acpLoaded, setAcpLoaded] = useState(false);
  const [appLoaded, setAppLoaded] = useState(false);
  const [renamingId, setRenamingId] = useState('');
  const [renameValue, setRenameValue] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState('');
  const [transcript, setTranscript] = useState<{ title: string; turns: AppTurn[] } | null>(null);
  const [transcriptLoading, setTranscriptLoading] = useState(false);

  const wsRef = useRef<WebSocket | null>(null);
  const tokenRef = useRef('');
  const authFailedRef = useRef(false);
  const connectRef = useRef<() => void>(() => undefined);
  const tabsRef = useRef<TabState[]>([]);
  const activeIdRef = useRef('');
  const prefsRef = useRef<Prefs>(prefs);
  const connectedRef = useRef(false);
  const chatScrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const stickRef = useRef(true);
  const toastTimerRef = useRef<number | undefined>(undefined);
  const cancelRenameRef = useRef(false);
  const pendingHistoryReqRef = useRef<Record<string, HistoryKind>>({});
  const pendingTranscriptReqRef = useRef<Record<string, { title: string }>>({});
  const pendingMutateReqRef = useRef<Record<string, { action: 'rename' | 'delete'; sessionId: string; title?: string }>>({});
  const drawerOpenRef = useRef(false);

  const updateTab = useCallback((tabId: string, updater: (tab: TabState) => TabState) => {
    setTabs(prev => prev.map(t => (t.tabId === tabId ? updater(t) : t)));
  }, []);

  const setPrefs = useCallback((updater: (prev: Prefs) => Prefs) => {
    setPrefsState(prev => {
      const next = updater(prev);
      prefsRef.current = next;
      return next;
    });
  }, []);

  const showToast = useCallback((text: string) => {
    setToast(text);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(''), 2800);
  }, []);

  const sendJson = useCallback((payload: Record<string, unknown>) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
      return true;
    }
    return false;
  }, []);

  const requestHistory = useCallback(
    (kind: HistoryKind) => {
      if (!connectedRef.current) {
        setHistoryError('本地桥未连接，请确认终端正在运行 npm run bridge。');
        return;
      }
      const requestId = uid();
      pendingHistoryReqRef.current[requestId] = kind;
      setHistoryLoading(true);
      setHistoryError('');
      sendJson({ type: 'history_list', requestId, kind });
    },
    [sendJson],
  );

  // Keep refs in sync for event handlers created once.
  useEffect(() => {
    tabsRef.current = tabs;
  }, [tabs]);
  useEffect(() => {
    activeIdRef.current = activeId;
  }, [activeId]);
  useEffect(() => {
    connectedRef.current = conn === 'connected';
  }, [conn]);
  useEffect(() => {
    drawerOpenRef.current = drawerOpen;
  }, [drawerOpen]);

  // ---------------------------------------------------------------- hydrate UI state

  useEffect(() => {
    if (typeof chrome === 'undefined' || !chrome.storage?.local) {
      const p: Prefs = { permissionMode: DEFAULT_MODE, model: '', effort: '' };
      prefsRef.current = p;
      setPrefsState(p);
      const tab = makeTab(p);
      setTabs([tab]);
      setActiveId(tab.tabId);
      activeIdRef.current = tab.tabId;
      setHydrated(true);
      return;
    }
    void chrome.storage.local.get([STORAGE_UI]).then(res => {
      const saved = (res?.[STORAGE_UI] as any) || null;
      const p: Prefs = {
        permissionMode: saved?.prefs?.permissionMode || saved?.permissionMode || DEFAULT_MODE,
        model: saved?.prefs?.model ?? saved?.model ?? '',
        effort: saved?.prefs?.effort ?? saved?.effort ?? '',
      };
      prefsRef.current = p;
      setPrefsState(p);
      let loaded: TabState[] = [];
      if (Array.isArray(saved?.tabs)) {
        loaded = saved.tabs.map((raw: any): TabState => ({
          tabId: String(raw?.tabId || uid()),
          title: String(raw?.title || ''),
          sessionId: String(raw?.sessionId || ''),
          messages: Array.isArray(raw?.messages) ? (raw.messages as ChatMessage[]) : [],
          busy: false,
          draft: String(raw?.draft || ''),
          configOptions: Array.isArray(raw?.configOptions) ? (raw.configOptions as ConfigOption[]) : [],
          modes:
            Array.isArray(raw?.modes) && raw.modes.length ? (raw.modes as ModeOption[]) : FALLBACK_MODES,
          permissionMode: String(raw?.permissionMode || p.permissionMode),
          model: String(raw?.model ?? p.model),
          effort: String(raw?.effort ?? p.effort),
        }));
      }
      if (!loaded.length) loaded = [makeTab(p)];
      setTabs(loaded);
      const desired = String(saved?.activeTabId || '');
      const active = loaded.some(t => t.tabId === desired) ? desired : loaded[0].tabId;
      setActiveId(active);
      activeIdRef.current = active;
      setHydrated(true);
    });
  }, []);

  // ---------------------------------------------------------------- persist UI state

  useEffect(() => {
    if (!hydrated) return;
    const timer = window.setTimeout(() => {
      if (typeof chrome === 'undefined' || !chrome.storage?.local) return;
      const payload = {
        activeTabId: activeId,
        prefs,
        tabs: tabs.map(t => ({
          tabId: t.tabId,
          title: t.title,
          sessionId: t.sessionId,
          messages: t.messages.slice(-80),
          draft: t.draft,
          configOptions: t.configOptions,
          modes: t.modes,
          permissionMode: t.permissionMode,
          model: t.model,
          effort: t.effort,
        })),
      };
      void chrome.storage.local.set({ [STORAGE_UI]: payload }).catch(() => undefined);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [tabs, activeId, prefs, hydrated]);

  // ---------------------------------------------------------------- connection lifecycle

  useEffect(() => {
    let disposed = false;
    let retryTimer: number | undefined;

    const open = () => {
      if (disposed || !tokenRef.current) return;
      authFailedRef.current = false;
      setConn('connecting');
      const old = wsRef.current;
      if (old) {
        wsRef.current = null;
        try {
          old.onclose = null;
          old.close();
        } catch {
          /* ignore */
        }
      }
      let ws: WebSocket;
      try {
        ws = new WebSocket(BRIDGE_URL);
      } catch {
        setConn('disconnected');
        retryTimer = window.setTimeout(open, 1800);
        return;
      }
      wsRef.current = ws;
      ws.onopen = () => {
        if (disposed) return;
        ws.send(JSON.stringify({ type: 'auth', token: tokenRef.current }));
      };
      ws.onmessage = ev => {
        if (disposed) return;
        let msg: any;
        try {
          msg = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        handleMessage(msg);
      };
      ws.onerror = () => {
        try {
          ws.close();
        } catch {
          /* ignore */
        }
      };
      ws.onclose = () => {
        if (disposed) return;
        if (wsRef.current === ws) wsRef.current = null;
        if (authFailedRef.current) {
          setConn('onboarding');
          return;
        }
        setConn('disconnected');
        retryTimer = window.setTimeout(open, 1800);
      };
    };
    connectRef.current = open;

    const handleMessage = (msg: any) => {
      switch (msg?.type) {
        case 'auth_ok': {
          authFailedRef.current = false;
          setAuthError('');
          setConn('connected');
          break;
        }
        case 'auth_error': {
          authFailedRef.current = true;
          setAuthError('配对令牌不正确，请检查终端里打印的令牌后重试。');
          setConn('onboarding');
          break;
        }
        case 'session_info': {
          updateTab(String(msg.tabId || ''), tab => {
            const incoming = Array.isArray(msg.configOptions) ? (msg.configOptions as ConfigOption[]) : [];
            const cfg: ConfigOption[] = incoming.length ? incoming : tab.configOptions;
            const modelOpt = findOption(cfg, 'model');
            const effortOpt = findOption(cfg, 'effort');
            return {
              ...tab,
              sessionId: msg.sessionId || tab.sessionId,
              configOptions: cfg,
              modes:
                Array.isArray(msg.modes?.availableModes) && msg.modes.availableModes.length
                  ? (msg.modes.availableModes as ModeOption[])
                  : tab.modes,
              title: tab.title || (typeof msg.title === 'string' ? msg.title : ''),
              model: modelOpt?.currentValue || tab.model,
              effort: effortOpt?.currentValue || tab.effort,
            };
          });
          break;
        }
        case 'replay_start': {
          updateTab(String(msg.tabId || ''), tab => ({
            ...tab,
            messages: [],
            replaying: true,
            pendingPermission: undefined,
          }));
          break;
        }
        case 'replay_end': {
          updateTab(String(msg.tabId || ''), tab => {
            let next: TabState = { ...tab, replaying: false };
            if (msg.error) next = appendError(next, { message: `载入对话失败：${msg.error}` });
            return next;
          });
          break;
        }
        case 'chunk': {
          updateTab(String(msg.tabId || ''), tab => appendChunk(tab, msg));
          break;
        }
        case 'session_update': {
          updateTab(String(msg.tabId || ''), tab => appendRawUpdate(tab, msg));
          break;
        }
        case 'tool_call': {
          const tabId = String(msg.tabId || '');
          const callId = String(msg.callId || '');
          updateTab(tabId, tab => appendToolCall(tab, msg));
          void executeTool(String(msg.name || ''), msg.args && typeof msg.args === 'object' ? msg.args : {})
            .then((result: ToolResult) => {
              const ws = wsRef.current;
              if (ws && ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: 'tool_result', callId, result }));
              }
              updateTab(tabId, tab => finishToolCall(tab, callId, result));
            })
            .catch((error: unknown) => {
              const result: ToolResult = { ok: false, error: error instanceof Error ? error.message : String(error) };
              const ws = wsRef.current;
              if (ws && ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: 'tool_result', callId, result }));
              }
              updateTab(tabId, tab => finishToolCall(tab, callId, result));
            });
          break;
        }
        case 'permission_request': {
          updateTab(String(msg.tabId || ''), tab => ({
            ...tab,
            pendingPermission: {
              requestId: String(msg.requestId || ''),
              kind: String(msg.kind || 'acp'),
              title: String(msg.title || 'Agent 请求执行一个操作'),
              detail: String(msg.detail || ''),
              toolName: msg.toolName ? String(msg.toolName) : undefined,
            },
          }));
          break;
        }
        case 'status': {
          updateTab(String(msg.tabId || ''), tab => {
            if (msg.state === 'running') return { ...tab, busy: true };
            if (tab.busy) return { ...tab, busy: false };
            return tab;
          });
          break;
        }
        case 'done': {
          updateTab(String(msg.tabId || ''), tab => ({ ...tab, busy: false }));
          break;
        }
        case 'error': {
          const tabId = String(msg.tabId || '');
          if (!tabId) {
            showToast(String(msg.message || '出错了'));
            break;
          }
          updateTab(tabId, tab => appendError(tab, msg));
          break;
        }
        case 'history_result': {
          const requestId = String(msg.requestId || '');
          const kind = pendingHistoryReqRef.current[requestId];
          delete pendingHistoryReqRef.current[requestId];
          setHistoryLoading(false);
          if (msg.error) setHistoryError(String(msg.error));
          if (msg.kind === 'acp') {
            setAcpHistory(Array.isArray(msg.items) ? (msg.items as AcpSessionInfo[]) : []);
            setAcpLoaded(true);
          } else if (msg.kind === 'app') {
            setAppHistory(Array.isArray(msg.items) ? (msg.items as AppSessionInfo[]) : []);
            setAppLoaded(true);
          }
          if (!kind) return;
          break;
        }
        case 'transcript_result': {
          const requestId = String(msg.requestId || '');
          const req = pendingTranscriptReqRef.current[requestId];
          delete pendingTranscriptReqRef.current[requestId];
          setTranscriptLoading(false);
          if (msg.error) {
            showToast(`读取失败：${msg.error}`);
          } else {
            setTranscript({
              title: req?.title || 'App 历史对话',
              turns: Array.isArray(msg.turns) ? (msg.turns as AppTurn[]) : [],
            });
          }
          break;
        }
        case 'session_mutate_result': {
          const requestId = String(msg.requestId || '');
          const req = pendingMutateReqRef.current[requestId];
          delete pendingMutateReqRef.current[requestId];
          if (!req) break;
          if (!msg.ok) {
            showToast(`${req.action === 'rename' ? '重命名' : '删除'}失败：${msg.error || '未知错误'}`);
            break;
          }
          if (req.action === 'rename') {
            setTabs(prev => prev.map(t => (t.sessionId === req.sessionId ? { ...t, title: req.title || t.title } : t)));
            showToast('已重命名对话');
          } else {
            setTabs(prev => {
              const next = prev.filter(t => t.sessionId !== req.sessionId);
              return next.length ? next : [makeTab(prefsRef.current)];
            });
            showToast('已删除对话');
          }
          setAcpLoaded(false);
          setHistoryLoading(true);
          setTimeout(() => {
            if (!drawerOpenRef.current) return;
            const requestId2 = uid();
            pendingHistoryReqRef.current[requestId2] = 'acp';
            sendJson({ type: 'history_list', requestId: requestId2, kind: 'acp' });
          }, 60);
          break;
        }
        default:
          break;
      }
    };

    if (typeof chrome === 'undefined' || !chrome.storage?.local) {
      setConn('onboarding');
      return () => {
        disposed = true;
      };
    }
    void chrome.storage.local
      .get([STORAGE_TOKEN])
      .then(res => {
        if (disposed) return;
        const saved = typeof res?.[STORAGE_TOKEN] === 'string' ? String(res[STORAGE_TOKEN]).trim() : '';
        tokenRef.current = saved;
        if (saved) open();
        else setConn('onboarding');
      })
      .catch(() => {
        if (!disposed) setConn('onboarding');
      });

    return () => {
      disposed = true;
      if (retryTimer) window.clearTimeout(retryTimer);
      const ws = wsRef.current;
      wsRef.current = null;
      if (ws) {
        try {
          ws.onclose = null;
          ws.close();
        } catch {
          /* ignore */
        }
      }
    };
  }, [sendJson, showToast, updateTab]);

  // ---------------------------------------------------------------- active browser tab context

  useEffect(() => {
    if (typeof chrome === 'undefined' || !chrome.tabs) return;
    const refresh = () => {
      void chrome.tabs
        .query({ active: true, currentWindow: true })
        .then(list => {
          const t = list?.[0];
          if (!t) return;
          const next = { title: t.title || '', url: t.url || '', fav: t.favIconUrl || '' };
          setPage(prev =>
            prev.title === next.title && prev.url === next.url && prev.fav === next.fav ? prev : next,
          );
        })
        .catch(() => undefined);
    };
    refresh();
    const onActivated = () => refresh();
    const onUpdated = (_id: number, info: chrome.tabs.TabChangeInfo) => {
      if (info.title !== undefined || info.url !== undefined || info.status === 'complete') refresh();
    };
    chrome.tabs.onActivated.addListener(onActivated);
    chrome.tabs.onUpdated.addListener(onUpdated);
    return () => {
      chrome.tabs.onActivated.removeListener(onActivated);
      chrome.tabs.onUpdated.removeListener(onUpdated);
    };
  }, []);

  // ---------------------------------------------------------------- derived state

  const activeTab = useMemo(() => tabs.find(t => t.tabId === activeId) || tabs[0], [tabs, activeId]);
  const activeTabId = activeTab?.tabId || '';

  useEffect(() => {
    if (!hydrated) return;
    if (!tabs.length) {
      const tab = makeTab(prefsRef.current);
      setTabs([tab]);
      setActiveId(tab.tabId);
      activeIdRef.current = tab.tabId;
      return;
    }
    if (!tabs.some(t => t.tabId === activeIdRef.current)) {
      const first = tabs[0];
      setActiveId(first.tabId);
      activeIdRef.current = first.tabId;
    }
  }, [tabs, hydrated]);

  // Auto-scroll while streaming if the user is near the bottom.
  useEffect(() => {
    const el = chatScrollRef.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [activeTab?.messages, activeTab?.busy, activeTab?.replaying, activeTabId]);

  // Textarea auto-resize.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [activeTab?.draft, activeTabId]);

  // Close menus on tab change.
  useEffect(() => {
    setMenu(null);
  }, [activeTabId]);

  // ---------------------------------------------------------------- actions

  const activate = (tabId: string) => {
    setActiveId(tabId);
    activeIdRef.current = tabId;
    stickRef.current = true;
    setMenu(null);
  };

  const createNewTab = () => {
    const current = tabsRef.current.find(t => t.tabId === activeIdRef.current);
    if (current && !current.messages.length && !current.sessionId && !current.busy) {
      activate(current.tabId);
      setTimeout(() => textareaRef.current?.focus(), 30);
      return;
    }
    const tab = makeTab(prefsRef.current);
    const next = [...tabsRef.current, tab];
    tabsRef.current = next;
    setTabs(next);
    activate(tab.tabId);
    setDrawerOpen(false);
    setTimeout(() => textareaRef.current?.focus(), 30);
  };

  const closeTab = (tabId: string) => {
    const list = tabsRef.current;
    const idx = list.findIndex(t => t.tabId === tabId);
    if (idx < 0) return;
    const target = list[idx];
    if (target.busy) sendJson({ type: 'cancel', tabId });
    sendJson({ type: 'tab_close', tabId });
    const next = list.filter(t => t.tabId !== tabId);
    if (!next.length) next.push(makeTab(prefsRef.current));
    tabsRef.current = next;
    setTabs(next);
    if (activeIdRef.current === tabId) {
      const pick = next[Math.min(idx, next.length - 1)];
      activate(pick.tabId);
    }
  };

  const sendMessage = (overrideText?: string) => {
    if (!activeTab) return;
    const text = (overrideText ?? activeTab.draft).trim();
    if (!text || activeTab.busy) return;
    if (!connectedRef.current || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
      showToast('本地桥未连接，请确认终端正在运行 npm run bridge');
      return;
    }
    const runId = uid();
    const userMsg: ChatMessage = { id: `u-${runId}`, role: 'user', text, createdAt: Date.now() };
    const asstMsg: ChatMessage = {
      id: `asst-${runId}`,
      role: 'assistant',
      runId,
      items: [],
      createdAt: Date.now(),
    };
    stickRef.current = true;
    updateTab(activeTab.tabId, tab => ({
      ...tab,
      busy: true,
      draft: '',
      title: tab.title || text.slice(0, 26),
      messages: [...tab.messages, userMsg, asstMsg],
    }));
    sendJson({
      type: 'chat',
      tabId: activeTab.tabId,
      runId,
      text,
      title: text.slice(0, 40),
      model: activeTab.model || prefsRef.current.model || undefined,
      effort: activeTab.effort || prefsRef.current.effort || undefined,
      permissionMode: activeTab.permissionMode || prefsRef.current.permissionMode || DEFAULT_MODE,
    });
    setMenu(null);
  };

  const stopRun = () => {
    if (!activeTab) return;
    sendJson({ type: 'cancel', tabId: activeTab.tabId });
  };

  const setTabMode = (tabId: string, mode: string) => {
    updateTab(tabId, tab => ({ ...tab, permissionMode: mode }));
    setPrefs(prev => ({ ...prev, permissionMode: mode }));
    sendJson({ type: 'set_mode', tabId, value: mode });
    setMenu(null);
  };

  const setTabModel = (tabId: string, value: string) => {
    updateTab(tabId, tab => ({
      ...tab,
      model: value,
      configOptions: tab.configOptions.map(o =>
        o.id === 'model' ? { ...o, currentValue: value } : o,
      ),
    }));
    setPrefs(prev => ({ ...prev, model: value }));
    sendJson({ type: 'set_model', tabId, value });
    setMenu(null);
  };

  const setTabEffort = (tabId: string, value: string) => {
    updateTab(tabId, tab => ({
      ...tab,
      effort: value,
      configOptions: tab.configOptions.map(o =>
        o.id === 'effort' || o.category === 'thought_level' ? { ...o, currentValue: value } : o,
      ),
    }));
    setPrefs(prev => ({ ...prev, effort: value }));
    sendJson({ type: 'set_effort', tabId, value });
    setMenu(null);
  };

  const answerPermission = (tabId: string, decision: 'deny' | 'once' | 'always') => {
    const tab = tabsRef.current.find(t => t.tabId === tabId);
    const perm = tab?.pendingPermission;
    if (!perm) return;
    sendJson({
      type: 'permission',
      requestId: perm.requestId,
      allow: decision !== 'deny',
      always: decision === 'always',
    });
    updateTab(tabId, t => ({
      ...t,
      pendingPermission: undefined,
      permissionMode: decision === 'always' ? 'bypass_permissions' : t.permissionMode,
    }));
    if (decision === 'always') {
      setPrefs(prev => ({ ...prev, permissionMode: 'bypass_permissions' }));
      showToast('已开启「全部允许」，之后不再逐步询问');
    }
  };

  const submitToken = () => {
    const value = tokenInput.trim();
    if (!value) return;
    setAuthError('');
    tokenRef.current = value;
    authFailedRef.current = false;
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      void chrome.storage.local.set({ [STORAGE_TOKEN]: value }).catch(() => undefined);
    }
    setConn('connecting');
    connectRef.current();
  };

  const openDrawer = () => {
    setDrawerOpen(true);
    drawerOpenRef.current = true;
    setTranscript(null);
    setConfirmDeleteId('');
    setRenamingId('');
    if (historyTab === 'acp') {
      requestHistory('acp');
    } else {
      setHistoryTab('acp');
      requestHistory('acp');
    }
  };

  const switchHistoryTab = (kind: HistoryKind) => {
    setHistoryTab(kind);
    setTranscript(null);
    setHistoryError('');
    if (kind === 'acp') {
      if (!acpLoaded) requestHistory('acp');
    } else if (!appLoaded) {
      requestHistory('app');
    }
  };

  const refreshHistory = () => {
    if (historyTab === 'acp') setAcpLoaded(false);
    else setAppLoaded(false);
    requestHistory(historyTab);
  };

  const openAcpSession = (s: AcpSessionInfo) => {
    const existing = tabsRef.current.find(t => t.sessionId === s.sessionId);
    if (existing) {
      activate(existing.tabId);
      setDrawerOpen(false);
      drawerOpenRef.current = false;
      return;
    }
    const tab = makeTab(prefsRef.current, {
      sessionId: s.sessionId,
      title: s.title || '',
      messages: [],
    });
    const next = [...tabsRef.current, tab];
    tabsRef.current = next;
    setTabs(next);
    activate(tab.tabId);
    setDrawerOpen(false);
    drawerOpenRef.current = false;
    sendJson({
      type: 'session_load',
      tabId: tab.tabId,
      sessionId: s.sessionId,
      title: s.title || '',
      model: tab.model || undefined,
      effort: tab.effort || undefined,
      permissionMode: tab.permissionMode || DEFAULT_MODE,
    });
  };

  const openAppTranscript = (s: AppSessionInfo) => {
    setTranscriptLoading(true);
    setTranscript({ title: s.title || 'App 历史对话', turns: [] });
    const requestId = uid();
    pendingTranscriptReqRef.current[requestId] = { title: s.title || 'App 历史对话' };
    if (!sendJson({ type: 'app_transcript', requestId, sessionId: s.session_id })) {
      setTranscriptLoading(false);
      showToast('本地桥未连接');
    }
  };

  const startRename = (s: AcpSessionInfo) => {
    cancelRenameRef.current = false;
    setRenamingId(s.sessionId);
    setRenameValue(s.title || '');
    setConfirmDeleteId('');
  };

  const commitRename = (s: AcpSessionInfo) => {
    if (cancelRenameRef.current) {
      cancelRenameRef.current = false;
      return;
    }
    const title = renameValue.trim();
    setRenamingId('');
    if (!title || title === (s.title || '')) return;
    const requestId = uid();
    pendingMutateReqRef.current[requestId] = { action: 'rename', sessionId: s.sessionId, title };
    sendJson({
      type: 'session_rename',
      requestId,
      sessionId: s.sessionId,
      title,
      meta: { title: s.title, updatedAt: s.updatedAt, cwd: s.cwd },
    });
  };

  const deleteAcpSession = (s: AcpSessionInfo) => {
    setConfirmDeleteId('');
    const requestId = uid();
    pendingMutateReqRef.current[requestId] = { action: 'delete', sessionId: s.sessionId };
    sendJson({
      type: 'session_delete',
      requestId,
      sessionId: s.sessionId,
      meta: { title: s.title, updatedAt: s.updatedAt, cwd: s.cwd },
    });
  };

  const handleTextareaKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !(e.nativeEvent as any).isComposing) {
      e.preventDefault();
      sendMessage();
    }
  };

  // ---------------------------------------------------------------- render: non-main states

  if (conn === 'onboarding') {
    return (
      <div className="shell onboarding-shell">
        <div className="onboarding">
          <div className="onboarding-logo">
            <LogoBadge size={54} />
          </div>
          <h1>连接豆包 CLI</h1>
          <p>
            ACPilot 通过本机桥接使用豆包 CLI（ACP 协议），在 Chrome 侧边栏里读取页面、点击、输入和并行处理多标签任务。
          </p>
          <div className="onboarding-step">
            <span className="step-num">1</span>
            <div>
              <div className="step-title">启动本地桥</div>
              <code>cd ~/Projects/acpilot && npm run bridge</code>
            </div>
          </div>
          <div className="onboarding-step">
            <span className="step-num">2</span>
            <div>
              <div className="step-title">粘贴配对令牌</div>
              <p className="step-note">
                启动终端会打印 token，也保存在 <code className="inline-code">~/.acpilot/token</code>。
              </p>
              <input
                className="token-input"
                type="password"
                placeholder="粘贴配对令牌"
                value={tokenInput}
                onChange={e => setTokenInput(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter') submitToken();
                }}
                autoFocus
              />
              {authError && (
                <div className="inline-error">
                  <Icon name="alert" size={14} />
                  <span>{authError}</span>
                </div>
              )}
              <button type="button" className="btn primary wide" onClick={submitToken} disabled={!tokenInput.trim()}>
                连接
              </button>
            </div>
          </div>
          <p className="onboarding-foot">
            ACPilot 是非官方开源项目，与字节跳动无关；“豆包”“Doubao”为其权利人的商标。本扩展仅作为豆包 CLI 的兼容客户端。
          </p>
        </div>
      </div>
    );
  }

  if (!hydrated || !activeTab) {
    return (
      <div className="shell loading-shell">
        <LogoBadge size={46} />
        <div className="loading-text">正在准备 ACPilot…</div>
      </div>
    );
  }

  // ---------------------------------------------------------------- render: main

  const mode = modeMeta(activeTab.permissionMode);
  const modelOpt = findOption(activeTab.configOptions, 'model');
  const effortOpt = findOption(activeTab.configOptions, 'effort');
  const modes = activeTab.modes?.length ? activeTab.modes : FALLBACK_MODES;
  const messages = activeTab.messages;
  const perm = activeTab.pendingPermission;

  const filteredAcp = acpHistory.filter(s =>
    !historyQuery.trim() ? true : (s.title || '').toLowerCase().includes(historyQuery.trim().toLowerCase()),
  );
  const filteredAppAll = appHistory.filter(s =>
    !historyQuery.trim() ? true : (s.title || '').toLowerCase().includes(historyQuery.trim().toLowerCase()),
  );
  const filteredApp = filteredAppAll.slice(0, 150);

  return (
    <div className="shell">
      {/* top bar */}
      <div className="topbar">
        <div className="brand">
          <LogoBadge size={26} />
          <span className="brand-name">ACPilot</span>
          <span className="brand-chip" title={conn === 'connected' ? '已连接本地桥' : conn === 'connecting' ? '正在连接本地桥' : '本地桥未连接'}>
            <span className={`status-dot ${conn}`} />
            豆包 CLI
          </span>
        </div>
        <button type="button" className="icon-btn" aria-label="历史对话" title="历史对话" onClick={openDrawer}>
          <Icon name="history" size={17} />
        </button>
        <button type="button" className="icon-btn" aria-label="新建对话" title="新建对话" onClick={createNewTab}>
          <Icon name="plus" size={18} />
        </button>
      </div>

      {/* conversation tabs */}
      <div className="tabstrip" role="tablist">
        {tabs.map(tab => {
          const isActive = tab.tabId === activeTabId;
          return (
            <div
              key={tab.tabId}
              role="tab"
              aria-selected={isActive}
              className={`tab ${isActive ? 'active' : ''}`}
              onClick={() => activate(tab.tabId)}
              title={tab.title || '新对话'}
            >
              {tab.busy && <span className="tab-busy" />}
              {tab.pendingPermission && <span className="tab-alert" />}
              <span className="tab-title">{tab.title || '新对话'}</span>
              <button
                type="button"
                className="tab-x"
                aria-label="关闭对话"
                title="关闭"
                onClick={e => {
                  e.stopPropagation();
                  closeTab(tab.tabId);
                }}
              >
                <Icon name="x" size={12} />
              </button>
            </div>
          );
        })}
        <button type="button" className="tab-add" aria-label="新建对话" title="新建对话" onClick={createNewTab}>
          <Icon name="plus" size={15} />
        </button>
      </div>

      {conn !== 'connected' && (
        <div className="conn-banner">
          <span className="status-dot disconnected" />
          <span className="conn-text">{conn === 'connecting' ? '正在连接本地桥…' : '本地桥未连接，请确认已运行 npm run bridge'}</span>
          <button type="button" className="link-btn" onClick={() => connectRef.current()}>
            重试
          </button>
          <button type="button" className="link-btn" onClick={() => setConn('onboarding')}>
            更换令牌
          </button>
        </div>
      )}

      {page.title && (
        <div className="page-context" title={page.url}>
          {page.fav ? (
            <img className="page-fav" src={page.fav} alt="" onError={e => ((e.currentTarget.style.display = 'none'))} />
          ) : (
            <Icon name="globe" size={13} />
          )}
          <span className="page-label">当前页面</span>
          <span className="page-title">{page.title}</span>
        </div>
      )}

      {/* chat */}
      <div
        className="chat"
        ref={chatScrollRef}
        onScroll={() => {
          const el = chatScrollRef.current;
          if (el) stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        {activeTab.replaying && (
          <div className="replay-banner">
            <span className="spinner" />
            <span>正在载入对话…</span>
          </div>
        )}
        {!messages.length && !activeTab.replaying && (
          <div className="empty">
            <div className="empty-logo">
              <LogoBadge size={48} />
            </div>
            <h1>在这页上，想让我做点什么？</h1>
            <p>我可以读取当前页面、点击和输入，也能帮你并行处理多个标签页。</p>
            <div className="suggestions">
              {SUGGESTIONS.map(s => (
                <button
                  key={s.label}
                  type="button"
                  className="suggestion"
                  disabled={!connectedRef.current || activeTab.busy}
                  onClick={() => sendMessage(s.prompt)}
                >
                  <Icon name={s.icon} size={15} />
                  <span>{s.label}</span>
                </button>
              ))}
            </div>
          </div>
        )}
        {messages.map(msg => (
          <MessageView key={msg.id} msg={msg} busy={activeTab.busy} />
        ))}
      </div>

      {/* composer + permission */}
      <div className="composer-wrap">
        {perm && (
          <div className="permission-card">
            <div className="permission-head">
              <span className="permission-ic">
                <Icon name={perm.kind === 'browser-tool' ? 'globe' : 'lock'} size={14} />
              </span>
              <div className="permission-titles">
                <div className="permission-kicker">
                  {perm.kind === 'browser-tool' ? '浏览器操作需要确认' : 'Agent 请求执行操作'}
                </div>
                <div className="permission-title">{perm.title}</div>
              </div>
            </div>
            {perm.detail && <pre className="permission-detail">{perm.detail.slice(0, 600)}</pre>}
            <div className="permission-actions">
              <button type="button" className="btn ghost" onClick={() => answerPermission(activeTabId, 'deny')}>
                拒绝
              </button>
              <button type="button" className="btn" onClick={() => answerPermission(activeTabId, 'once')}>
                允许一次
              </button>
              <button type="button" className="btn primary" onClick={() => answerPermission(activeTabId, 'always')}>
                始终允许
              </button>
            </div>
            <div className="permission-hint">选择「始终允许」后，此对话后续操作不再询问。</div>
          </div>
        )}

        {menu && <div className="menu-scrim" onClick={() => setMenu(null)} />}

        <div className="composer">
          {menu === 'permission' && (
            <div className="popover permission" role="menu">
              <div className="popover-title">权限模式</div>
              {modes.map(m => {
                const meta = modeMeta(m.id);
                const selected = activeTab.permissionMode === m.id;
                return (
                  <button
                    key={m.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    className={`menu-item ${selected ? 'selected' : ''}`}
                    onClick={() => setTabMode(activeTabId, m.id)}
                  >
                    <span className="menu-icon">
                      <Icon name={meta.icon} size={15} />
                    </span>
                    <span className="mi-main">
                      <span className="mi-title">{meta.label}</span>
                      <span className="mi-sub">{meta.desc}</span>
                    </span>
                    <span className="menu-check">{selected && <Icon name="check" size={14} />}</span>
                  </button>
                );
              })}
            </div>
          )}

          {menu === 'model' && (
            <div className="popover model" role="menu">
              <div className="popover-title">模型</div>
              {modelOpt?.options?.length ? (
                modelOpt.options.map(opt => {
                  const selected = (modelOpt.currentValue || activeTab.model) === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="menuitemradio"
                      aria-checked={selected}
                      className={`menu-item ${selected ? 'selected' : ''}`}
                      onClick={() => setTabModel(activeTabId, opt.value)}
                    >
                      <span className="mi-main">
                        <span className="mi-title">{opt.name || opt.value}</span>
                        {opt.description && <span className="mi-sub">{opt.description}</span>}
                      </span>
                      <span className="menu-check">{selected && <Icon name="check" size={14} />}</span>
                    </button>
                  );
                })
              ) : (
                <div className="popover-empty">发送第一条消息后可以选择模型。</div>
              )}
            </div>
          )}

          {menu === 'effort' && (
            <div className="popover effort" role="menu">
              <div className="popover-title">推理强度</div>
              {effortOpt?.options?.length ? (
                effortOpt.options.map(opt => {
                  const selected = (effortOpt.currentValue || activeTab.effort) === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="menuitemradio"
                      aria-checked={selected}
                      className={`menu-item ${selected ? 'selected' : ''}`}
                      onClick={() => setTabEffort(activeTabId, opt.value)}
                    >
                      <span className="mi-main">
                        <span className="mi-title">{EFFORT_LABELS[opt.value] || opt.name || opt.value}</span>
                      </span>
                      <span className="menu-check">{selected && <Icon name="check" size={14} />}</span>
                    </button>
                  );
                })
              ) : (
                <div className="popover-empty">发送第一条消息后可以选择推理强度。</div>
              )}
            </div>
          )}

          <textarea
            ref={textareaRef}
            className="composer-input"
            rows={1}
            placeholder={conn === 'connected' ? '在当前页面做点什么…（Enter 发送，Shift+Enter 换行）' : '等待连接本地桥…'}
            value={activeTab.draft}
            onChange={e => updateTab(activeTabId, tab => ({ ...tab, draft: e.target.value }))}
            onKeyDown={handleTextareaKeyDown}
            disabled={conn !== 'connected'}
          />
          <div className="composer-row">
            <button
              type="button"
              className={`chip-btn mode-chip ${activeTab.permissionMode === 'bypass_permissions' ? 'allow' : ''}`}
              title="权限模式"
              onClick={() => setMenu(menu === 'permission' ? null : 'permission')}
            >
              <Icon name={mode.icon} size={14} />
              <span className="label">{mode.label}</span>
              <Icon name="chevron-down" size={11} />
            </button>
            <button
              type="button"
              className="chip-btn"
              title="切换模型"
              onClick={() => setMenu(menu === 'model' ? null : 'model')}
            >
              <Icon name="cpu" size={14} />
              <span className="label">{modelLabelOf(activeTab)}</span>
              <Icon name="chevron-down" size={11} />
            </button>
            <button
              type="button"
              className="chip-btn effort-chip"
              title="推理强度"
              onClick={() => setMenu(menu === 'effort' ? null : 'effort')}
            >
              <Icon name="bars" size={14} />
              <span className="label">{effortLabelOf(activeTab)}</span>
              <Icon name="chevron-down" size={11} />
            </button>
            <div className="spacer" />
            {activeTab.busy ? (
              <button type="button" className="send-btn stop" aria-label="停止" title="停止" onClick={stopRun}>
                <Icon name="stop" size={16} />
              </button>
            ) : (
              <button
                type="button"
                className="send-btn"
                aria-label="发送"
                title="发送"
                disabled={!activeTab.draft.trim() || conn !== 'connected'}
                onClick={() => sendMessage()}
              >
                <Icon name="arrow-up" size={16} />
              </button>
            )}
          </div>
        </div>
      </div>

      {toast && <div className="toast">{toast}</div>}

      {/* history drawer */}
      {drawerOpen && (
        <div
          className="drawer-backdrop"
          onClick={() => {
            setDrawerOpen(false);
            drawerOpenRef.current = false;
          }}
        >
          <div className="drawer" onClick={e => e.stopPropagation()}>
            {transcript ? (
              <>
                <div className="drawer-head">
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label="返回"
                    onClick={() => setTranscript(null)}
                  >
                    <Icon name="chevron-left" size={18} />
                  </button>
                  <div className="drawer-title-wrap">
                    <div className="drawer-eyebrow">豆包 App 历史 · 只读</div>
                    <div className="drawer-title">{transcript.title}</div>
                  </div>
                </div>
                <div className="drawer-body transcript-body">
                  {transcriptLoading ? (
                    <div className="drawer-loading">
                      <span className="spinner" />
                      <span>正在读取对话…</span>
                    </div>
                  ) : transcript.turns.filter(t => t.query || t.response).length ? (
                    transcript.turns
                      .filter(t => t.query || t.response)
                      .map((turn, i) => (
                        <div key={i} className="turn">
                          {turn.query && (
                            <div className="msg user">
                              <div className="user-bubble">{turn.query}</div>
                            </div>
                          )}
                          {turn.response && (
                            <div className="msg assistant">
                              <div className="assistant-body">
                                <RichText text={turn.response} />
                              </div>
                            </div>
                          )}
                        </div>
                      ))
                  ) : (
                    <div className="drawer-empty">这个对话没有可显示的内容。</div>
                  )}
                </div>
              </>
            ) : (
              <>
                <div className="drawer-head">
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label="关闭"
                    onClick={() => {
                      setDrawerOpen(false);
                      drawerOpenRef.current = false;
                    }}
                  >
                    <Icon name="x" size={17} />
                  </button>
                  <div className="drawer-title">历史对话</div>
                  <button type="button" className="icon-btn" aria-label="刷新" title="刷新" onClick={refreshHistory}>
                    <Icon name="refresh" size={16} />
                  </button>
                  <button type="button" className="icon-btn" aria-label="新建对话" title="新建对话" onClick={createNewTab}>
                    <Icon name="plus" size={18} />
                  </button>
                </div>
                <div className="drawer-segment">
                  <button
                    type="button"
                    className={historyTab === 'acp' ? 'active' : ''}
                    onClick={() => switchHistoryTab('acp')}
                  >
                    本机对话
                  </button>
                  <button
                    type="button"
                    className={historyTab === 'app' ? 'active' : ''}
                    onClick={() => switchHistoryTab('app')}
                  >
                    豆包 App
                  </button>
                </div>
                <div className="search">
                  <Icon name="search" size={14} />
                  <input
                    placeholder="搜索对话标题…"
                    value={historyQuery}
                    onChange={e => setHistoryQuery(e.target.value)}
                  />
                  {historyQuery && (
                    <button type="button" className="search-clear" aria-label="清空" onClick={() => setHistoryQuery('')}>
                      <Icon name="x" size={12} />
                    </button>
                  )}
                </div>
                <div className="drawer-body">
                  {historyLoading ? (
                    <div className="drawer-loading">
                      <span className="spinner" />
                      <span>正在读取历史…</span>
                    </div>
                  ) : historyError ? (
                    <div className="drawer-empty">
                      <div>{historyError}</div>
                      <button type="button" className="btn" onClick={refreshHistory}>
                        重试
                      </button>
                    </div>
                  ) : historyTab === 'acp' ? (
                    filteredAcp.length ? (
                      filteredAcp.map(s => {
                        const open = tabs.some(t => t.sessionId === s.sessionId);
                        return (
                          <div
                            key={s.sessionId}
                            className={`history-item ${open ? 'open' : ''}`}
                            onClick={() => {
                              if (renamingId !== s.sessionId) openAcpSession(s);
                            }}
                          >
                            <div className="history-main">
                              {renamingId === s.sessionId ? (
                                <input
                                  className="rename-input"
                                  value={renameValue}
                                  autoFocus
                                  onClick={e => e.stopPropagation()}
                                  onChange={e => setRenameValue(e.target.value)}
                                  onBlur={() => commitRename(s)}
                                  onKeyDown={e => {
                                    if (e.key === 'Enter') {
                                      e.preventDefault();
                                      commitRename(s);
                                    } else if (e.key === 'Escape') {
                                      cancelRenameRef.current = true;
                                      setRenamingId('');
                                    }
                                  }}
                                />
                              ) : (
                                <div className="history-title">{s.title || '未命名对话'}</div>
                              )}
                              <div className="history-meta">
                                {formatDate(s.updatedAt)}
                                {open ? ' · 已打开' : ''}
                              </div>
                            </div>
                            {confirmDeleteId === s.sessionId ? (
                              <div className="history-confirm" onClick={e => e.stopPropagation()}>
                                <button type="button" className="mini danger" onClick={() => deleteAcpSession(s)}>
                                  删除
                                </button>
                                <button type="button" className="mini" onClick={() => setConfirmDeleteId('')}>
                                  取消
                                </button>
                              </div>
                            ) : (
                              <div className="history-actions" onClick={e => e.stopPropagation()}>
                                <button
                                  type="button"
                                  className="history-action"
                                  aria-label="重命名"
                                  title="重命名"
                                  onClick={() => startRename(s)}
                                >
                                  <Icon name="pencil" size={13} />
                                </button>
                                <button
                                  type="button"
                                  className="history-action danger"
                                  aria-label="删除"
                                  title="删除"
                                  onClick={() => {
                                    setConfirmDeleteId(s.sessionId);
                                    setRenamingId('');
                                  }}
                                >
                                  <Icon name="trash" size={13} />
                                </button>
                              </div>
                            )}
                          </div>
                        );
                      })
                    ) : (
                      <div className="drawer-empty">{historyQuery ? '没有匹配的对话' : '没有找到本机对话'}</div>
                    )
                  ) : filteredApp.length ? (
                    <>
                      {filteredApp.map(s => (
                        <div key={s.session_id} className="history-item is-app" onClick={() => openAppTranscript(s)}>
                          <div className="history-main">
                            <div className="history-title">{s.title || '未命名对话'}</div>
                            <div className="history-meta">{formatDate(s.updated_at)}</div>
                          </div>
                        </div>
                      ))}
                      {filteredAppAll.length > filteredApp.length && (
                        <div className="drawer-note">
                          还有 {filteredAppAll.length - filteredApp.length} 条，输入关键词搜索更多
                        </div>
                      )}
                    </>
                  ) : (
                    <div className="drawer-empty">{historyQuery ? '没有匹配的对话' : '没有找到 App 历史对话'}</div>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
