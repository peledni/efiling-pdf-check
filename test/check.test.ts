import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { checkPdf, type CheckOptions, type Report } from '../src/check.js';
import { run } from '../src/run.js';
import { FONT, samplePdf, type SampleOptions } from './build.js';

const LETTER: [number, number] = [612, 792];
const PDFA = '<x pdfaid:part="2" pdfaid:conformance="B"/>';

/** A Letter document marked as PDF/A, so a clean file has no findings at all. */
const sample = (pdf: SampleOptions = {}): Buffer =>
  samplePdf({
    pages: 4,
    size: LETTER,
    ...pdf,
    catalog: `/Metadata 900 0 R ${pdf.catalog ?? ''}`,
    extra: { 900: { dict: '/Type /Metadata', data: PDFA }, ...pdf.extra },
  });
const check = (pdf: SampleOptions = {}, options: CheckOptions = {}): Report => checkPdf(sample(pdf), options);
const codes = (report: Report): string[] => report.findings.map((f) => `${f.level}:${f.code}`);

describe('checkPdf', () => {
  it('passes a clean Letter file', () => {
    for (const xref of ['table', 'packed'] as const) {
      const r = check({ xref });
      assert.deepEqual(r.findings, []);
      assert.equal(r.passed, true);
      assert.equal(r.pdfa, 'PDF/A-2b');
      assert.equal(r.pageSizes[0]?.paper, 'letter');
    }
  });

  it('applies the size limit of the jurisdiction', () => {
    assert.deepEqual(
      (['pacer', 'state', 'ny', 'ca'] as const).map((jurisdiction) => check({}, { jurisdiction }).maxMb),
      [50, 25, 35, 25],
    );
    const pdf = sample({ extra: { 901: { dict: '', data: Buffer.alloc(26 * 1024 * 1024) } } });
    assert.deepEqual(codes(checkPdf(pdf)), []);
    assert.deepEqual(codes(checkPdf(pdf, { jurisdiction: 'ca' })), ['error:file-size']);
    assert.deepEqual(codes(checkPdf(pdf, { jurisdiction: 'ca', maxMb: 30 })), []);
  });

  it('stops at encryption', () => {
    assert.deepEqual(codes(check({ trailer: '/Encrypt << /Filter /Standard >>' })), ['error:encryption']);
  });

  it('accepts Letter and Legal with some tolerance', () => {
    assert.deepEqual(codes(check({ size: [612, 1008] })), []);
    assert.deepEqual(codes(check({ size: [609, 795] })), []);
    assert.deepEqual(codes(check({ size: [595, 842] })), ['error:page-size']);
    assert.deepEqual(codes(check({ size: [612, 797] })), ['error:page-size']);
  });

  it('warns about mixed sizes and orientations', () => {
    const r = check({ page: { 2: '/Rotate 90', 4: '/MediaBox [0 0 612 1008]' } });
    assert.deepEqual(codes(r), ['warn:mixed-sizes']);
    assert.match(r.findings[0]!.message, /Letter on pages 1, 3; Letter landscape on page 2; Legal on page 4/);
  });

  it('uses the CropBox, which is what gets printed', () => {
    assert.deepEqual(codes(check({ size: [700, 900], allPages: '/CropBox [44 54 656 846]' })), []);
  });

  it('flags form fields and XFA', () => {
    const field = { 1000: '<< /Subtype /Widget /FT /Tx >>' };
    assert.deepEqual(codes(check({ catalog: '/AcroForm << /Fields [] >>' })), []);
    assert.deepEqual(codes(check({ catalog: '/AcroForm << /Fields [1000 0 R] >>', extra: field })), ['warn:form']);
    assert.deepEqual(codes(check({ catalog: '/AcroForm << /Fields [] /XFA (x) >>' })), ['error:xfa']);
  });

  it('flags scripts and actions wherever they are', () => {
    const names = '/Names << /JavaScript << /Names [(a) << /S /JavaScript /JS (x) >>] >> >>';
    assert.deepEqual(codes(check({ catalog: names })), ['error:javascript']);
    const link = '/Annots [<< /Subtype /Link /A << /S /Launch /F (a.exe) >> >>]';
    assert.deepEqual(codes(check({ page: { 2: link } })), ['error:launch']);
    assert.deepEqual(codes(check({ page: { 2: '/AA << /O << /S /Named /N /Print >> >>' } })), ['error:actions']);
    assert.deepEqual(codes(check({ catalog: '/OpenAction << /S /JavaScript /JS (x) >>' })), [
      'error:javascript',
      'error:open-action',
    ]);
  });

  it('does not treat an initial view as an action', () => {
    assert.deepEqual(codes(check({ catalog: '/OpenAction [10 0 R /Fit]' })), ['info:open-view']);
    assert.deepEqual(codes(check({ catalog: '/OpenAction << /S /GoTo /D [10 0 R /Fit] >>' })), ['info:open-view']);
  });

  it('flags markup but not links', () => {
    const annots = (...types: string[]): SampleOptions => ({
      page: { 3: `/Annots [${types.map((t) => `<< /Subtype /${t} >>`).join(' ')}]` },
    });
    assert.deepEqual(codes(check(annots('Link'))), []);
    const r = check(annots('Highlight', 'Text', 'Popup', 'Highlight', 'Link'));
    assert.deepEqual(codes(r), ['warn:annotations']);
    assert.match(r.findings[0]!.message, /\(2 Highlight, 1 Text\) on page 3/);
    assert.deepEqual(codes(check(annots('Redact'))), ['error:redaction']);
    assert.deepEqual(codes(check(annots('FileAttachment'))), ['error:attached-files']);
  });

  it('flags attachments and portfolios', () => {
    assert.deepEqual(codes(check({ catalog: '/Names << /EmbeddedFiles << /Names [(a) << >>] >> >>' })), [
      'error:embedded-files',
    ]);
    assert.deepEqual(codes(check({ catalog: '/Names << /EmbeddedFiles << /Names [] >> >>' })), []);
    assert.deepEqual(codes(check({ catalog: '/Collection << /View /D >>' })), ['error:portfolio']);
  });

  it('warns about fonts that are not embedded', () => {
    const r = check({
      resources: '/Font << /F1 5 0 R /F2 1000 0 R >>',
      extra: { 1000: '<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman >>' },
    });
    assert.deepEqual(codes(r), ['warn:fonts']);
    assert.match(r.findings[0]!.message, /: Times-Roman$/);
  });

  it('reads PDF/A claims in element form and reports when missing', () => {
    const xmp = '<pdfaid:part>1</pdfaid:part><pdfaid:conformance>A</pdfaid:conformance>';
    assert.equal(check({ extra: { 900: { dict: '', data: xmp, flate: true } } }).pdfa, 'PDF/A-1a');
    assert.deepEqual(codes(check({ extra: { 900: { dict: '', data: '<x/>' } } })), ['info:pdfa']);
  });

  it('reports damaged files', () => {
    const pdf = sample();
    assert.deepEqual(codes(checkPdf(pdf.subarray(0, pdf.indexOf('xref\n')))), ['error:eof', 'warn:xref']);
    assert.deepEqual(codes(checkPdf(Buffer.from('hello'))), ['error:header', 'error:eof', 'error:pages']);
  });
});

