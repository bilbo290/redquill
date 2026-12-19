import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useChat } from '@ai-sdk/react';
import { DefaultChatTransport, type UIMessage } from 'ai/ui';
import type { Editor } from '@tiptap/react';
import { api, type AppState, type Compact, type SavedChat } from './api';
import { applySuggestion, blocksForAI, findBlock, paragraphsOf, selectionForAI, type Suggestion } from './editor';
import { DECIDE_EVENT, diffWords, getFocusRange, setActive, setFocusRange, setPending, type Pending } from './aiMarks';

/** A request from the editor's right-click menu: send it now, or put it in the box to finish. */
export type Ask = { text: string; send: boolean; n: number };

const EDIT_TOOLS = ['replace_block', 'insert_after', 'delete_block'] as const;
type EditTool = (typeof EDIT_TOOLS)[number];
type Decision = 'accepted' | 'rejected' | { error: string };

const QUICK = [
  { label: 'Continue', text: 'Continue the story from the cursor for two or three paragraphs, in my style.' },
  { label: 'Tighten', text: 'Tighten the selected text: cut filler, keep the meaning and my voice.' },
  { label: 'Fix typos', text: 'Fix spelling, grammar and punctuation in this chapter. Change nothing else.' },
  { label: 'What next?', text: 'Give me three short ideas for what could happen next. Don\'t edit anything.' },
];

// A tool part as the chat stream delivers it (type is "tool-<name>")
type ToolPart = { type: string; toolCallId: string; state: string; input?: any; errorText?: string };

/** How full the model's context was on the last request. */
type Fill = { used: number; limit: number; exact?: boolean; partialChapter?: boolean; summarized?: boolean };

type Saved = { id: string; messages: UIMessage[]; decisions: Record<string, Decision>; compact: Compact | null };
type Props = { editor: Editor | null; file: string | null; docKey: number; state: AppState | null; ask?: Ask | null };

