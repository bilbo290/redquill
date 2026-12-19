import { Extension, type Editor } from '@tiptap/core';
import type { Node as PMNode } from '@tiptap/pm/model';
import { Plugin, PluginKey, type EditorState } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';

/**
 * Shows the AI's pending suggestions inside the text, like track changes:
 * removed words struck through, new words highlighted, Accept / Reject next to them.
 * Also highlights the passage the AI was asked about (the "focus" range).
 */

export type Pending = { callId: string; kind: 'replace_block' | 'insert_after' | 'delete_block'; id: string; html?: string };
type AiState = { pending: Pending[]; focus: { from: number; to: number } | null; active: string | null };

const key = new PluginKey<AiState>('aiMarks');
export const DECIDE_EVENT = 'ai-decide';

export const AiMarks = Extension.create({
  name: 'aiMarks',
  addProseMirrorPlugins() {
    return [
      new Plugin<AiState>({
        key,
        state: {
          init: () => ({ pending: [], focus: null, active: null }),
          apply(tr, v) {
            const meta = tr.getMeta(key) as Partial<AiState> | undefined;
            let next = meta ? { ...v, ...meta } : v;
            if (next.focus && tr.docChanged) {
              const from = tr.mapping.map(next.focus.from), to = tr.mapping.map(next.focus.to);
              next = { ...next, focus: to > from ? { from, to } : null };
            }
            return next;
          },
        },
        props: { decorations: (state) => build(state) },
      }),
    ];
  },
});

const send = (editor: Editor, meta: Partial<AiState>) => {
  if (editor.isDestroyed) return;
  editor.view.dispatch(editor.state.tr.setMeta(key, meta).setMeta('addToHistory', false));
};
export const setPending = (editor: Editor, pending: Pending[]) => send(editor, { pending });
export const setFocusRange = (editor: Editor, focus: { from: number; to: number } | null) => send(editor, { focus });
export const getFocusRange = (editor: Editor) => key.getState(editor.state)?.focus ?? null;
export const setActive = (editor: Editor, active: string | null) => send(editor, { active });

// ---------- drawing ----------

function build(state: EditorState) {
  const s = key.getState(state);
  if (!s || (!s.pending.length && !s.focus)) return DecorationSet.empty;
  const doc = state.doc;
  const decos: Decoration[] = [];
  if (s.focus) decos.push(Decoration.inline(s.focus.from, s.focus.to, { class: 'ai-focus' }));

  const blocks = new Map<string, { node: PMNode; from: number; to: number }>();
  doc.forEach((node, offset) => { if (node.attrs.bid) blocks.set(node.attrs.bid, { node, from: offset, to: offset + node.nodeSize }); });

  // Draw one suggestion per paragraph at a time: the next one appears once the first is decided.
  const taken = new Set<string>();
  for (const p of s.pending) {
    const slot = p.kind === 'insert_after' ? `after:${p.id}:${p.callId}` : p.id;
    if (taken.has(slot)) continue;
    taken.add(slot);
    const active = s.active === p.callId ? ' ai-active' : '';
    if (p.kind === 'insert_after' && p.id === 'start') {
      decos.push(Decoration.widget(0, () => newBlocks(p, active), { side: -1, key: `${p.callId}-w`, stopEvent: () => true, ignoreSelection: true }));
      continue;
    }
    const b = blocks.get(p.id);
    if (!b) continue;
    if (p.kind === 'insert_after') {
      decos.push(Decoration.widget(b.to, () => newBlocks(p, active), { side: 1, key: `${p.callId}-w`, stopEvent: () => true, ignoreSelection: true }));
    } else if (p.kind === 'delete_block') {
      decos.push(Decoration.node(b.from, b.to, { class: `ai-del-block${active}` }));
      decos.push(Decoration.widget(b.to, () => bar(p.callId, 'Delete this paragraph?', true), { side: 1, key: `${p.callId}-b`, stopEvent: () => true, ignoreSelection: true }));
    } else {
      const newBlocksList = parseBlocks(p.html || '');
      if (b.node.isTextblock && newBlocksList.length === 1 && newBlocksList[0].text.length < 4000) {
        inlineDiff(decos, b, newBlocksList[0].text, p, active);
      } else {
        decos.push(Decoration.node(b.from, b.to, { class: `ai-del-block${active}` }));
        decos.push(Decoration.widget(b.to, () => newBlocks(p, active), { side: 1, key: `${p.callId}-w`, stopEvent: () => true, ignoreSelection: true }));
      }
    }
  }
  return DecorationSet.create(doc, decos);
}

