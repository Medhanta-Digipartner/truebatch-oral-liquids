import { describe, expect, it, vi } from 'vitest';
import { BLOCKS, findBlock } from '../shared/blocks/index.js';
import { blocking, masterChecks } from '../shared/master/checks.js';
import { masterSchema } from '../shared/master/schema.js';
import { stepTitle } from '../shared/engine/batch.js';
import { perPackText } from '../shared/engine/stock.js';
import { describeMaster, headerValuesText, diffMasters, stepText } from '../web/src/designer/describe.js';
import { dispensing, workedExample } from '../web/src/designer/example.js';
import { answerDoc, copiedHeader, noteTyped, copiedKeys, earlierRefs, neededKind, scaleDoc, stepFrom, withoutStage } from '../web/src/designer/model.js';
import { sentence, sentenceText } from '../web/src/designer/sentences.js';
import { SKELETON_LIST, skeletonStages } from '../web/src/designer/skeletons.js';
import { tablet, unplaced } from './engine-fixture.js';
import { packing } from './packing-fixture.js';
// The shared test master is built from test-only blocks (test/test-blocks.ts).
vi.mock('../shared/blocks/index.js', async (original) => (await import('./test-blocks.js')).withTestBlocks(original as never));

// The designer's pure parts: sentences instead of formulas, inputs offered by kind, worked examples and the
// calculation preview through the engine, skeletons, copying to a new batch size, and the changes view.

const block = (id: string) => BLOCKS.find((b) => b.id === id)!;