/** Picks which saved chat is open. The conversation itself lives in ChatView. */
export function Chat(props: Props) {
  const [open, setOpen] = useState<Saved | null>(null);
  const [saved, setSaved] = useState<SavedChat[]>([]);
  const [problem, setProblem] = useState('');
  const answered = useRef(0); // the last right-click request that was sent
  const root = props.state?.root;

  const refresh = useCallback(async () => {
    const list = await api.chats().catch(() => [] as SavedChat[]);
    setSaved(list);
    return list;
  }, []);
  const start = () => { setProblem(''); setOpen({ id: crypto.randomUUID(), messages: [], decisions: {}, compact: null }); };
  const load = async (id: string) => {
    try { setOpen({ id, ...(await api.chat(id)) }); setProblem(''); }
    catch (e) { start(); setProblem(`Couldn't open that chat: ${(e as Error).message}`); }
  };
  // Each story folder has its own chats: carry on with the latest one
  useEffect(() => {
    if (!root) return;
    let gone = false;
    refresh().then((list) => { if (!gone) list[0] ? load(list[0].id) : start(); });
    return () => { gone = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root, refresh]);

  if (!open) return <div className="chat"><header><h2>AI</h2></header></div>;
  return <ChatView key={open.id} {...props} open={open} saved={saved} problem={problem} answered={answered} onNew={start} onOpen={load} onAnswer={refresh} />;
}

function ChatView({ editor, file, docKey, state, ask, open, saved, problem, answered, onNew, onOpen, onAnswer }: Props & {
  open: Saved; saved: SavedChat[]; problem: string; answered: RefObject<number>; onNew: () => void; onOpen: (id: string) => void; onAnswer: () => void;
}) {
  const editorRef = useRef(editor);
  const fileRef = useRef(file);
  const docRef = useRef(docKey);
  editorRef.current = editor;
  fileRef.current = file;
  docRef.current = docKey;
  const [compact, setCompact] = useState<Compact | null>(open.compact);
  const [fill, setFill] = useState<Fill | null>(null);
  const [note, setNote] = useState('');
  const [decisions, setDecisions] = useState<Record<string, Decision>>(open.decisions);

  // The server has the whole chat: send only the new message and what the chapter looks like now
  const transport = useMemo(
    () =>
      new DefaultChatTransport({
        api: '/api/chat',
        prepareSendMessagesRequest: ({ id, messages, trigger }) => {
          const ed = fileRef.current ? editorRef.current : null;
          const last = messages.findLast((m) => m.role === 'user');
          return {
            body: {
              id,
              text: last?.parts.map((p) => (p.type === 'text' ? p.text : '')).join('') ?? '',
              retry: trigger === 'regenerate-message',
              file: fileRef.current,
              docKey: docRef.current,
              blocks: ed ? blocksForAI(ed) : '',
              selection: ed ? selectionForAI(ed, getFocusRange(ed)) : '',
            },
          };
        },
      }),
    [],
  );
  const { messages, sendMessage, status, stop, error, regenerate } = useChat({
    id: open.id,
    messages: open.messages,
    transport,
    onData: (p) => {
      if (p.type === 'data-compact') setCompact(p.data as Compact | null);
      if (p.type === 'data-context') setFill(p.data as Fill);
      if (p.type === 'data-status') setNote(String(p.data));
    },
    onFinish: ({ message }) => {
      setNote('');
      onAnswer();
      const meta = message.metadata as { inputTokens?: number; limit?: number } | undefined;
      if (meta?.inputTokens && meta.limit) setFill((f) => ({ ...(f ?? {}), used: meta.inputTokens!, limit: meta.limit!, exact: true }));
    },
  });
  const [input, setInput] = useState('');
  const list = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const busy = status === 'submitted' || status === 'streaming';

  // Suggestions point at paragraphs by number, and the numbers only hold while the chapter stays open
  const live = (m: UIMessage) => (m.metadata as { docKey?: number } | undefined)?.docKey === docKey;

  // Opening another chat stops the answer in this one
  const stopRef = useRef(stop);
  stopRef.current = stop;
  useEffect(() => () => { stopRef.current(); }, []);
  // A saved chat opens at its end
  useEffect(() => { const el = list.current; if (el) el.scrollTop = el.scrollHeight; }, []);

  useEffect(() => {
    const el = list.current;
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 160) el.scrollTop = el.scrollHeight;
  }, [messages]);

  const send = (text: string) => {
    const t = text.trim();
    if (!t || busy) return;
    sendMessage({ text: t });
    setInput('');
  };

  // where to put the next "insert after X" once something was already inserted after X
  const after = useRef<Record<string, string>>({});
  const decide = (part: ToolPart, accept: boolean) => {
    if (!editor) return;
    const note = (d: Decision) => {
      setDecisions((all) => ({ ...all, [part.toolCallId]: d }));
      if (typeof d === 'string') api.decided(open.id, { [part.toolCallId]: d }).catch(() => {});
    };
    if (!accept) return note('rejected');
    const kind = part.type.slice(5) as EditTool;
    let id = String(part.input?.id ?? '');
    if (kind === 'insert_after') for (let n = 0; after.current[id] && n < 50; n++) id = after.current[id];
    const s: Suggestion = { kind, id, html: part.input?.html };
    const r = applySuggestion(editor, s);
    if ('lastId' in r && r.lastId && kind === 'insert_after') after.current[id] = r.lastId;
    note('error' in r ? { error: r.error } : 'accepted');
  };

  // Show every undecided suggestion inside the chapter as track changes
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const pending: Pending[] = [];
    for (const m of messages.filter(live)) for (const p of m.parts as unknown as ToolPart[]) {
      if (!EDIT_TOOLS.some((t) => p.type === `tool-${t}`) || decisions[p.toolCallId]) continue;
      if (p.state !== 'input-available' && p.state !== 'output-available') continue;
      // the model sometimes sends the very same edit twice: show it once
      if (pending.some((q) => q.kind === p.type.slice(5) && q.id === String(p.input?.id ?? '') && q.html === p.input?.html)) continue;
      pending.push({ callId: p.toolCallId, kind: p.type.slice(5) as EditTool, id: String(p.input?.id ?? ''), html: p.input?.html });
    }
    setPending(editor, pending);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, docKey, messages, decisions]);

  // Accept / Reject clicked in the chapter itself
  const latest = useRef({ messages, decide });
  latest.current = { messages, decide };
  useEffect(() => {
    const on = (e: Event) => {
      const { callId, accept } = (e as CustomEvent).detail;
      for (const m of latest.current.messages) for (const p of m.parts as unknown as ToolPart[]) {
        if (p.toolCallId === callId) return latest.current.decide(p, accept);
      }
    };
    window.addEventListener(DECIDE_EVENT, on);
    return () => window.removeEventListener(DECIDE_EVENT, on);
  }, []);

  // Requests from the right-click menu in the editor
  useEffect(() => {
    if (!ask || ask.n <= answered.current) return;
    answered.current = ask.n;
    if (ask.send) send(ask.text);
    else { setInput(ask.text); requestAnimationFrame(() => { const t = box.current; if (t) { t.focus(); t.setSelectionRange(t.value.length, t.value.length); } }); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ask?.n]);

  // The highlighted passage stays marked until the answer has come back
  const wasBusy = useRef(false);
  useEffect(() => {
    if (wasBusy.current && !busy && editor && !editor.isDestroyed) setFocusRange(editor, null);
    wasBusy.current = busy;
  }, [busy, editor]);

  const ready = state?.aiReady;
  // the last message covered by the summary
  let seen = 0;
  const next = compact ? messages.findIndex((m) => m.role === 'user' && ++seen > compact.users) : 0;
  const cut = next < 0 ? messages.length - 1 : next - 1;

  return (
    <div className="chat">
      <header>
        <h2>AI</h2>
        <span className="meta" title={state ? `${state.model} via ${state.aiHost}` : ''}>{state?.model ?? ''}</span>
        <Meter fill={fill} limit={state?.contextTokens} />
      </header>
      <div className="chat-pick">
        <select aria-label="Saved chats" title="Saved chats" value={open.id} onChange={(e) => onOpen(e.target.value)}>
          {!saved.some((c) => c.id === open.id) && <option value={open.id}>New chat</option>}
          {saved.map((c) => <option key={c.id} value={c.id}>{c.title}</option>)}
        </select>
        <button className="ghost small" onClick={() => { if (editor) setFocusRange(editor, null); onNew(); }} disabled={!messages.length}>New chat</button>
      </div>

      <div className="messages" ref={list}>
        {problem && <div className="notice err" role="alert">{problem}</div>}
        {state && !ready && (
          <div className="notice">
            <strong>Add your API key.</strong> Put it after <code>AI_API_KEY=</code> in the <code>.env</code> file, then restart the app.
          </div>
        )}
        {!messages.length && (
          <div className="hello">
            <p>Ask about the chapter you have open, or ask for an edit. Edits come back as suggestions you accept or reject.</p>
            <p className="meta">
              {state?.bible ? <>Uses <code>{state.bible}</code> for characters and places.</> : <>Tip: add a <code>story-bible.md</code> to the folder with characters and places.</>}
            </p>
          </div>
        )}
        {messages.map((m, i) => {
          return (
            <Fragment key={m.id}>
              <Message m={m} faded={i <= cut} live={live(m)} editor={editor} decisions={decisions} decide={decide} />
              {i === cut && compact && (
                <details className="compacted">
                  <summary>Messages above are summarized for the AI</summary>
                  <div className="summary-text">{compact.summary}</div>
                </details>
              )}
            </Fragment>
          );
        })}
        {busy && !isWriting(messages[messages.length - 1]) && (
          <div className="msg ai thinking">{note || 'Thinking…'}</div>
        )}
        {error && (
          <div className="notice err" role="alert">
            {error.message || 'Something went wrong.'} <button className="link" onClick={() => regenerate()}>Try again</button>
          </div>
        )}
      </div>

      <div className="composer">
        <div className="chips">
          {QUICK.map((q) => (
            <button key={q.label} className="chip" disabled={busy || !file} title={q.text} onClick={() => send(q.text)}>{q.label}</button>
          ))}
        </div>
        <form onSubmit={(e) => { e.preventDefault(); send(input); }}>
          <textarea
            ref={box}
            id="chat-input"
            value={input}
            rows={3}
            placeholder={file ? 'Ask or tell the AI what to change… (Enter to send)' : 'Open a chapter first'}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(input); }
              if (e.key === 'Escape' && editor && getFocusRange(editor) && !busy) { setFocusRange(editor, null); setInput(''); }
            }}
          />
          {busy ? (
            <button type="button" className="ghost" onClick={() => stop()}>Stop</button>
          ) : (
            <button type="submit" className="primary" disabled={!input.trim()}>Send</button>
          )}
        </form>
      </div>
    </div>
  );
}

