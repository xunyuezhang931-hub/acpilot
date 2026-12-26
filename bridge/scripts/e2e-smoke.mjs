#!/usr/bin/env node
/**
 * End-to-end smoke test without Chrome: a fake extension answers browser tool calls
 * with canned data, while the bridge drives the real ACP agent.
 *
 *   ACPILOT_CLI=/path/to/doubao node scripts/e2e-smoke.mjs "prompt..."
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { WebSocket } from 'ws';

const port = Number(process.env.ACPILOT_PORT || 47810);
const tokenFile = path.join(process.env.ACPILOT_HOME || path.join(os.homedir(), '.acpilot'), 'token');
const token = process.env.ACPILOT_TOKEN || fs.readFileSync(tokenFile, 'utf8').trim();
const prompt = process.argv[2] || '请调用 acpilot_browser_tabs 工具，列出当前浏览器的标签页，然后告诉我第一个标签页的标题。只回答标题。';

const ws = new WebSocket(`ws://127.0.0.1:${port}`);
let finalText = '';
const timer = setTimeout(() => {
  console.error('\n[smoke] timed out waiting for done');
  process.exit(2);
}, 180_000);

ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token })));
ws.on('message', raw => {
  const msg = JSON.parse(String(raw));
  if (msg.type === 'auth_ok') {
    console.log('[smoke] connected:', msg.agent || '(agent not started yet)');
    ws.send(JSON.stringify({ type: 'chat', tabId: 'smoke-tab', runId: 'smoke-1', text: prompt, title: prompt.slice(0, 24) }));
    return;
  }
  if (msg.type === 'auth_error') {
    console.error('[smoke] auth error', msg.message);
    process.exit(1);
  }
  if (msg.type === 'session_info') {
    console.log('[smoke] session_info', msg.sessionId, 'mode=', msg.modes?.currentModeId, 'options=', msg.configOptions?.map(o => `${o.id}:${o.currentValue}`).join(', '));
    return;
  }
  if (msg.type === 'permission_request') {
    // handled below
  }
  if (msg.type === 'chunk') {
    if (msg.kind === 'text') {
      finalText += msg.text;
      process.stdout.write(msg.text);
    } else if (process.env.ACPILOT_VERBOSE) {
      console.error(`\n[thought] ${msg.text}`);
    }
    return;
  }
  if (msg.type === 'tool_call') {
    if (msg.tabId !== 'smoke-tab') return;
    console.log(`\n[smoke] tool_call ${msg.name} ${JSON.stringify(msg.args)} (${msg.summary})`);
    let result;
    if (msg.name === 'acpilot_browser_tabs') {
      result = {
        ok: true,
        text: JSON.stringify([
          { id: 101, index: 0, active: true, title: 'Smoke Test Tab — Example', url: 'https://example.com/' },
          { id: 102, index: 1, active: false, title: 'Second Tab', url: 'https://example.org/' },
        ]),
      };
    } else if (msg.name === 'acpilot_browser_snapshot') {
      result = {
        ok: true,
        text: JSON.stringify({
          tabId: 101,
          title: 'Smoke Test Tab — Example',
          url: 'https://example.com/',
          text: 'Example Domain\nThis domain is for use in illustrative examples.',
          elements: [{ ref: 'e1', tag: 'a', label: 'More information...', href: 'https://iana.org/' }],
        }),
      };
    } else {
      result = { ok: true, text: 'OK (fake extension)' };
    }
    ws.send(JSON.stringify({ type: 'tool_result', callId: msg.callId, result }));
    return;
  }
  if (msg.type === 'permission_request') {
    console.log(`\n[smoke] permission_request ${msg.kind}: ${msg.title}`);
    ws.send(JSON.stringify({ type: 'permission', requestId: msg.requestId, allow: true, always: false }));
    return;
  }
  if (msg.type === 'error') {
    console.error('\n[smoke] error:', msg.message);
    return;
  }
  if (msg.type === 'done') {
    console.log(`\n[smoke] done stopReason=${msg.stopReason}`);
    console.log('[smoke] final text:', finalText.trim());
    clearTimeout(timer);
    ws.close();
    setTimeout(() => process.exit(0), 100);
  }
});
ws.on('error', error => {
  console.error('[smoke] ws error:', error.message);
  process.exit(1);
});