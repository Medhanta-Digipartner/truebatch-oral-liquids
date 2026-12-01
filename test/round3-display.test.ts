import { describe, expect, it } from 'vitest';
import { batchText, callTemplate, lineQuantity } from '../shared/engine/index.js';
import { batchQuantityText } from '../server/batch-record.js';
import { small } from './engine-fixture.js';

// Round 3 Liquids, findings 16 and 18 (TL260018, TL260019): one quantity, one figure in the batch record; the drops header.
describe('round 3 Liquids display (items 16, 18)', () => {
  const doc = () => {
    const d = small([{}]);
    d.header.batchSize = '10';
    d.formula = [{ key: 'api', materialItemId: 'm', code: 'API-SLV', name: 'Selvanor', mg: '3.000', role: 'api', place: 'intragranular', adjust: { potency: { basis: 'anhydrous', standardIs: 'anhydrous' } } },
      { key: 'gly', materialItemId: 'g', code: 'EXC-GLY', name: 'Glycerol', mg: '100.0', role: 'excipient', place: 'intragranular' }];
    return d;
  };
  it('item 16: a small batch quantity carried into its assay adjustment shows 4 significant figures in each part ("0.03000 kg", not "0.030 kg")', () => {
    const d = doc();
    const r = lineQuantity(d, [], { stage: 0, sub: 1, step: 0, round: 1 }, d.formula[0]!, true, { assay: { value: '99.6', unit: '%' }, water: { value: '0.3', unit: '%' } });
    expect(r).toMatchObject({ ok: true }); expect(r.ok && r.shown).toMatch(/^3\.000 mg\/mL × 10 L = 0\.03000 kg; then .*0\.03000 kg × 100 ÷ 99\.301 % = 0\.03021 kg$/);
    // Not adjusted, or 1 kg and more: as before.
    expect(lineQuantity(d, [], { stage: 0, sub: 1, step: 0, round: 1 }, d.formula[1]!, true, {})).toMatchObject({ shown: '100.0 mg/mL × 10 L = 1.000 kg' });
  });
  it('item 16: the formula table shows a batch quantity to the decimals of its weighing target ("1.00000 kg" beside "Target quantity: 1.00000 kg")', () => {
    const d = doc();
    const at = (l: number) => lineQuantity(d, [], { stage: 0, sub: 1, step: 0, round: 1 }, d.formula[l]!, false, {});
    expect([batchQuantityText(at(0), 5), batchQuantityText(at(1), 5)]).toEqual(['0.03000 kg', '1.00000 kg']);
    // Not weighed yet: 3 decimals, 4 significant figures for a small one (as the step's target shows it then).
    expect([batchQuantityText(at(0)), batchQuantityText(at(1))]).toEqual(['0.03000 kg', '1.000 kg']);
  });
  it('item 16: a total of values written in its unit keeps their decimals; one value is the total as written ("0 mL", not "0 mL = 0.00 mL")', () => {
    expect(callTemplate('T2', { values: [{ value: '0', unit: 'mL' }] })).toMatchObject({ ok: true, shown: '0 mL' });
    expect(callTemplate('T2', { values: [{ value: '1.5', unit: 'mL' }, { value: '2', unit: 'mL' }] })).toMatchObject({ shown: '1.5 mL + 2 mL = 3.5 mL' });
    expect(callTemplate('T2', { values: [{ value: '1.5', unit: 'mL' }, { value: '2', unit: 'L' }], unit: 'mL' })).toMatchObject({ shown: '1.5 mL + 2 L = 2001.50 mL' });
  });
  it('item 18: the header of oral drops gives the label claim\'s basis and the drops per mL', () => {
    const d = doc();
    Object.assign(d.header, { type: 'drops', claimPer: 'mL', dropsPerMl: '20' });
    expect(batchText(d)).toBe('10 L · density 1.000 g/mL at 25 °C · label claim per mL · 20 drops per mL');
    Object.assign(d.header, { claimPer: 'drop' });
    expect(batchText(d)).toContain('label claim per drop · 20 drops per mL');
  });
});