const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n < 10000 ? 1 : 0)}K` : String(n));

/** A small bar: how much of the model's context the last request used. */
function Meter({ fill, limit }: { fill: Fill | null; limit?: number }) {
  const max = fill?.limit ?? limit;
  if (!max) return null;
  const used = fill?.used ?? 0;
  const pct = Math.min(100, Math.round((used / max) * 100));
  const lines = [
    fill ? `${fill.exact ? '' : 'About '}${used.toLocaleString()} of ${max.toLocaleString()} tokens used by the last request.` : `Context: ${max.toLocaleString()} tokens. Set AI_CONTEXT_TOKENS in .env.`,
    fill?.summarized ? 'Older messages are sent as a short summary.' : '',
    fill?.partialChapter ? 'The chapter is too long to send whole: the AI sees the part around your cursor.' : '',
  ].filter(Boolean);
  return (
    <span className={`meter ${pct >= 85 ? 'hot' : ''}`} title={lines.join('\n')} aria-label={lines[0]}>
      <span className="meter-bar"><span style={{ width: `${pct}%` }} /></span>
      <span className="meter-num">{fill ? `${k(used)}/${k(max)}` : k(max)}</span>
    </span>
  );
}

/** Is text or a suggestion arriving right now? If not, the AI is thinking, reading or waiting for the model. */
function isWriting(m?: UIMessage) {
  const last = m?.role === 'assistant' ? (m.parts as { type: string; state?: string }[]).findLast((p) => p.type !== 'step-start') : undefined;
  return last?.type === 'text' ? last.state === 'streaming' : last?.state === 'input-streaming';
}

function Message({ m, faded, live, editor, decisions, decide }: {
  m: UIMessage; faded?: boolean; live: boolean; editor: Editor | null; decisions: Record<string, Decision>; decide: (p: ToolPart, accept: boolean) => void;
}) {
  if (m.role === 'user') {
    const text = m.parts.map((p) => (p.type === 'text' ? p.text : '')).join('');
    return <div className={`msg me${faded ? ' faded' : ''}`}>{text}</div>;
  }
  // drop exact repeats of an edit the model already sent in this answer
  const seen = new Set<string>();
  const dup = (p: ToolPart) => {
    const k = `${p.type}|${p.input?.id}|${p.input?.html}`;
    if (p.state === 'input-streaming') return false;
    if (seen.has(k)) return true;
    seen.add(k);
    return false;
  };
  const dups = new Set((m.parts as unknown as ToolPart[]).filter((p) => EDIT_TOOLS.some((t) => p.type === `tool-${t}`) && dup(p)).map((p) => p.toolCallId));
  // edits the server refused (a second rewrite of one paragraph, or too many steps) are no use to the author
  for (const p of m.parts as unknown as ToolPart[]) if (p.state === 'output-error' && /^(Already suggested|That is enough)/.test(p.errorText ?? '')) dups.add(p.toolCallId);
  const edits = (m.parts.filter((p) => EDIT_TOOLS.some((t) => p.type === `tool-${t}`)) as unknown as ToolPart[]).filter((p) => !dups.has(p.toolCallId));
  const open = live ? edits.filter((p) => p.state !== 'input-streaming' && p.state !== 'output-error' && !decisions[p.toolCallId]) : [];
  return (
    <div className={`msg ai${faded ? ' faded' : ''}`}>
      {m.parts.map((p, i) => {
        if (p.type === 'text') return p.text ? <div key={i} className="text">{p.text}</div> : null;
        if (EDIT_TOOLS.some((t) => p.type === `tool-${t}`)) {
          const part = p as unknown as ToolPart;
          if (dups.has(part.toolCallId)) return null;
          return <Card key={part.toolCallId} part={part} live={live} editor={live ? editor : null} decision={decisions[part.toolCallId]} decide={decide} />;
        }
        if (p.type === 'tool-read_chapter') {
          const part = p as unknown as ToolPart;
          return <div key={i} className="aside">Read {part.input?.path ?? 'a chapter'}</div>;
        }
        if (p.type === 'tool-search_chapters') {
          const part = p as unknown as ToolPart;
          return <div key={i} className="aside">Searched the chapters for “{part.input?.query ?? '…'}”</div>;
        }
        if (p.type === 'tool-list_chapters') return <div key={i} className="aside">Looked at the chapter list</div>;
        return null;
      })}
      {open.length > 1 && (
        <div className="row end">
          <button className="ghost small" onClick={() => open.forEach((p) => decide(p, false))}>Reject all</button>
          <button className="primary small" onClick={() => open.forEach((p) => decide(p, true))}>Accept all {open.length}</button>
        </div>
      )}
    </div>
  );
}

function Card({ part, live, editor, decision, decide }: {
  part: ToolPart; live: boolean; editor: Editor | null; decision?: Decision; decide: (p: ToolPart, accept: boolean) => void;
}) {
  const kind = part.type.slice(5) as EditTool;
  const id: string = part.input?.id ?? '';
  const streaming = part.state === 'input-streaming';
  const failed = part.state === 'output-error';
  const target = editor && id && id !== 'start' ? findBlock(editor, id) : null;
  const oldText = target?.node.textContent ?? '';
  const newParas = paragraphsOf(part.input?.html ?? '');
  const verb = { replace_block: 'Rewrite', insert_after: id === 'start' ? 'Add at the top' : 'Add after', delete_block: 'Delete' }[kind];

  const el = () => {
    if (!editor) return null;
    return (editor.view.dom.querySelector(`[data-call="${part.toolCallId}"]`) ||
      (id ? editor.view.dom.querySelector(`[data-bid="${id}"]`) : null)) as HTMLElement | null;
  };
  const mark = (on: boolean) => { if (editor && !editor.isDestroyed) setActive(editor, on ? part.toolCallId : null); };

  return (
    <div className={`card ${decision === 'accepted' ? 'done' : decision === 'rejected' ? 'dropped' : ''}`}
      onMouseEnter={() => !decision && mark(true)} onMouseLeave={() => mark(false)}>
      <button className="card-head" onClick={() => el()?.scrollIntoView({ block: 'center', behavior: 'smooth' })} title="Show in the chapter">
        {verb} {id && id !== 'start' ? <span className="pill">{oldText ? `“${oldText.slice(0, 28)}${oldText.length > 28 ? '…' : ''}”` : id}</span> : null}
      </button>
      {!decision && kind === 'replace_block' && oldText && newParas.length === 1 ? (
        <p className="diff">
          {diffWords(oldText, newParas[0]).map((o, i) =>
            o.type === 'eq' ? <span key={i}>{o.text}</span> : o.type === 'del' ? <del key={i}>{o.text}</del> : <ins key={i}>{o.text}</ins>)}
        </p>
      ) : (
        <>
          {!decision && (kind === 'replace_block' || kind === 'delete_block') && oldText && <p className="old">{oldText}</p>}
          {kind !== 'delete_block' && newParas.map((t, i) => <p key={i} className="new">{t}</p>)}
        </>
      )}
      {streaming && <p className="meta">Writing…</p>}
      {failed && <p className="err">{part.errorText || 'This suggestion failed.'}</p>}
      {live && !streaming && !failed && !decision && (
        <div className="row end">
          <button className="ghost small" onClick={() => { mark(false); decide(part, false); }}>Reject</button>
          <button className="primary small" onClick={() => { mark(false); decide(part, true); requestAnimationFrame(() => el()?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })); }}>Accept</button>
        </div>
      )}
      {live && !streaming && !failed && !decision && <p className="meta">Shown in the chapter too.</p>}
      {!live && !failed && !decision && <p className="meta">Not decided before the chapter was closed. Ask again if you still want it.</p>}
      {decision === 'accepted' && <p className="meta">Added to the chapter.{live ? ' Ctrl+Z undoes it.' : ''}</p>}
      {decision === 'rejected' && <p className="meta">Rejected</p>}
      {typeof decision === 'object' && <p className="err">{decision.error}</p>}
    </div>
  );
}
