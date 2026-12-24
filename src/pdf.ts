import { constants, inflateRawSync, inflateSync } from 'node:zlib';

export class Name {
  constructor(readonly name: string) {}
}

export class Ref {
  constructor(
    readonly num: number,
    readonly gen: number,
  ) {}
}

export class PdfString {
  constructor(readonly bytes: Buffer) {}
}

/** A bare word: an operator in a content stream, or a structural token such as `endobj`. */
export class Keyword {
  constructor(readonly word: string) {}
}

export class Stream {
  constructor(
    readonly dict: Dict,
    readonly raw: Buffer,
  ) {}
}

export type Dict = Map<string, Value>;
export type Value = null | boolean | number | Name | Ref | PdfString | Stream | Value[] | Dict;
export type Box = [x0: number, y0: number, x1: number, y1: number];

export class PdfError extends Error {}

const MAX_DEPTH = 200;
const MAX_INFLATED = 512 * 1024 * 1024;

const isSpace = (c: number | undefined): boolean =>
  c === 32 || c === 10 || c === 13 || c === 9 || c === 12 || c === 0;
const isDigit = (c: number | undefined): boolean => c !== undefined && c >= 48 && c <= 57;
const DELIMITERS = new Set(Buffer.from('()<>[]{}/%'));
const isRegular = (c: number | undefined): boolean => c !== undefined && !isSpace(c) && !DELIMITERS.has(c);

const ESCAPES: Record<string, number> = { n: 10, r: 13, t: 9, b: 8, f: 12 };

/** Reads PDF tokens and objects from a buffer. Used for the file body and for content streams. */
export class Parser {
  constructor(
    readonly buf: Buffer,
    public pos = 0,
    private readonly allowRefs = true,
  ) {}

  skipSpace(): void {
    const { buf } = this;
    while (this.pos < buf.length) {
      const c = buf[this.pos];
      if (isSpace(c)) this.pos++;
      else if (c === 0x25) while (this.pos < buf.length && buf[this.pos] !== 10 && buf[this.pos] !== 13) this.pos++;
      else return;
    }
  }

  /** The next object or keyword, or undefined at the end of the data. */
  next(depth = 0): Value | Keyword | undefined {
    if (depth > MAX_DEPTH) throw new PdfError('objects are nested too deeply');
    this.skipSpace();
    const { buf } = this;
    if (this.pos >= buf.length) return undefined;
    const c = String.fromCharCode(buf[this.pos]!);
    const following = buf[this.pos + 1];
    switch (c) {
      case '/':
        this.pos++;
        return this.name();
      case '(':
        return this.literalString();
      case '[':
        this.pos++;
        return this.array(depth);
      case '<':
        if (following !== 0x3c) return this.hexString();
        this.pos += 2;
        return this.dict(depth);
      case '>':
        this.pos += following === 0x3e ? 2 : 1;
        return new Keyword('>>');
      case ']':
      case '{':
      case '}':
      case ')':
        this.pos++;
        return new Keyword(c);
    }
    const word = this.word();
    if (/^[+\-.\d]/.test(word)) {
      const n = parseFloat(word);
      if (!Number.isNaN(n)) return (this.allowRefs && /^\d+$/.test(word) && this.refAfter(n)) || n;
    }
    if (word === 'true') return true;
    if (word === 'false') return false;
    if (word === 'null') return null;
    return new Keyword(word);
  }

  private word(): string {
    const start = this.pos;
    while (isRegular(this.buf[this.pos])) this.pos++;
    return this.buf.toString('latin1', start, this.pos);
  }

  /** Looks ahead for the `0 R` part of a reference. */
  private refAfter(num: number): Ref | null {
    const { buf } = this;
    let p = this.pos;
    if (!isSpace(buf[p])) return null;
    while (isSpace(buf[p])) p++;
    const start = p;
    while (isDigit(buf[p])) p++;
    if (p === start || !isSpace(buf[p])) return null;
    const gen = Number(buf.toString('latin1', start, p));
    while (isSpace(buf[p])) p++;
    if (buf[p] !== 0x52 || isRegular(buf[p + 1])) return null;
    this.pos = p + 1;
    return new Ref(num, gen);
  }

