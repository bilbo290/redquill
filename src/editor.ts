import { Extension, getHTMLFromFragment, type Editor } from '@tiptap/core';
import { Fragment, type Node as PMNode } from '@tiptap/pm/model';
import { Plugin, PluginKey, type EditorState } from '@tiptap/pm/state';
import StarterKit from '@tiptap/starter-kit';
import Image from '@tiptap/extension-image';
import { Placeholder } from '@tiptap/extensions';
import { AiMarks } from './aiMarks';

const BLOCK_TYPES = ['paragraph', 'heading', 'blockquote', 'bulletList', 'orderedList', 'horizontalRule', 'image'];

/**
 * Gives every top-level block a short id (b1, b2…) so the AI can point at it.
 * The ids live only in the editor: they are stripped before saving.
 */
const BlockId = Extension.create({
  name: 'blockId',
  addGlobalAttributes() {
    return [
      {
        types: BLOCK_TYPES,
        attributes: {
          bid: {
            default: null,
            keepOnSplit: false,
            parseHTML: (el) => el.getAttribute('data-bid'),
            renderHTML: (a) => (a.bid ? { 'data-bid': a.bid } : {}),
          },
        },
      },
    ];
  },
  onCreate() {
    const tr = assignIds(this.editor.state);
    if (tr) this.editor.view.dispatch(tr);
  },
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey('blockId'),
        appendTransaction: (trs, _old, state) => (trs.some((t) => t.docChanged) ? assignIds(state) : null),
      }),
    ];
  },
});

/** Fill in missing or duplicated block ids. Marked so the editor doesn't count it as a change. */
function assignIds(state: EditorState) {
  let max = 0;
  state.doc.forEach((n) => {
    const m = /^b(\d+)$/.exec(n.attrs.bid ?? '');
    if (m) max = Math.max(max, Number(m[1]));
  });
  const seen = new Set<string>();
  const tr = state.tr;
  let changed = false;
  state.doc.forEach((node, offset) => {
    if (!('bid' in node.attrs)) return;
    const id = node.attrs.bid as string | null;
    if (!id || seen.has(id)) {
      const nid = `b${++max}`;
      tr.setNodeMarkup(offset, undefined, { ...node.attrs, bid: nid });
      seen.add(nid);
      changed = true;
    } else seen.add(id);
  });
  if (!changed) return null;
  return tr.setMeta('addToHistory', false).setMeta('blockIds', true);
}

/** Keeps <p class="break">* * *</p> scene breaks. */
const SceneBreak = Extension.create({
  name: 'sceneBreak',
  addGlobalAttributes() {
    return [
      {
        types: ['paragraph'],
        attributes: {
          cls: {
            default: null,
            keepOnSplit: false,
            parseHTML: (el) => (el.classList.contains('break') ? 'break' : null),
            renderHTML: (a) => (a.cls ? { class: a.cls } : {}),
          },
        },
      },
    ];
  },
});

export const extensions = [
  StarterKit.configure({ code: false, codeBlock: false, link: false, heading: { levels: [1, 2, 3] } }),
  Image.configure({ inline: false }),
  Placeholder.configure({ placeholder: 'Start writing…' }),
  BlockId,
  SceneBreak,
  AiMarks,
];

export const stripIds = (html: string) => html.replace(/ data-bid="[^"]*"/g, '');

export function insertSceneBreak(editor: Editor) {
  editor
    .chain()
    .focus()
    .insertContent([
      { type: 'paragraph', attrs: { cls: 'break' }, content: [{ type: 'text', text: '* * *' }] },
      { type: 'paragraph' },
    ])
    .run();
}

export function findBlock(editor: Editor, id: string) {
  let hit: { node: PMNode; from: number; to: number } | null = null;
  editor.state.doc.forEach((node, offset) => {
    if (!hit && node.attrs.bid === id) hit = { node, from: offset, to: offset + node.nodeSize };
  });
  return hit as { node: PMNode; from: number; to: number } | null;
}

/** The chapter as numbered blocks, for the AI. */
export function blocksForAI(editor: Editor) {
  const lines: string[] = [];
  editor.state.doc.forEach((node) => {
    const html = stripIds(getHTMLFromFragment(Fragment.from(node), editor.schema));
    lines.push(`[${node.attrs.bid ?? '?'}] ${html}`);
  });
  return lines.join('\n');
}

