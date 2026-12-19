import React, { useEffect, useRef, useState, type ReactNode } from 'react';
import { api, type TreeNode } from './api';

const isHtml = (name: string) => /\.html?$/i.test(name);
const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const KEY = 'story-editor:closed';
const loadClosed = () => {
  try { return new Set<string>(JSON.parse(localStorage.getItem(KEY) || '[]')); } catch { return new Set<string>(); }
};

type Editing =
  | { mode: 'rename'; path: string; name: string }
  | { mode: 'chapter' | 'folder'; dir: string }
  | null;
type Menu = { x: number; y: number; node: TreeNode | null } | null;

export function Explorer(props: {
  nodes: TreeNode[];
  rootName: string;
  rootPath: string;
  onChangeRoot: (path: string) => Promise<void>;
  current?: string;
  onOpen: (path: string) => void;
  onReadInFirefox: (path: string) => void;
  onNewChapter: (name: string, dir: string) => Promise<void>;
  onNewFolder: (name: string, dir: string) => Promise<void>;
  onRename: (path: string, name: string) => Promise<void>;
  onRefresh: () => void;
}) {
  const { nodes, current } = props;
  const [closed, setClosed] = useState(loadClosed);
  const [selected, setSelected] = useState<string | null>(current ?? null);
  const [editing, setEditing] = useState<Editing>(null);
  const [menu, setMenu] = useState<Menu>(null);
  const [err, setErr] = useState('');
  const [picking, setPicking] = useState(false);
  const rootOpen = !closed.has('');

  const saveClosed = (s: Set<string>) => {
    setClosed(s);
    try { localStorage.setItem(KEY, JSON.stringify([...s])); } catch {}
  };
  const open = (p: string) => { if (closed.has(p)) { const s = new Set(closed); s.delete(p); saveClosed(s); } };
  const toggle = (p: string) => { const s = new Set(closed); s.has(p) ? s.delete(p) : s.add(p); saveClosed(s); };

  // keep the open chapter visible: expand its folders
  useEffect(() => {
    if (!current) return;
    setSelected(current);
    const parts = current.split('/').slice(0, -1);
    const s = new Set(closed);
    let changed = false;
    parts.forEach((_, i) => { const p = parts.slice(0, i + 1).join('/'); if (s.delete(p)) changed = true; });
    if (changed) saveClosed(s);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current]);

  // close the context menu on any outside click, scroll or Escape
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const key = (e: KeyboardEvent) => e.key === 'Escape' && close();
    window.addEventListener('pointerdown', close);
    window.addEventListener('blur', close);
    window.addEventListener('keydown', key);
    return () => { window.removeEventListener('pointerdown', close); window.removeEventListener('blur', close); window.removeEventListener('keydown', key); };
  }, [menu]);

  /** The folder new things go into: the selected folder, or the folder of the selected/open file. */
  const targetDir = () => {
    const sel = selected ?? current ?? '';
    const node = find(nodes, sel);
    return node?.dir ? node.path : dirOf(sel);
  };
  const startNew = (mode: 'chapter' | 'folder', dir = targetDir()) => {
    setErr('');
    open(dir);
    setEditing({ mode, dir });
  };
  const run = async (fn: () => Promise<void>) => {
    try { await fn(); setEditing(null); setErr(''); } catch (e) { setErr((e as Error).message); }
  };

  const commitNew = (name: string) => {
    if (!editing || editing.mode === 'rename') return;
    const { mode, dir } = editing;
    if (!name.trim()) return setEditing(null);
    run(() => (mode === 'chapter' ? props.onNewChapter(name, dir) : props.onNewFolder(name, dir)));
  };
  const commitRename = (name: string) => {
    if (!editing || editing.mode !== 'rename') return;
    const { path, name: old } = editing;
    if (!name.trim() || name === old) return setEditing(null);
    run(() => props.onRename(path, name));
  };

  const chapterPrefix = (dir: string) => {
    const level = dir ? find(nodes, dir)?.children ?? [] : nodes;
    return `${String(level.filter((n) => !n.dir && isHtml(n.name)).length + 1).padStart(2, '0')}-`;
  };

  const newRow = (dir: string, depth: number) =>
    editing && editing.mode !== 'rename' && editing.dir === dir ? (
      <li>
        <div className="row-edit" style={{ paddingLeft: 8 + depth * 14 + 16 }}>
          {editing.mode === 'folder' ? <IconFolder /> : <IconPage />}
          <NameInput
            initial={editing.mode === 'chapter' ? chapterPrefix(dir) : ''}
            placeholder={editing.mode === 'chapter' ? 'Chapter name' : 'Folder name'}
            onDone={commitNew}
            onCancel={() => setEditing(null)}
          />
        </div>
      </li>
    ) : null;

  const renderNodes = (list: TreeNode[], depth: number, dir: string): ReactNode => (
    <ul className="tree" style={{ ['--d' as string]: depth }}>
      {newRow(dir, depth)}
      {list.map((n) => {
        const isOpen = n.dir && !closed.has(n.path);
        const renaming = editing?.mode === 'rename' && editing.path === n.path;
        return (
          <li key={n.path}>
            {renaming ? (
              <div className="row-edit" style={{ paddingLeft: 8 + depth * 14 + (n.dir ? 0 : 16) }}>
                {n.dir && <Chevron open={isOpen} />}
                {n.dir ? <IconFolder open={isOpen} /> : <FileIcon name={n.name} />}
                <NameInput initial={n.name} selectStem={!n.dir} onDone={commitRename} onCancel={() => setEditing(null)} />
              </div>
            ) : (
              <button
                className={`node ${n.dir ? 'dir' : isHtml(n.name) ? 'file' : 'other'} ${n.path === current ? 'on' : ''} ${n.path === selected ? 'sel' : ''}`}
                style={{ paddingLeft: 8 + depth * 14 + (n.dir ? 0 : 16) }}
                title={n.path}
                onClick={() => {
                  setSelected(n.path);
                  if (n.dir) toggle(n.path);
                  else if (isHtml(n.name)) props.onOpen(n.path);
                }}
                onDoubleClick={() => !n.dir && !isHtml(n.name) && api.openExternal(n.path).catch((e) => setErr(e.message))}
                onKeyDown={(e) => {
                  if (e.key === 'F2') { e.preventDefault(); setEditing({ mode: 'rename', path: n.path, name: n.name }); }
                  if (n.dir && e.key === 'ArrowRight') open(n.path);
                  if (n.dir && e.key === 'ArrowLeft' && isOpen) toggle(n.path);
                }}
                onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); setSelected(n.path); setMenu({ x: e.clientX, y: e.clientY, node: n }); }}
              >
                {n.dir && <Chevron open={isOpen} />}
                {n.dir ? <IconFolder open={isOpen} /> : <FileIcon name={n.name} />}
                <span className="label">
                  {isHtml(n.name) ? <>{n.name.replace(/\.html?$/i, '')}<span className="ext">{n.name.match(/\.html?$/i)![0]}</span></> : n.name}
                </span>
              </button>
            )}
            {n.dir && isOpen && renderNodes(n.children || [], depth + 1, n.path)}
          </li>
        );
      })}
    </ul>
  );

  const m = menu?.node;
  const items: [string, () => void][] = !menu
    ? []
    : !m || m.dir
      ? [
          ['New chapter', () => startNew('chapter', m?.path ?? '')],
          ['New folder', () => startNew('folder', m?.path ?? '')],
          ...(m ? ([['Rename', () => setEditing({ mode: 'rename', path: m.path, name: m.name })]] as [string, () => void][]) : []),
          ['Show in File Explorer', () => api.reveal(m?.path ?? '').catch((e) => setErr(e.message))],
          ...(!m
            ? ([['Refresh', props.onRefresh], ['Open another folder…', () => setPicking(true)]] as [string, () => void][])
            : []),
        ]
      : isHtml(m.name)
        ? [
            ['Open', () => props.onOpen(m.path)],
            ['Read in Firefox', () => props.onReadInFirefox(m.path)],
            ['Rename', () => setEditing({ mode: 'rename', path: m.path, name: m.name })],
            ['Show in File Explorer', () => api.reveal(m.path).catch((e) => setErr(e.message))],
          ]
        : [
            ['Open with its app', () => api.openExternal(m.path).catch((e) => setErr(e.message))],
            ['Rename', () => setEditing({ mode: 'rename', path: m.path, name: m.name })],
            ['Show in File Explorer', () => api.reveal(m.path).catch((e) => setErr(e.message))],
          ];

  const rootMenu = (e: React.MouseEvent) => { e.preventDefault(); e.stopPropagation(); setSelected(null); setMenu({ x: e.clientX, y: e.clientY, node: null }); };

  return (
    <section className="files">
      <div className="scroll-y explorer" onContextMenu={rootMenu}>
        <div className="root-row">
          <button className={`node root ${selected === null ? 'sel' : ''}`} title={props.rootPath} onClick={() => { setSelected(null); toggle(''); }} onContextMenu={rootMenu}>
            <Chevron open={rootOpen} />
            <IconFolder open={rootOpen} />
            <span className="label">{props.rootName || 'Story folder'}</span>
          </button>
          <span className="root-actions">
            <button className="icon" title="New chapter" aria-label="New chapter" onClick={() => startNew('chapter')}><IconPagePlus /></button>
            <button className="icon" title="New folder" aria-label="New folder" onClick={() => startNew('folder')}><IconFolderPlus /></button>
            <button className="icon" title="Refresh" aria-label="Refresh" onClick={props.onRefresh}><IconRefresh /></button>
            <button className="icon" title="Collapse all folders" aria-label="Collapse all" onClick={() => saveClosed(new Set(allDirs(nodes)))}><IconCollapse /></button>
            <button className="icon" title="Open another folder" aria-label="Open another folder" aria-expanded={picking} onClick={() => setPicking(!picking)}><IconSwitch /></button>
          </span>
        </div>
        {picking && <FolderForm root={props.rootPath} onChange={props.onChangeRoot} onClose={() => setPicking(false)} />}
        {err && <p className="err pad">{err}</p>}
        {rootOpen && renderNodes(nodes, 1, '')}
        {rootOpen && !nodes.length && !editing && <p className="empty">This folder is empty. Right-click to make a chapter.</p>}
      </div>
      {menu && (
        <div
          className="ctx"
          role="menu"
          style={{ left: Math.min(menu.x, window.innerWidth - 220), top: Math.min(menu.y, window.innerHeight - items.length * 34 - 12) }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          {items.map(([label, fn]) => (
            <button key={label} role="menuitem" onClick={() => { setMenu(null); fn(); }}>{label}</button>
          ))}
        </div>
      )}
    </section>
  );
}

