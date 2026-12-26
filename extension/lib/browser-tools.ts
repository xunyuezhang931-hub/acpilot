/** Browser-side tool execution for ACPilot. These functions run in the extension context. */

export interface ToolResult {
  ok: boolean;
  text?: string;
  error?: string;
  image?: { data: string; mimeType: string };
}

async function resolveTab(tabId?: number): Promise<chrome.tabs.Tab> {
  if (typeof tabId === 'number') {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (tab) return tab;
    throw new Error(`找不到标签页 #${tabId}`);
  }
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab?.id) throw new Error('没有找到当前活动标签页');
  return tab;
}

function waitForTabComplete(tabId: number, timeoutMs = 15_000): Promise<void> {
  return new Promise(resolve => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    const listener = (id: number, info: chrome.tabs.TabChangeInfo) => {
      if (id === tabId && info.status === 'complete') finish();
    };
    chrome.tabs.onUpdated.addListener(listener);
    void chrome.tabs.get(tabId).then(tab => {
      if (tab.status === 'complete') finish();
    });
  });
}

async function exec<A extends unknown[], R>(tabId: number, func: (...args: A) => R, args?: A): Promise<R> {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: func as (...args: unknown[]) => unknown,
    args: (args ?? []) as unknown[],
  });
  const first = results?.[0];
  if (!first) throw new Error('页面没有返回结果');
  return first.result as R;
}

/** Runs in the page: read visible text and tag interactive elements with data-acp-ref. */
function snapshotInPage() {
  const old = document.querySelectorAll('[data-acp-ref]');
  for (const el of Array.from(old)) el.removeAttribute('data-acp-ref');

  const selectors = [
    'a[href]',
    'button',
    'input',
    'textarea',
    'select',
    'summary',
    '[role="button"]',
    '[role="link"]',
    '[role="textbox"]',
    '[role="checkbox"]',
    '[role="menuitem"]',
    '[role="tab"]',
    '[contenteditable="true"]',
    '[onclick]',
  ].join(',');

  const seen = new Set<Element>();
  const elements: Array<Record<string, unknown>> = [];
  let count = 0;
  for (const el of Array.from(document.querySelectorAll(selectors))) {
    if (seen.has(el)) continue;
    seen.add(el);
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    if (
      rect.width < 2 ||
      rect.height < 2 ||
      style.visibility === 'hidden' ||
      style.display === 'none' ||
      rect.bottom < 0 ||
      rect.top > window.innerHeight * 3
    ) {
      continue;
    }
    count += 1;
    if (count > 120) break;
    const ref = `e${count}`;
    el.setAttribute('data-acp-ref', ref);
    const htmlEl = el as HTMLElement;
    const label = (
      el.getAttribute('aria-label') ||
      (el instanceof HTMLInputElement ? el.placeholder : '') ||
      htmlEl.innerText ||
      el.getAttribute('placeholder') ||
      el.getAttribute('title') ||
      el.getAttribute('name') ||
      ''
    )
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 90);
    const entry: Record<string, unknown> = {
      ref,
      tag: el.tagName.toLowerCase(),
      role: el.getAttribute('role') || undefined,
      label,
      placeholder: el.getAttribute('placeholder') || undefined,
    };
    if (el instanceof HTMLAnchorElement) entry.href = el.href;
    if (el instanceof HTMLInputElement) {
      entry.type = el.type || undefined;
      if (el.type !== 'password') entry.value = el.value.slice(0, 80);
      if (el.type === 'checkbox' || el.type === 'radio') entry.checked = el.checked;
    } else if (el instanceof HTMLTextAreaElement) {
      entry.value = el.value.slice(0, 80);
    } else if (el instanceof HTMLSelectElement) {
      entry.value = el.value;
    }
    elements.push(entry);
  }
  const text = (document.body?.innerText || '').replace(/\n{3,}/g, '\n\n').trim().slice(0, 6000);
  return {
    url: location.href,
    title: document.title,
    text,
    elements,
    scrollY: Math.round(window.scrollY),
    pageHeight: document.documentElement.scrollHeight,
  };
}

/** Runs in the page: click the element with the given ref. */
function clickInPage(ref: string) {
  const el = document.querySelector(`[data-acp-ref="${CSS.escape(ref)}"]`) as HTMLElement | null;
  if (!el) return { found: false };
  el.scrollIntoView({ block: 'center', inline: 'center' });
  el.focus?.();
  el.click();
  return { found: true, tag: el.tagName.toLowerCase(), label: (el.innerText || el.getAttribute('aria-label') || '').slice(0, 80) };
}

