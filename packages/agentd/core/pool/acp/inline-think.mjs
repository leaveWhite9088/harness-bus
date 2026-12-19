const OPEN = '<think>';
const CLOSE = '</think>';

const partialSuffix = (text, tag) => {
  for (let n = Math.min(text.length, tag.length - 1); n > 0; n -= 1) {
    if (tag.startsWith(text.slice(-n))) return n;
  }
  return 0;
};

// Some models stream reasoning inside the answer as `<think>…</think>`. Only a tag that opens a text segment counts,
// so answers that merely mention the tag stay untouched.
export class InlineThinkSplitter {
  constructor() {
    this.reset();
  }

  reset() {
    this.state = 'start';
    this.held = '';
    this.block = '';
    this.afterBlock = false;
  }

  push(chunk) {
    const out = [];
    let rest = this.held + chunk;
    this.held = '';
    while (rest) {
      if (this.state === 'text') {
        out.push({ kind: 'text', text: rest });
        break;
      }
      if (this.state === 'start') {
        const body = rest.trimStart();
        if (body.startsWith(OPEN)) {
          this.state = 'think';
          this.block = OPEN;
          rest = body.slice(OPEN.length);
          continue;
        }
        if (OPEN.startsWith(body)) {
          this.held = rest;
          break;
        }
        this.state = 'text';
        rest = this.afterBlock ? body : rest;
        continue;
      }
      const end = rest.indexOf(CLOSE);
      const keep = end < 0 ? partialSuffix(rest, CLOSE) : 0;
      const thought = end < 0 ? rest.slice(0, rest.length - keep) : rest.slice(0, end);
      if (thought) out.push({ kind: 'thought', text: thought });
      this.block += thought;
      if (end < 0) {
        this.held = keep ? rest.slice(-keep) : '';
        break;
      }
      this.state = 'start';
      this.block = '';
      this.afterBlock = true;
      rest = rest.slice(end + CLOSE.length);
    }
    return out;
  }

  // A block that never closed may be the answer itself, so hand it back as text instead of losing it.
  settle() {
    const left = this.state === 'think' ? this.block + this.held : this.afterBlock ? this.held.trimStart() : this.held;
    this.reset();
    return left;
  }
}
