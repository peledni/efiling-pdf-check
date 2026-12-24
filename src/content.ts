import { Keyword, Name, Parser, Stream, type Dict, type Page, type PdfDocument, type Value } from './pdf.js';

export interface PageContent {
  text: boolean;
  image: boolean;
  /** False when part of the content could not be decoded, so "no text" is not certain. */
  complete: boolean;
}

const SHOW_TEXT = new Set(['Tj', 'TJ', "'", '"']);
const MAX_FORM_DEPTH = 12;

/** Looks for text and images that a page really draws, following form XObjects. */
export function readContent(doc: PdfDocument, page: Page): PageContent {
  const found: PageContent = { text: false, image: false, complete: true };
  const contents = doc.get(page.dict, 'Contents');
  const parts: Buffer[] = [];
  for (const item of Array.isArray(contents) ? contents : [contents]) {
    const stream = doc.resolve(item);
    if (!(stream instanceof Stream)) continue;
    const data = doc.decode(stream);
    if (data) parts.push(data, Buffer.from('\n'));
    else found.complete = false;
  }
  scan(doc, Buffer.concat(parts), page.resources, found, new Set());
  return found;
}

/** Stops at the first text, since nothing else matters after that. */
function scan(doc: PdfDocument, data: Buffer, resources: Dict | null, found: PageContent, open: Set<Stream>): void {
  const parser = new Parser(data, 0, false);
  let operand: Value = null;
  try {
    while (!found.text) {
      const token = parser.next();
      if (token === undefined) return;
      if (!(token instanceof Keyword)) {
        operand = token;
      } else if (SHOW_TEXT.has(token.word)) {
        found.text = true;
      } else if (token.word === 'ID') {
        found.image = true;
        skipInlineImage(parser);
      } else if (token.word === 'Do' && operand instanceof Name) {
        const object = doc.get(doc.dict(resources?.get('XObject')), operand.name);
        if (object instanceof Stream) draw(doc, object, resources, found, open);
      }
    }
  } catch {
    found.complete = false;
  }
}

function draw(doc: PdfDocument, object: Stream, outer: Dict | null, found: PageContent, open: Set<Stream>): void {
  if (doc.name(object.dict.get('Subtype')) === 'Image') {
    found.image = true;
    return;
  }
  if (open.has(object) || open.size >= MAX_FORM_DEPTH) return;
  const data = doc.decode(object);
  if (!data) {
    found.complete = false;
    return;
  }
  open.add(object);
  scan(doc, data, doc.dict(object.dict.get('Resources')) ?? outer, found, open);
  open.delete(object);
}

/** Moves past the binary data between ID and EI. */
function skipInlineImage(parser: Parser): void {
  const space = (i: number): boolean => i >= parser.buf.length || /\s/.test(String.fromCharCode(parser.buf[i]!));
  for (let at = parser.buf.indexOf('EI', parser.pos); at >= 0; at = parser.buf.indexOf('EI', at + 1)) {
    if (space(at - 1) && space(at + 2)) {
      parser.pos = at + 2;
      return;
    }
  }
  parser.pos = parser.buf.length;
}
