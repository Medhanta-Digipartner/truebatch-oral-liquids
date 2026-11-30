// PDF copies as the Logbook makes its exports: pdfmake with embedded Noto fonts, A4 landscape, a header on every page
// and a footer with "page X of Y".
import type { FastifyReply } from 'fastify';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import PdfPrinter from 'pdfmake';
import type { Content, TDocumentDefinitions } from 'pdfmake/interfaces.js';
import { MARK_SVG } from './brand.js';
import { plantClock } from '../shared/plant-time.js';

// Embedded Unicode fonts, so names and symbols print exactly as entered. Characters neither font has are printed as a
// visible code point, never silently changed. From the source (server/) or the build (dist/server/).
const here = path.dirname(fileURLToPath(import.meta.url));
const FONTS = [path.resolve(here, 'fonts'), path.resolve(here, '../../server/fonts')].find((d) => existsSync(path.join(d, 'NotoSans-Regular.ttf')))!;
const font = (f: string) => path.join(FONTS, f);
const printer = new PdfPrinter({
  Noto: { normal: font('NotoSans-Regular.ttf'), bold: font('NotoSans-Bold.ttf'), italics: font('NotoSans-Regular.ttf'), bolditalics: font('NotoSans-Bold.ttf') },
  NotoMath: { normal: font('NotoSansMath-Regular.ttf'), bold: font('NotoSansMath-Regular.ttf'), italics: font('NotoSansMath-Regular.ttf'), bolditalics: font('NotoSansMath-Regular.ttf') },
});
const fontkit = createRequire(import.meta.url)('@foliojs-fork/fontkit') as { openSync: (f: string) => { hasGlyphForCodePoint: (c: number) => boolean } };
const mainGlyphs = fontkit.openSync(font('NotoSans-Regular.ttf'));
const mathGlyphs = fontkit.openSync(font('NotoSansMath-Regular.ttf'));

// A plant date or time as the record writes it: "1 Dec 2026, 01:13 IST", "30 Sep 2029", "22:48 IST".
const STAMP = /\b\d{1,2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4}(?:, \d{2}:\d{2}(?: IST)?)?\b|\b\d{2}:\d{2} IST\b/g;

/**
 * Splits text into runs per font; unknown characters become [U+XXXX]. Every plant date and time is one run that is never
 * broken across lines (round 2, 1 Dec 2026: "1 Dec 2026, 01:13" never ends a line with "IST" or the time on the next),
 * wherever it stands: who and when, a weighing's "at …", "Cleaned on …", the footer.
 */
/**
 * Loop round 2 (1 Dec 2026) words of the printed record: a pH as people write it ("pH: 2.3 pH" reads "pH 2.3", "9.0 to
 * 9.6 pH" reads "pH 9.0 to 9.6"), and a count of one in the singular ("Rejects: closure: 1 unit").
 */
export const printWords = (text: string) => text
  .replace(/(?<![\d.,±] ?)(\d+(?:\.\d+)?) to (\d+(?:\.\d+)?) pH\b/g, 'pH $1 to $2')
  .replace(/(?<![\d.,±] ?)(-?\d+(?:\.\d+)?) pH\b/g, 'pH $1')
  .replace(/\bpH: pH /g, 'pH ')
  .replace(/(?<![\d.,])1 units\b/g, '1 unit');

export function runs(raw: string): { text: string; font?: string; noWrap?: boolean }[] {
  const text = printWords(raw);
  const out: { text: string; font?: string; noWrap?: boolean }[] = [];
  let at = 0;
  for (const m of text.matchAll(STAMP)) {
    out.push(...fontRuns(text.slice(at, m.index)), ...fontRuns(m[0]).map((r) => ({ ...r, noWrap: true })));
    at = m.index + m[0].length;
  }
  out.push(...fontRuns(text.slice(at)));
  return out.length ? out : [{ text: '' }];
}

function fontRuns(text: string): { text: string; font?: string }[] {
  const out: { text: string; font?: string }[] = [];
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    const ctrl = cp === 10 || cp === 9;
    const [t, f] = ctrl || mainGlyphs.hasGlyphForCodePoint(cp) ? [ch, undefined] : mathGlyphs.hasGlyphForCodePoint(cp) ? [ch, 'NotoMath'] : [`[U+${cp.toString(16).toUpperCase().padStart(4, '0')}]`, undefined];
    const last = out.at(-1);
    if (last && last.font === f) last.text += t;
    else out.push(f ? { text: t, font: f } : { text: t });
  }
  return out;
}

/** Plant time with the zone label: "15 Nov 2026, 10:21 IST". */
export const plant = (d: Date | string | null | undefined) => (d ? plantClock(d, true) : '');

const DEMO = { text: 'DEMO · ', bold: true, color: '#b3261e' };
/**
 * The page frame of every PDF copy: the title on every page, generated-by footer with page X of Y. A demo
 * installation (server/demo.ts) says DEMO in the header and footer of every page.
 */
export function pageFrame(title: string, by: string, content: Content[], now = new Date(), demo = false): TDocumentDefinitions {
  return {
    pageOrientation: 'landscape',
    pageSize: 'A4',
    pageMargins: [28, 50, 28, 36],
    defaultStyle: { font: 'Noto', fontSize: 9 },
    header: { columns: [{ svg: MARK_SVG, width: 20 }, { text: [...(demo ? [DEMO] : []), ...runs(title)], margin: [0, 5, 0, 0] }], columnGap: 6, margin: [28, 14, 28, 0], fontSize: 9, bold: true },
    footer: (page, pages) => ({
      text: [...(demo ? [{ ...DEMO, text: 'DEMO installation, not a GMP record · ' }] : []),
        ...runs(`Generated ${plant(now)} by ${by} · ${demo ? 'copy' : 'true copy'} of the electronic record · page ${page} of ${pages}`)],
      margin: [28, 10, 28, 0],
      fontSize: 7,
    }),
    content,
  };
}

export function render(def: TDocumentDefinitions): Promise<Buffer> {
  const doc = printer.createPdfKitDocument(def);
  const chunks: Buffer[] = [];
  return new Promise((resolve, reject) => {
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    doc.end();
  });
}

export function sendPdf(reply: FastifyReply, name: string, body: Buffer) {
  const safe = name.replace(/[^A-Za-z0-9._-]/g, '_');
  return reply.header('content-type', 'application/pdf').header('content-disposition', `attachment; filename="${safe}.pdf"`).send(body);
}
