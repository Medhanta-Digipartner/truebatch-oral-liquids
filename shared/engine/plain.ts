/**
 * A result for people (owner, 17 Nov 2026): its value and the limit in a few words first, one verdict (the screen's
 * chip, the PDF's verdict line), and the worked line kept for whoever wants to follow the calculation. Display only:
 * the stored result is never changed.
 */
import type { Stored } from './values.js';
import { plantText } from '../plant-time.js';

/**
 * Loop round 5 (1 Dec 2026, Injectables D15): the results out of limits when a value was changed, as the "was" note
 * shows them: every time stamp in plant time ("End − Start" was printed as raw UTC). `full` for the printed record.
 */
export const outOfLimitsThen = (out: readonly string[], full = false) => plantText(out.join('; '), full);

// The verdict at the end of a worked line ("…: PASS", "…: pass", "…: within limits", "…: OUT OF LIMITS (…)"), said once
// elsewhere; a demo note after it stays.
const VERDICT = /:\s*(?:PASS|pass|within limits|FAIL|OUT OF LIMITS(?: \([^)]*\))?)(?=\s*(?: · DEMO: wait skipped)?\s*$)/;
/** A worked line without its closing verdict, its rounding written the one way of today (tidyRounding), its whole
 * numbers grouped as the pages show them (groupedNumbers). */
export const withoutVerdict = (t: string) => groupedNumbers(tidyRounding(t).replace(VERDICT, ''));

/**
 * Whole numbers of five digits or more with Indian thousands separators, as the pages show them ("25,000 tablets"):
 * screen round 3 Dec 2026 (D9, "50.0 mg × 25000 tablets" in "How it was worked out" and the batch PDF). A number in a
 * code, a lot or batch number, a date or a decimal is left as it is. Display only.
 */
