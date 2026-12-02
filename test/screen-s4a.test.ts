import { describe, expect, it } from 'vitest';
import { findBlock } from '../shared/blocks/index.js';
import { masterChecks } from '../shared/master/checks.js';
import { packingMaterials, qtyText, unitOptions, workedText } from '../web/src/designer/model.js';
import { tablet } from './engine-fixture.js';
import { packing } from './packing-fixture.js';

// Screen round 2 Dec 2026 (port of the Capsules display items D2, D3, D6).

describe('screen round 2 Dec 2026 (Capsules port)', () => {
  it('D2: the calculation preview: no trailing zeros, thousands separators, no material name at the end of a line', () => {
    expect(['0.52', '0.04', '0.02014', '1.2625'].map((value) => qtyText({ ok: true, value, unit: 'kg', shown: '' })))
      .toEqual(['0.520 kg', '0.040 kg', '0.02014 kg', '1.263 kg']);
    expect(workedText('1.380 kg − 0.061 kg × 20000 = 1.319 kg Lactose monohydrate', 'Lactose monohydrate')).toBe('1.380 kg − 0.061 kg × 20,000 = 1.319 kg');
  });

  it('D3: a packing master offers packaging items, and its material steps count or weigh as packing materials do', () => {
    const md = [{ code: 'API-1', category: 'starting' }, { code: 'PKG-BTL', category: 'packaging' }, { code: 'MAT-X', category: null }];
    expect(packingMaterials(md, false).map((m) => m.code)).toEqual(['PKG-BTL']);
    expect(packingMaterials(md, true)).toHaveLength(3);
    const issue = findBlock({ id: 'pack-material-issue', version: 1 })!;
    expect(unitOptions(packing(), issue)).toEqual(['units', 'm', 'g']);
    expect(unitOptions(packing(), issue)).not.toContain('tablets');
    expect(unitOptions(tablet(), findBlock({ id: 'check', version: 1 })!)).toContain('mL');
  });

  it('D6: the label-claim question names a line without a salt factor once; an answer to the earlier wording still counts', () => {
    const d = tablet();
    const n = 'Examplol hydrobromide (hygroscopic; invented supplier lot)';
    d.formula[0]!.name = n;
    const q = masterChecks(d).find((p) => p.question?.key === 'label-basis/api')!;
    expect(q.message.split('Examplol hydrobromide').length - 1).toBe(1);
    const old = `Label claim for this master's market: is the strength of ${n} stated as ${n} or as the base, acid or element? The formula gives 100.0 mg of ${n} per mL.`;
    const legacy = { ...d, answers: { 'label-basis/api': { about: old, choice: `as ${n}`, reason: '' } } };
    expect(masterChecks(legacy).find((p) => p.question?.key === 'label-basis/api')!.question!.answer).toBeDefined();
  });
});