function FolderForm({ root, onChange, onClose }: { root: string; onChange: (p: string) => Promise<void>; onClose: () => void }) {
  const [value, setValue] = useState(root);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const go = async (p: string) => {
    setBusy(true); setErr('');
    try { await onChange(p); onClose(); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <form className="folder-form" onSubmit={(e) => { e.preventDefault(); go(value); }}>
      <label htmlFor="folder-path">Open a story folder</label>
      <input id="folder-path" value={value} autoFocus onChange={(e) => setValue(e.target.value)} spellCheck={false}
        onKeyDown={(e) => e.key === 'Escape' && onClose()} />
      <div className="row">
        <button type="button" className="ghost small" disabled={busy} onClick={async () => {
          setBusy(true);
          try { const r = await api.pickFolder(); if (r.path) { setValue(r.path); await go(r.path); } } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
        }}>Browse…</button>
        <button type="button" className="ghost small" onClick={onClose}>Cancel</button>
        <button type="submit" className="primary small" disabled={busy}>Open</button>
      </div>
      {err && <p className="err">{err}</p>}
    </form>
  );
}

function find(nodes: TreeNode[], path: string): TreeNode | undefined {
  for (const n of nodes) {
    if (n.path === path) return n;
    if (n.dir && path.startsWith(n.path + '/')) return find(n.children || [], path);
  }
}
function allDirs(nodes: TreeNode[]): string[] {
  return nodes.flatMap((n) => (n.dir ? [n.path, ...allDirs(n.children || [])] : []));
}

function NameInput({ initial, placeholder, selectStem, onDone, onCancel }: {
  initial: string; placeholder?: string; selectStem?: boolean; onDone: (v: string) => void; onCancel: () => void;
}) {
  const [v, setV] = useState(initial);
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    const dot = selectStem ? initial.lastIndexOf('.') : -1;
    el.setSelectionRange(dot > 0 ? 0 : initial.length, dot > 0 ? dot : initial.length);
  }, [initial, selectStem]);
  const finish = (ok: boolean) => {
    if (done.current) return;
    done.current = true;
    ok ? onDone(v) : onCancel();
  };
  return (
    <input
      ref={ref}
      className="name-input"
      value={v}
      placeholder={placeholder}
      spellCheck={false}
      onChange={(e) => setV(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') { e.preventDefault(); finish(true); }
        if (e.key === 'Escape') { e.preventDefault(); finish(false); }
      }}
      onBlur={() => finish(Boolean(v.trim()) && v !== initial)}
    />
  );
}

