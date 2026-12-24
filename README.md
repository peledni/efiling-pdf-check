# efiling-pdf-check

[![CI](https://github.com/peledni/efiling-pdf-check/actions/workflows/ci.yml/badge.svg)](https://github.com/peledni/efiling-pdf-check/actions/workflows/ci.yml)

Command line check for PDFs you are about to file with a court. It looks for the things that commonly get a filing rejected or sent back by the clerk:

- **file size** against the limit for the court
- **encryption**: passwords and permission restrictions
- **page size**: Letter or Legal, mixed sizes and orientations
- **forms**: fillable fields that were never flattened, XFA forms
- **active content**: JavaScript, launch actions, automatic actions
- **markup**: comments, highlights, stamps, and redactions that were marked but never applied
- **attachments**: embedded files and PDF portfolios
- **fonts** that are not embedded
- **scans** without a searchable text layer
- **PDF/A**: whether the file says it is PDF/A

No runtime dependencies, and the file never leaves your machine.

## Install

Needs Node 18.3 or newer.

```sh
npx github:peledni/efiling-pdf-check motion.pdf
```

Or from a clone:

```sh
git clone https://github.com/peledni/efiling-pdf-check.git
cd efiling-pdf-check
npm install
node dist/cli.js motion.pdf
```

`npm install` also runs the build.

## Usage

```sh
efiling-pdf-check motion.pdf                       # federal limits
efiling-pdf-check motion.pdf --jurisdiction ny
efiling-pdf-check motion.pdf --max-mb 10           # your court's own limit
efiling-pdf-check motion.pdf --json                # machine-readable report
```

| Option | |
| --- | --- |
| `--jurisdiction <name>` | `pacer`, `state`, `ny` or `ca`, default `pacer` |
| `--max-mb <n>` | file size limit in MB, overrides the default |
| `--json` | print the full report as JSON |
| `--no-color` | plain output (`NO_COLOR` works too) |

The jurisdiction only sets the default size limit: 50 MB for `pacer`, 35 MB for `ny`, 25 MB for `state` and `ca`. Limits differ from court to court, so check yours and pass `--max-mb` if it is lower.

## Sample output

```
$ efiling-pdf-check motion.pdf --jurisdiction ca
E-filing check: motion.pdf  California

  File     PDF 1.3, 45 KB of 25 MB allowed
  Pages    9, 8.264 x 11.694 in (5), Letter (4)
  Fonts    2, 1 not embedded
  Text     3 pages without searchable text
  PDF/A    no

Findings
  error  not Letter or Legal: 8.264 x 11.694 in on pages 4-8
         Print to PDF with the paper size set to 8.5 x 11 in.
  warn   page sizes or orientations differ: 8.264 x 11.694 in on pages 4-8; Letter on pages 1-3, 9
         Use one size and orientation where you can, or file odd pages as a separate exhibit.
  warn   1 form field still fillable
         Flatten the form, or print it to a new PDF.
  warn   fonts not embedded: Helvetica
         Turn on font embedding when exporting. PDF/A does this for you.
  warn   image without searchable text on pages 6-8
         Run OCR so the text can be searched.
  info   not marked as PDF/A
         Many courts recommend or require PDF/A. Export as PDF/A if yours does.

FAIL  1 error, 4 warnings
```

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | no errors (warnings are fine) |
| 1 | errors found |
| 2 | bad usage, or the file could not be read |

| Level | Findings |
| --- | --- |
| error | over the size limit, encrypted, truncated, not Letter or Legal, XFA, JavaScript and other actions, attachments, unapplied redactions |
| warning | fillable fields, comments and markup, mixed page sizes, fonts not embedded, pages without searchable text, damaged cross-reference table |
| info | no PDF/A marker, a stored opening page or zoom |

To check a folder before filing:

```sh
for f in exhibits/*.pdf; do efiling-pdf-check "$f" || echo "fix $f"; done
```

## Good to know

- Page sizes may be off by up to 4 points. Rotation and the CropBox are taken into account.
- The PDF/A line repeats what the metadata claims. It is not a conformance check, use [veraPDF](https://verapdf.org) for that.
- An `/OpenAction` that only sets the opening page or zoom is not an error. Word and LaTeX add one all the time.
- A scanned page counts as searchable once it has any text on it, so a scan with only a page number or a filing stamp is not flagged.
- Only applied redactions are safe. The tool finds redaction marks, but it cannot see a black box drawn over text.
- Encrypted files are reported and not checked further.
- This covers common technical rules only. Your court's local rules always win.

## Need a full visual report or an automated fix pack?

This tool tells you what is wrong but does not change the PDF. There are hosted versions for the rest:

- [Court E-Filing PDF Fixer](https://efiling.greencandle.ai): checks the file, fixes it and splits it into parts that fit the limit
- [Web Evidence Snapshot](https://evidence.greencandle.ai): captures a web page as a timestamped PDF exhibit
- [GreenCandle Tools Hub](https://tools.greencandle.ai): the other tools

## Development

```sh
npm install
npm run build
npm test      # fixtures are built in code, no network needed
```

## License

MIT
