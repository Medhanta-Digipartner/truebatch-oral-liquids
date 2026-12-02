import { describe, expect, it } from 'vitest';
import { masterChecks } from '../shared/master/checks.js';
import type { MasterDoc } from '../shared/master/schema.js';
import { evaluate } from '../shared/engine/values.js';
import { requirements } from '../shared/engine/dispense.js';
import { lineWords, stageWords, stepWords, withoutLine, withoutPackMaterial, withoutStage, withoutStep } from '../shared/master/refs.js';
import { describeMaster } from '../web/src/designer/describe.js';
import { signedVersionText } from '../web/src/designer/Review.js';
import { ev, tablet } from './engine-fixture.js';
import { packing } from './packing-fixture.js';

// Screen round part 3 (2 Dec 2026, ported from Tablets): BUG S3 (an API weighed at its plain quantity, its compensating
// filler waiting for ever), D7 (sign dialogs without the thousands separator) and D8 (a removed line named by its key).

const errors = (d: MasterDoc) => masterChecks(d).filter((p) => p.level === 'error').map((p) => `${p.path}: ${p.message}`);
const API = { stage: 1, sub: 1, step: 0, round: 1 };
const FILLER = { stage: 1, sub: 1, step: 1, round: 1 };
/** The engine fixture with the API weighed at its plain formula quantity. */
const plainApi = () => {
  const d = tablet();
  const w = d.stages[1]!.steps[0]!;
  d.stages[1]!.steps[0] = { ...w, settings: { ...w.settings, target: { formula: 'api' } } };
  return d;
};

describe('BUG S3 (a): the master check refuses a plain weighing of an adjusted or compensated line', () => {
  it('names the step and the material, says why and how to fix it', () => {
    expect(errors(tablet()).join('\n')).not.toMatch(/plain batch quantity/);
    expect(errors(plainApi())).toContain('stages[1].steps[0].settings.target: Granulation › 1. Weigh a material: Examplol: the target quantity is the plain batch quantity of Examplol, '
      + "but the line is adjusted for the lot's assay and Lactose monohydrate compensates its adjusted quantity: pick \"Examplol, adjusted for the lot\" in Granulation › 1. Weigh a material: Examplol");
    expect(masterChecks(plainApi()).find((p) => /plain batch quantity/.test(p.message))!.rule).toBe('TL-13');
  });

  it('a compensating filler weighed at its plain quantity is refused too; a line without an adjustment is not', () => {
    const d = tablet();
    const w = d.stages[1]!.steps[1]!;
    d.stages[1]!.steps[1] = { ...w, settings: { ...w.settings, target: { formula: 'lactose' } } };
    expect(errors(d).join('\n')).toMatch(/Weigh a material: Lactose monohydrate: the target quantity is the plain batch quantity of Lactose monohydrate, but the line compensates Examplol/);
    const n = tablet();
    n.formula = n.formula.map(({ adjust: _, ...l }) => l);
    n.stages = n.stages.map((s) => ({ ...s, steps: s.steps.map((t) => ({ ...t, settings: Object.fromEntries(Object.entries(t.settings).map(([k, v]) => [k, typeof v === 'object' && 'formula' in v ? { formula: v.formula } : v])) })) }));
    expect(errors(n).join('\n')).not.toMatch(/plain batch quantity/);
  });
});