/** Word-level track changes inside one paragraph. */
function inlineDiff(decos: Decoration[], b: { node: PMNode; from: number }, newText: string, p: Pending, active: string) {
  // map character offsets of the paragraph's text to document positions
  const segs: { start: number; pos: number; len: number }[] = [];
  let oldText = '';
  b.node.descendants((child, pos) => {
    if (child.isText && child.text) { segs.push({ start: oldText.length, pos: b.from + 1 + pos, len: child.text.length }); oldText += child.text; }
  });
  const posAt = (off: number) => {
    for (const s of segs) if (off <= s.start + s.len) return s.pos + Math.max(0, off - s.start);
    return b.from + b.node.nodeSize - 1;
  };
  decos.push(Decoration.node(b.from, b.from + b.node.nodeSize, { class: `ai-changing${active}`, 'data-call': p.callId }));
  let off = 0;
  let n = 0;
  for (const op of diffWords(oldText, newText)) {
    if (op.type === 'eq') off += op.text.length;
    else if (op.type === 'del') {
      decos.push(Decoration.inline(posAt(off), posAt(off + op.text.length), { class: 'ai-del' }));
      off += op.text.length;
    } else {
      const text = op.text;
      decos.push(Decoration.widget(posAt(off), () => span('ai-ins', text), { side: 1, key: `${p.callId}-i${n++}-${text.length}`, ignoreSelection: true }));
    }
  }
  decos.push(Decoration.widget(b.from + b.node.nodeSize - 1, () => bar(p.callId), { side: 1, key: `${p.callId}-b`, stopEvent: () => true, ignoreSelection: true }));
}

function span(cls: string, text: string) {
  const el = document.createElement('span');
  el.className = cls;
  el.textContent = text;
  return el;
}

function bar(callId: string, label = '', danger = false) {
  const el = document.createElement('span');
  el.className = 'ai-bar';
  el.contentEditable = 'false';
  if (label) el.append(span('ai-bar-label', label));
  const btn = (text: string, accept: boolean, cls: string) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = cls;
    b.textContent = text;
    b.title = accept ? 'Accept this change' : 'Reject this change';
    b.addEventListener('mousedown', (e) => e.preventDefault());
    b.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      window.dispatchEvent(new CustomEvent(DECIDE_EVENT, { detail: { callId, accept } }));
    });
    return b;
  };
  el.append(btn('Reject', false, 'ai-no'), btn(danger ? 'Delete' : 'Accept', true, 'ai-yes'));
  return el;
}

function newBlocks(p: Pending, active: string) {
  const wrap = document.createElement('div');
  wrap.className = `ai-new-blocks${active}`;
  wrap.contentEditable = 'false';
  wrap.dataset.call = p.callId;
  for (const blk of parseBlocks(p.html || '')) {
    const el = document.createElement(blk.tag === 'h1' || blk.tag === 'h2' || blk.tag === 'h3' ? blk.tag : 'p');
    if (blk.cls) el.className = blk.cls;
    el.textContent = blk.text;
    wrap.append(el);
  }
  wrap.append(bar(p.callId));
  return wrap;
}

function parseBlocks(html: string) {
  const body = new DOMParser().parseFromString(html, 'text/html').body;
  const out = [...body.children].map((el) => ({ tag: el.tagName.toLowerCase(), cls: el.classList.contains('break') ? 'break' : '', text: el.textContent || '' }));
  return out.length ? out : body.textContent?.trim() ? [{ tag: 'p', cls: '', text: body.textContent }] : [];
}

// ---------- word diff ----------

export type DiffOp = { type: 'eq' | 'del' | 'ins'; text: string };

function tokens(s: string): string[] {
  const Seg = (Intl as any).Segmenter;
  if (Seg) return [...new Seg(undefined, { granularity: 'word' }).segment(s)].map((x: any) => x.segment);
  return s.match(/\s+|[\p{L}\p{N}'’-]+|./gu) || [];
}

/** Longest-common-subsequence diff over words (works for Thai too, via Intl.Segmenter). */
export function diffWords(a: string, b: string): DiffOp[] {
  const A = tokens(a), B = tokens(b);
  if (A.length * B.length > 400_000) return [{ type: 'del', text: a }, { type: 'ins', text: b }];
  const n = A.length, m = B.length;
  const L: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const ops: DiffOp[] = [];
  const push = (type: DiffOp['type'], text: string) => {
    const last = ops[ops.length - 1];
    if (last && last.type === type) last.text += text; else ops.push({ type, text });
  };
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) { push('eq', A[i]); i++; j++; }
    else if (L[i + 1][j] >= L[i][j + 1]) push('del', A[i++]);
    else push('ins', B[j++]);
  }
  while (i < n) push('del', A[i++]);
  while (j < m) push('ins', B[j++]);
  // Read better as "old words" → "new words": fold the spaces between changed words into the
  // change, and show each run as one removed chunk followed by one added chunk.
  const out: DiffOp[] = [];
  let del = '', ins = '';
  const flush = () => { if (del) out.push({ type: 'del', text: del }); if (ins) out.push({ type: 'ins', text: ins }); del = ins = ''; };
  ops.forEach((o, k) => {
    if (o.type === 'eq') {
      const between = /^\s+$/.test(o.text) && (del || ins) && ops[k + 1] && ops[k + 1].type !== 'eq';
      if (between) { del += o.text; ins += o.text; return; }
      flush();
      out.push(o);
    } else if (o.type === 'del') del += o.text;
    else ins += o.text;
  });
  flush();
  return out;
}
