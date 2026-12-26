/**
 * 豆包 CLI 历史对话与 ACP 会话管理。
 * 逻辑与 Doubaodian（obsidian-doubao-code）相同：历史列表来自
 * `doubao --list --all --json`，全文来自 `doubao --export <id>`。
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function run(cli, args, env, timeout = 120_000) {
  return new Promise((resolve, reject) => {
    execFile(cli, args, { env, timeout, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(String(stderr || err.message || err)));
        return;
      }
      resolve({ stdout: String(stdout), stderr: String(stderr ?? '') });
    });
  });
}

function resultLine(stdout, type = 'result') {
  return String(stdout)
    .split('\n')
    .find(l => l.includes(`"type":"${type}"`)) || '';
}

export async function listAppSessions(cli, env) {
  const { stdout } = await run(cli, ['--list', '--all', '--json'], env, 120_000);
  const line = resultLine(stdout);
  if (!line) throw new Error('无法解析豆包历史列表');
  const parsed = JSON.parse(line);
  const sessions = parsed?.result?.sessions;
  return Array.isArray(sessions) ? sessions : [];
}

export async function exportAppSession(cli, env, sessionId) {
  const { stdout } = await run(cli, ['--export', String(sessionId)], env, 120_000);
  const text = stdout.trim();
  const start = text.indexOf('[');
  if (start < 0) throw new Error('无法解析对话内容');
  const data = JSON.parse(text.slice(start));
  return Array.isArray(data) ? data : [];
}

export async function renameSession(cli, env, sessionId, title, meta) {
  const cliId = await resolveCliSessionId(cli, env, sessionId, meta);
  await run(cli, ['rename', cliId, title], env, 30_000);
}

export async function deleteSession(cli, env, sessionId, meta) {
  const cliId = await resolveCliSessionId(cli, env, sessionId, meta);
  await run(cli, ['delete', cliId, '--yes'], env, 30_000);
}

async function resolveCliSessionId(cli, env, uuid, meta) {
  const local = findCliSessionIdInLocalStorage(uuid);
  if (local) return local;

  const { stdout } = await run(cli, ['--list', '--all', '--json'], env, 120_000);
  const line = resultLine(stdout);
  if (line) {
    try {
      const parsed = JSON.parse(line);
      const sessions = Array.isArray(parsed?.result?.sessions) ? parsed.result.sessions : [];
      const candidates = sessions.filter(s => s.session_id && (!meta?.cwd || !s.cwd || s.cwd === meta.cwd));
      const targetTime = meta?.updatedAt ? new Date(meta.updatedAt).getTime() : NaN;
      const exact = candidates.find(s => {
        if (meta?.title && s.title !== meta.title) return false;
        if (Number.isNaN(targetTime) || !s.updated_at) return false;
        return new Date(s.updated_at).getTime() === targetTime;
      });
      if (exact) return String(exact.session_id);
      if (!Number.isNaN(targetTime)) {
        let best = null;
        for (const s of candidates) {
          if (!s.updated_at) continue;
          const diff = Math.abs(new Date(s.updated_at).getTime() - targetTime);
          if (diff <= 5000 && (!best || diff < best.diff)) best = { id: String(s.session_id), diff };
        }
        if (best) return best.id;
      }
    } catch {
      /* fall through */
    }
  }
  throw new Error('未能在豆包 CLI 中找到该对话对应的会话 ID');
}

function findCliSessionIdInLocalStorage(uuid) {
  const home = os.homedir();
  const roots = [
    path.join(home, 'Library', 'Application Support', 'doubao_cli'),
    process.env.APPDATA ? path.join(process.env.APPDATA, 'doubao_cli') : '',
    path.join(home, '.config', 'doubao_cli'),
    path.join(home, '.local', 'share', 'doubao_cli'),
  ].filter(Boolean);
  for (const root of roots) {
    for (const file of findDbStorageFiles(root, 3)) {
      try {
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        const values = raw?.values;
        if (!values || typeof values !== 'object') continue;
        for (const [key, value] of Object.entries(values)) {
          if (!key.startsWith('acp:conversation:') || typeof value !== 'string') continue;
          let inner = value;
          try {
            inner = JSON.parse(value);
          } catch {
            /* raw uuid */
          }
          if (inner === uuid || value === uuid) return key.slice('acp:conversation:'.length);
        }
      } catch {
        /* ignore */
      }
    }
  }
  return null;
}

function findDbStorageFiles(dir, depth) {
  const out = [];
  if (depth < 0) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isFile() && entry.name === 'db_storage.json') out.push(full);
    else if (entry.isDirectory()) out.push(...findDbStorageFiles(full, depth - 1));
  }
  return out;
}