describe('searchable text', () => {
  const resources = `${FONT} /XObject << /Im 1000 0 R /Fm 1001 0 R /Loop 1002 0 R >>`;
  const extra = {
    1000: { dict: '/Subtype /Image /Width 9 /Height 9 /Filter /DCTDecode', data: 'jpeg' },
    1001: { dict: '/Subtype /Form', data: 'BT /F1 9 Tf (OCR layer) Tj ET', flate: true },
    1002: { dict: '/Subtype /Form', data: '/Loop Do' },
  };
  const scanned = (contents: Record<number, string>): number[] => check({ resources, extra, contents }).scannedPages;

  it('finds pages that only draw an image', () => {
    const r = check({ resources, extra, contents: { 2: 'q 612 0 0 792 0 0 cm /Im Do Q', 3: '/Im Do BT ET' } });
    assert.deepEqual(codes(r), ['warn:not-searchable']);
    assert.deepEqual(r.scannedPages, [2, 3]);
  });

  it('accepts text next to the image or inside a form', () => {
    assert.deepEqual(scanned({ 1: '/Im Do BT 3 Tr (hidden) Tj ET', 2: '/Im Do /Fm Do', 3: "/Im Do BT (x) ' ET" }), []);
  });

  it('ignores blank pages and unused images', () => {
    assert.deepEqual(scanned({ 1: '', 2: '0 0 10 10 re f', 3: '/Loop Do' }), []);
  });

  it('handles inline images and text that looks like an operator', () => {
    assert.deepEqual(scanned({ 1: 'BI /W 2 /H 2 ID \x00(Tj\xff) EI Q', 2: '/Im Do (a) pop % (x) Tj' }), [1, 2]);
  });

  it('stays quiet when the content cannot be decoded', () => {
    const page = { 1: '/Contents [1003 0 R 1004 0 R]' };
    const more = { ...extra, 1003: { dict: '', data: '/Im Do' }, 1004: { dict: '/Filter /LZWDecode', data: 'x' } };
    assert.deepEqual(check({ resources, extra: more, page }).scannedPages, []);
  });
});

describe('run', () => {
  let dir: string;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'efiling-'));
    await writeFile(join(dir, 'good.pdf'), sample());
    await writeFile(join(dir, 'a4.pdf'), sample({ size: [595, 842] }));
  });
  after(() => rm(dir, { recursive: true, force: true }));

  const cli = async (...args: string[]): Promise<{ code: number; out: string; err: string }> => {
    let out = '';
    let err = '';
    const code = await run(args, { out: (s) => (out += s), err: (s) => (err += s), color: false });
    return { code, out, err };
  };

  it('returns 0 for a clean file and 1 for errors', async () => {
    const good = await cli(join(dir, 'good.pdf'));
    assert.equal(good.code, 0);
    assert.match(good.out, /PASS {2}0 errors, 0 warnings/);
    const bad = await cli(join(dir, 'a4.pdf'));
    assert.equal(bad.code, 1);
    assert.match(bad.out, /not Letter or Legal: 8\.264 x 11\.694 in on pages 1-4/);
  });

  it('honours --max-mb', async () => {
    const { code, out } = await cli(join(dir, 'good.pdf'), '--max-mb', '0.0001');
    assert.equal(code, 1);
    assert.match(out, /over the 0\.0001 MB limit/);
  });

  it('prints JSON', async () => {
    const { out } = await cli(join(dir, 'good.pdf'), '--json', '--jurisdiction', 'NY');
    const report = JSON.parse(out);
    assert.equal(report.jurisdiction, 'ny');
    assert.equal(report.maxMb, 35);
    assert.equal(report.passed, true);
  });

  it('returns 2 for bad usage and unreadable files', async () => {
    const file = join(dir, 'good.pdf');
    const calls = [
      [],
      [file, file],
      [file, '--nope'],
      [file, '--jurisdiction', 'mars'],
      [file, '--max-mb', '-1'],
      [file, '--max-mb', '0'],
      [join(dir, 'missing.pdf')],
      [dir],
    ];
    for (const args of calls) {
      const { code, err } = await cli(...args);
      assert.equal(code, 2, args.join(' '));
      assert.notEqual(err, '');
    }
  });
});
