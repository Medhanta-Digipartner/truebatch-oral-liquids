import { describe, expect, it } from 'vitest';
import { callTemplate, headline } from '../shared/engine/index.js';
import { skippable } from '../shared/engine/batch.js';
import { valueText } from '../server/batch-record.js';

// Round 4 (every edition): a total of one weighed value keeps its decimals in the headline (API TA260014: "15.4 kg"
// over "15.400 kg"); the demo skip leaves maxima alone (Injectables TI260031 G9); a count of one in the singular
// (Liquids TLP260013 "1 packs").
describe('round 4: headlines, demo skip and record words', () => {
  it('the headline of a total of one value written "15.400 kg" is "15.400 kg"', () => {
    const one = callTemplate('T2', { values: [{ value: '15.400', unit: 'kg' }], unit: 'kg' });
    expect(one).toMatchObject({ ok: true, shown: '15.400 kg' });
    expect(headline(one as never)).toBe('15.400 kg');
  });

  it('G9: a demo skip is offered for a minimum, never for a maximum (hold time or time limit)', () => {
    expect(skippable({ kind: 'minimum', state: 'running' })).toBe(true);
    expect(skippable({ kind: 'periodic', state: 'due soon' })).toBe(true);
    expect(skippable({ kind: 'hold', state: 'running' })).toBe(false);
  });

  it('a recorded count of one is in the singular ("1 pack"; "2 packs"; "1 nos" stays)', () => {
    expect(valueText({ value: '1', unit: 'packs' })).toBe('1 pack');
    expect(valueText({ value: '2', unit: 'packs' })).toBe('2 packs');
    expect(valueText({ value: '1', unit: 'units' }, 'nos')).toBe('1 nos');
  });
});

describe('round 4: packing issue words and weighing digits', () => {
  it('D13 (Injectables TIP260015): the issue of an unprinted packing material asks for the material only; a printed one for its artwork too', async () => {
    const { packing } = await import('./packing-fixture.js');
    const { evaluate } = await import('../shared/engine/index.js');
    const d = packing();
    const of = (material: string) => {
      for (const [si, s] of d.stages.entries()) for (const [ti, t] of s.steps.entries()) {
        const m = t.settings.material as { formula?: string } | undefined;
        if (t.block.id === 'pack-material-issue' && m?.formula === material) return evaluate(d, [], { stage: si, sub: 1, step: ti, round: 1 }, { matches: 'yes' }).matchesCheck;
      }
      throw new Error(material);
    };
    expect(of('bottle')).toMatchObject({ ok: true, shown: 'Material as in the packing master: yes: pass' });
    expect(of('label')).toMatchObject({ ok: true, shown: 'Material and artwork version as in the packing master: yes: pass' });
  });

  it('D14 (Injectables TI260031, Liquids TL260020): every part of a weighing target\'s worked line to the target\'s digits', async () => {
    const { tablet, ev } = await import('./engine-fixture.js');
    const { evaluate } = await import('../shared/engine/index.js');
    const d = tablet();
    (d.formula.find((l) => l.key === 'api') as unknown as Record<string, string>).mg = '1.0';
    let key: { stage: number; sub: number; step: number; round: number } | undefined;
    d.stages.forEach((s, si) => s.steps.forEach((t, ti) => { if (!key && t.key === 'weigh-api') key = { stage: si, sub: 1, step: ti, round: 1 }; }));
    const k = `${key!.stage}.1.${key!.step}.1`;
    const values = { lot: 'API-1', assay: { value: '99.5', unit: '%' }, lod: { value: '0.6', unit: '%' }, gross: { value: '0.35111', unit: 'kg' }, tare: { value: '0.25000', unit: 'kg' } };
    const out = evaluate(d, [ev('started', k), ev('value', k, { payload: { values } })], key!, values as never);
    const t = out.target as unknown as { shown: string; toWeigh: string };
    const dp = t.toWeigh.split('.')[1]!.length;
    expect(dp).toBeGreaterThanOrEqual(5);
    expect(t.shown).toMatch(new RegExp(`= ${t.toWeigh.replace('.', '\\.')} kg$`));
    expect([...t.shown.matchAll(/(\d+\.\d+) kg/g)].map((m) => m[1]!.split('.')[1]!.length).every((n) => n === dp)).toBe(true);
  });
});
