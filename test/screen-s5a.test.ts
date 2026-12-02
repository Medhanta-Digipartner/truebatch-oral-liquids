import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { stepTitle } from '../shared/engine/batch.js';
import { masterChecks } from '../shared/master/checks.js';
import type { MasterDoc } from '../shared/master/schema.js';
import { FormulaTable } from '../web/src/designer/Formula.js';
import { StepSettings } from '../web/src/designer/StepSettings.js';
import { lineWords, refWords, withoutLine, withoutPackMaterial, withoutStage, withoutStep } from '../web/src/designer/model.js';
import type { MasterData } from '../web/src/api-designer.js';
import { tablet } from './engine-fixture.js';
import { packing } from './packing-fixture.js';

// Fix S5 (screen round 2 Dec 2026, S2 and D5): removing a line, packing material, stage or step cleans every reference
// to it in one place; a reference to a key that is gone shows on the screen to clear, and every message names it.

const messages = (d: MasterDoc) => masterChecks(d).map((p) => `${p.path}: ${p.message}`);
const at = (d: MasterDoc, stage: string, step?: string) => {
  const si = d.stages.findIndex((s) => s.key === stage);
  return { si, ti: step === undefined ? -1 : d.stages[si]!.steps.findIndex((t) => t.key === step) };
};
const md = { materials: [], equipment: [] } as unknown as MasterData;