/** Runs in the page: replace the value of an input/textarea/contenteditable. */
function typeInPage(ref: string, text: string, submit: boolean) {
  const el = document.querySelector(`[data-acp-ref="${CSS.escape(ref)}"]`) as HTMLElement | null;
  if (!el) return { found: false };
  el.scrollIntoView({ block: 'center' });
  el.focus?.();
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    const proto = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, text);
    else el.value = text;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  } else if (el.isContentEditable) {
    el.textContent = text;
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
  } else {
    return { found: false, reason: 'not-an-input' };
  }
  if (submit) {
    const opts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true };
    el.dispatchEvent(new KeyboardEvent('keydown', opts));
    el.dispatchEvent(new KeyboardEvent('keypress', opts));
    el.dispatchEvent(new KeyboardEvent('keyup', opts));
    if (el instanceof HTMLInputElement && el.form) {
      // Many search boxes submit through Enter only; if no handler ran, try requestSubmit? Leave it to the page.
    }
  }
  return { found: true };
}

/** Runs in the page: scroll by roughly one viewport. */
function scrollInPage(direction: 'up' | 'down') {
  const delta = direction === 'up' ? -window.innerHeight * 0.8 : window.innerHeight * 0.8;
  window.scrollBy({ top: delta, behavior: 'instant' as ScrollBehavior });
  return { scrollY: Math.round(window.scrollY), pageHeight: document.documentElement.scrollHeight };
}

function formatResult(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export async function executeTool(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  try {
    name = name.replace(/^acpilot_/, '');
    const tabIdArg = typeof args.tabId === 'number' ? args.tabId : undefined;
    if (name === 'browser_tabs') {
      const tabs = await chrome.tabs.query({ currentWindow: true });
      const list = tabs.map(tab => ({
        id: tab.id,
        index: tab.index,
        active: tab.active,
        title: tab.title || '',
        url: tab.url || '',
        pinned: tab.pinned || false,
      }));
      return { ok: true, text: formatResult(list) };
    }
    if (name === 'browser_snapshot') {
      const tab = await resolveTab(tabIdArg);
      if (!tab.id) throw new Error('标签页没有 id');
      const data = await exec(tab.id, snapshotInPage);
      return { ok: true, text: formatResult({ tabId: tab.id, ...data }) };
    }
    if (name === 'browser_navigate') {
      const url = String(args.url ?? '');
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        throw new Error(`无效的 URL：${url}`);
      }
      if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('只支持 http(s) 页面');
      const tab = await resolveTab(tabIdArg);
      if (!tab.id) throw new Error('标签页没有 id');
      await chrome.tabs.update(tab.id, { url: parsed.toString() });
      await waitForTabComplete(tab.id);
      const updated = await chrome.tabs.get(tab.id).catch(() => null);
      return {
        ok: true,
        text: formatResult({ tabId: tab.id, url: updated?.url || parsed.toString(), title: updated?.title || '' }),
      };
    }
    if (name === 'browser_click') {
      const tab = await resolveTab(tabIdArg);
      if (!tab.id) throw new Error('标签页没有 id');
      const out = await exec(tab.id, clickInPage, [String(args.ref ?? '')]);
      if (!out?.found) throw new Error(`找不到元素 ${args.ref}，请先重新读取页面`);
      return { ok: true, text: formatResult({ clicked: out }) };
    }
    if (name === 'browser_type') {
      const tab = await resolveTab(tabIdArg);
      if (!tab.id) throw new Error('标签页没有 id');
      const out = await exec(tab.id, typeInPage, [
        String(args.ref ?? ''),
        String(args.text ?? ''),
        Boolean(args.submit),
      ]);
      if (!out?.found) throw new Error(`找不到可输入的元素 ${args.ref}，请先重新读取页面`);
      return { ok: true, text: formatResult({ typed: true, submitted: Boolean(args.submit) }) };
    }
    if (name === 'browser_scroll') {
      const tab = await resolveTab(tabIdArg);
      if (!tab.id) throw new Error('标签页没有 id');
      const direction = args.direction === 'up' ? 'up' : 'down';
      const out = await exec(tab.id, scrollInPage, [direction]);
      return { ok: true, text: formatResult(out) };
    }
    if (name === 'browser_screenshot') {
      const tab = await resolveTab(tabIdArg);
      if (!tab.id) throw new Error('标签页没有 id');
      await chrome.tabs.update(tab.id, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
      await new Promise(resolve => setTimeout(resolve, 150));
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
      const match = /^data:(image\/[a-z+]+);base64,(.+)$/i.exec(dataUrl);
      if (!match) throw new Error('截图失败');
      return {
        ok: true,
        text: `已截取标签页 #${tab.id} 的可见区域`,
        image: { mimeType: match[1], data: match[2] },
      };
    }
    throw new Error(`未知工具：${name}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: message };
  }
}