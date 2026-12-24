import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { boxSize, Keyword, Name, Parser, PdfDocument, PdfString, Ref, Stream } from '../src/pdf.js';
import { samplePdf, writePdf } from './build.js';

const parse = (source: string): unknown => new Parser(Buffer.from(source, 'latin1')).next();
const replace = (pdf: Buffer, from: string, to: string): Buffer =>
  Buffer.from(pdf.toString('latin1').replace(from, to), 'latin1');

describe('Parser', () => {
  it('reads numbers, names and references', () => {
    assert.deepEqual(parse('[1 -2.5 .5 0 3 0 R 4 0 /A#20B true null]'), [
      1,
      -2.5,
      0.5,
      0,
      new Ref(3, 0),
      4,
      0,
      new Name('A B'),
      true,
      null,
    ]);
  });

  it('reads strings with escapes and nested parentheses', () => {
    const text = (s: string): string => (parse(s) as PdfString).bytes.toString('latin1');
    assert.equal(text('(a (b) \\) \\101 \\\nc)'), 'a (b) ) A c');
    assert.equal(text('<48 65 6C6C 7>'), 'Hellp');
  });

  it('skips comments and reads nested dictionaries', () => {
    const dict = parse('% note\n<</A<</B[1]>>/C(x)>>') as Map<string, unknown>;
    assert.deepEqual([...dict.keys()], ['A', 'C']);
    assert.deepEqual((dict.get('A') as Map<string, unknown>).get('B'), [1]);
  });

  it('returns operators as keywords and undefined at the end', () => {
    const p = new Parser(Buffer.from("BT ' T*"), 0, false);
    const words = [p.next(), p.next(), p.next()].map((k) => (k as Keyword).word);
    assert.deepEqual(words, ['BT', "'", 'T*']);
    assert.equal(p.next(), undefined);
  });

  it('refuses unterminated and absurdly nested input', () => {
    assert.throws(() => parse('<< /A 1'));
    assert.throws(() => parse('(abc'));
    assert.throws(() => parse('['.repeat(5000)));
  });
});

describe('PdfDocument', () => {
  for (const xref of ['table', 'packed'] as const) {
    it(`reads a file with a ${xref} cross-reference`, () => {
      const doc = new PdfDocument(samplePdf({ pages: 3, xref }));
      assert.equal(doc.version, '1.7');
      assert.equal(doc.xrefProblem, null);
      assert.equal(doc.pages.length, 3);
      assert.deepEqual(doc.pages[2]?.mediaBox, [0, 0, 432, 648]);
      assert.ok(doc.pages[0]?.resources?.has('Font'));
    });

    it(`rebuilds a ${xref} file when startxref is wrong`, () => {
      const pdf = samplePdf({ pages: 3, xref }).toString('latin1');
      const doc = new PdfDocument(Buffer.from(pdf.replace(/startxref\n\d+/, 'startxref\n7'), 'latin1'));
      assert.ok(doc.xrefProblem);
      assert.equal(doc.pages.length, 3);
      assert.ok(doc.pages[0]?.resources?.has('Font'));
    });
  }

  it('rebuilds when offsets have shifted', () => {
    const pdf = replace(samplePdf({ pages: 2 }), '/Type /Catalog', '/Type  /Catalog /Lang (en)');
    const doc = new PdfDocument(pdf);
    assert.match(doc.xrefProblem ?? '', /not at its listed offset|startxref/);
    assert.equal(doc.pages.length, 2);
  });

  it('finds pages in a truncated file', () => {
    const pdf = samplePdf({ pages: 4 });
    const doc = new PdfDocument(pdf.subarray(0, pdf.indexOf('xref\n')));
    assert.equal(doc.hasEof, false);
    assert.equal(doc.pages.length, 4);
  });

  it('accepts junk before the header', () => {
    const doc = new PdfDocument(Buffer.concat([Buffer.from('junk\n'), samplePdf({ pages: 2 })]));
    assert.equal(doc.headerOffset, 5);
    assert.equal(doc.xrefProblem, null);
    assert.equal(doc.pages.length, 2);
  });

  it('prefers the newest revision of an object', () => {
    const base = samplePdf({ pages: 2 });
    const prev = /startxref\n(\d+)/.exec(base.toString('latin1'))![1];
    const update = '2 0 obj\n<< /Type /Pages /Count 1 /Kids [10 0 R] /MediaBox [0 0 100 200] >>\nendobj\n';
    const xref = `xref\n2 1\n${String(base.length).padStart(10, '0')} 00000 n \n`;
    const tail = `trailer\n<< /Size 12 /Root 1 0 R /Prev ${prev} >>\nstartxref\n${base.length + update.length}\n%%EOF\n`;
    const pdf = Buffer.concat([base, Buffer.from(update + xref + tail)]);
    for (const file of [pdf, replace(pdf, 'xref\n2 1', 'xxxx\n2 1')]) {
      const doc = new PdfDocument(file);
      assert.equal(doc.pages.length, 1);
      assert.deepEqual(doc.pages[0]?.mediaBox, [0, 0, 100, 200]);
    }
  });

  it('survives cycles in the page tree and in references', () => {
    const doc = new PdfDocument(
      writePdf(
        new Map([
          [1, '<< /Type /Catalog /Pages 2 0 R /Loop 4 0 R >>'],
          [2, '<< /Type /Pages /Kids [2 0 R 3 0 R 3 0 R] >>'],
          [3, '<< /Type /Page /MediaBox [0 0 10 10] >>'],
          [4, '4 0 R'],
        ]),
      ),
    );
    assert.equal(doc.pages.length, 1);
    assert.equal(doc.get(doc.catalog, 'Loop'), null);
  });

  it('applies rotation, user units and flipped boxes', () => {
    const doc = new PdfDocument(
      samplePdf({ pages: 1, page: { 1: '/MediaBox [200 100 0 0] /Rotate -90 /UserUnit 2' } }),
    );
    const page = doc.pages[0]!;
    assert.deepEqual(boxSize(page, page.mediaBox!), [200, 400]);
  });

  it('decodes filter chains and rejects image codecs', () => {
    const doc = new PdfDocument(samplePdf({ pages: 1 }));
    const decode = (filter: string, data: string): string | undefined =>
      doc.decode(new Stream(parse(`<< /Filter ${filter} >>`) as never, Buffer.from(data, 'latin1')))?.toString();
    assert.equal(decode('[/ASCIIHexDecode /ASCII85Decode]', '38 37 63 55 52 44 5D 6A 37 7E 3E>'), 'Hello w');
    assert.equal(decode('/DCTDecode', 'x'), undefined);
    assert.equal(decode('/FlateDecode', 'not zlib'), undefined);
  });

  it('does not throw on garbage', () => {
    for (const junk of ['', 'hello', '%PDF-1.4', 'trailer << /Root 1 0 R', '1 0 obj << /Type /Catalog /Pages 1 0 R >>']) {
      assert.equal(new PdfDocument(Buffer.from(junk)).pages.length, 0, junk);
    }
    const pdf = samplePdf({ pages: 3, xref: 'packed' });
    for (let i = 0; i < pdf.length; i += 7) {
      const copy = Buffer.from(pdf);
      copy[i] = copy[i]! ^ 0x55;
      assert.doesNotThrow(() => new PdfDocument(copy));
      assert.doesNotThrow(() => new PdfDocument(pdf.subarray(0, i)));
    }
  });
});
