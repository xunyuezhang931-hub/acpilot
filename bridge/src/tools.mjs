/**
 * Tools exposed to the agent through a local stdio MCP server.
 * `mutating: true` tools always ask the user in the side panel before dispatch.
 */
export const BROWSER_TOOLS = [
  {
    name: 'acpilot_browser_tabs',
    description:
      'List the tabs in the user\'s Chrome window (id, title, url, active). Call this first to find which tab to work on.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    mutating: false,
  },
  {
    name: 'acpilot_browser_snapshot',
    description:
      'Read the current page. Returns the page title, URL, a text excerpt, and a numbered list of interactive elements `[eN]`. Use these refs with acpilot_browser_click / browser_type. Refs are invalid after the page changes, so take a fresh snapshot before acting.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: 'Tab to read. Defaults to the active tab.' },
      },
      additionalProperties: false,
    },
    mutating: false,
  },
  {
    name: 'acpilot_browser_navigate',
    description: 'Navigate a tab to a URL. Defaults to the active tab.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Absolute http(s) URL.' },
        tabId: { type: 'number', description: 'Tab to navigate. Defaults to the active tab.' },
      },
      required: ['url'],
      additionalProperties: false,
    },
    mutating: false,
  },
  {
    name: 'acpilot_browser_click',
    description:
      'Click an interactive element previously shown by acpilot_browser_snapshot, addressed by its ref (e.g. "e3"). Asks the user for approval.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'Element ref from the latest acpilot_browser_snapshot, e.g. e3.' },
        tabId: { type: 'number', description: 'Tab to act on. Defaults to the active tab.' },
      },
      required: ['ref'],
      additionalProperties: false,
    },
    mutating: true,
  },
  {
    name: 'acpilot_browser_type',
    description:
      'Focus an input/textarea/contenteditable shown by acpilot_browser_snapshot and replace its text. Set submit=true to press Enter afterwards. Asks the user for approval.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'Element ref from the latest acpilot_browser_snapshot, e.g. e4.' },
        text: { type: 'string', description: 'Text to enter.' },
        submit: { type: 'boolean', description: 'Press Enter after typing.' },
        tabId: { type: 'number', description: 'Tab to act on. Defaults to the active tab.' },
      },
      required: ['ref', 'text'],
      additionalProperties: false,
    },
    mutating: true,
  },
  {
    name: 'acpilot_browser_scroll',
    description: 'Scroll the page up or down by roughly one viewport.',
    inputSchema: {
      type: 'object',
      properties: {
        direction: { type: 'string', enum: ['up', 'down'], description: 'Scroll direction.' },
        tabId: { type: 'number', description: 'Tab to scroll. Defaults to the active tab.' },
      },
      required: ['direction'],
      additionalProperties: false,
    },
    mutating: false,
  },
  {
    name: 'acpilot_browser_screenshot',
    description: 'Capture the visible area of a tab as a PNG screenshot.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: 'Tab to capture. Defaults to the active tab.' },
      },
      additionalProperties: false,
    },
    mutating: false,
  },
];

/** MCP tool descriptors (without the internal approval flag). */
export function mcpToolList() {
  return BROWSER_TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
}

export function isMutatingTool(name) {
  return BROWSER_TOOLS.some(tool => tool.name === name && tool.mutating);
}

export function toolSummary(name, args = {}) {
  switch (name) {
    case 'acpilot_browser_tabs':
      return '查看标签页';
    case 'acpilot_browser_snapshot':
      return args.tabId ? `读取页面 #${args.tabId}` : '读取当前页面';
    case 'acpilot_browser_navigate':
      return `打开 ${truncate(String(args.url ?? ''), 60)}`;
    case 'acpilot_browser_click':
      return `点击 ${args.ref ?? '?'}`;
    case 'acpilot_browser_type':
      return `输入到 ${args.ref ?? '?'}：${truncate(String(args.text ?? ''), 32)}`;
    case 'acpilot_browser_scroll':
      return args.direction === 'up' ? '向上滚动' : '向下滚动';
    case 'acpilot_browser_screenshot':
      return '截取当前页面';
    default:
      return name;
  }
}

function truncate(text, max) {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}