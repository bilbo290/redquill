import { useCallback, useEffect, useRef, useState } from 'react';
import { EditorContent, useEditor, type Editor } from '@tiptap/react';
import { api, joinDocument, splitDocument, type AppState, type TreeNode } from './api';
import { extensions, insertSceneBreak, outlineOf, stripIds, wordCount } from './editor';
import { Chat, type Ask } from './Chat';
import { setFocusRange } from './aiMarks';
import { Explorer } from './Explorer';

type Doc = { path: string; shell: string; story: string; key: number };
type SaveState = 'saved' | 'editing' | 'saving' | { error: string };

const store = {
  get<T>(k: string, d: T): T {
    try { const v = localStorage.getItem(`story-editor:${k}`); return v == null ? d : JSON.parse(v); } catch { return d; }
  },
  set(k: string, v: unknown) {
    try { localStorage.setItem(`story-editor:${k}`, JSON.stringify(v)); } catch {}
  },
};

export function App() {
  const [state, setState] = useState<AppState | null>(null);
  const [tree, setTree] = useState<{ name: string; tree: TreeNode[] } | null>(null);
  const [doc, setDoc] = useState<Doc | null>(null);
  const [save, setSave] = useState<SaveState>('saved');
  const [problem, setProblem] = useState('');
  const [, setTick] = useState(0);
  // on a narrow window the side panels float over the page, so start with them closed
  const [panes, setPanes] = useState(() =>
    window.innerWidth <= 980 ? { left: false, right: false } : store.get('panes', { left: true, right: true }),
  );

  const docRef = useRef<Doc | null>(null);
  const dirty = useRef(false);
  const timer = useRef<number>(0);
  const editorRef = useRef<Editor | null>(null);
  docRef.current = doc;

  const flush = useCallback(async () => {
    const d = docRef.current;
    const ed = editorRef.current;
    window.clearTimeout(timer.current);
    if (!d || !ed || !dirty.current) return;
    dirty.current = false;
    const full = joinDocument(d.shell, stripIds(ed.getHTML()));
    setSave('saving');
    try {
      await api.save(d.path, full);
      d.shell = full;
      setSave(dirty.current ? 'editing' : 'saved');
    } catch (e) {
      dirty.current = true;
      setSave({ error: (e as Error).message });
    }
  }, []);

  const editor = useEditor(
    {
      extensions,
      content: doc?.story ?? '',
      editable: Boolean(doc),
      autofocus: false,
      onUpdate: ({ transaction }) => {
        if (transaction.getMeta('blockIds') && !dirty.current) return; // only ids were added
        dirty.current = true;
        setSave('editing');
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(flush, 1200);
      },
      onTransaction: () => setTick((t) => t + 1),
    },
    [doc?.key],
  );
  editorRef.current = editor;

  const loadTree = useCallback(async () => {
    try { setTree(await api.tree()); } catch (e) { setProblem((e as Error).message); }
  }, []);

  const openFile = useCallback(async (path: string) => {
    await flush();
    try {
      const r = await api.read(path);
      setDoc({ path: r.path, shell: r.html, story: splitDocument(r.html), key: Date.now() });
      setSave('saved');
      store.set('last', r.path);
      setProblem('');
    } catch (e) {
      setProblem(`Couldn't open ${path}: ${(e as Error).message}`);
    }
  }, [flush]);

  // first load
  useEffect(() => {
    (async () => {
      try {
        // the server may still be starting: retry for a few seconds
        let s: AppState | null = null;
        for (let i = 0; !s; i++) {
          try { s = await api.state(); } catch (e) { if (i > 15) throw e; await new Promise((r) => setTimeout(r, 700)); }
        }
        setState(s);
        const t = await api.tree();
        setTree(t);
        const files = flatFiles(t.tree);
        const last = store.get<string | null>('last', null);
        const pick = last && files.includes(last) ? last : files[0];
        if (pick) openFile(pick);
      } catch (e) {
        setProblem(`Can't reach the app's server. Is it running? (${(e as Error).message})`);
      }
    })();
  }, [openFile]);

  // Ctrl+S, and save on close
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); dirty.current = true; flush(); }
    };
    const leave = () => {
      const d = docRef.current, ed = editorRef.current;
      if (!dirty.current || !d || !ed) return;
      fetch('/api/file', {
        method: 'PUT', keepalive: true, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: d.path, html: joinDocument(d.shell, stripIds(ed.getHTML())) }),
      });
    };
    window.addEventListener('keydown', key);
    window.addEventListener('beforeunload', leave);
    return () => { window.removeEventListener('keydown', key); window.removeEventListener('beforeunload', leave); };
  }, [flush]);

  const [ask, setAsk] = useState<Ask | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const askAI = (text: string, send: boolean) => {
    if (!editor) return;
    const { from, to } = editor.state.selection;
    if (from !== to) setFocusRange(editor, { from, to });
    if (!panes.right) { const next = { ...panes, right: true }; setPanes(next); store.set('panes', next); }
    setAsk((a) => ({ text, send, n: (a?.n ?? 0) + 1 }));
  };
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const key = (e: KeyboardEvent) => e.key === 'Escape' && close();
    window.addEventListener('pointerdown', close);
    window.addEventListener('keydown', key);
    window.addEventListener('blur', close);
    document.addEventListener('scroll', close, true);
    return () => { window.removeEventListener('pointerdown', close); window.removeEventListener('keydown', key); window.removeEventListener('blur', close); document.removeEventListener('scroll', close, true); };
  }, [menu]);

  const togglePane = (p: 'left' | 'right') => {
    const next = { ...panes, [p]: !panes[p] };
    setPanes(next);
    store.set('panes', next);
  };

  const changeRoot = async (path: string) => {
    await flush();
    const r = await api.setRoot(path);
    setState((s) => (s ? { ...s, root: r.root } : s));
    const t = await api.tree();
    setTree(t);
    setDoc(null);
    const first = flatFiles(t.tree)[0];
    if (first) openFile(first);
    api.state().then(setState);
  };

  const newChapter = async (name: string, dir: string) => {
    const r = await api.create(name, dir);
    await loadTree();
    await openFile(r.path);
  };
  const newFolder = async (name: string, dir: string) => {
    await api.mkdir(name, dir);
    await loadTree();
  };
  const rename = async (path: string, name: string) => {
    await flush();
    const r = await api.rename(path, name);
    const d = docRef.current;
    // the open chapter (or the folder it is in) was renamed: follow it
    if (d && (d.path === path || d.path.startsWith(path + '/'))) {
      const moved = { ...d, path: r.path + d.path.slice(path.length) };
      docRef.current = moved;
      setDoc(moved);
      store.set('last', moved.path);
    }
    await loadTree();
  };
  const readInFirefox = async (path: string) => {
    await flush();
    api.openInBrowser(path).catch((e) => setProblem(e.message));
  };

  return (
    <div className={`app ${panes.left ? '' : 'no-left'} ${panes.right ? '' : 'no-right'}`}>
      {panes.left && (
        <aside className="left">
          {tree && (
            <Explorer
              nodes={tree.tree}
              rootName={tree.name}
              rootPath={state?.root ?? ''}
              onChangeRoot={changeRoot}
              current={doc?.path}
              onOpen={openFile}
              onReadInFirefox={readInFirefox}
              onNewChapter={newChapter}
              onNewFolder={newFolder}
              onRename={rename}
              onRefresh={loadTree}
            />
          )}
          <section className="outline">
            <header><h2>Outline</h2>{editor && doc && <span className="meta">{wordCount(editor).toLocaleString()} words</span>}</header>
            <div className="scroll-y">{editor && doc && <Outline editor={editor} />}</div>
          </section>
        </aside>
      )}

      <main className="center">
        <div className="bar">
          <button className="icon pane" title="Show or hide the files panel" aria-label="Toggle files" onClick={() => togglePane('left')}>☰</button>
          <div className="title">
            <strong>{doc ? doc.path.split('/').pop() : 'No chapter open'}</strong>
            <SaveBadge save={save} />
          </div>
          {editor && doc && <Toolbar editor={editor} />}
          {doc && (
            <button className="ghost" title="Open this file in Firefox to read it" onClick={() => readInFirefox(doc.path)}>
              Read in Firefox
            </button>
          )}
          <button className="icon pane" title="Show or hide the AI chat" aria-label="Toggle chat" onClick={() => togglePane('right')}>✦</button>
        </div>
        {problem && <div className="problem" role="alert">{problem} <button className="link" onClick={() => setProblem('')}>Dismiss</button></div>}
        <div
          className="page-scroll"
          onClick={(e) => { if (e.target === e.currentTarget) editor?.commands.focus('end'); }}
          onContextMenu={(e) => {
            // Right-click on selected text: AI menu. Nothing selected: the browser's own menu.
            if (!editor || !doc || editor.state.selection.empty) return;
            e.preventDefault();
            setMenu({ x: e.clientX, y: e.clientY });
          }}
        >
          {doc ? (
            <EditorContent editor={editor} className="page" />
          ) : (
            <div className="page blank">
              <h1>Pick a chapter</h1>
              <p>Choose a chapter in the file tree on the left, or make a new one with its new-chapter button.</p>
            </div>
          )}
        </div>
      </main>

      {menu && editor && (
        <SelectionMenu
          x={menu.x}
          y={menu.y}
          onPick={(text, send) => { setMenu(null); askAI(text, send); }}
          onCopy={(cut) => { setMenu(null); editor.commands.focus(); document.execCommand(cut ? 'cut' : 'copy'); }}
        />
      )}

      {panes.right && (
        <aside className="right">
          <Chat editor={editor} file={doc?.path ?? null} docKey={doc?.key ?? 0} state={state} ask={ask} />
        </aside>
      )}
    </div>
  );
}