describe('master designer', () => {
  it('every calculation of the block library reads as a sentence, never a formula', () => {
    for (const b of BLOCKS) for (const c of b.calcs) {
      const words = sentence(b, c).filter((p) => typeof p === 'string').join('');
      expect(words, `${b.id}.${c.name}`).not.toMatch(/[×÷=]|\$|T\d|C\d/);
    }
    const d = tablet();
    const weigh = d.stages[1]!.steps[0]!;
    expect(sentenceText(d, block('weigh'), weigh.settings, sentence(block('weigh'), block('weigh').calcs[1]!)))
      .toBe('The net weight must be within ± 0.5 % of the batch quantity of Examplol, adjusted for the lot.');
  });

  it('every block reads in words with its default settings: a limit written in the block too, never [object Object]', () => {
    const d = tablet();
    for (const b of BLOCKS) {
      const t = stepFrom(b, []);
      const text = [stepText(d, t, 0), ...b.calcs.map((c) => sentenceText(d, b, t.settings, sentence(b, c)))].join(' ');
      expect(text, `${b.id} v${b.version}`).not.toMatch(/\[object Object\]|undefined|NaN/);
    }
    // Any other shape written into a block reads in words too.
    const qa = block('qa-sample');
    const said = (limit: unknown) => sentenceText(d, qa, {}, sentence(qa, { name: 'x', label: 'x', template: 'C1', args: { value: '$taken', limit } }));
    expect(said({ max: 0 })).toBe('The tablets taken must be at most 0.');
    expect(said({ low: '2', high: '5', unit: 'kg' })).toBe('The tablets taken must be within 2 to 5 kg.');
    expect(said([{ high: '$sampleLimit', highStrict: true }, { min: 1 }])).toBe('The tablets taken must be less than the tablets to take and at least 1.');
  });

  it('a quantity or limit is offered only from values of a compatible kind', () => {
    expect(neededKind(block('stage-yield'), 'theoretical')).toBe('mass');
    expect(neededKind(block('stage-yield'), 'yieldLimit')).toBe('fraction');
    expect(neededKind(block('compress'), 'hardnessLimit')).toBe('force');
    // A limit on a result whose template sets its kind: not the kind of the values it is worked out from.
    expect(['carrLimit', 'hausnerLimit', 'reposeLimit', 'rsdLimit', 'mixTimeLimit']
      .map((n) => neededKind(BLOCKS.find((b) => b.settings.some((x) => x.name === n))!, n)))
      .toEqual(['fraction', 'number', 'angle', 'fraction', 'time']);
    const masses = earlierRefs(tablet(), 3, 0).filter((r) => r.kind === 'mass').map((r) => r.ref);
    expect(masses).toContain('compression/compress/meanWeight');
    expect(masses).not.toContain('compression/yield/yield');
    // A later step, or a step inside another sub-batch stage, is never offered.
    expect(earlierRefs(tablet(), 2, 0).map((r) => r.ref).some((r) => r.startsWith('compression/') || r.startsWith('coating/'))).toBe(false);
  });

  it('worked examples run the engine on example values: the weighing meets its adjusted target, the yield is in limits', () => {
    const d = tablet();
    const api = workedExample(d, 1, 0);
    expect(api.results.target).toMatchObject({ ok: true, shown: expect.stringContaining('10.000 kg × 100 ÷ 98.505 % = 10.152 kg') });
    expect(api.results.netCheck).toMatchObject({ ok: true, check: { pass: true } });
    expect(workedExample(d, 1, 1).results.target).toMatchObject({ ok: true, shown: expect.stringContaining('11.848 kg Lactose monohydrate') });
    expect(workedExample(d, 3, 0).results.gain).toMatchObject({ ok: true, check: { pass: true } });
    expect(workedExample(d, 2, 1, { output: { value: '20.000', unit: 'kg' } }).results.yield).toMatchObject({ ok: true, check: { pass: false } });
  });

  it('TL-13 the calculation preview adjusts the API for the lot and compensates the filler', () => {
    const rows = dispensing(tablet(), { api: { assay: '98.0', lod: '2.0' } });
    expect(rows[0]!.adjusted).toMatchObject({ ok: true, value: expect.stringMatching(/^10\.41232/) });
    expect(rows[1]!.adjusted).toMatchObject({ ok: true, value: expect.stringMatching(/^11\.58767/) });
    expect(rows[2]!.adjusted).toBeUndefined();
  });

  it('TL-10 the process skeletons are valid drafts and start every stage with line clearance; what they leave open is listed by the master check', () => {
    const header = { productItemId: 'p', productCode: 'P', productName: 'P', type: 'dry syrup' as const, batchSize: '200', batchUnit: 'kg' as const, dispensingRooms: ['RM-101'] };
    const liquid = { ...header, type: 'solution' as const, batchSize: '1000', batchUnit: 'L' as const, densityGPerMl: '1.250', densityAtC: '25' };
    expect(SKELETON_LIST.map((s) => s.id)).toEqual(['syrup', 'drops', 'suspension', 'emulsion', 'dry-syrup', 'dry-syrup-granulated']);
    for (const s of SKELETON_LIST) {
      const h = s.id.startsWith('dry') ? header : liquid;
      const doc = masterSchema.parse({ header: h, formula: [], stages: skeletonStages(s.id, h) });
      expect(doc.stages.every((st) => st.steps.every((t) => findBlock(t.block)))).toBe(true);
      expect(masterChecks(doc).filter((p) => !/not set|not checked|no materials|choose/i.test(p.message))).toEqual([]);
    }
    // TL-11: a master that weighs names its dispensing rooms; a new one starts with none (the author picks them).
    const bare = masterSchema.parse({ header: { ...header, dispensingRooms: undefined }, formula: [], stages: skeletonStages(SKELETON_LIST[0]!.id, header) });
    expect(masterChecks(bare).filter((p) => p.path === 'header.dispensingRooms')).toEqual([{ level: 'error', path: 'header.dispensingRooms', rule: 'TL-11',
      message: 'The master weighs but names no dispensing rooms: choose them in the header (rooms of master data)' }]);
    // The rooms: the usual areas where every plant has them; a preparation and blending are left for the author (TL-11).
    const rooms = (id: string) => masterChecks(masterSchema.parse({ header, formula: [], stages: skeletonStages(id, header) })).filter((p) => p.rule === 'TL-11').map((p) => p.message.split(':')[0]);
    expect(rooms('dry-syrup-granulated')).toEqual(['Stage Binder solution', 'Stage Blending']);
    expect(skeletonStages('dry-syrup-granulated', header).map((s) => s.roomTypes.join())).toEqual(['', 'Granulation', '']);
    const ds = skeletonStages('dry-syrup', header);
    expect(ds.map((s) => s.steps.map((t) => t.block.id).join(' '))).toEqual(['line-clearance weigh sift dry-mix blend-uniformity stage-yield']);
    expect(ds[0]!.steps[1]!.settings).toEqual({ tolerance: '0.5' });
    expect(ds[0]!.produces).toEqual({ name: 'dry syrup powder', holdHours: 720 });
    const wg = skeletonStages('dry-syrup-granulated', header);
    const at = (stage: string, step: string) => wg.find((s) => s.key === stage)!.steps.find((t) => t.key === step)!;
    // Blending adds the extragranular materials: its yield is on the batch weight (17 Nov 2026 run, F11); the
    // granulation end point is checked by a second person.
    expect(at('blending', 'yield').settings.theoretical).toEqual({ header: 'batchMass' });
    expect(at('granulation', 'granulate').checker).toBe(true);
    expect(wg.map((s) => s.key)).toEqual(['binder', 'granulation', 'blending']);
  });

  it('a weigh step added from the library starts with the usual tolerance', () => {
    expect(stepFrom(block('weigh'), []).settings).toEqual({ tolerance: '0.5' });
    expect(stepFrom(block('sift'), []).settings).toEqual({});
  });

  it('copy to a new batch size scales typed batch quantities, not limits or quantities per tablet', () => {
    const d = scaleDoc(tablet(), '50');
    expect(d.header.batchSize).toBe('50');
    expect(d.stages[1]!.steps[6]!.settings.theoretical).toBe('11.500 kg');
    expect(d.stages[1]!.steps[6]!.settings.yieldLimit).toEqual({ low: '97.0', high: '100.5', unit: '%' });
    expect(d.formula[0]!.mg).toBe('100.0');
  });

  it('copy to a new batch size keeps a setting that is not a batch quantity (a weight per unit, a tolerance) as typed (API edition S1-1)', () => {
    const d = tablet();
    const kept = BLOCKS.flatMap((b) => b.settings.filter((s) => s.kind === 'quantity' && (s.notBatch)).map((s) => ({ b, s })));
    expect(kept.length).toBeGreaterThan(0);
    d.stages[1]!.steps.push(...kept.map(({ b, s }, i) => ({ ...d.stages[1]!.steps[0]!, key: `kept-${i}`, block: { id: b.id, version: b.version }, settings: { [s.name]: '12.5 mg' } })));
    const after = scaleDoc(d, String(Number(d.header.batchSize) * 2)).stages[1]!.steps.filter((t) => t.key.startsWith('kept-'));
    expect(after.map((t) => Object.values(t.settings)[0])).toEqual(kept.map(() => '12.5 mg'));
  });

  it('the changes view shows what changed, was added or removed since the previous version', () => {
    const prev = tablet();
    const next = tablet();
    next.formula[4]!.mg = '18.0';
    next.stages[2]!.steps.pop();
    next.stages[1]!.produces!.holdHours = 48;
    const diff = diffMasters(prev, next);
    const lines = diff.flatMap((s) => s.lines.filter((l) => l.change !== 'same').map((l) => `${s.title} ${l.key} ${l.change}`));
    expect(lines).toEqual(['Formula mcc changed', 'Stage 2: Granulation about changed', 'Stage 3: Compression yield removed']);
    expect(describeMaster(prev).map((s) => s.title)).toEqual(['Header', 'Formula', 'Stage 1: Binder solution', 'Stage 2: Granulation', 'Stage 3: Compression', 'Stage 4: Coating']);
  });

  it('TL-P1 a packing master reads in packing words: the pack and its packing materials, no formula and no coating', () => {
    const [top, materials] = describeMaster(packing());
    expect([top!.title, materials!.title]).toEqual(['Pack', 'Packing materials']);
    const text = [top, materials].flatMap((s) => s!.lines.map((l) => l.text)).join(' ');
    expect(text).not.toMatch(/formula|uncoated|coated weight/i);
    expect(text).toMatch(/Bottle, child-resistant cap, measuring cup; fill 60 mL \+ 1\.5 mL excess; 48 packs per shipper\./);
    expect(materials!.lines.length).toBe(packing().pack!.materials.length);
  });

  it('TL-P1 the plain view names a step\'s packing material by its name and code, and a count in master data\'s unit (nos), as the floor does', () => {
    const units = new Map([['pm-ctn', 'nos']]);
    const sections = describeMaster(packing(), units);
    const all = sections.flatMap((s) => s.lines.map((l) => l.text)).join(' ');
    expect(all).not.toMatch(/the batch quantity of/);
    expect(sections[1]!.lines.find((l) => l.key === 'carton')!.text).toBe('Carton (PM-205), carton: 1 carton per pack; printed, issued with a second person and reconciled; coded with the batch details.');
    // Without master data, as the master has it; a count of 1 per pack reads in its kind either way.
    expect(describeMaster(packing()).flatMap((s) => s.lines).find((l) => l.key === 'carton')!.text).toMatch(/: 1 carton per pack/);
    expect(all).toMatch(/Measuring cup 10 mL \(PM-203\), measuring device: 1 measuring device per pack/);
    expect(perPackText({ perPack: '0.002', unit: 'units', kind: 'shipper' })).toBe('1 shipper per 500 packs');
    expect(perPackText({ perPack: '2', unit: 'units', kind: 'desiccant' }, 'nos')).toBe('2 nos per pack');
    expect(perPackText({ perPack: '0.3', unit: 'units', kind: 'other' }, 'nos')).toBe('0.3 nos per pack');
    const steps = sections.flatMap((s) => s.lines).filter((l) => /^\d+\. (Issue|Reconcile) /.test(l.text)).map((l) => l.text);
    expect(steps.find((x) => /^\d+\. Issue Carton \(PM-205\): /.test(x))).toMatch(/Packing material: Carton \(PM-205\)\. Unit: nos\./);
    expect(steps.find((x) => /^\d+\. Reconcile Printed label \(PM-204\): /.test(x))).toMatch(/Printed material: Printed label \(PM-204\)\. Unit: units\./);
  });

  it('the plain view titles each step as the floor does and never shows a step\'s internal key', () => {
    const d = packing();
    const all = d.stages.flatMap((s) => s.steps);
    d.stages[1]!.steps[2]!.orderAfter = d.stages[1]!.steps[1]!.key;
    const lines = describeMaster(d).filter((s) => s.key.startsWith('stage:')).flatMap((s) => s.lines.filter((l) => l.key !== 'about'));
    const titles = d.stages.flatMap((s) => s.steps.map((t) => stepTitle(d, t)));
    expect(lines.map((l, i) => l.text.startsWith(`${/^\d+/.exec(l.text)![0]}. ${titles[i]}:`))).toEqual(titles.map(() => true));
    for (const l of lines) for (const t of all) expect(l.text, l.key).not.toContain(`(${t.key})`);
    expect(lines.map((l) => l.text).filter((x) => /Order-critical/.test(x)).map((x) => /Order-critical: [^.]*\.[^.]*\./.exec(x)![0]))
      .toEqual([`Order-critical: after step 2. ${stepTitle(d, d.stages[1]!.steps[1]!)}.`]);
    expect(lines.map((l) => /^\d+\. Issue [^:]+/.exec(l.text)?.[0]).filter(Boolean)).toEqual(['2. Issue Amber PET bottle 60 mL (PM-201)', '3. Issue Child-resistant cap 25 mm (PM-202)',
      '4. Issue Measuring cup 10 mL (PM-203)', '5. Issue Printed label (PM-204)', '6. Issue Carton (PM-205)', '7. Issue Leaflet (PM-206)']);
  });

  it('calculation checks: the author answers a warning; the answer is kept in the master and shown in the review and changes views', () => {
    const prev = tablet();
    prev.formula[0]!.name = 'Examplol hydrochloride';
    const warning = masterChecks(prev).find((p) => p.question?.key === 'label-basis/api')!;
    expect(blocking(warning)).toBe(true);
    expect(describeMaster(prev).at(-1)).toMatchObject({ title: 'Calculation checks', lines: [{ text: expect.stringMatching(/Not answered yet\.$/) }] });
    const next = answerDoc(prev, warning, 'as Examplol hydrochloride', 'The label for this market states the salt');
    expect(next.answers).toEqual({ 'label-basis/api': { about: warning.message, choice: 'as Examplol hydrochloride', reason: 'The label for this market states the salt' } });
    expect(masterSchema.parse(next).answers).toEqual(next.answers);
    expect(unplaced(masterChecks(next).filter(blocking))).toEqual([]);
    const line = describeMaster(next).at(-1)!.lines[0]!.text;
    expect(line).toMatch(/^Formula › Examplol hydrochloride: Label claim .* Answered: as Examplol hydrochloride\. Reason: The label for this market states the salt\.$/);
    expect(diffMasters(prev, next).flatMap((s) => s.lines.filter((l) => l.change !== 'same').map((l) => `${s.title} ${l.change}: ${l.text}`))).toEqual([`Calculation checks changed: ${line}`]);
    // A changed item asks again: the answer was for the warning as it read then.
    const changed = { ...next, formula: next.formula.map((l, i) => (i === 0 ? { ...l, mg: '90.0' } : l)) };
    expect(masterChecks(changed).find((p) => p.question?.key === 'label-basis/api')?.question?.answer).toBeUndefined();
  });
  it('B1: a copy takes the header values of the master picked, on every pick; an empty one stays empty', () => {
    const first = { ...tablet().header, batchSize: '100', densityGPerMl: '1.200' };
    const picked = { ...tablet().header, batchSize: '50' };
    delete picked.densityGPerMl;
    const typed = { ...tablet().header, productItemId: 'new', productCode: 'NEW-1', productName: 'New product' };
    const once = copiedHeader(typed, first, copiedKeys(typed, first));
    expect(once.densityGPerMl).toBe('1.200');
    const again = copiedHeader(once, picked, copiedKeys(once, picked));
    expect(again.batchSize).toBe('50');
    expect(again.densityGPerMl).toBeUndefined();
    expect([again.productItemId, again.productCode, again.productName]).toEqual(['new', 'NEW-1', 'New product']);
  });
  it('B2: removing a stage removes it from the other stages\' "uses"', () => {
    const d = tablet();
    d.stages[0]!.produces = { name: 'syrup', holdHours: 24 };
    d.stages[1]!.uses = [d.stages[0]!.key];
    const gone = d.stages[0]!.key;
    const { stages } = withoutStage(d, 0);
    expect(stages).toHaveLength(d.stages.length - 1);
    expect(stages.some((s) => s.uses.includes(gone))).toBe(false);
    expect(masterChecks({ ...d, stages }).map((p) => p.message).join('\n')).not.toMatch(/is not an earlier stage/);
  });
  it('the plain view names only the header values that apply to the product type, each with its unit', () => {
    const h = { ...tablet().header, type: 'solution' as const, claimPer: 'dose volume' as const, densityGPerMl: '1.060', densityAtC: '20', doseVolumeMl: '5' };
    expect(headerValuesText(h)).toBe('claim per dose volume; density 1.060 g/mL at 20 °C; dose volume 5 mL');
    const powder = { ...tablet().header, type: 'dry syrup' as const, claimPer: 'dose volume' as const, doseVolumeMl: '5', fillWeightG: '30' };
    delete powder.densityGPerMl;
    expect(headerValuesText(powder)).toBe('claim per dose volume; dose volume 5 mL; fill weight 30 g; volume after reconstitution not set');
  });
});

