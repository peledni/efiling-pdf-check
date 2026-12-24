import { readContent } from './content.js';
import { boxSize, PdfDocument, type Page } from './pdf.js';
import { listFonts, pageResources, type FontInfo } from './resources.js';
import { fileSize, nameList, pageList, plural, round, type Finding } from './util.js';

export type Jurisdiction = 'pacer' | 'state' | 'ny' | 'ca';

/** Default size limits in MB. Individual courts set their own, hence --max-mb. */
export const JURISDICTIONS: Record<Jurisdiction, { label: string; maxMb: number }> = {
  pacer: { label: 'PACER (federal CM/ECF)', maxMb: 50 },
  state: { label: 'State court', maxMb: 25 },
  ny: { label: 'New York', maxMb: 35 },
  ca: { label: 'California', maxMb: 25 },
};

export interface CheckOptions {
  jurisdiction?: Jurisdiction;
  maxMb?: number;
}

export type Paper = 'letter' | 'legal' | 'other';

export interface PageSize {
  paper: Paper;
  landscape: boolean;
  /** Points, 72 to the inch. */
  points: [number, number];
  inches: [number, number];
  pages: number[];
}

export interface Report {
  jurisdiction: Jurisdiction;
  sizeBytes: number;
  maxMb: number;
  version: string | null;
  encrypted: boolean;
  pageCount: number;
  pageSizes: PageSize[];
  fonts: FontInfo[];
  /** Conformance claimed in the metadata, such as "PDF/A-2b". Not validated. */
  pdfa: string | null;
  /** Pages with images but no text. */
  scannedPages: number[];
  findings: Finding[];
  passed: boolean;
}

const MB = 1024 * 1024;
const TOLERANCE = 4;