const SELECTION_ASKS: [string, string][] = [
  ['Rewrite', 'Rewrite the selected text. Keep my voice, the meaning and roughly the same length.'],
  ['Tighten', 'Tighten the selected text: cut filler, keep the meaning and my voice.'],
  ['More vivid', 'Make the selected text more vivid and concrete, in my voice, without making it much longer.'],
  ['Fix grammar', 'Fix spelling, grammar and punctuation in the selected text only. Change nothing else.'],
];

function SelectionMenu({ x, y, onPick, onCopy }: {
  x: number; y: number; onPick: (text: string, send: boolean) => void; onCopy: (cut: boolean) => void;
}) {
  const h = 8 * 34 + 24;
  return (
    <div
      className="ctx"
      role="menu"
      aria-label="Ask the AI about the selection"
      style={{ left: Math.min(x, window.innerWidth - 230), top: Math.min(y, window.innerHeight - h) }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="ctx-label">Ask AI about the selection</div>
      {SELECTION_ASKS.map(([label, text]) => (
        <button key={label} role="menuitem" onClick={() => onPick(text, true)}>{label}</button>
      ))}
      <button role="menuitem" onClick={() => onPick('About the selected text: ', false)}>Ask something else…</button>
      <hr />
      <button role="menuitem" onClick={() => onCopy(true)}>Cut</button>
      <button role="menuitem" onClick={() => onCopy(false)}>Copy</button>
    </div>
  );
}

function flatFiles(nodes: TreeNode[]): string[] {
  return nodes.flatMap((n) => (n.dir ? flatFiles(n.children || []) : /\.html?$/i.test(n.name) ? [n.path] : []));
}
function SaveBadge({ save }: { save: SaveState }) {
  if (typeof save === 'object') return <span className="badge err" title={save.error}>Not saved: {save.error}</span>;
  const label = { saved: 'Saved', editing: 'Editing…', saving: 'Saving…' }[save];
  return <span className={`badge ${save}`}>{label}</span>;
}

function Outline({ editor }: { editor: Editor }) {
  const items = outlineOf(editor);
  const at = editor.state.selection.from;
  const active = items.reduce((a, it, i) => (it.pos <= at ? i : a), -1);
  if (!items.length) return <p className="empty">Headings and scene breaks (* * *) show up here.</p>;
  return (
    <ul className="toc">
      {items.map((it, i) => (
        <li key={`${it.pos}-${i}`}>
          <button
            className={`lvl${it.level} ${i === active ? 'on' : ''}`}
            onClick={() => {
              editor.chain().focus().setTextSelection(it.pos + 1).run();
              (editor.view.nodeDOM(it.pos) as HTMLElement | null)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
            }}
          >
            {it.kind === 'break' ? <><span className="star" aria-hidden>* * *</span> {it.text}</> : it.text}
          </button>
        </li>
      ))}
    </ul>
  );
}

function Toolbar({ editor }: { editor: Editor }) {
  const b = (label: string, title: string, on: boolean, run: () => void, cls = '') => (
    <button className={`tool ${on ? 'on' : ''} ${cls}`} title={title} aria-label={title} aria-pressed={on}
      onMouseDown={(e) => e.preventDefault()} onClick={run}>{label}</button>
  );
  const c = () => editor.chain().focus();
  return (
    <div className="toolbar" role="toolbar" aria-label="Formatting">
      {b('¶', 'Paragraph', editor.isActive('paragraph') && !editor.isActive('blockquote'), () => c().setParagraph().run())}
      {b('H1', 'Chapter title', editor.isActive('heading', { level: 1 }), () => c().toggleHeading({ level: 1 }).run())}
      {b('H2', 'Section heading', editor.isActive('heading', { level: 2 }), () => c().toggleHeading({ level: 2 }).run())}
      <span className="sep" />
      {b('B', 'Bold (Ctrl+B)', editor.isActive('bold'), () => c().toggleBold().run(), 'bold')}
      {b('I', 'Italic (Ctrl+I)', editor.isActive('italic'), () => c().toggleItalic().run(), 'italic')}
      {b('❝', 'Quote', editor.isActive('blockquote'), () => c().toggleBlockquote().run())}
      {b('•', 'List', editor.isActive('bulletList'), () => c().toggleBulletList().run())}
      {b('* * *', 'Scene break', false, () => insertSceneBreak(editor), 'wide')}
      <span className="sep" />
      {b('↶', 'Undo (Ctrl+Z)', false, () => c().undo().run())}
      {b('↷', 'Redo (Ctrl+Y)', false, () => c().redo().run())}
    </div>
  );
}
