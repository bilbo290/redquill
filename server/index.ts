import 'dotenv/config';
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SETTINGS = path.join(APP_DIR, 'settings.json');
const PORT = Number(process.env.API_PORT || 4317);

// ---------- AI provider (any OpenAI-compatible endpoint) ----------
const AI_BASE_URL = process.env.AI_BASE_URL || 'https://openrouter.ai/api/v1';
const AI_MODEL = process.env.AI_MODEL || 'anthropic/claude-sonnet-4.5';
const AI_API_KEY = process.env.AI_API_KEY || '';
const isLocalAI = /localhost|127\.0\.0\.1|\[::1\]/.test(AI_BASE_URL);
// The model's context window in tokens. Match it to the local model (Ollama num_ctx, LM Studio context length).
const CONTEXT_TOKENS = Number(process.env.AI_CONTEXT_TOKENS) || (isLocalAI ? 8192 : 128000);
// Room kept free for the reply, including any hidden thinking.
const RESERVE_TOKENS = Number(process.env.AI_RESERVE_TOKENS) || Math.min(4096, Math.round(CONTEXT_TOKENS * 0.25));

// ---------- Story folder ----------
const expand = (p: string) => (p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p);
async function loadSettings(): Promise<{ storyDir?: string }> {
  try { return JSON.parse(await fs.readFile(SETTINGS, 'utf8')); } catch { return {}; }
}
let root = path.resolve(expand((await loadSettings()).storyDir || process.env.STORY_DIR || path.join(APP_DIR, 'sample-story')));

/** Resolve a path relative to the story folder, refusing anything outside it. */
function safe(rel: string) {
  const abs = path.resolve(root, rel || '.');
  if (abs !== root && !abs.startsWith(root + path.sep)) throw new Error('Path is outside the story folder');
  return abs;
}
const toRel = (abs: string) => path.relative(root, abs).split(path.sep).join('/');

type Node = { name: string; path: string; dir: boolean; children?: Node[] };
async function scan(dir: string, depth = 0): Promise<Node[]> {
  let ents;
  try { ents = await fs.readdir(dir, { withFileTypes: true }); } catch { return []; }
  const out: Node[] = [];
  for (const e of ents) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) out.push({ name: e.name, path: toRel(abs), dir: true, children: depth < 5 ? await scan(abs, depth + 1) : [] });
    else out.push({ name: e.name, path: toRel(abs), dir: false });
  }
  return out.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, undefined, { numeric: true }));
}
const flat = (nodes: Node[], match = /\.html?$/i): string[] =>
  nodes.flatMap((n) => (n.dir ? flat(n.children || [], match) : match.test(n.name) ? [n.path] : []));
