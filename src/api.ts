import type { UIMessage } from 'ai/ui';

/** Older messages the AI only knows from a summary: how many of the author's messages it covers. */
export type Compact = { users: number; summary: string };
export type TreeNode = { name: string; path: string; dir: boolean; children?: TreeNode[] };
export type SavedChat = { id: string; title: string; modified: string };
export type AppState = { root: string; model: string; aiHost: string; aiReady: boolean; bible: string | null; contextTokens?: number };

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `${res.status} ${res.statusText}`);
  return data as T;
}
const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

export const api = {
  chats: () => call<SavedChat[]>('/api/chats'),
  chat: (id: string) => call<{ messages: UIMessage[]; decisions: Record<string, 'accepted' | 'rejected'>; compact: Compact | null }>(`/api/chats/${id}`),
  decided: (id: string, decisions: Record<string, 'accepted' | 'rejected'>) => call<{ ok: true }>(`/api/chats/${id}/decisions`, json('POST', decisions)),
  state: () => call<AppState>('/api/state'),
  tree: () => call<{ root: string; name: string; tree: TreeNode[] }>('/api/tree'),
  read: (path: string) => call<{ path: string; html: string }>(`/api/file?path=${encodeURIComponent(path)}`),
  save: (path: string, html: string) => call<{ ok: true }>('/api/file', json('PUT', { path, html })),
  create: (name: string, dir = '') => call<{ path: string }>('/api/new', json('POST', { name, dir })),
  setRoot: (path: string) => call<{ root: string }>('/api/root', json('POST', { path })),
  pickFolder: () => call<{ path: string | null }>('/api/pick-folder', json('POST', {})),
  openInBrowser: (path: string) => call<{ ok: true }>('/api/open', json('POST', { path })),
  mkdir: (name: string, dir = '') => call<{ path: string }>('/api/mkdir', json('POST', { name, dir })),
  rename: (path: string, name: string) => call<{ path: string }>('/api/rename', json('POST', { path, name })),
  reveal: (path: string) => call<{ ok: true }>('/api/reveal', json('POST', { path })),
  openExternal: (path: string) => call<{ ok: true }>('/api/open-external', json('POST', { path })),
};

/** Split a chapter file into the editable story (inside <article>, or <body>) and the shell around it. */
export function splitDocument(fileHtml: string) {
  const doc = new DOMParser().parseFromString(fileHtml, 'text/html');
  const host = doc.querySelector('article') || doc.body;
  return host.innerHTML.trim();
}

/** Put the edited story back into the original file, keeping its <head>, <nav> and the rest. */
export function joinDocument(fileHtml: string, storyHtml: string) {
  const doc = new DOMParser().parseFromString(fileHtml || '<!DOCTYPE html><html><head></head><body></body></html>', 'text/html');
  let article = doc.querySelector('article');
  if (!article) {
    article = doc.createElement('article');
    doc.body.replaceChildren(article);
  }
  // one block per line so the file stays readable
  const pretty = storyHtml.replace(/(<\/(?:p|h1|h2|h3|blockquote|ul|ol)>|<hr>|<img[^>]*>)(?=<)/g, '$1\n');
  article.innerHTML = `\n${pretty}\n`;

  const h1 = article.querySelector('h1')?.textContent?.trim();
  if (h1) {
    let title = doc.querySelector('title');
    if (!title) doc.head.append((title = doc.createElement('title')));
    title.textContent = h1;
  }
  if (!doc.querySelector('meta[charset]')) {
    const m = doc.createElement('meta');
    m.setAttribute('charset', 'utf-8');
    doc.head.prepend(m);
  }
  if (!doc.documentElement.getAttribute('lang')) {
    doc.documentElement.setAttribute('lang', /[฀-๿]/.test(article.textContent || '') ? 'th' : 'en');
  }
  // the parser moves the newline after </html> into <body>; trim it so saves don't pile up blank lines
  const body = doc.body;
  while (body.lastChild?.nodeType === Node.TEXT_NODE && !body.lastChild.textContent?.trim()) body.lastChild.remove();
  body.append('\n');
  return `<!DOCTYPE html>\n${doc.documentElement.outerHTML}\n`;
}