  private name(): Name {
    return new Name(this.word().replace(/#([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))));
  }

  private literalString(): PdfString {
    const { buf } = this;
    const out: number[] = [];
    let level = 1;
    this.pos++;
    while (this.pos < buf.length) {
      const c = buf[this.pos++]!;
      if (c === 0x28) level++;
      else if (c === 0x29 && --level === 0) return new PdfString(Buffer.from(out));
      if (c !== 0x5c) {
        out.push(c);
        continue;
      }
      const octal = /^[0-7]{1,3}/.exec(buf.toString('latin1', this.pos, this.pos + 3))?.[0];
      if (octal) {
        out.push(parseInt(octal, 8) & 0xff);
        this.pos += octal.length;
        continue;
      }
      const e = buf[this.pos++];
      if (e === undefined) break;
      if (e === 13 && buf[this.pos] === 10) this.pos++;
      if (e !== 13 && e !== 10) out.push(ESCAPES[String.fromCharCode(e)] ?? e);
    }
    throw new PdfError('unterminated string');
  }

  private hexString(): PdfString {
    const end = this.buf.indexOf('>', this.pos);
    if (end < 0) throw new PdfError('unterminated hex string');
    const hex = this.buf.toString('latin1', this.pos + 1, end).replace(/[^0-9a-f]/gi, '');
    this.pos = end + 1;
    return new PdfString(Buffer.from(hex.length % 2 ? hex + '0' : hex, 'hex'));
  }

  private array(depth: number): Value[] {
    const items: Value[] = [];
    for (;;) {
      const v = this.next(depth + 1);
      if (v === undefined) throw new PdfError('unterminated array');
      if (!(v instanceof Keyword)) items.push(v);
      else if (v.word === ']') return items;
      else if (v.word === '>>' || v.word === 'endobj') throw new PdfError('unterminated array');
    }
  }

  private dict(depth: number): Dict {
    const dict: Dict = new Map();
    for (;;) {
      const key = this.next(depth + 1);
      if (key === undefined || (key instanceof Keyword && key.word === 'endobj')) {
        throw new PdfError('unterminated dictionary');
      }
      if (key instanceof Keyword && key.word === '>>') return dict;
      if (!(key instanceof Name)) continue;
      const v = this.next(depth + 1);
      if (v === undefined) throw new PdfError('unterminated dictionary');
      if (!(v instanceof Keyword)) dict.set(key.name, v);
      else if (v.word === '>>') return dict;
      else if (v.word === 'endobj') throw new PdfError('unterminated dictionary');
    }
  }
}

export interface Page {
  number: number;
  dict: Dict;
  resources: Dict | null;
  mediaBox: Box | null;
  cropBox: Box | null;
  trimBox: Box | null;
  bleedBox: Box | null;
  rotate: number;
  /** Size of one user space unit in points, almost always 1. */
  userUnit: number;
}

/** Where an object lives: at a byte offset, or packed inside an object stream. Null means free. */
type Entry = { offset: number } | { container: number; index: number } | null;

const INHERITED = ['Resources', 'MediaBox', 'CropBox', 'TrimBox', 'BleedBox', 'Rotate'];
const NOT_A_PAGE = new Set<string | null>(['Pages', 'Catalog']);

export class PdfDocument {
  /** From the `%PDF-x.y` header, or null when there is none. */
  readonly version: string | null;
  readonly headerOffset: number;
  readonly hasEof: boolean;
  /** Why the cross-reference table could not be used, or null if it was fine. */
  readonly xrefProblem: string | null;
  readonly trailer: Dict = new Map();
  readonly encrypted: boolean;
  readonly catalog: Dict | null;
  readonly pages: Page[];
  /** Numbers of objects that are listed but could not be parsed. */
  readonly unreadable = new Set<number>();

  private entries = new Map<number, Entry>();
  private readonly cache = new Map<number, Value>();
  private readonly loading = new Set<number>();
  private readonly containers = new Map<number, Value[]>();

  constructor(readonly buf: Buffer) {
    const header = /%PDF-(\d+\.\d+)/.exec(buf.toString('latin1', 0, 1024));
    this.version = header?.[1] ?? null;
    this.headerOffset = header?.index ?? 0;
    this.hasEof = buf.subarray(-1024).includes('%%EOF');

    this.xrefProblem = this.loadXref();
    if (this.xrefProblem) this.rebuild();
    this.encrypted = this.get(this.trailer, 'Encrypt') !== null;
    this.catalog = this.findCatalog();
    this.pages = this.loadPages();
  }

  get objectCount(): number {
    let n = 0;
    for (const entry of this.entries.values()) if (entry) n++;
    return n;
  }

  /** Follows references until it reaches a real value. Missing objects are null. */
  resolve(value: Value | undefined): Value {
    let v = value ?? null;
    for (let hops = 0; v instanceof Ref; hops++) {
      if (hops > 20) return null;
      v = this.object(v.num);
    }
    return v;
  }

  get(dict: Dict | null | undefined, key: string): Value {
    return this.resolve(dict?.get(key));
  }

  /** A dictionary value. For a stream this is the stream's dictionary. */
  dict(value: Value | undefined): Dict | null {
    const v = this.resolve(value);
    return v instanceof Stream ? v.dict : v instanceof Map ? v : null;
  }

  array(value: Value | undefined): Value[] {
    const v = this.resolve(value);
    return Array.isArray(v) ? v : [];
  }

  name(value: Value | undefined): string | null {
    const v = this.resolve(value);
    return v instanceof Name ? v.name : null;
  }

  number(value: Value | undefined): number | null {
    const v = this.resolve(value);
    return typeof v === 'number' ? v : null;
  }

  object(num: number): Value {
    const cached = this.cache.get(num);
    if (cached !== undefined) return cached;
    const entry = this.entries.get(num);
    if (!entry || this.loading.has(num)) return null;
    this.loading.add(num);
    let value: Value = null;
    try {
      value =
        'offset' in entry
          ? this.readIndirect(entry.offset).value
          : (this.unpack(entry.container)[entry.index] ?? null);
    } catch {
      this.unreadable.add(num);
    } finally {
      this.loading.delete(num);
    }
    this.cache.set(num, value);
    return value;
  }

  /** Decoded stream data, or null for damaged data and filters that are not supported (image codecs, LZW). */
  decode(stream: Stream): Buffer | null {
    const list = (key: string): Value[] => {
      const v = this.get(stream.dict, key);
      return Array.isArray(v) ? v : [v];
    };
    const params = list('DecodeParms');
    let data: Buffer | null = stream.raw;
    for (const [i, filter] of list('Filter').entries()) {
      const name = this.name(filter);
      if (name === null) continue;
      if (name === 'FlateDecode' || name === 'Fl') data = this.unpredict(inflate(data), this.dict(params[i]));
      else if (name === 'ASCII85Decode' || name === 'A85') data = ascii85(data);
      else if (name === 'ASCIIHexDecode' || name === 'AHx') data = asciiHex(data);
      else return null;
      if (!data) return null;
    }
    return data;
  }

  /** Visits every dictionary reachable from the catalog once. */
  walk(visit: (dict: Dict) => void): void {
    const seen = new Set<number>();
    const stack: Value[] = [this.catalog];
    while (stack.length > 0) {
      let v = stack.pop() ?? null;
      if (v instanceof Ref) {
        if (seen.has(v.num)) continue;
        seen.add(v.num);
        v = this.object(v.num);
      }
      if (v instanceof Stream) v = v.dict;
      if (Array.isArray(v)) for (const item of v) stack.push(item);
      if (v instanceof Map) {
        visit(v);
        for (const item of v.values()) stack.push(item);
      }
    }
  }

  /** XMP metadata of the document as text, or an empty string. */
  xmp(): string {
    const metadata = this.get(this.catalog, 'Metadata');
    return (metadata instanceof Stream && this.decode(metadata)?.toString('utf8')) || '';
  }

  private readIndirect(offset: number): { num: number; value: Value; end: number } {
    const p = new Parser(this.buf, offset);
    const [num, gen, obj] = [p.next(), p.next(), p.next()];
    if (typeof num !== 'number' || typeof gen !== 'number' || !(obj instanceof Keyword) || obj.word !== 'obj') {
      throw new PdfError(`no object at offset ${offset}`);
    }
    const value = p.next();
    if (value === undefined) throw new PdfError('file ends inside an object');
    if (value instanceof Keyword) return { num, value: null, end: p.pos };
    if (!(value instanceof Map)) return { num, value, end: p.pos };
    const end = p.pos;
    const keyword = p.next();
    if (!(keyword instanceof Keyword) || keyword.word !== 'stream') return { num, value, end };

    let start = p.pos;
    if (this.buf[start] === 13) start++;
    if (this.buf[start] === 10) start++;
    const stop = this.streamEnd(value, start);
    return { num, value: new Stream(value, this.buf.subarray(start, stop)), end: stop };
  }

  /** Trusts /Length only when `endstream` really follows. */
  private streamEnd(dict: Dict, start: number): number {
    const { buf } = this;
    const length = this.number(dict.get('Length'));
    if (length !== null && length >= 0 && start + length <= buf.length) {
      let p = start + length;
      while (isSpace(buf[p])) p++;
      if (buf.toString('latin1', p, p + 9) === 'endstream') return start + length;
    }
    let end = buf.indexOf('endstream', start);
    if (end < 0) return buf.length;
    if (buf[end - 1] === 10) end--;
    if (buf[end - 1] === 13) end--;
    return Math.max(start, end);
  }

  private loadXref(): string | null {
    const at = this.buf.lastIndexOf('startxref');
    if (at < 0) return 'startxref is missing';
    const start = new Parser(this.buf, at + 9).next();
    if (typeof start !== 'number') return 'startxref has no offset';
    try {
      const seen = new Set<number>();
      let offset: number | null = start;
      while (offset !== null && !seen.has(offset)) {
        seen.add(offset);
        offset = this.xrefSection(offset);
      }
    } catch (error) {
      return error instanceof PdfError ? error.message : 'cross-reference data is damaged';
    }
    for (const [num, entry] of this.entries) {
      if (entry && 'offset' in entry && !this.objectStartsAt(entry.offset, num)) {
        return `object ${num} is not at its listed offset`;
      }
    }
    return this.dict(this.trailer.get('Root')) ? null : 'the trailer has no document catalog';
  }

  private objectStartsAt(offset: number, num: number): boolean {
    const m = /^\s*(\d+)\s+\d+\s+obj/.exec(this.buf.toString('latin1', offset, offset + 40));
    return m !== null && Number(m[1]) === num;
  }

  /** Reads one table or xref stream and returns the offset of the previous one. */
  private xrefSection(offset: number): number | null {
    const at = offset + this.headerOffset;
    const p = new Parser(this.buf, at, false);
    const first = p.next();
    if (first instanceof Keyword && first.word === 'xref') return this.xrefTable(p);
    if (typeof first === 'number') return this.xrefStream(at);
    throw new PdfError('startxref does not point at a cross-reference table');
  }

  private xrefTable(p: Parser): number | null {
    const found = new Map<number, Entry>();
    for (;;) {
      const first = p.next();
      if (first instanceof Keyword && first.word === 'trailer') break;
      const count = p.next();
      if (typeof first !== 'number' || typeof count !== 'number') throw new PdfError('cross-reference table is damaged');
      for (let i = 0; i < count; i++) {
        const [offset, gen, kind] = [p.next(), p.next(), p.next()];
        if (typeof offset !== 'number' || typeof gen !== 'number' || !(kind instanceof Keyword)) {
          throw new PdfError('cross-reference table is damaged');
        }
        found.set(first + i, kind.word === 'n' ? { offset: offset + this.headerOffset } : null);
      }
    }
    const trailer = new Parser(this.buf, p.pos).next();
    if (!(trailer instanceof Map)) throw new PdfError('the trailer is damaged');
    // Hybrid files list packed objects as free here and give their real place in XRefStm.
    const hybrid = trailer.get('XRefStm');
    if (typeof hybrid === 'number') this.xrefStream(hybrid + this.headerOffset);
    this.addSection(found, trailer);
    return prevOffset(trailer);
  }

  private xrefStream(at: number): number | null {
    const { value } = this.readIndirect(at);
    const data = value instanceof Stream ? this.decode(value) : null;
    if (!(value instanceof Stream) || !data) throw new PdfError('cross-reference stream is damaged');
    const numbers = (key: string): number[] => this.array(value.dict.get(key)).map((v) => this.number(v) ?? 0);
    const [w0 = 0, w1 = 0, w2 = 0] = numbers('W');
    const size = w0 + w1 + w2;
    if (size <= 0) throw new PdfError('cross-reference stream is damaged');
    const index = value.dict.has('Index') ? numbers('Index') : [0, this.number(value.dict.get('Size')) ?? 0];

    const found = new Map<number, Entry>();
    let p = 0;
    const field = (width: number): number => {
      let n = 0;
      for (let i = 0; i < width; i++) n = n * 256 + data[p++]!;
      return n;
    };
    for (let i = 0; i + 1 < index.length; i += 2) {
      for (let n = 0; n < index[i + 1]! && p + size <= data.length; n++) {
        const type = w0 ? field(w0) : 1;
        const [a, b] = [field(w1), field(w2)];
        const entry = type === 1 ? { offset: a + this.headerOffset } : type === 2 ? { container: a, index: b } : null;
        found.set(index[i]! + n, entry);
      }
    }
    this.addSection(found, value.dict);
    return prevOffset(value.dict);
  }

  /** Sections are read newest first, so anything already known wins. */
  private addSection(found: Map<number, Entry>, trailer: Dict): void {
    for (const [num, entry] of found) if (!this.entries.has(num)) this.entries.set(num, entry);
    for (const [key, v] of trailer) if (!this.trailer.has(key)) this.trailer.set(key, v);
  }

  /** Ignores the xref and finds objects by scanning the file. Later definitions replace earlier ones. */
  private rebuild(): void {
    const { buf } = this;
    this.entries = new Map();
    this.cache.clear();
    this.containers.clear();
    this.unreadable.clear();
    this.trailer.clear();
    const mergeTrailer = (dict: Dict): void => {
      for (const key of ['Root', 'Info', 'Encrypt', 'ID']) {
        const v = dict.get(key);
        if (v !== undefined) this.trailer.set(key, v);
      }
    };

    for (let at = buf.indexOf('obj'); at >= 0; ) {
      let resume = at + 3;
      const before = /(\d+)\s+\d+\s+$/.exec(buf.toString('latin1', Math.max(0, at - 30), at));
      if (before) {
        const offset = at - before[0].length;
        const num = Number(before[1]);
        this.entries.set(num, { offset });
        this.cache.delete(num);
        try {
          const { value, end } = this.readIndirect(offset);
          resume = Math.max(resume, end);
          const type = value instanceof Stream ? this.name(value.dict.get('Type')) : null;
          if (value instanceof Stream && type === 'XRef') mergeTrailer(value.dict);
          if (value instanceof Stream && type === 'ObjStm') {
            this.containers.delete(num);
            for (const [index, packed] of this.packedNumbers(value).entries()) {
              this.entries.set(packed, { container: num, index });
              this.cache.delete(packed);
            }
          }
        } catch {
          // Left in the table; object() records it as unreadable if something needs it.
        }
      }
      at = buf.indexOf('obj', resume);
    }

    for (let at = buf.indexOf('trailer'); at >= 0; at = buf.indexOf('trailer', at + 7)) {
      try {
        const dict = new Parser(buf, at + 7).next();
        if (dict instanceof Map) mergeTrailer(dict);
      } catch {
        // Not a trailer, or too damaged to use.
      }
    }
    // Values cached during the scan may have come from an older revision.
    this.cache.clear();
    this.containers.clear();
  }

  private packedNumbers(stream: Stream): number[] {
    const data = this.decode(stream);
    if (!data) return [];
    const p = new Parser(data, 0, false);
    const count = this.number(stream.dict.get('N')) ?? 0;
    const nums: number[] = [];
    for (let i = 0; i < count; i++) {
      const [num, offset] = [p.next(), p.next()];
      if (typeof num !== 'number' || typeof offset !== 'number') break;
      nums.push(num);
    }
    return nums;
  }

  /** All objects in an object stream, by index. */
  private unpack(container: number): Value[] {
    const known = this.containers.get(container);
    if (known) return known;
    const stream = this.object(container);
    const data = stream instanceof Stream ? this.decode(stream) : null;
    if (!(stream instanceof Stream) || !data) throw new PdfError(`object stream ${container} is damaged`);
    const first = this.number(stream.dict.get('First')) ?? 0;
    const count = this.number(stream.dict.get('N')) ?? 0;
    const p = new Parser(data, 0, false);
    const values: Value[] = [];
    for (let i = 0; i < count; i++) {
      const [num, offset] = [p.next(), p.next()];
      if (typeof num !== 'number' || typeof offset !== 'number') break;
      const v = new Parser(data, first + offset).next();
      values.push(v === undefined || v instanceof Keyword ? null : v);
    }
    this.containers.set(container, values);
    return values;
  }

  private findCatalog(): Dict | null {
    const root = this.dict(this.trailer.get('Root'));
    if (root?.has('Pages') || !this.xrefProblem) return root;
    for (const num of this.entries.keys()) {
      const dict = this.dict(this.object(num));
      if (dict && this.name(dict.get('Type')) === 'Catalog') return dict;
    }
    return root;
  }

  private loadPages(): Page[] {
    const pages: Page[] = [];
    const seen = new Set<Dict>();
    const visit = (node: Dict | null, inherited: Dict, depth: number): void => {
      if (!node || seen.has(node) || depth > MAX_DEPTH) return;
      seen.add(node);
      const own: Dict = new Map(inherited);
      for (const key of INHERITED) {
        const v = node.get(key);
        if (v !== undefined) own.set(key, v);
      }
      if (node.has('Kids')) for (const kid of this.array(node.get('Kids'))) visit(this.dict(kid), own, depth + 1);
      else if (!NOT_A_PAGE.has(this.name(node.get('Type')))) pages.push(this.makePage(pages.length + 1, node, own));
    };
    visit(this.dict(this.catalog?.get('Pages')), new Map(), 0);

    if (pages.length === 0 && this.xrefProblem) {
      for (const num of [...this.entries.keys()].sort((a, b) => a - b)) {
        const dict = this.dict(this.object(num));
        if (dict && this.name(dict.get('Type')) === 'Page') visit(dict, new Map(), 0);
      }
    }
    return pages;
  }

  private makePage(number: number, dict: Dict, own: Dict): Page {
    return {
      number,
      dict,
      resources: this.dict(own.get('Resources')),
      mediaBox: this.box(own.get('MediaBox')),
      cropBox: this.box(own.get('CropBox')),
      trimBox: this.box(own.get('TrimBox')),
      bleedBox: this.box(own.get('BleedBox')),
      rotate: (((this.number(own.get('Rotate')) ?? 0) % 360) + 360) % 360,
      userUnit: this.number(dict.get('UserUnit')) ?? 1,
    };
  }

  private box(value: Value | undefined): Box | null {
    const n = this.array(value).map((v) => this.number(v));
    const [a, b, c, d] = n;
    if (n.length !== 4 || a == null || b == null || c == null || d == null) return null;
    const box: Box = [Math.min(a, c), Math.min(b, d), Math.max(a, c), Math.max(b, d)];
    return box[2] > box[0] && box[3] > box[1] ? box : null;
  }

  private unpredict(data: Buffer | null, params: Dict | null): Buffer | null {
    const predictor = this.number(params?.get('Predictor')) ?? 1;
    if (!data || predictor === 1) return data;
    if (predictor < 10) return null;
    const colors = this.number(params?.get('Colors')) ?? 1;
    const bits = this.number(params?.get('BitsPerComponent')) ?? 8;
    const columns = this.number(params?.get('Columns')) ?? 1;
    return pngUnpredict(data, Math.ceil((colors * bits * columns) / 8), Math.max(1, (colors * bits) >> 3));
  }
}

/** Page width and height in points as displayed, after /Rotate and /UserUnit. */
export function boxSize(page: Page, box: Box): [width: number, height: number] {
  const w = (box[2] - box[0]) * page.userUnit;
  const h = (box[3] - box[1]) * page.userUnit;
  return page.rotate % 180 === 90 ? [h, w] : [w, h];
}

function prevOffset(trailer: Dict): number | null {
  const prev = trailer.get('Prev');
  return typeof prev === 'number' ? prev : null;
}

function inflate(data: Buffer): Buffer | null {
  // Z_SYNC_FLUSH keeps whatever could be read from a truncated stream.
  const options = { finishFlush: constants.Z_SYNC_FLUSH, maxOutputLength: MAX_INFLATED };
  try {
    return inflateSync(data, options);
  } catch {
    try {
      return inflateRawSync(data.subarray(2), options); // bad checksum or header
    } catch {
      return null;
    }
  }
}

function pngUnpredict(data: Buffer, rowBytes: number, bpp: number): Buffer | null {
  if (!(rowBytes > 0)) return null;
  const rows = Math.ceil(data.length / (rowBytes + 1));
  const out = Buffer.alloc(rows * rowBytes);
  for (let r = 0; r < rows; r++) {
    const type = data[r * (rowBytes + 1)];
    const row = r * rowBytes;
    for (let i = 0; i < rowBytes; i++) {
      const raw = data[r * (rowBytes + 1) + 1 + i] ?? 0;
      const left = i >= bpp ? out[row + i - bpp]! : 0;
      const up = r > 0 ? out[row + i - rowBytes]! : 0;
      const corner = r > 0 && i >= bpp ? out[row + i - rowBytes - bpp]! : 0;
      let add = 0;
      if (type === 1) add = left;
      else if (type === 2) add = up;
      else if (type === 3) add = (left + up) >> 1;
      else if (type === 4) add = paeth(left, up, corner);
      out[row + i] = raw + add;
    }
  }
  return out;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)];
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function asciiHex(data: Buffer): Buffer {
  const hex = data.toString('latin1').split('>')[0]!.replace(/[^0-9a-f]/gi, '');
  return Buffer.from(hex.length % 2 ? hex + '0' : hex, 'hex');
}

function ascii85(data: Buffer): Buffer {
  const out: number[] = [];
  let group: number[] = [];
  const flush = (): void => {
    const missing = 5 - group.length;
    let n = 0;
    for (let i = 0; i < 5; i++) n = n * 85 + (group[i] ?? 84);
    for (let i = 0; i < 4 - missing; i++) out.push(Math.floor(n / 256 ** (3 - i)) & 0xff);
    group = [];
  };
  let start = 0;
  while (isSpace(data[start])) start++;
  if (data[start] === 0x3c && data[start + 1] === 0x7e) start += 2;
  for (let i = start; i < data.length; i++) {
    const c = data[i]!;
    if (c === 0x7e) break;
    if (c === 0x7a && group.length === 0) out.push(0, 0, 0, 0);
    else if (c >= 33 && c <= 117) {
      group.push(c - 33);
      if (group.length === 5) flush();
    }
  }
  if (group.length > 1) flush();
  return Buffer.from(out);
}
