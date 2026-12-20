const OPEN = '<think>';
const CLOSE = '</think>';
const MAX_FALLBACK_BLOCK_CHARS = 16_384;

const partialSuffix = (text, tag) => {
  for (let n = Math.min(text.length, tag.length - 1); n > 0; n -= 1) {
    if (tag.startsWith(text.slice(-n))) return n;
  }
  return 0;
};

export class InlineThinkSplitter {
  constructor() {
    this.blockId = 0;
    this.reset();
  }

  reset() {
    this.state = 'start';
    this.held = '';
    this.block = '';
    this.blockOverflow = false;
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
          this.blockId += 1;
          this.block = OPEN;
          this.blockOverflow = false;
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
      if (thought) {
        out.push({ kind: 'thought', text: thought, blockId: this.blockId });
        if (!this.blockOverflow) {
          if (this.block.length + thought.length <= MAX_FALLBACK_BLOCK_CHARS) {
            this.block += thought;
          } else {
            this.block = '';
            this.blockOverflow = true;
          }
        }
      }
      if (end < 0) {
        this.held = keep ? rest.slice(-keep) : '';
        break;
      }
      this.state = 'start';
      this.block = '';
      this.blockOverflow = false;
      this.afterBlock = true;
      rest = rest.slice(end + CLOSE.length);
    }
    return out;
  }

  settle({ allowUnclosedAsText = false } = {}) {
    if (this.state === 'think') {
      if (allowUnclosedAsText && !this.blockOverflow) {
        const text = this.block + this.held;
        const rollbackChars = this.block.length - OPEN.length;
        const blockId = this.blockId;
        this.reset();
        return { text, thought: '', rollbackBlockId: blockId, rollbackChars };
      }
      const thought = this.held;
      this.reset();
      return { text: '', thought, rollbackBlockId: null, rollbackChars: 0 };
    }
    const text = this.afterBlock ? this.held.trimStart() : this.held;
    this.reset();
    return { text, thought: '', rollbackBlockId: null, rollbackChars: 0 };
  }
}
