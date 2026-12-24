import { describeSize, JURISDICTIONS, type Report } from './check.js';
import { fileSize, plural } from './util.js';

export function formatReport(file: string, report: Report, color: boolean): string {
  const paint = (code: number) => (s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const [red, green, yellow, dim, bold] = [paint(31), paint(32), paint(33), paint(2), paint(1)];
  const { pageSizes, fonts, findings } = report;
  const out = [bold(`E-filing check: ${file}`) + dim(`  ${JURISDICTIONS[report.jurisdiction].label}`), ''];
  const row = (label: string, text: string): number => out.push(`  ${label.padEnd(8)} ${text}`);

  const version = report.version ? `PDF ${report.version}` : 'no PDF header';
  row('File', `${version}, ${fileSize(report.sizeBytes)} of ${report.maxMb} MB allowed`);
  const sizes = pageSizes.map((s) => (pageSizes.length > 1 ? `${describeSize(s)} (${s.pages.length})` : describeSize(s)));
  row('Pages', [report.pageCount, sizes.join(', ')].filter((s) => s !== '').join(', '));
  if (!report.encrypted && report.pageCount > 0) {
    const missing = fonts.filter((f) => !f.embedded).length;
    row('Fonts', fonts.length === 0 ? 'none' : `${fonts.length}, ${missing ? `${missing} not embedded` : 'all embedded'}`);
    const scanned = report.scannedPages.length;
    row('Text', scanned ? `${plural(scanned, 'page')} without searchable text` : 'no image-only pages');
    row('PDF/A', report.pdfa ? `${report.pdfa} (as claimed in the metadata)` : 'no');
  }

  if (findings.length > 0) out.push('', bold('Findings'));
  const labels = { error: red('error'), warn: yellow('warn '), info: dim('info ') };
  for (const level of ['error', 'warn', 'info'] as const) {
    for (const f of findings.filter((x) => x.level === level)) {
      out.push(`  ${labels[level]}  ${f.message}`, `         ${dim(f.fix)}`);
    }
  }
  const count = (level: string): number => findings.filter((f) => f.level === level).length;
  const totals = `${plural(count('error'), 'error')}, ${plural(count('warn'), 'warning')}`;
  out.push('', `${report.passed ? green('PASS') : red('FAIL')}  ${totals}`);
  return out.join('\n');
}