describe('fix S5: references by key', () => {
  it('removing a formula line clears the fillers\' ticks and its answers; the steps for it stay, named', () => {
    const d = tablet();
    d.formula[4]!.adjust = { compensates: ['api', 'pvp'] };
    d.answers = { 'label-basis/api': { about: 'x', choice: 'y', reason: '' }, 'herbal/mcc': { about: 'x', choice: 'y', reason: '' } };
    const out = withoutLine(d, 0);
    expect(out.formula.map((l) => l.key)).toEqual(['lactose', 'pvp', 'water', 'mcc', 'mgst', 'coat']);
    expect(out.formula.find((l) => l.key === 'lactose')!.adjust).toBeUndefined();
    expect(out.formula.find((l) => l.key === 'mcc')!.adjust).toEqual({ compensates: ['pvp'] });
    expect(Object.keys(out.answers ?? {})).toEqual(['herbal/mcc']);
    // The weighing and charging of the API are not deleted silently: the check names them, never by a bare key.
    const { si, ti } = at(out, 'granulation', 'charge-api');
    expect(out.stages[si]!.steps[ti]!.settings.material).toEqual({ formula: 'api' });
    const m = messages(out).join('\n');
    expect(m).toContain('Examplol (removed) is no longer in the formula: pick another material, or remove this step');
    expect(m).toContain('Examplol (removed) is no longer in the formula: pick another quantity');
    expect(m).not.toMatch(/No (other )?formula line|to compensate/);
    expect(stepTitle(out, out.stages[si]!.steps[ti]!)).toBe('Charge a material: Examplol (removed)');
  });

  it('S2: a stale filler tick shows ticked as "(removed line)" in the adjustment panel and can be cleared; the check says so by name', () => {
    const d = tablet();
    d.formula[1]!.adjust = { compensates: ['api', 'api-los'] };
    expect(messages(d)).toContain('formula[1].adjust.compensates: api-los (removed) is no longer in the formula: untick it under Compensating filler');
    const html = renderToStaticMarkup(createElement(FormulaTable, { doc: d, onChange: () => {}, md, masters: [], selected: 1, onSelect: () => {}, problems: [] }));
    expect(html).toMatch(/makes up for the adjusted quantity of api-los <span class="error small">\(removed line: untick it\)<\/span>/);
    expect(html).toMatch(/makes up for the adjusted quantity of Examplol<\/label>/);
    // A ticked line that is no longer adjusted also shows, by its name.
    d.formula[0]!.adjust = undefined;
    const again = renderToStaticMarkup(createElement(FormulaTable, { doc: d, onChange: () => {}, md, masters: [], selected: 1, onSelect: () => {}, problems: [] }));
    expect(again).toContain('Examplol <span class="error small">(not adjusted: untick it)</span>');
  });

  // The compression yield worked out on the granulation yield's output: a reference to an earlier step.
  const reading = () => {
    const d = tablet();
    const c = at(d, 'compression', 'yield');
    d.stages[c.si]!.steps[c.ti]!.settings.theoretical = { ref: 'granulation/yield/output' };
    return { d, ...c };
  };

  it('removing a stage clears the other stages\' "uses" and its answers; a step that reads its values is named', () => {
    const { d, si, ti } = reading();
    d.answers = { 'order/granulation/dry': { about: 'x', choice: 'y', reason: 'z' }, 'order/coating/coat': { about: 'x', choice: 'y', reason: 'z' } };
    const out = withoutStage(d, at(d, 'granulation').si);
    expect(out.stages.some((s) => s.uses.includes('granulation'))).toBe(false);
    expect(Object.keys(out.answers ?? {})).toEqual(['order/coating/coat']);
    const m = messages(out).join('\n');
    expect(m).not.toMatch(/is not an earlier stage/);
    expect(m).toContain(`stages[${si - 1}].steps[${ti}].settings.theoretical: Granulation (removed) › Stage yield › output is no longer in the master: pick another value`);
  });

  it('removing a step clears an order rule that names it and its answers; a later step that reads it is named', () => {
    const { d, si, ti } = reading();
    const g = at(d, 'granulation').si;
    d.stages[g]!.steps.find((t) => t.key === 'dry')!.orderAfter = 'granulate';
    d.answers = { 'two-sided/granulation/granulate': { about: 'x', choice: 'y', reason: 'z' } };
    const out = withoutStep(d, g, at(d, 'granulation', 'granulate').ti);
    expect(out.stages[g]!.steps.find((t) => t.key === 'dry')!.orderAfter).toBeUndefined();
    expect(out.answers).toBeUndefined();
    const gone = withoutStep(out, g, at(out, 'granulation', 'yield').ti);
    expect(messages(gone)).toContain(`stages[${si}].steps[${ti}].settings.theoretical: Granulation › Stage yield (removed) › output is no longer in the master: pick another value`);
  });

  it('removing a packing material leaves its issue and reconciliation steps, named by the check', () => {
    const d = packing();
    const out = withoutPackMaterial(d, d.pack!.materials.findIndex((m) => m.key === 'leaflet'));
    expect(out.pack!.materials.map((m) => m.key)).toEqual(['bottle', 'cap', 'cup', 'label', 'carton']);
    expect(messages(out).join('\n')).toContain('Leaflet (removed) is no longer a packing material: pick another material, or remove this step');
  });

  it('a stale key shows in the step settings as "(removed)", so it can be re-pointed', () => {
    const d = tablet();
    const { si, ti } = at(d, 'granulation', 'charge-api');
    const out = withoutLine(d, 0);
    const html = renderToStaticMarkup(createElement(StepSettings, { doc: out, si, ti, onChange: () => {} }));
    expect(html).toMatch(/<option value="api" selected="">Examplol \(removed\)<\/option>/);
    const w = at(out, 'granulation', 'weigh-api');
    expect(renderToStaticMarkup(createElement(StepSettings, { doc: out, si, ti: w.ti, onChange: () => {} }))).toMatch(/<option value="fa:api" selected="">Examplol \(removed\)<\/option>/);
    const r = reading();
    const noYield = withoutStep(r.d, at(r.d, 'granulation').si, at(r.d, 'granulation', 'yield').ti);
    expect(renderToStaticMarkup(createElement(StepSettings, { doc: noYield, si: r.si, ti: r.ti, onChange: () => {} })))
      .toContain('Granulation › Stage yield (removed) › output</option>');
  });

  it('D5: messages name steps and materials, never a key; an answer given to the earlier wording still counts', () => {
    const d = tablet();
    const { si } = at(d, 'granulation');
    const steps = d.stages[si]!.steps;
    const dry = steps.findIndex((t) => t.key === 'dry');
    steps[dry]!.orderAfter = 'yield';
    const p = masterChecks(d).find((x) => x.question?.key === 'order/granulation/dry')!;
    expect(p.message).toBe('Step 5. Dry to an LOD limit is order-critical: it must come after step 7. Stage yield in Granulation, and it no longer does. Put it back, or confirm the new order with the reason.');
    d.answers = { 'order/granulation/dry': { about: 'Step dry is order-critical: it must come after step yield in Granulation, and it no longer does. Put it back, or confirm the new order with the reason.', choice: 'new order confirmed', reason: 'validated' } };
    expect(masterChecks(d).find((x) => x.question?.key === 'order/granulation/dry')!.question!.answer).toBeDefined();
    expect(lineWords(d, 'api')).toBe('Examplol');
    expect(lineWords(d, 'api-los')).toBe('api-los (removed)');
    expect(refWords(d, 'compression/compress/meanWeight')).toMatch(/^Compression › .+ › /);
  });
});
