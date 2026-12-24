import { Stream, type Dict, type Page, type PdfDocument, type Value } from './pdf.js';

export interface PageResources {
  fonts: Set<Dict>;
  images: Set<Stream>;
  graphicsStates: Set<Dict>;
}

export interface FontInfo {
  name: string;
  type: string;
  embedded: boolean;
  /** One of the 14 fonts every PDF viewer is expected to supply itself. */
  standard14: boolean;
  pages: number[];
}

const STANDARD_14 = new Set([
  'Courier',
  'Courier-Bold',
  'Courier-Oblique',
  'Courier-BoldOblique',
  'Helvetica',
  'Helvetica-Bold',
  'Helvetica-Oblique',
  'Helvetica-BoldOblique',
  'Times-Roman',
  'Times-Bold',
  'Times-Italic',
  'Times-BoldItalic',
  'Symbol',
  'ZapfDingbats',
]);

/** Everything a page can draw with, including resources nested in forms, patterns and annotations. */
export function pageResources(doc: PdfDocument, page: Page): PageResources {
  const found: PageResources = { fonts: new Set(), images: new Set(), graphicsStates: new Set() };
  const seen = new Set<Dict>();
  const queue: (Dict | null)[] = [page.resources];
  const entries = (resources: Dict, key: string): Value[] => [...(doc.dict(resources.get(key))?.values() ?? [])];

  for (const annot of doc.array(page.dict.get('Annots'))) {
    const normal = doc.get(doc.dict(doc.dict(annot)?.get('AP')), 'N');
    const looks = normal instanceof Map ? [...normal.values()] : [normal];
    for (const look of looks) queue.push(doc.dict(doc.dict(look)?.get('Resources')));
  }

  while (queue.length > 0) {
    const resources = queue.pop();
    if (!resources || seen.has(resources)) continue;
    seen.add(resources);
    for (const v of entries(resources, 'Font')) {
      const font = doc.dict(v);
      if (!font) continue;
      found.fonts.add(font);
      queue.push(doc.dict(font.get('Resources'))); // Type 3 fonts carry their own
    }
    for (const v of entries(resources, 'XObject')) {
      const object = doc.resolve(v);
      if (!(object instanceof Stream)) continue;
      if (doc.name(object.dict.get('Subtype')) === 'Image') found.images.add(object);
      else queue.push(doc.dict(object.dict.get('Resources')));
    }
    for (const v of entries(resources, 'Pattern')) queue.push(doc.dict(doc.dict(v)?.get('Resources')));
    for (const v of entries(resources, 'ExtGState')) {
      const state = doc.dict(v);
      if (state) found.graphicsStates.add(state);
    }
  }
  return found;
}

/** Fonts by name, with the pages that reference them. */
export function listFonts(doc: PdfDocument, resources: Map<Page, PageResources>): FontInfo[] {
  const fonts = new Map<string, FontInfo>();
  for (const [page, { fonts: dicts }] of resources) {
    for (const dict of dicts) {
      const info = describeFont(doc, dict);
      const key = `${info.name}|${info.type}|${info.embedded}`;
      const known = fonts.get(key) ?? { ...info, pages: [] };
      if (known.pages.at(-1) !== page.number) known.pages.push(page.number);
      fonts.set(key, known);
    }
  }
  return [...fonts.values()];
}

function describeFont(doc: PdfDocument, font: Dict): Omit<FontInfo, 'pages'> {
  const type = doc.name(font.get('Subtype')) ?? 'unknown';
  const name = (doc.name(font.get('BaseFont')) ?? doc.name(font.get('Name')) ?? 'unnamed').replace(/^[A-Z]{6}\+/, '');
  // Composite fonts keep the descriptor on their single descendant.
  const holder = type === 'Type0' ? doc.dict(doc.array(font.get('DescendantFonts'))[0]) : font;
  const descriptor = doc.dict(holder?.get('FontDescriptor'));
  const embedded =
    type === 'Type3' || // glyphs are drawn by the PDF itself
    ['FontFile', 'FontFile2', 'FontFile3'].some((key) => doc.get(descriptor, key) instanceof Stream);
  return { name, type, embedded, standard14: STANDARD_14.has(name) };
}
