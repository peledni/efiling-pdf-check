import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { checkPdf, JURISDICTIONS, type Jurisdiction } from './check.js';
import { formatReport } from './format.js';

const VERSION = '1.0.0';
const HELP = `Usage: efiling-pdf-check <file.pdf> [options]

Checks a PDF for common court e-filing problems.

Options:
  --jurisdiction <name>  pacer, state, ny or ca (default pacer)
  --max-mb <n>           file size limit in MB, overrides the jurisdiction default
  --json                 print the full report as JSON
  --no-color             plain output
  -h, --help             show this help
  -v, --version          show the version

Default size limits: pacer 50 MB, state 25 MB, ny 35 MB, ca 25 MB.

Exit codes:
  0  no errors
  1  errors found
  2  bad usage, or the file could not be read`;

export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
  color: boolean;
}

class UsageError extends Error {}

export async function run(argv: string[], io: Io): Promise<number> {
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        jurisdiction: { type: 'string' },
        'max-mb': { type: 'string' },
        json: { type: 'boolean' },
        'no-color': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
      },
    });
    if (values.help || values.version) {
      io.out(values.help ? HELP : VERSION);
      return 0;
    }
    const jurisdiction = parseJurisdiction(values.jurisdiction);
    const maxMb = parseMaxMb(values['max-mb']);
    const [file] = positionals;
    if (!file || positionals.length > 1) {
      io.err(`Expected exactly one PDF file.\n\n${HELP}`);
      return 2;
    }
    const report = checkPdf(await readFile(file), { jurisdiction, maxMb });
    const color = io.color && !values['no-color'];
    io.out(values.json ? JSON.stringify({ file, ...report }, null, 2) : formatReport(file, report, color));
    return report.passed ? 0 : 1;
  } catch (error) {
    // parseArgs and fs errors both carry a code.
    if (error instanceof UsageError || (error instanceof Error && 'code' in error)) {
      io.err(`efiling-pdf-check: ${error.message}`);
      return 2;
    }
    throw error;
  }
}

function parseJurisdiction(value: string | undefined): Jurisdiction | undefined {
  if (value === undefined) return undefined;
  const names = Object.keys(JURISDICTIONS) as Jurisdiction[];
  const found = names.find((name) => name === value.toLowerCase());
  if (!found) throw new UsageError(`invalid value for --jurisdiction: ${value} (use ${names.join(', ')})`);
  return found;
}

function parseMaxMb(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+(\.\d+)?$/.test(value) || !(Number(value) > 0)) {
    throw new UsageError(`invalid value for --max-mb: ${value}`);
  }
  return Number(value);
}
