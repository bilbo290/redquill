// What the AI can do: suggest edits to the open chapter, and read the story folder.
// Edits are only suggestions; nothing here writes to a file.
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import fs from 'node:fs/promises';
import { clipTokens, estimateTokens, sliceBlocks } from './context';

export type StoryFiles = {
  /** Resolve a path inside the story folder; throws for anything outside it. */
  safe: (rel: string) => string;
  /** The chapters, as paths relative to the story folder. */
  chapters: () => Promise<string[]>;
  /** The chapters and any .md or .txt notes. */
  texts: () => Promise<string[]>;
  htmlToText: (html: string) => string;
};

/** Tools whose results are dropped from older turns to save space. */
export const READS = ['read_chapter', 'read_blocks', 'search_chapters'];

/** The open chapter, and the blocks already changed in this answer. */
export type OpenChapter = { blocks: string; changed: Set<string> };

/** `room`: the most tokens one reading tool may return. */
export function storyTools(files: StoryFiles, room: number) {
  const str = (description: string) => ({ type: 'string', description });
  const html = str('HTML: one or more blocks such as <p>…</p>');
  const read = async (rel: string) => {
    const raw = await fs.readFile(files.safe(rel), 'utf8');
    return /\.html?$/i.test(rel) ? files.htmlToText(raw) : raw;
  };
  return (chapter: () => OpenChapter): ToolDefinition<any>[] => {
    const blocks = () => chapter().blocks;
    const tool = (name: string, description: string, properties: Record<string, unknown>, run: (a: any) => unknown): ToolDefinition<any> => ({
      name,
      label: name,
      description,
      parameters: { type: 'object', properties, required: Object.keys(properties) },
      execute: async (_id, args) => {
        const r = await run(args);
        return { content: [{ type: 'text', text: typeof r === 'string' ? r : JSON.stringify(r) }], details: {} };
      },
    });
    const suggest = (a: { id: string }) => {
      if (a.id !== 'start' && !blocks().includes(`[${a.id}] `)) {
        throw new Error(`There is no block ${a.id} in the open chapter. Use an id shown in the chapter, such as ${/^\[([^\]\s]+)\]/.exec(blocks())?.[1] ?? 'b1'}.`);
      }
      return 'Suggested. The author will accept or reject it in the editor. If that was all they asked for, reply to them now.';
    };
    // two rewrites of one paragraph can't both be accepted, and some models keep offering more
    const change = (a: { id: string }) => {
      const note = suggest(a);
      if (chapter().changed.has(a.id)) throw new Error(`Already suggested: you changed ${a.id} in this answer. Don't change it again. Reply to the author now.`);
      chapter().changed.add(a.id);
      return note;
    };
    return [
      tool('read_blocks', 'Read blocks of the open chapter that are not shown, from one block id to another.',
        { from: str('First block id, such as b1'), to: str('Last block id') }, (a) => sliceBlocks(blocks(), a.from, a.to, room)),
      tool('replace_block', 'Suggest replacing one block of the open chapter with new HTML (which may be several blocks).',
        { id: str('Block id such as b12'), html }, change),
      tool('insert_after', 'Suggest inserting new blocks after a block of the open chapter. Use id "start" to insert at the very top.',
        { id: str('Block id such as b12, or "start"'), html }, suggest),
      tool('delete_block', 'Suggest deleting one block of the open chapter.', { id: str('Block id such as b12') }, change),
      tool('list_chapters', 'List the chapter files in the story folder.', {}, async () => ({ files: await files.chapters() })),
      tool('read_chapter', 'Read another chapter as plain text, for continuity.', { path: str('Path from list_chapters') }, async (a) => {
        const text = await read(a.path);
        const clipped = clipTokens(text.slice(0, 40000), room);
        return { path: a.path, text: clipped, truncated: clipped.length < text.length };
      }),
      tool('search_chapters', 'Find a word, name or phrase in all chapters and notes. Returns the passages that contain it.',
        { query: str('Exact words to look for') }, async (a) => {
          const q = String(a.query).trim().toLowerCase();
          if (!q) throw new Error('Give some words to look for.');
          const found: string[] = [];
          let total = 0;
          let used = 0;
          for (const rel of await files.texts()) {
            for (const para of (await read(rel).catch(() => '')).split(/\n+/)) {
              const at = para.toLowerCase().indexOf(q);
              if (at < 0) continue;
              total++;
              const from = Math.max(0, at - 120);
              const line = `${rel}: ${from ? '…' : ''}${para.slice(from, at + q.length + 180).trim()}`;
              used += estimateTokens(line);
              if (used <= room && found.length < 20) found.push(line);
            }
          }
          if (!total) return `Nothing found for "${a.query}".`;
          return `${total} passage${total > 1 ? 's' : ''} found${found.length < total ? `, first ${found.length} shown` : ''}:\n${found.join('\n')}`;
        }),
    ];
  };
}