/** Where the cursor is and what is selected, for the AI. */
export function selectionForAI(editor: Editor, range?: { from: number; to: number } | null) {
  const { from, to } = range ?? editor.state.selection;
  const empty = from === to;
  const doc = editor.state.doc;
  const idAt = (pos: number) => {
    const i = doc.resolve(Math.min(pos, doc.content.size)).index(0);
    return i < doc.childCount ? doc.child(i).attrs.bid : null;
  };
  if (empty) return `The cursor is in block [${idAt(from) ?? '?'}]. Nothing is selected.`;
  const text = doc.textBetween(from, to, '\n\n').slice(0, 8000);
  return `Selected text, from block [${idAt(from)}] to block [${idAt(to)}]:\n"""\n${text}\n"""`;
}

export type Suggestion = { kind: 'replace_block' | 'insert_after' | 'delete_block'; id: string; html?: string };

/**
 * Apply one AI suggestion as a normal (undoable) edit.
 * Returns an error message, or the id of the last block it added (so a second
 * "insert after b3" lands after the first one instead of above it).
 */
export function applySuggestion(editor: Editor, s: Suggestion): { error: string } | { lastId: string | null } {
  const html = (s.html || '').trim();
  const lastIdBefore = (end: number) => {
    const doc = editor.state.doc;
    const i = doc.resolve(Math.max(0, Math.min(end, doc.content.size) - 1)).index(0);
    return i < doc.childCount ? (doc.child(i).attrs.bid as string | null) : null;
  };
  const insertAt = (pos: number) => {
    const before = editor.state.doc.content.size;
    editor.chain().focus(null, { scrollIntoView: false }).insertContentAt(pos, html).run();
    return { lastId: lastIdBefore(pos + editor.state.doc.content.size - before) };
  };
  if (s.kind === 'insert_after' && s.id === 'start') return insertAt(0);
  const b = findBlock(editor, s.id);
  if (!b) return { error: `Can't find that paragraph any more (${s.id}).` };
  if (s.kind === 'delete_block') {
    editor.chain().focus(null, { scrollIntoView: false }).deleteRange({ from: b.from, to: b.to }).run();
  } else if (s.kind === 'insert_after') {
    return insertAt(b.to);
  } else {
    const from = b.from;
    editor
      .chain()
      .focus(null, { scrollIntoView: false })
      .insertContentAt({ from: b.from, to: b.to }, html)
      .command(({ tr }) => {
        // keep the old id on the first new block so later suggestions can still find it
        const n = tr.doc.nodeAt(from);
        if (n && 'bid' in n.attrs) tr.setNodeMarkup(from, undefined, { ...n.attrs, bid: s.id });
        return true;
      })
      .run();
  }
  return { lastId: null };
}

export type OutlineItem = { pos: number; level: number; text: string; kind: 'heading' | 'break' };

export function outlineOf(editor: Editor): OutlineItem[] {
  const items: OutlineItem[] = [];
  const doc = editor.state.doc;
  doc.forEach((node, offset, index) => {
    if (node.type.name === 'heading') {
      items.push({ pos: offset, level: node.attrs.level, text: node.textContent || 'Untitled', kind: 'heading' });
    } else if (node.attrs.cls === 'break') {
      const next = index + 1 < doc.childCount ? doc.child(index + 1).textContent : '';
      const words = next.split(/\s+/).filter(Boolean);
      items.push({ pos: offset, level: 4, text: words.slice(0, 6).join(' ') + (words.length > 6 ? '…' : '') || 'Scene break', kind: 'break' });
    }
  });
  return items;
}

export function wordCount(editor: Editor) {
  const t = editor.state.doc.textContent.trim();
  if (!t) return 0;
  // Thai has no spaces between words: count Thai characters / 6 as a rough word estimate
  const thai = (t.match(/[฀-๿]/g) || []).length;
  const other = t.replace(/[฀-๿]+/g, ' ').split(/\s+/).filter(Boolean).length;
  return other + Math.round(thai / 6);
}

/** Turn suggestion HTML into plain paragraphs for showing in the chat card. */
export function paragraphsOf(html: string) {
  const doc = new DOMParser().parseFromString(html || '', 'text/html');
  const blocks = [...doc.body.children].map((el) => el.textContent?.trim() || '').filter(Boolean);
  return blocks.length ? blocks : [doc.body.textContent?.trim() || ''].filter(Boolean);
}