/* ---- icons (16px, drawn with currentColor) ---- */
const S = (p: { children: ReactNode; cls?: string }) => (
  <svg className={`ico ${p.cls ?? ''}`} width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden>{p.children}</svg>
);
const Chevron = ({ open }: { open: boolean }) => (
  <svg className={`chev ${open ? 'open' : ''}`} width="16" height="16" viewBox="0 0 16 16" aria-hidden><path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" /></svg>
);
const IconFolder = ({ open }: { open?: boolean }) =>
  open ? (
    <S cls="i-folder"><path d="M1.5 4.5a1 1 0 0 1 1-1h3.2l1.3 1.4h6.5a1 1 0 0 1 1 1V6H4.2a1 1 0 0 0-.95.68L1.5 12.5z" /><path d="M3.25 6.7A1 1 0 0 1 4.2 6h10.3l-1.8 6.3a1 1 0 0 1-.96.7H1.5z" /></S>
  ) : (
    <S cls="i-folder"><path d="M1.5 4.5a1 1 0 0 1 1-1h3.2l1.3 1.4h6.5a1 1 0 0 1 1 1v6.6a1 1 0 0 1-1 1H2.5a1 1 0 0 1-1-1z" /></S>
  );
const IconPage = () => (
  <S cls="i-page"><path d="M3.5 1.5h6l3 3v10h-9z" /><path d="M9.5 1.5v3h3" /><path d="M5.5 8h5M5.5 10.2h5M5.5 12.4h3" /></S>
);
const IconNote = () => (
  <S cls="i-note"><path d="M3.5 1.5h6l3 3v10h-9z" /><path d="M9.5 1.5v3h3" /><path d="M5.5 11.5l1-3 1 2 1-2 1 3" /></S>
);
const IconImage = () => (
  <S cls="i-img"><rect x="1.5" y="2.5" width="13" height="11" rx="1" /><circle cx="5.5" cy="6.2" r="1.2" /><path d="M2 12l3.8-3.6 2.6 2.4 2-1.8L14 12.6" /></S>
);
const IconFile = () => <S cls="i-other"><path d="M3.5 1.5h6l3 3v10h-9z" /><path d="M9.5 1.5v3h3" /></S>;
const FileIcon = ({ name }: { name: string }) =>
  isHtml(name) ? <IconPage /> : /\.(md|txt)$/i.test(name) ? <IconNote /> : /\.(png|jpe?g|gif|webp|svg)$/i.test(name) ? <IconImage /> : <IconFile />;
const IconPagePlus = () => <S><path d="M8.5 14.5h-5v-13h6l3 3v4" /><path d="M9.5 1.5v3h3" /><path d="M12 10.5v4M10 12.5h4" /></S>;
const IconFolderPlus = () => <S><path d="M8 13.5H2.5a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1h3.2l1.3 1.4h6.5a1 1 0 0 1 1 1V8" /><path d="M12 9.5v4M10 11.5h4" /></S>;
const IconRefresh = () => <S><path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9" /><path d="M13.5 2v3h-3" /></S>;
const IconSwitch = () => <S><path d="M1.5 12.5V4.5a1 1 0 0 1 1-1h3.2l1.3 1.4h6.5a1 1 0 0 1 1 1v1.6" /><path d="M9.5 10.5h5M12.5 8.5l2 2-2 2" /></S>;
const IconCollapse = () => <S><rect x="2" y="2" width="12" height="12" rx="1.5" /><path d="M5 8h6" /></S>;
