import { describe, expect, it } from 'vitest';
import { atReadability, fullTarget } from '../shared/engine/dispense.js';
import { requestStep, requestWords } from '../shared/engine/lims.js';
import { headline } from '../shared/engine/plain.js';
import { store } from '../shared/engine/values.js';
import { t4Accountability } from '../shared/templates/basic.js';
import { c1WithinLimits } from '../shared/templates/series.js';

// Loop round 3 (1 Dec 2026), display items found in TA260011 / TA260012 / TI260030.
describe('loop round 3: figures as written', () => {
  it('a reading typed in the step is shown as typed: feed rate 12.5 against 10 to 15 kg/h', () => {
    const r = store(c1WithinLimits({ value: { value: '12.5', unit: 'kg/h', reading: true } as never, limit: { low: '10', high: '15', unit: 'kg/h' } }));
    expect(r.ok && r.check!.shown).toBe('12.5 kg/h rounded to 0 decimals (as the limit is written) = 13 kg/h; limit 10 to 15 kg/h: within limits');
    expect(headline(r)).toBe('12.5 kg/h');
    // A worked-out value keeps the figure that decided.
    const w = store(c1WithinLimits({ value: '86.361 %', limit: { low: '80.0', high: '100.5', unit: '%' } }));
    expect(headline(w)).toBe('86.4 %');
  });

  it('the unaccounted line takes the decimals of the weighed parts, not of a worked-out figure cut short', () => {
    const r = t4Accountability({ input: { value: '16.78982196', unit: 'kg' }, parts: [{ name: 'output', value: '14.500 kg' }, { name: 'samples', value: '0.010 kg' }, { name: 'rejects', value: '0.000 kg' }] });
    expect(r.ok && r.shown).toMatch(/unaccounted 16\.7898… kg − 14\.510 kg = 2\.280 kg \(13\.58 %\)$/);
  });

  it('a lab request is said by the record\'s step number, old records too', () => {
    expect(requestStep('TA260011/0.1.11.1')).toBe('step 1.12');
    expect(requestStep('TA260011/2.3.0.2')).toBe('step 3.1 · sub-batch 3 · round 2');
    expect(requestStep('not one')).toBeNull();
    expect(requestWords('Purity (request TA260011/0.1.11.1, requested 1 Dec 2026, 04:39 IST), 99.2 %')).toBe('Purity (request of step 1.12, requested 1 Dec 2026, 04:39 IST), 99.2 %');
  });

  it('MMS weighings at the balance readability; the target published as worked out', () => {
    const row = { gross: '12.5000', tare: '0.5000', net: '12.0000', unit: 'kg', readability: '0.0010' };
    expect(atReadability(row)).toMatchObject({ gross: '12.500', tare: '0.500', net: '12.000' });
    expect(atReadability({ ...row, unit: 'g', gross: '351.4200', tare: '250.0000', net: '101.4200', readability: '0.0100' })).toMatchObject({ gross: '351.42', tare: '250.00', net: '101.42' });
    expect(fullTarget('0.10141473556117843', '0.1014')).toBe('0.101414735561');
    expect(fullTarget('10', '10.000')).toBe('10.000');
  });
});

describe('loop round 3 G6 (port from Injectables): a pH adjustment that contradicts itself', () => {
  it('"none" with a volume, or a solution with 0 mL, is refused at signing', async () => {
    const { valueConflicts } = await import('../shared/engine/batch.js');
    const q = (value: string, unit: string) => ({ value, unit });
    expect(valueConflicts('ph-adjust', { solution: 'none', added: q('1.0', 'mL') })).toEqual(['Adjusting solution "none" with 1.0 mL added this round: pick the solution that was added, or record 0 mL when nothing was added.']);
    expect(valueConflicts('ph-adjust', { solution: 'sodium hydroxide', added: q('0', 'mL') })).toEqual(['Adjusting solution "sodium hydroxide" with 0 mL added this round: record the volume added, or pick "none" when nothing was added.']);
    expect(valueConflicts('ph-adjust', { solution: 'none', added: q('0.0', 'mL') })).toEqual([]);
    expect(valueConflicts('ph-adjust', { solution: 'citric acid', added: q('2.5', 'mL') })).toEqual([]);
    expect(valueConflicts('make-up', { solution: 'none', added: q('1.0', 'mL') })).toEqual([]);
  });
});