describe('BUG S3 (b): the filler never waits for ever', () => {
  it('a compensated line no step weighs adjusted went in at its formula quantity: the filler is its own, with the reason', () => {
    const d = plainApi();
    const r = evaluate(d, [], FILLER, {}).target;
    expect(r).toMatchObject({ ok: true, unit: 'kg' });
    // 120 mg/mL × 100 L = 12.000 kg, nothing made up for.
    expect(Number((r as { value: string }).value).toFixed(3)).toBe('12.000');
    expect((r as { shown: string }).shown).toMatch(/Examplol is weighed at the formula quantity, not adjusted for the lot \(no step takes the adjusted quantity\): Lactose monohydrate makes up for nothing of it/);
    // The API weighed: the same, never "weigh … first".
    const api = evaluate(d, [], API, { assay: { value: '99.0', unit: '%' }, lod: { value: '0.5', unit: '%' } });
    const events = [ev('value', '1.1.0.1', { payload: { values: {}, results: api } })];
    expect(JSON.stringify(evaluate(d, events, FILLER, {}).target)).not.toMatch(/first/);
    expect(requirements(d, events, new Date()).find((q) => q.lineKey === 'lactose')).toMatchObject({ target: '12.000', reason: null });
  });

  it('the adjusted weighing recorded but its quantity not worked out: the real reason, not "weigh first"', () => {
    const d = tablet();
    const api = evaluate(d, [], API, { assay: { value: '99.0', unit: '%' } });
    expect(api.target).toMatchObject({ ok: false });
    const events = [ev('value', '1.1.0.1', { payload: { values: { assay: { value: '99.0', unit: '%' } }, results: api } })];
    expect(evaluate(d, events, FILLER, {}).target).toEqual({ ok: false,
      message: "Lactose monohydrate compensates the adjusted quantity of Examplol, which is not worked out yet in Granulation › Weigh a material: Examplol: The dried assay needs the lot's loss on drying" });
  });

  it('(c) a lot recorded for a filler whose target is not known yet is named in its reason, so MMS sees the batch record has it', () => {
    const d = tablet();
    const events = [ev('started', '1.1.1.1'), ev('value', '1.1.1.1', { payload: { values: { lot: 'LAC-7' } } })];
    expect(requirements(d, events, new Date()).find((q) => q.lineKey === 'lactose')!.reason)
      .toBe('lot LAC-7 recorded in the batch record; compensating filler: weigh Examplol first (Granulation › Weigh a material: Examplol): Lactose monohydrate compensates its adjusted quantity');
  });
});

describe('D7 and D8', () => {
  it('D7: the sign dialogs name the batch size with the thousands separator, as the page', () => {
    const d = tablet();
    expect(signedVersionText(d, 1)).toBe('version 1, 100 L');
    d.header.batchSize = '2500';
    expect(signedVersionText(d, 2)).toBe('version 2, 2,500 L');
    const p = packing();
    p.header.batchSize = '250000';
    expect(signedVersionText(p, 1)).toBe('version 1, 2,50,000 packs');
  });

  it('D8: a removed line, packing material, stage or step is named by its name; the key only when no name is known', () => {
    const out = withoutLine(tablet(), 0);
    expect(out.removed).toEqual({ 'line:api': 'Examplol' });
    expect(lineWords(out, 'api')).toBe('Examplol (removed)');
    expect(errors(out).join('\n')).toMatch(/Examplol \(removed\) is no longer in the formula/);
    expect(errors(out).join('\n')).not.toMatch(/\bapi \(removed\)/);
    expect(lineWords(tablet(), 'api-los')).toBe('api-los (removed)');
    const p = packing();
    const noLeaflet = withoutPackMaterial(p, p.pack!.materials.findIndex((m) => m.key === 'leaflet'));
    expect(lineWords(noLeaflet, 'leaflet')).toBe('Leaflet (removed)');
    const t = tablet();
    expect(stageWords(withoutStage(t, t.stages.findIndex((s) => s.key === 'compression')), 'compression')).toBe('Compression (removed)');
    const g = t.stages.findIndex((s) => s.key === 'granulation');
    const noDry = withoutStep(t, g, t.stages[g]!.steps.findIndex((x) => x.key === 'dry'));
    expect(stepWords(noDry, noDry.stages[g], 'dry')).toBe(`${stepWords(t, t.stages[g], 'dry').replace(/^\d+\. /, '')} (removed)`);
    // The names kept show in the review's description of the master.
    expect(JSON.stringify(describeMaster(out))).toContain('Removed items (names kept for the messages)');
    expect(JSON.stringify(describeMaster(out))).toContain('Material removed: Examplol.');
  });
});
