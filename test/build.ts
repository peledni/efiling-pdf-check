import { deflateSync } from 'node:zlib';

/** An object body: PDF source, or a stream with its extra dictionary entries. */
export type Body = string | { dict: string; data: string | Buffer; flate?: boolean };

export interface BuildOptions {
  /** `packed` puts plain objects in an object stream and writes a cross-reference stream. */
  xref?: 'table' | 'packed';
  trailer?: string;
}

function serialize(body: Body): Buffer {
  if (typeof body === 'string') return Buffer.from(body, 'latin1');
  const raw = Buffer.from(body.data as string, 'latin1');
  const data = body.flate ? deflateSync(raw) : raw;
  const filter = body.flate ? '/Filter /FlateDecode ' : '';
  return Buffer.concat([
    Buffer.from(`<< ${body.dict} ${filter}/Length ${data.length} >>\nstream\n`, 'latin1'),
    data,
    Buffer.from('\nendstream'),
  ]);
}

/** Writes a complete PDF. Object 1 has to be the catalog. */
export function writePdf(bodies: Map<number, Body>, { xref = 'table', trailer = '' }: BuildOptions = {}): Buffer {
  const chunks: Buffer[] = [];
  let length = 0;
  const push = (data: string | Buffer): void => {
    const chunk = Buffer.from(data as string, 'latin1');
    chunks.push(chunk);
    length += chunk.length;
  };
  const offsets = new Map<number, number>();
  const object = (num: number, body: Body): void => {
    offsets.set(num, length);
    push(`${num} 0 obj\n`);
    push(serialize(body));
    push('\nendobj\n');
  };
  push('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n');
  const size = Math.max(...bodies.keys()) + 1;

  if (xref === 'table') {
    for (const [num, body] of bodies) object(num, body);
    const start = length;
    push(`xref\n0 ${size}\n0000000000 65535 f \n`);
    for (let n = 1; n < size; n++) {
      const at = offsets.get(n);
      push(at === undefined ? '0000000000 00000 f \n' : `${String(at).padStart(10, '0')} 00000 n \n`);
    }
    push(`trailer\n<< /Size ${size} /Root 1 0 R ${trailer} >>\nstartxref\n${start}\n%%EOF\n`);
    return Buffer.concat(chunks);
  }

  const packed: [number, string][] = [];
  for (const [num, body] of bodies) {
    if (typeof body === 'string') packed.push([num, body]);
    else object(num, body);
  }
  let index = '';
  let content = '';
  for (const [num, body] of packed) {
    index += `${num} ${content.length} `;
    content += body + '\n';
  }
  object(size, { dict: `/Type /ObjStm /N ${packed.length} /First ${index.length}`, data: index + content, flate: true });

  const start = length;
  offsets.set(size + 1, start);
  const rows = Buffer.alloc((size + 2) * 5);
  for (let n = 0; n < size + 2; n++) {
    const slot = packed.findIndex(([num]) => num === n);
    const at = offsets.get(n);
    if (slot < 0 && at === undefined) continue;
    rows[n * 5] = slot >= 0 ? 2 : 1;
    rows.writeUIntBE(slot >= 0 ? size : at!, n * 5 + 1, 3);
    rows[n * 5 + 4] = slot >= 0 ? slot : 0;
  }
  // PNG "up" predictor, which is what most writers use for these.
  const predicted: number[] = [];
  for (let r = 0; r < size + 2; r++) {
    predicted.push(2);
    for (let i = 0; i < 5; i++) predicted.push((rows[r * 5 + i]! - (r > 0 ? rows[(r - 1) * 5 + i]! : 0)) & 0xff);
  }
  object(size + 1, {
    dict: `/Type /XRef /Size ${size + 2} /W [1 3 1] /Root 1 0 R ${trailer} /DecodeParms << /Predictor 12 /Columns 5 >>`,
    data: Buffer.from(predicted),
    flate: true,
  });
  push(`startxref\n${start}\n%%EOF\n`);
  return Buffer.concat(chunks);
}

export interface SampleOptions extends BuildOptions {
  pages?: number;
  /** Page size in points. */
  size?: [number, number];
  /** Extra entries for a single page, by page number. */
  page?: Record<number, string>;
  /** Extra entries for every page. */
  allPages?: string;
  catalog?: string;
  /** Content stream shared by all pages. */
  content?: string;
  /** Content for a single page, by page number. */
  contents?: Record<number, string>;
  /** Replaces the default resources, which hold one embedded font. */
  resources?: string;
  /** More objects, numbered from 1000 up to stay clear of the pages. */
  extra?: Record<number, Body>;
}

export const FONT = '/Font << /F1 5 0 R >>';

/** A small document: page tree with inherited MediaBox and Resources, and one embedded font. */
export function samplePdf(options: SampleOptions = {}): Buffer {
  const { pages = 100, size = [432, 648], resources = FONT } = options;
  const first = 10;
  const bodies = new Map<number, Body>();
  const kids = Array.from({ length: pages }, (_, i) => `${first + i} 0 R`).join(' ');
  bodies.set(1, `<< /Type /Catalog /Pages 2 0 R ${options.catalog ?? ''} >>`);
  bodies.set(
    2,
    `<< /Type /Pages /Count ${pages} /Kids [${kids}] /MediaBox [0 0 ${size.join(' ')}] /Resources << ${resources} >> >>`,
  );
  bodies.set(3, { dict: '', data: options.content ?? 'BT /F1 12 Tf (Hello \\(world\\)) Tj ET', flate: true });
  bodies.set(5, '<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+Garamond /FontDescriptor 6 0 R >>');
  bodies.set(6, '<< /Type /FontDescriptor /FontName /ABCDEF+Garamond /FontFile2 7 0 R >>');
  bodies.set(7, { dict: '/Length1 4', data: 'font' });
  for (let i = 0; i < pages; i++) {
    const own = options.contents?.[i + 1];
    if (own !== undefined) bodies.set(500 + i, { dict: '', data: own });
    const content = own === undefined ? 3 : 500 + i;
    const more = `${options.allPages ?? ''} ${options.page?.[i + 1] ?? ''}`;
    bodies.set(first + i, `<< /Type /Page /Parent 2 0 R /Contents ${content} 0 R ${more} >>`);
  }
  for (const [num, body] of Object.entries(options.extra ?? {})) bodies.set(Number(num), body);
  return writePdf(bodies, options);
}