export const groupedNumbers = (text: string) =>
  text.replace(/(?<![\w.,/:-])(?<!\b(?:[Ll]ot|[Bb]atch|[Nn]o\.?|[Rr]eport|[Rr]equest|AR|#) )\d{5,}(?![\w,/:-]|\.\d)/g, indianGroups);
const indianGroups = (n: string) => `${n.slice(0, -3).replace(/\B(?=(\d{2})+$)/g, ',')},${n.slice(-3)}`;

// A rounding to the limit's decimals as older records wrote it (display backlog item 6): one written out although it
// changed nothing ("0.00 nos rounded to 0 decimals (as the limit is written) = 0 nos" reads "0 nos"), and one without
// the reason ("2.150 % rounded to 1 decimal = 2.2 %" gets "(as the limit is written)"). Display only.
const ROUNDING = /(-?\d[\d,]*(?:\.\d+)?)(…?)((?: [^\s=;]+)?) rounded to (\d+) (decimals?)(?: \(as the limit is written\))? = (-?\d[\d,]*(?:\.\d+)?)/g;
export const tidyRounding = (t: string) => t.replace(ROUNDING, (_m, from: string, cut: string, unit: string, n: string, word: string, to: string) =>
  (!cut && Number(from.replace(/,/g, '')) === Number(to.replace(/,/g, ''))
    ? to
    : `${from}${cut}${unit} rounded to ${n} ${word} (as the limit is written) = ${to}`));

/** A result's headline: the figure that decided (rounded as the limit is written), or the end of its worked line. */
export function headline(r: Stored): string | null {
  if (!r.ok) return null;
  // The expiry (T27) is a month ("10/2028"), not the shelf life it is worked out from.
  if (typeof r.expiry === 'string' && /^\d{4}-\d{2}$/.test(r.expiry)) return `${r.expiry.slice(5)}/${r.expiry.slice(0, 4)}`;
  // Fix 30 Nov 2026: a weighing target as it is weighed and checked (values.ts toWeigh): "0.02014 kg", not "0.020 kg".
  if (typeof r.toWeigh === 'string') return `${r.toWeigh} ${r.unit}`;
  const c = r.check as { rounded?: string; recorded?: string } | undefined;
  const rounded = c?.recorded ?? c?.rounded;
  // A check decided in words (pass, accept, match) has no figure: its chip or verdict line says it.
  const figure = rounded !== undefined && /\d/.test(rounded) ? rounded : undefined;
  // Against a target (C1 "around"): the difference from the target as its worked line rounds it, to the decimals of
  // the ± limit ("6.76 kg is +0.1 % from 6.7500 kg" reads "+0.1 %", not the unrounded "+0.148 %").
  if (figure !== undefined && typeof r.deviation === 'string') {
    const d = / is ([+-]?\d[\d.]*) (\S+) from /.exec(r.shown);
    if (d) return `${signed(d[1]!)} ${d[2]}`;
    return `${r.deviation.startsWith('-') ? '' : '+'}${figure} %`;
  }
  if (figure !== undefined && r.unit !== 'units') return figure;
  if (rounded !== undefined || r.unit === 'units') return null;
  // The end of the part of the worked line that comes to the result's own value: "solids = … = 0.750 kg; total liquid =
  // … = 7.500 kg; solvent to add = … = 6.750 kg" is 6.750 kg, not the first part's 0.750 kg. Else the first part's end.
  const ends = r.shown.split('; ').map((part) => /=\s*([^=;]+)$/.exec(part)?.[1]?.trim());
  // Round 4 (API TA260014): a worked line that is one figure ("15.400 kg", a total of one weighed value) is shown as
  // written, not as the bare value ("15.4 kg").
  return ends.find((e) => e !== undefined && sameNumber(e, r.value)) ?? ends[0] ?? (sameNumber(r.shown.trim(), r.value) && r.shown.trim().endsWith(` ${r.unit}`) ? r.shown.trim() : `${r.value} ${r.unit}`);
}

/**
 * A result's worked line, its end written as the result is used (loop round 2, 30 Nov 2026, TL260012: "1.000 mg/mL × 20 L
 * = 0.020 kg" under "Target quantity: 0.02000 kg"): a weighing target ends with the figure it is weighed to (toWeigh), when
 * that is the same number. Display only.
 */
export function workedLine(r: Stored): string {
  if (!r.ok || typeof r.toWeigh !== 'string') return r.ok ? r.shown : '';
  const toWeigh = r.toWeigh;
  return r.shown.replace(/=\s*(-?\d[\d,]*(?:\.\d+)?)(\s+\S+)?\s*$/, (m, fig: string, unit: string | undefined) =>
    ((unit ?? '').trim() === r.unit && fig !== toWeigh && sameNumber(fig, toWeigh) ? `= ${toWeigh} ${r.unit}` : m));
}

/** A difference as written, with its sign; a difference that rounds to zero has none ("0.0", not "-0.0"). */
export const signed = (f: string): string => (Number(f) === 0 ? f.replace(/^[+-]/, '') : /^[+-]/.test(f) ? f : `+${f}`);

/** Whether a figure as written ("6.750 kg", "4,920 packs") is the value, rounded to the figure's decimals. */
function sameNumber(written: string, value: string): boolean {
  const n = /^-?\d[\d,]*(?:\.(\d+))?/.exec(written);
  if (!n) return false;
  const dp = n[1]?.length ?? 0;
  const v = Number(value);
  return Number.isFinite(v) && Math.abs(Number(n[0].replace(/,/g, '')) - v) <= 0.5 * 10 ** -dp + 1e-12;
}

/** The limit a result was checked against, as its check states it ("97.0 to 100.5 %"); null without one. */
export function limitOf(r: Stored): string | null {
  const c = r.ok ? r.check : undefined;
  return (c && /;\s*limit ([^;]+?):\s*(?:within limits|OUT OF LIMITS)/.exec(c.shown)?.[1]) ?? null;
}

/** The short line under a headline: the limit, and a demo skip in plain words. */
export function plainLine(r: Stored): string | null {
  if (!r.ok) return null;
  const limit = limitOf(r);
  const skipped = r.shown.includes('DEMO: wait skipped');
  return [limit && `Limit ${limit}`, skipped && 'DEMO: wait skipped, so only the upper limit was checked'].filter(Boolean).join(' · ') || null;
}
