// Some models write their hidden reasoning into the reply: Gemma on Google as
// <thought>…</thought>, Qwen and DeepSeek on local servers as <think>…</think>.
const TAGS = ['<thought>', '<think>'];
const OPEN = /<(thought|think)>/;

/** Drops the reasoning from a reply that arrives in small pieces. */
export class ThoughtFilter {
  private buf = '';
  private tag = '';
  private trim = false;

  /** Add a piece of the reply; returns the visible text that is ready to show. */
  push(piece: string): string {
    this.buf += piece;
    let out = '';
    for (;;) {
      if (this.tag) {
        const close = `</${this.tag}>`;
        const i = this.buf.indexOf(close);
        if (i < 0) { this.buf = this.buf.slice(-(close.length - 1)); return out; }
        this.buf = this.buf.slice(i + close.length);
        this.tag = '';
        this.trim = true;
      }
      if (this.trim) { this.buf = this.buf.trimStart(); if (this.buf) this.trim = false; }
      const m = OPEN.exec(this.buf);
      if (m) {
        out += this.buf.slice(0, m.index);
        this.buf = this.buf.slice(m.index + m[0].length);
        this.tag = m[1];
        continue;
      }
      // hold back an ending that could be the start of a tag
      const lt = this.buf.lastIndexOf('<');
      const keep = lt >= 0 && TAGS.some((t) => t.startsWith(this.buf.slice(lt))) ? lt : this.buf.length;
      out += this.buf.slice(0, keep);
      this.buf = this.buf.slice(keep);
      return out;
    }
  }

  /** The reply is over: whatever was held back. */
  end(): string {
    const rest = this.tag ? '' : this.buf;
    this.buf = '';
    return rest;
  }
}

export function splitThoughts(text: string) {
  const f = new ThoughtFilter();
  return f.push(text) + f.end();
}