describe('fix S6: the copy dialog keeps what the author typed', () => {
  it('a copy picked fills only the values not typed; one typed stays; one emptied takes the picked master\'s', () => {
    const keys = ['batchSize', 'a', 'b'];
    const typed = new Set<PropertyKey>();
    const start: Record<string, unknown> = { batchSize: '', a: 'x', b: 'one' };
    const edited = { ...start, batchSize: '18.0' };
    noteTyped(typed, start, edited);
    const once = copiedHeader<Record<string, unknown>>(edited, { batchSize: '24.0', a: 'y', b: 'two' }, keys, typed);
    expect(once).toEqual({ batchSize: '18.0', a: 'y', b: 'two' });
    // The author empties the batch size: the next pick fills it, and a value not typed follows every pick.
    const emptied = { ...once, batchSize: '' };
    noteTyped(typed, once, emptied);
    const again = copiedHeader<Record<string, unknown>>(emptied, { batchSize: '30.0', b: 'three' }, keys, typed);
    expect(again).toEqual({ batchSize: '30.0', b: 'three' });
    // Typed again, then picked again: it stays.
    const retyped = { ...again, b: 'mine' };
    noteTyped(typed, again, retyped);
    expect(copiedHeader<Record<string, unknown>>(retyped, { batchSize: '40.0', a: 'z', b: 'four' }, keys, typed)).toEqual({ batchSize: '40.0', a: 'z', b: 'mine' });
  });
});
