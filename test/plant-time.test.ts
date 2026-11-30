import { describe, expect, it } from 'vitest';
import { plantClock, plantDate, plantText } from '../shared/plant-time.js';
import { valueText } from '../server/batch-record.js';
import { pageFrame, plant, runs } from '../server/pdf.js';
import { plantTime } from '../web/src/api.js';
import { plainClock } from '../web/src/api-floor.js';

// Times are shown in plant time (IST) everywhere, never as raw UTC or ISO text (owner, 15 Nov 2026).
describe('plant time', () => {
  it('a worked line with mixing times reads in plant time, to the minute (17 Nov 2026 run, F20)', () => {
    expect(plantText('2026-11-15T18:23:50Z − 2026-11-15T18:13:19Z = 11 min', true))
      .toBe('15 Nov 2026, 23:53 IST − 15 Nov 2026, 23:43 IST = 11 min');
  });

  it('a time read from the Logbook as PostgreSQL text (cleaned on) reads in plant time; a plain date reads as a date, never ISO', () => {
    expect(plantText('2026-11-15 17:38:16.254+00', true)).toBe('15 Nov 2026, 23:08 IST');
    expect(plantText('MMS lot E26-0001: released, expiry 2029-10-31, retest 2027-04-01')).toBe('MMS lot E26-0001: released, expiry 31 Oct 2029, retest 1 Apr 2027');
    expect(valueText('2026-11-15')).toBe('15 Nov 2026');
    // A lot or batch code that holds a date-like part is left as it is.
    expect(plantText('Lot A-2026-11-15, LOT2026-11-15X, expiry month 2028-10')).toBe('Lot A-2026-11-15, LOT2026-11-15X, expiry month 2028-10');
    expect(valueText('2026-11-15 17:38:16.254+00')).toBe('15 Nov 2026, 23:08 IST');
  });

  it('round 2 (1 Dec 2026): in the PDF every plant date and time is one run never broken across lines, wherever it stands', () => {
    const whole = (t: string) => runs(t).filter((r) => r.noWrap).map((r) => r.text);
    expect(whole(`Cleaned on (date and time on the label): ${valueText('2026-11-30 17:58:00+00')}`)).toEqual(['30 Nov 2026, 23:28 IST']);
    expect(whole('Signed as done: Ramesh Yadav, 1 Dec 2026, 01:13 IST · signed "Performed"')).toEqual(['1 Dec 2026, 01:13 IST']);
    expect(whole('Lot A26-0049 picked in MMS by Manoj Gupta at 30 Nov 2026, 22:48 IST (MMS lot: approved, expiry 30 Sep 2029)')).toEqual(['30 Nov 2026, 22:48 IST', '30 Sep 2029']);
    expect(whole('Start of mixing 23:31 IST; 100 Dec 2026 is no date')).toEqual(['23:31 IST']);
    // The text itself is unchanged, and the footer's "Generated …" too.
    const t = 'Checked: Sunita Devi, 1 Dec 2026, 01:13 IST · x';
    expect(runs(t).map((r) => r.text).join('')).toBe(t);
    const footer = pageFrame('T', 'VIEWER', [], new Date('2026-11-30T19:43:00Z')).footer as (p: number, n: number) => { text: { text: string; noWrap?: boolean }[] };
    expect(footer(1, 2).text.filter((r) => r.noWrap).map((r) => r.text)).toEqual(['1 Dec 2026, 01:13 IST']);
  });

  it('a date: 31 Oct 2029', () => {
    expect(['2029-10-31', '2026-01-05', 'not a date'].map(plantDate)).toEqual(['31 Oct 2029', '5 Jan 2026', 'not a date']);
  });

  it('one format on every screen: always with the year (one date standard, 1 Dec 2026), never seconds (17 Nov 2026 run, F20)', () => {
    const now = new Date('2026-11-17T12:00:00Z');
    expect(plantClock('2026-11-15T18:30:05Z', false, now)).toBe('16 Nov 2026, 00:00 IST');
    expect(plantClock('2025-12-31T18:29:00Z', false, now)).toBe('31 Dec 2025, 23:59 IST');
    // 31 Dec 2025 18:30 UTC is already 1 Jan 2026 at the plant.
    expect(plantClock('2025-12-31T18:30:00Z', false, now)).toBe('1 Jan 2026, 00:00 IST');
    // The printed record always has the year.
    expect(plantClock('2026-11-15T18:30:00Z', true, now)).toBe('16 Nov 2026, 00:00 IST');
    // A pulled value (the Logbook's "cleaned on"), the floor clock and the designer's times read alike.
    const t = new Date(Date.now() - 60_000).toISOString();
    expect(new Set([plantText(t.replace('T', ' ').replace('Z', '+00')), plainClock(t), plantTime(t), plantClock(t)]).size).toBe(1);
    expect(plainClock(t)).toMatch(/^\d{1,2} \w{3} \d{4}, \d\d:\d\d IST$/);
  });

  it('September is "Sep" like every other month, on the screens and in the PDF (never "Sept")', () => {
    const t = '2027-09-30T06:00:00Z';
    expect([plantClock(t, true), plant(t), plantClock(t, false, new Date(t)), plantDate('2027-09-30')]).toEqual(['30 Sep 2027, 11:30 IST', '30 Sep 2027, 11:30 IST', '30 Sep 2027, 11:30 IST', '30 Sep 2027']);
  });
});
