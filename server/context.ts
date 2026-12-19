// Fits the open chapter into the model's context window.
//
// Small local models often have only 4–16K tokens, so a long chapter is cut to the
// blocks around the cursor. The conversation is kept small by pi (see chat.ts).

/** Rough token count: ~3.5 Latin characters per token, Thai and other scripts closer to 1.5. Errs high. */
export function estimateTokens(s: string) {
  let ascii = 0;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) < 128) ascii++;
  return Math.ceil(ascii / 3.5 + (s.length - ascii) / 1.5);
}

/** Cut text to about `tokens` tokens. */
export function clipTokens(s: string, tokens: number) {
  const t = estimateTokens(s);
  if (t <= tokens) return s;
  return s.slice(0, Math.max(0, Math.floor((s.length * tokens) / t) - 1)) + '…';
}

// ---------- the open chapter ----------

/** Split blocksForAI output ("[b1] <p>…</p>" per line) into blocks. */
export const splitBlocks = (blocks: string) => (blocks ? blocks.split(/\n(?=\[[^\]\s]+\] )/) : []);
const blockId = (line: string) => line.match(/^\[([^\]\s]+)\]/)?.[1] ?? '';

/**
 * The whole chapter if it fits in `room` tokens, otherwise the blocks around the
 * cursor or selection, growing outwards from there.
 */
export function windowChapter(blocks: string, selection: string, room: number) {
  const lines = splitBlocks(blocks);
  if (estimateTokens(blocks) <= room) return { text: blocks, partial: false };
  const ids = lines.map(blockId);
  const marked = [...selection.matchAll(/\[([^\]\s]+)\]/g)].map((m) => ids.indexOf(m[1])).filter((i) => i >= 0);
  let lo = marked.length ? Math.min(...marked) : 0;
  let hi = marked.length ? Math.max(...marked) : 0;
  let used = 0;
  for (let i = lo; i <= hi; i++) used += estimateTokens(lines[i]) + 1;
  // a huge selection: keep its start
  while (hi > lo && used > room) used -= estimateTokens(lines[hi--]) + 1;
  for (let grow = true; grow; ) {
    grow = false;
    for (const side of [-1, 1]) {
      const i = side < 0 ? lo - 1 : hi + 1;
      if (i < 0 || i >= lines.length) continue;
      const t = estimateTokens(lines[i]) + 1;
      if (used + t > room) continue;
      used += t;
      if (side < 0) lo = i; else hi = i;
      grow = true;
    }
  }
  const shown = lines.slice(lo, hi + 1);
  if (estimateTokens(shown[0] ?? '') > room) shown[0] = clipTokens(shown[0], room);
  const note = `(The chapter is too long to show whole: only blocks [${ids[lo]}] to [${ids[hi]}] of ${lines.length} are shown, around the cursor.` +
    ` Call read_blocks to see others, e.g. read_blocks({ from: "${ids[0]}", to: "${ids[Math.min(lines.length - 1, 5)]}" }).)`;
  return { text: `${note}\n${shown.join('\n')}`, partial: true };
}

/** Blocks from one id to another, for the read_blocks tool. */
export function sliceBlocks(blocks: string, from: string, to: string, room: number) {
  const lines = splitBlocks(blocks);
  const ids = lines.map(blockId);
  let a = ids.indexOf(from), b = ids.indexOf(to);
  if (a < 0) a = 0;
  if (b < 0) b = lines.length - 1;
  if (b < a) [a, b] = [b, a];
  const out: string[] = [];
  let used = 0;
  for (let i = a; i <= b; i++) {
    const t = estimateTokens(lines[i]) + 1;
    if (used + t > room && out.length) return { blocks: out.join('\n'), more: `Stopped at [${ids[i - 1]}] to save space. Ask again from [${ids[i]}].` };
    out.push(used + t > room ? clipTokens(lines[i], room) : lines[i]);
    used += t;
  }
  return { blocks: out.join('\n') };
}