export function checkPdf(buf: Buffer, options: CheckOptions = {}): Report {
  const jurisdiction = options.jurisdiction ?? 'pacer';
  const maxMb = options.maxMb ?? JURISDICTIONS[jurisdiction].maxMb;
  const doc = new PdfDocument(buf);
  const findings: Finding[] = [];
  const add = (level: Finding['level'], code: string, message: string, fix: string): void => {
    findings.push({ level, code, message, fix });
  };
  const report: Report = {
    jurisdiction,
    sizeBytes: buf.length,
    maxMb,
    version: doc.version,
    encrypted: doc.encrypted,
    pageCount: doc.pages.length,
    pageSizes: groupSizes(doc.pages),
    fonts: [],
    pdfa: null,
    scannedPages: [],
    findings,
    passed: false,
  };
  const finish = (): Report => {
    report.passed = !findings.some((f) => f.level === 'error');
    return report;
  };

  if (!doc.version) {
    add('error', 'header', 'no %PDF header, this may not be a PDF', 'Export the document again as PDF.');
  } else if (doc.headerOffset > 0) {
    add('warn', 'header', `${doc.headerOffset} bytes of junk before the %PDF header`, 'Save the file again as PDF.');
  }
  if (!doc.hasEof) {
    add('error', 'eof', 'no %%EOF marker, the file looks cut off', 'Export or download the file again.');
  }
  if (buf.length > maxMb * MB) {
    add(
      'error',
      'file-size',
      `${fileSize(buf.length)} is over the ${maxMb} MB limit`,
      'Scan at 300 DPI in black and white, compress images, or split the filing into parts.',
    );
  }
  if (doc.encrypted) {
    add(
      'error',
      'encryption',
      'the PDF is encrypted or restricted, so the remaining checks were skipped',
      'Remove the password and all permission restrictions, then run this again.',
    );
    return finish();
  }
  if (doc.version && doc.xrefProblem) {
    add('warn', 'xref', `damaged cross-reference table: ${doc.xrefProblem}`, 'Save or print the file to a new PDF.');
  }
  if (doc.pages.length === 0) {
    add('error', 'pages', 'no pages found', 'Export the document again as PDF.');
    return finish();
  }

  checkSizes();
  checkForms();
  checkActions();
  checkAnnotations();
  checkAttachments();
  checkFonts();
  checkText();

  report.pdfa = pdfaClaim(doc);
  if (!report.pdfa) {
    add('info', 'pdfa', 'not marked as PDF/A', 'Many courts recommend or require PDF/A. Export as PDF/A if yours does.');
  }
  if (doc.unreadable.size > 0) {
    add('warn', 'objects', `${plural(doc.unreadable.size, 'object')} could not be read`, 'Print the file to a new PDF.');
  }
  return finish();

  function checkSizes(): void {
    const sized = new Set(report.pageSizes.flatMap((s) => s.pages));
    const boxless = doc.pages.filter((p) => !sized.has(p.number)).map((p) => p.number);
    if (boxless.length > 0) {
      add('error', 'media-box', `no valid page size on ${pageList(boxless)}`, 'Print the file to a new PDF.');
    }
    const other = report.pageSizes.filter((s) => s.paper === 'other');
    if (other.length > 0) {
      const sizes = other.map((s) => `${s.inches.join(' x ')} in on ${pageList(s.pages)}`).join('; ');
      add('error', 'page-size', `not Letter or Legal: ${sizes}`, 'Print to PDF with the paper size set to 8.5 x 11 in.');
    }
    if (report.pageSizes.length > 1) {
      const sizes = report.pageSizes.map((s) => `${describeSize(s)} on ${pageList(s.pages)}`).join('; ');
      add(
        'warn',
        'mixed-sizes',
        `page sizes or orientations differ: ${sizes}`,
        'Use one size and orientation where you can, or file odd pages as a separate exhibit.',
      );
    }
  }

  function checkForms(): void {
    const form = doc.dict(doc.catalog?.get('AcroForm'));
    if (doc.get(form, 'XFA') !== null) {
      add('error', 'xfa', 'XFA form, most viewers cannot show it', 'Print the form to a new PDF.');
    }
    const fields = doc.array(form?.get('Fields')).length;
    if (fields > 0) {
      add('warn', 'form', `${plural(fields, 'form field')} still fillable`, 'Flatten the form, or print it to a new PDF.');
    }
  }

  function checkActions(): void {
    let script = false;
    let launch = false;
    let triggers = false;
    doc.walk((dict) => {
      const action = doc.name(dict.get('S'));
      if (dict.has('JS') || dict.has('JavaScript') || action === 'JavaScript') script = true;
      if (action === 'Launch') launch = true;
      if ((doc.dict(dict.get('AA'))?.size ?? 0) > 0) triggers = true;
    });
    const fix = 'Print the file to a new PDF, which drops all actions.';
    if (script) add('error', 'javascript', 'embedded JavaScript', fix);
    if (launch) add('error', 'launch', 'an action that launches a program or file', fix);
    if (triggers) add('error', 'actions', 'automatic actions (/AA) on the document, a page or a field', fix);

    const open = doc.get(doc.catalog, 'OpenAction');
    if (open === null) return;
    // Word processors often store the opening page and zoom here, which runs nothing.
    const isView = Array.isArray(open) || (open instanceof Map && doc.name(open.get('S')) === 'GoTo');
    if (isView) add('info', 'open-view', 'sets the page or zoom shown on opening', 'Harmless in most courts.');
    else add('error', 'open-action', 'runs an action when opened (/OpenAction)', fix);
  }

  function checkAnnotations(): void {
    const byType = new Map<string, number[]>();
    for (const page of doc.pages) {
      for (const annot of doc.array(page.dict.get('Annots'))) {
        const type = doc.name(doc.dict(annot)?.get('Subtype')) ?? 'unknown';
        byType.set(type, [...(byType.get(type) ?? []), page.number]);
      }
    }
    const redact = byType.get('Redact');
    if (redact) {
      add(
        'error',
        'redaction',
        `redactions marked but not applied on ${pageList(unique(redact))}`,
        'The text underneath is still in the file. Apply the redactions and save.',
      );
    }
    const files = byType.get('FileAttachment');
    if (files) {
      add('error', 'attached-files', `files attached to ${pageList(unique(files))}`, 'Remove them and file them separately.');
    }
    // Links are fine, widgets are form fields, and a popup only belongs to another comment.
    for (const type of ['Redact', 'FileAttachment', 'Link', 'Widget', 'Popup']) byType.delete(type);
    if (byType.size > 0) {
      const counts = [...byType].map(([type, pages]) => `${pages.length} ${type}`).join(', ');
      add(
        'warn',
        'annotations',
        `comments or markup (${counts}) on ${pageList(unique([...byType.values()].flat()))}`,
        'Delete comments, or flatten the ones that should stay visible.',
      );
    }
  }

  function checkAttachments(): void {
    if (doc.dict(doc.catalog?.get('Collection'))) {
      add('error', 'portfolio', 'PDF portfolio', 'Combine the files into one ordinary PDF.');
    }
    const tree = doc.dict(doc.dict(doc.catalog?.get('Names'))?.get('EmbeddedFiles'));
    if (doc.array(tree?.get('Names')).length + doc.array(tree?.get('Kids')).length > 0) {
      add('error', 'embedded-files', 'embedded file attachments', 'Remove them and file them separately.');
    }
  }

  function checkFonts(): void {
    report.fonts = listFonts(doc, new Map(doc.pages.map((page) => [page, pageResources(doc, page)])));
    const missing = report.fonts.filter((f) => !f.embedded);
    if (missing.length > 0) {
      add(
        'warn',
        'fonts',
        `fonts not embedded: ${nameList(missing.map((f) => f.name))}`,
        'Turn on font embedding when exporting. PDF/A does this for you.',
      );
    }
  }

  function checkText(): void {
    for (const page of doc.pages) {
      const { text, image, complete } = readContent(doc, page);
      if (image && !text && complete) report.scannedPages.push(page.number);
    }
    if (report.scannedPages.length > 0) {
      add(
        'warn',
        'not-searchable',
        `image without searchable text on ${pageList(report.scannedPages)}`,
        'Run OCR so the text can be searched.',
      );
    }
  }
}