const validName = (name: string) => {
  const n = (name || '').trim();
  if (!n || /[<>:"/\\|?*]/.test(n) || n === '.' || n === '..') throw new Error('That name has characters a file name can\'t use');
  return n;
};
const run = (cmd: string, args: string[]) => spawn(cmd, args, { detached: true, stdio: 'ignore' }).unref();

async function readBible() {
  for (const name of ['story-bible.md', 'story-bible.txt', 'bible.md']) {
    try { return { name, text: await fs.readFile(path.join(root, name), 'utf8') }; } catch {}
  }
  return null;
}

// Backups: the first time a file is overwritten in each run of the app, copy it to .history/ beside it.
const backedUp = new Set<string>();
async function backup(abs: string) {
  if (backedUp.has(abs) || !existsSync(abs)) return;
  const d = new Date();
  const z2 = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${z2(d.getMonth() + 1)}${z2(d.getDate())}-${z2(d.getHours())}${z2(d.getMinutes())}${z2(d.getSeconds())}`;
  const dir = path.join(path.dirname(abs), '.history');
  await fs.mkdir(dir, { recursive: true });
  await fs.copyFile(abs, path.join(dir, `${path.basename(abs).replace(/\.html?$/i, '')}.${stamp}.html`));
  backedUp.add(abs);
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const template = (title: string, lang = 'en') => `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>
body { max-width: 38em; margin: 3em auto; padding: 0 1em; font: 19px/1.7 Georgia, serif; }
p.break { text-align: center; }
</style>
</head>
<body>
<article>
<h1>${esc(title)}</h1>
<p></p>
</article>
</body>
</html>
`;

const htmlToText = (html: string) =>
  html
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, '')
    .replace(/<\/(p|h\d|li|blockquote)>/gi, '\n\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

// ---------- HTTP API ----------
const app = new Hono();

app.onError((err, c) => c.json({ error: err.message }, 400));

app.get('/api/state', async (c) => {
  const bible = await readBible();
  return c.json({
    root,
    model: AI_MODEL,
    aiHost: new URL(AI_BASE_URL).host,
    aiReady: Boolean(AI_API_KEY) || isLocalAI,
    bible: bible?.name ?? null,
    contextTokens: CONTEXT_TOKENS,
  });
});

app.post('/api/root', async (c) => {
  const { path: p } = await c.req.json<{ path: string }>();
  if (!p?.trim()) throw new Error('Type a folder path');
  const abs = path.resolve(expand(p.trim()));
  await fs.mkdir(abs, { recursive: true });
  if (!(await fs.stat(abs)).isDirectory()) throw new Error('That is a file, not a folder');
  root = abs;
  backedUp.clear();
  await fs.writeFile(SETTINGS, JSON.stringify({ ...(await loadSettings()), storyDir: root }, null, 2));
  return c.json({ root });
});

// Native "choose folder" dialog on the computer running the app.
app.post('/api/pick-folder', async (c) => {
  const run = (cmd: string, args: string[]) =>
    new Promise<string>((res) => execFile(cmd, args, { timeout: 10 * 60_000, windowsHide: false }, (_e, out) => res(String(out || '').trim())));
  let picked = '';
  if (process.platform === 'win32') {
    const ps = `Add-Type -AssemblyName System.Windows.Forms;$o=New-Object System.Windows.Forms.Form -Property @{TopMost=$true};$d=New-Object System.Windows.Forms.FolderBrowserDialog;$d.Description='Choose your story folder';$d.SelectedPath='${root.replace(/'/g, "''")}';if($d.ShowDialog($o) -eq 'OK'){[Console]::Out.Write($d.SelectedPath)}`;
    picked = await run('powershell.exe', ['-NoProfile', '-STA', '-Command', ps]);
  } else if (process.platform === 'darwin') {
    picked = (await run('osascript', ['-e', 'POSIX path of (choose folder with prompt "Choose your story folder")'])).replace(/\/$/, '');
  } else {
    picked = await run('zenity', ['--file-selection', '--directory']);
  }
  return c.json({ path: picked || null });
});

app.get('/api/tree', async (c) => c.json({ root, name: path.basename(root), tree: await scan(root) }));

app.get('/api/file', async (c) => {
  const abs = safe(c.req.query('path') || '');
  return c.json({ path: toRel(abs), html: await fs.readFile(abs, 'utf8') });
});

app.put('/api/file', async (c) => {
  const { path: rel, html } = await c.req.json<{ path: string; html: string }>();
  const abs = safe(rel);
  if (!/\.html?$/i.test(abs)) throw new Error('Only .html files can be saved');
  await backup(abs);
  await fs.writeFile(abs, html, 'utf8');
  return c.json({ ok: true, savedAt: Date.now() });
});