const unique = (pages: number[]): number[] => [...new Set(pages)].sort((a, b) => a - b);

const PAPER_LABEL: Record<Paper, string> = { letter: 'Letter', legal: 'Legal', other: '' };

export function describeSize(size: PageSize): string {
  const name = PAPER_LABEL[size.paper] || `${size.inches.join(' x ')} in`;
  return size.landscape ? `${name} landscape` : name;
}

/** Pages grouped by paper and orientation, most common first. */
function groupSizes(pages: Page[]): PageSize[] {
  const groups: PageSize[] = [];
  for (const page of pages) {
    const box = page.cropBox ?? page.mediaBox;
    if (!box) continue;
    const [w, h] = boxSize(page, box);
    const paper = paperOf(Math.min(w, h), Math.max(w, h));
    const landscape = w > h;
    const group = groups.find(
      (g) =>
        g.paper === paper &&
        g.landscape === landscape &&
        (paper !== 'other' || (within(g.points[0], w) && within(g.points[1], h))),
    );
    if (group) {
      group.pages.push(page.number);
      continue;
    }
    groups.push({
      paper,
      landscape,
      points: [round(w), round(h)],
      inches: [round(w / 72), round(h / 72)],
      pages: [page.number],
    });
  }
  return groups.sort((a, b) => b.pages.length - a.pages.length);
}

const within = (a: number, b: number): boolean => Math.abs(a - b) <= TOLERANCE;

function paperOf(short: number, long: number): Paper {
  if (!within(short, 612)) return 'other';
  return within(long, 792) ? 'letter' : within(long, 1008) ? 'legal' : 'other';
}

function pdfaClaim(doc: PdfDocument): string | null {
  const xmp = doc.xmp();
  // XMP allows both <pdfaid:part>2</pdfaid:part> and pdfaid:part="2".
  const read = (key: string): string | undefined =>
    new RegExp(`pdfaid:${key}(?:\\s*=\\s*["']|>)\\s*(\\w+)`).exec(xmp)?.[1];
  const part = read('part');
  return part ? `PDF/A-${part}${(read('conformance') ?? '').toLowerCase()}` : null;
}