app.post('/api/new', async (c) => {
  const { name, dir = '' } = await c.req.json<{ name: string; dir?: string }>();
  const clean = (name || '').trim().replace(/[<>:"/\\|?*]/g, '').replace(/\s+/g, ' ');
  if (!clean) throw new Error('Give the chapter a name');
  const file = /\.html?$/i.test(clean) ? clean : `${clean}.html`;
  const abs = safe(path.join(dir, file));
  if (existsSync(abs)) throw new Error(`${file} already exists`);
  const title = clean.replace(/\.html?$/i, '').replace(/^\d+[\s._-]*/, '') || clean;
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, template(title, /[\u0E00-\u0E7F]/.test(title) ? 'th' : 'en'), 'utf8');
  return c.json({ path: toRel(abs) });
});

app.post('/api/mkdir', async (c) => {
  const { dir = '', name } = await c.req.json<{ dir?: string; name: string }>();
  const abs = safe(path.join(dir, validName(name)));
  if (existsSync(abs)) throw new Error(`${name} already exists`);
  await fs.mkdir(abs, { recursive: true });
  return c.json({ path: toRel(abs) });
});

app.post('/api/rename', async (c) => {
  const { path: rel, name } = await c.req.json<{ path: string; name: string }>();
  const from = safe(rel);
  if (from === root) throw new Error("Use Change to pick a different story folder");
  const to = safe(path.join(path.dirname(rel), validName(name)));
  if (from === to) return c.json({ path: toRel(to) });
  if (existsSync(to) && from.toLowerCase() !== to.toLowerCase()) throw new Error(`${name} already exists`);
  await fs.rename(from, to);
  return c.json({ path: toRel(to) });
});

// Show a file or folder in File Explorer / Finder.
app.post('/api/reveal', async (c) => {
  const { path: rel } = await c.req.json<{ path: string }>();
  const abs = safe(rel);
  if (process.platform === 'win32') run('explorer.exe', abs === root ? [abs] : [`/select,${abs}`]);
  else if (process.platform === 'darwin') run('open', ['-R', abs]);
  else run('xdg-open', [path.dirname(abs)]);
  return c.json({ ok: true });
});

// Open any other file (story bible, images, notes…) in its usual app.
app.post('/api/open-external', async (c) => {
  const { path: rel } = await c.req.json<{ path: string }>();
  const abs = safe(rel);
  if (process.platform === 'win32') run('cmd.exe', ['/c', 'start', '', abs]);
  else run(process.platform === 'darwin' ? 'open' : 'xdg-open', [abs]);
  return c.json({ ok: true });
});

// Open a chapter in Firefox (falls back to the default browser).
app.post('/api/open', async (c) => {
  const { path: rel } = await c.req.json<{ path: string }>();
  const abs = safe(rel);
  const go = (cmd: string, args: string[]) => spawn(cmd, args, { detached: true, stdio: 'ignore' }).unref();
  if (process.platform === 'win32') {
    const ff = [
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Mozilla Firefox', 'firefox.exe'),
      path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Mozilla Firefox', 'firefox.exe'),
      path.join(process.env.LOCALAPPDATA || '', 'Mozilla Firefox', 'firefox.exe'),
    ].find((p) => existsSync(p));
    if (ff) go(ff, [abs]);
    else go('cmd.exe', ['/c', 'start', '', abs]);
  } else if (process.platform === 'darwin') go('open', ['-a', 'Firefox', abs]);
  else go('firefox', [abs]);
  return c.json({ ok: true });
});

// ---------- AI chat ----------
// pi takes a few seconds to load: do that in the background so the editor opens right away.
const chat = import('./chat').then((m) => m.createChat({
  baseUrl: AI_BASE_URL,
  model: AI_MODEL,
  apiKey: AI_API_KEY,
  contextTokens: CONTEXT_TOKENS,
  reserveTokens: RESERVE_TOKENS,
  root: () => root,
  safe,
  chapters: async () => flat(await scan(root)),
  texts: async () => flat(await scan(root), /\.(html?|md|txt)$/i),
  htmlToText,
  bible: readBible,
}));
chat.catch((e) => console.error('[ai] could not start:', e));
for (const route of ['/api/chat', '/api/chats', '/api/chats/*']) app.all(route, async (c) => (await chat).fetch(c.req.raw));

// ---------- Built UI (npm start) ----------
if (existsSync(path.join(APP_DIR, 'dist'))) {
  app.use('/*', serveStatic({ root: path.relative(process.cwd(), path.join(APP_DIR, 'dist')) || '.' }));
}

serve({ fetch: app.fetch, port: PORT, hostname: '127.0.0.1' }, () => {
  const url = `http://localhost:${PORT}`;
  console.log(`Story editor server on ${url}`);
  console.log(`Story folder: ${root}`);
  console.log(`AI: ${AI_MODEL} via ${AI_BASE_URL}${AI_API_KEY || isLocalAI ? '' : '  (no AI_API_KEY set yet)'}`);
  console.log(`Context: ${CONTEXT_TOKENS} tokens (${RESERVE_TOKENS} kept for the reply)`);
  if (process.argv.includes('--open')) {
    if (process.platform === 'win32') spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
    else spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
  }
});
