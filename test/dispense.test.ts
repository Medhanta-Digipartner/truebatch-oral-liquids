import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect, type Sql } from '../server/db.js';
import { links } from '../server/links.js';
import { refreshOpen } from '../server/dispense.js';
import { afterUndo, counts, fullTarget, inUnit, lineKeys, requirements, taken, targetReason, type Dispense } from '../shared/engine/dispense.js';
import { masterSchema, type MasterDoc } from '../shared/master/schema.js';
import { call, freshApp, login, proofFor, seedUser, TEST_DATABASE_URL, type TestApp } from './helpers.js';
import { ev, tablet } from './engine-fixture.js';
import { evaluate } from '../shared/engine/values.js';
import { headline } from '../shared/engine/plain.js';

// Dispensing in MMS (owner, 29 Nov 2026): TrueBatch publishes what each weighing step must dispense
// (report.batch_requirement_v1, the engine's own target) and the weighing step takes MMS's weighings
// (report.dispense_v1, a stand-in table with the agreed columns, read with TrueBatch's restricted login): the lot, the
// balance, the gross and tare weights (their sums), never typed while MMS publishes them. Off, or not readable: typed as
// before. Down: typed, marked typed by hand.

const PRD = '7f1c2a40-0d4b-4f6e-9a51-3c2b1e0d9f11';
const PVP = '2b8e6c1d-5a3f-4e2b-8c7d-1f0e9d8c7b6a';
// Loop round 3 (Capsules): the fixture's formula quantities for the batch before the lot (100.0 and 120.0 mg × 100 000).
const NOMINAL_API = '10';
const NOMINAL_LAC = '12';

// The fixture's binder weighing (a plain target) and its API and lactose weighings (a target of the lot; a filler
// compensating the API), every weighing stage open at once.
function master(): MasterDoc {
  const d = tablet();
  const [binder, g] = d.stages;
  d.header.productItemId = PRD;
  d.formula.find((l) => l.key === 'pvp')!.materialItemId = PVP;
  d.stages = [{ ...binder!, steps: [binder!.steps[0]!] }, { ...g!, uses: [], steps: [g!.steps[0]!, g!.steps[1]!, g!.steps[6]!] }];
  return masterSchema.parse(d);
}

const row = (o: Partial<Dispense>): Dispense => ({ dispenseId: 'd1', batchNumber: 'TB260001', lineKey: 'pvp', materialCode: 'MAT-003', materialMasterId: PVP, lotNumber: 'PVP-1',
  containerNo: 1, gross: '0.700', tare: '0.100', net: '0.600', unit: 'kg', balanceCode: 'BAL-01', balanceSerial: 'SN-77', entry: 'balance', toleranceResult: 'within',
  exceptionReason: null, qaDecidedBy: null, weighedBy: 'OP ONE', weighedAt: '2026-11-29 10:00', verifiedBy: 'OP TWO', status: 'dispensed', boothCode: 'BTH-1', dataAsOf: null, simulated: false, product: 'truebatch_liquids', ...o });
const pvp = { code: 'MAT-003', name: 'Povidone K30', materialItemId: PVP };

describe('the requirement and the weighings, worked out in the engine', () => {
  it('line keys: the formula line; made unique by the step where a line is weighed more than once (a sub-batch, two steps)', () => {
    expect([...lineKeys(tablet())]).toEqual([['0.1.0.1', 'pvp'], ['1.1.0.1', 'api'], ['1.1.1.1', 'lactose']]);
    const d = tablet();
    const w = d.stages[1]!.steps[0]!;
    d.stages[1]!.steps = [{ ...w, key: 'w1' }, { ...w, key: 'w2' }];
    d.stages[3]!.steps = [{ ...d.stages[0]!.steps[0]!, key: 'wc' }];
    expect([...lineKeys(d)]).toEqual([['0.1.0.1', 'pvp@0.1.0'], ['1.1.0.1', 'api@1.1.0'], ['1.1.1.1', 'api@1.1.1'], ['3.1.0.1', 'pvp@3.1.0'], ['3.2.0.1', 'pvp@3.2.0']]);
  });

  it('the target is the engine\'s: a plain line at once; a target of the lot only with the lot, naming it; a filler once the lines it compensates are weighed', () => {
    const none = requirements(tablet(), [], new Date());
    expect(none.map((r) => [r.lineKey, r.target, r.unit, r.tolerance, r.targetLot, r.role])).toEqual([
      ['pvp', '1.000', 'kg', '0.5', null, 'excipient'], ['api', null, 'kg', '0.5', null, 'api'], ['lactose', null, 'kg', '0.5', null, 'excipient']]);
    // Loop round 3 (Capsules): while the target is not known, the formula quantity before the lot (MMS: "covers the line").
    expect(none.map((r) => r.nominal)).toEqual([null, NOMINAL_API, NOMINAL_LAC]);
    expect(none[0]).toMatchObject({ stepKey: '0.1.0.1', stepName: 'Binder solution › Weigh a material: Povidone K30', materialCode: 'MAT-003', materialMasterId: 'mat-pvp' });
    const lot = { lot: 'API-1', assay: { value: '99.1', unit: '%' }, lod: { value: '0.4', unit: '%' } };
    const api = requirements(tablet(), [ev('started', '1.1.0.1'), ev('value', '1.1.0.1', { payload: { values: lot } })], new Date()).find((r) => r.lineKey === 'api')!;
    // 100.0 mg/mL × 100 L = 10.000 kg; × 100 / (99.1 × (100 − 0.4) / 100) on the dried basis.
    expect(api).toMatchObject({ targetLot: 'API-1', unit: 'kg' });
    // Loop round 3 (1 Dec 2026): published as worked out, to 12 significant figures (MMS shows it at its readability).
    expect(api.target).toMatch(/^\d+\.\d{10}$/);
    expect(Number(api.target)).toBeCloseTo(10 * 100 / (99.1 * 0.996), 9);
  });

  it('fix 30 Nov 2026 (TL260009): a small target is shown to 4 significant figures, published and checked as worked out, so MMS and TrueBatch agree', () => {
    const d = tablet();
    // A line of 0.2014074… mg per mL: 0.020140743… kg for the 100 L batch (the assay-adjusted API target of the run).
    d.formula.find((l) => l.key === 'pvp')!.mg = '0.201407435156876';
    const [r] = requirements(d, [], new Date());
    expect([r!.target, r!.unit]).toEqual(['0.0201407435157', 'kg']);
    const at = (net: string) => evaluate(d, [ev('started', '0.1.0.1'), ev('value', '0.1.0.1', { payload: { values: { gross: { value: net, unit: 'kg' }, tare: { value: '0', unit: 'kg' } } } })], { stage: 0, sub: 1, step: 0, round: 1 },
      { gross: { value: net, unit: 'kg' }, tare: { value: '0', unit: 'kg' } });
    const out = at('0.0200');
    expect(out.target).toMatchObject({ toWeigh: '0.02014' });
    expect(headline(out.target!)).toBe('0.02014 kg');
    // 0.0200 kg against 0.02014 kg is −0.7 %: out of ± 0.5 % (MMS, reading the published 0.02014 kg, says the same).
    expect(out.netCheck).toMatchObject({ check: { pass: false, shown: expect.stringMatching(/^0\.0200+ kg is -0\.7 % from 0\.02014 kg \(target\); limit ± 0\.5 %: OUT OF LIMITS$/) } });
    expect(at('0.02005').netCheck).toMatchObject({ check: { pass: true } });
  });

  it('target_reason: why a target is not known yet, in words for the booth; null once it is', () => {
    const LOT = "lot not picked yet in the batch record (target depends on the lot's assay)";
    const FILLER = 'compensating filler: weigh Examplol first (Granulation › Weigh a material: Examplol): Lactose monohydrate compensates its adjusted quantity';
    expect(requirements(tablet(), [], new Date()).map((r) => [r.lineKey, r.reason])).toEqual([['pvp', null], ['api', LOT], ['lactose', FILLER]]);
    // The lot recorded without its certificate values (typed by hand, not yet typed): the target waits for them.
    const bare = requirements(tablet(), [ev('started', '1.1.0.1'), ev('value', '1.1.0.1', { payload: { values: { lot: 'API-1' } } })], new Date()).find((r) => r.lineKey === 'api')!;
    expect(bare).toMatchObject({ target: null, reason: "lot's certificate values not complete yet in the batch record" });
    const lot = { lot: 'API-1', assay: { value: '99.1', unit: '%' }, lod: { value: '0.4', unit: '%' } };
    expect(requirements(tablet(), [ev('started', '1.1.0.1'), ev('value', '1.1.0.1', { payload: { values: lot } })], new Date()).find((r) => r.lineKey === 'api')!.reason).toBeNull();
    // A step set not applicable.
    const na = requirements(tablet(), [ev('not_applicable', '0.1.0.1', { payload: { reason: 'premix bought in' } })], new Date()).find((r) => r.lineKey === 'pvp')!;
    expect(na).toMatchObject({ target: null, reason: 'step not applicable for this batch' });
    // The vehicle made up to volume (q.s.): no quantity of its own; a target of a lot by content.
    const d = tablet();
    delete d.formula.find((l) => l.key === 'pvp')!.mg;
    expect(requirements(d, [], new Date()).find((r) => r.lineKey === 'pvp')).toMatchObject({ target: null, reason: 'made up to volume (q.s.): no fixed quantity to dispense' });
    d.formula[0]!.adjust = { content: { formulaQuantityIs: 'dry' } };
    expect(targetReason(d, d.stages[1]!.steps[0]!, false, true)).toBe("lot not picked yet in the batch record (target depends on the lot's content)");
  });

  it('loop round 2 (1 Dec 2026): weights at the balance readability MMS publishes; the check of the net shows the net as its own line wrote it', () => {
    // A 0.01 g balance in g, for a step in kg: 330.66 g − 250.00 g = 80.66 g is 0.08066 kg (not "0.0807 kg", "0.3306… kg").
    const g = taken([row({ gross: '330.6600', tare: '250.0000', net: '80.6600', unit: 'g', readability: '0.0100' })], pvp, 'kg', null);
    expect(g).toMatchObject({ ok: true, value: { gross: '0.33066', tare: '0.25000', net: '0.08066', unit: 'kg' } });
    expect(g.ok && g.value.shown).toMatch(/^MMS dispensing, lot PVP-1, 1 weighing \(net 0\.08066 kg\): container 1: gross 330\.66 − tare 250\.00 = net 80\.66 g on BAL-01/);
    // A 0.001 kg balance: MMS's 4 decimals are shown at the balance's 3.
    const kg = taken([row({ gross: '12.5000', tare: '0.5000', net: '12.0000', readability: '0.0010' })], pvp, 'kg', null);
    expect(kg.ok && kg.value.shown).toContain('gross 12.500 − tare 0.500 = net 12.000 kg');
    const d = tablet();
    const at = (gross: string, tare: string) => evaluate(d, [ev('started', '0.1.0.1')], { stage: 0, sub: 1, step: 0, round: 1 },
      { gross: { value: gross, unit: 'kg' }, tare: { value: tare, unit: 'kg' } });
    const small = at('0.33066', '0.25000');
    expect(small.net).toMatchObject({ shown: '0.33066 kg − 0.25000 kg = 0.08066 kg' });
    expect(small.netCheck).toMatchObject({ shown: expect.stringMatching(/^0\.08066 kg is /) });
    // TA260009: "12.0000 kg is 0.0 % from 12.000 kg": the net is checked as its line wrote it.
    expect(at('12.500', '0.500').netCheck).toMatchObject({ shown: expect.stringMatching(/^12\.000 kg is /) });
  });

  it('units convert exactly within a kind, never across kinds', () => {
    expect([inUnit('1500', 'g', 'kg')?.toString(), inUnit('0.25', 'kg', 'g')?.toString(), inUnit('750', 'mg', 'g')?.toString(), inUnit('0.0001', 'g', 'mg')?.toString()])
      .toEqual(['1.5', '250', '0.75', '0.1']);
    expect([inUnit('1', 'L', 'kg'), inUnit('1', 'nos', 'kg'), inUnit('ten', 'g', 'kg')]).toEqual([null, null, null]);
  });

  it('the weighings of a line are summed in the step\'s unit (g as kg exactly); a cancelled one counts for nothing', () => {
    const t = taken([row({}), row({ dispenseId: 'd2', containerNo: 2, gross: '500', tare: '100', net: '400', unit: 'g' }), row({ dispenseId: 'd3', containerNo: 3, status: 'cancelled' })], pvp, 'kg', null);
    expect(t).toMatchObject({ ok: true, value: { lot: 'PVP-1', balanceCode: 'BAL-01', gross: '1.200', tare: '0.200', net: '1.000', unit: 'kg', ref: 'd1,d2', balances: [{ code: 'BAL-01', most: '0.6' }] } });
    expect(t.ok && t.value.shown).toBe('MMS dispensing, lot PVP-1, 2 weighings (net 1.000 kg): container 1: gross 0.700 − tare 0.100 = net 0.600 kg on BAL-01 (S/N SN-77), booth BTH-1, '
      + 'weighed by OP ONE at 2026-11-29 10:00, verified by OP TWO; container 2: gross 500.00 − tare 100.00 = net 400.00 g on BAL-01 (S/N SN-77), booth BTH-1, weighed by OP ONE at 2026-11-29 10:00, verified by OP TWO');
  });

  it('a weighing outside tolerance or typed in MMS carries QA\'s decision there', () => {
    const t = taken([row({ toleranceResult: 'outside_qa_approved', entry: 'typed_qa_approved', qaDecidedBy: 'QA ONE', exceptionReason: 'Balance printer down; weight checked by QA.' })], pvp, 'kg', null);
    expect(t.ok && t.value.shown).toContain('verified by OP TWO; typed and outside tolerance, approved by QA (QA ONE): Balance printer down; weight checked by QA');
  });

  it('a weighing QA refused in MMS (typed or outside tolerance) never counts: its stock went back', () => {
    const t = taken([row({}), row({ dispenseId: 'd2', containerNo: 2, entry: 'typed_qa_refused' }), row({ dispenseId: 'd3', containerNo: 3, toleranceResult: 'outside_qa_refused' })], pvp, 'kg', null);
    expect(t).toMatchObject({ ok: true, value: { net: '0.600', ref: 'd1' } });
    expect(taken([row({ entry: 'typed_qa_refused' })], pvp, 'kg', null)).toMatchObject({ ok: false });
  });

  it('fix 30 Nov 2026: a weighing MMS cancelled, or made before the step was last undone, counts for nothing', () => {
    expect(taken([row({ status: 'cancelled' })], pvp, 'kg', null)).toMatchObject({ ok: false, problems: [expect.stringMatching(/MMS has no weighing of MAT-003/)] });
    const undone = [{ kind: 'value', at: '2026-11-29T04:00:00Z' }, { kind: 'undone', at: '2026-11-29T04:31:00Z' }];
    const rows = afterUndo([row({ weighedAt: '2026-11-29 04:30:00+00' }), row({ dispenseId: 'd2', containerNo: 2, weighedAt: '2026-11-29 04:32:00+00' }), row({ dispenseId: 'd3', weighedAt: null })], undone);
    expect(rows.map((r) => [r.dispenseId, !!r.beforeUndo, counts(r)])).toEqual([['d1', true, false], ['d2', false, true], ['d3', false, true]]);
    expect(afterUndo([row({})], [{ kind: 'value', at: '2026-11-29T04:00:00Z' }])[0]!.beforeUndo).toBeUndefined();
  });

  it('a simulated balance: refused outside a demo installation; taken in a demo, said clearly in the record', () => {
    const sim = [row({ simulated: true })];
    expect(taken(sim, pvp, 'kg', null)).toEqual({ ok: false, problems: ['MMS weighing 1 was weighed on a simulated balance (BAL-01): only a demo or training installation takes it. Weigh it again on a real balance in MMS.'] });
    const demo = taken(sim, pvp, 'kg', null, true);
    expect(demo.ok && demo.value.shown).toContain('container 1 (SIMULATED BALANCE, demo): gross 0.700');
  });

  it('refused in words: none yet, another material, two lots, not the lot of the target, not a weight, gross − tare not the net', () => {
    const no = (rows: Dispense[], lot: string | null = null) => { const t = taken(rows, pvp, 'kg', lot); return t.ok ? [] : t.problems; };
    expect(no([row({ status: 'cancelled' })])).toEqual(['MMS has no weighing of MAT-003 Povidone K30 for this line yet: dispense it in MMS, then take it here.']);
    expect(no([row({ materialMasterId: 'other', materialCode: 'MAT-999' })])).toEqual(['MMS weighed MAT-999 for this line, not MAT-003 Povidone K30: cancel that weighing in MMS.']);
    expect(no([row({}), row({ dispenseId: 'd2', lotNumber: 'PVP-2' })])).toEqual(['MMS weighed lots PVP-1 and PVP-2 for this line: one weighing step takes one lot. Cancel the weighings of the other lot in MMS, or raise a deviation.']);
    expect(no([row({})], 'PVP-9')).toEqual(['MMS weighed lot PVP-1, but this step\'s target was worked out for lot PVP-9: weigh lot PVP-9 in MMS, or undo the step to weigh another lot.']);
    expect(no([row({})], 'pvp-1')).toEqual([]);
    // A liquid weighed by volume: no density is assumed, MMS weighs it.
    expect(no([row({ unit: 'L' })])).toEqual(['MMS weighing 1 is in L, not a weight in kg\'s kind.']);
    expect(no([row({ unit: 'mL', gross: '700', tare: '100', net: '600' })])).toEqual(['MMS weighing 1 is in mL, not a weight in kg\'s kind.']);
    expect(no([row({ net: '0.500' })])).toEqual(['MMS weighing 1: gross 0.700 − tare 0.100 is not its net 0.500 kg.']);
  });
});

let t: TestApp;
let off: TestApp;
let provider: Sql;
let MMS = '';
let LB = '';
const cookies: Record<string, string> = {};
const offCookies: Record<string, string> = {};
const item = (itemId: string, c: string, name: string) => ({ itemId, code: c, name, version: 1, active: true });
function seedMaster(a: TestApp) {
  a.master.products_.push({ ...item(PRD, 'PRD-001', 'Examplol 500 mg/5 mL oral solution'), strength: '500 mg/5 mL', dosageForm: 'oral solution' });
  for (const l of master().formula) a.master.materials_.push({ ...item(l.materialItemId, l.code, l.name), category: null, unit: 'kg' });
  a.master.equipment_.push({ ...item('eq-bal', 'BAL-01', 'Balance 60 kg'), kind: 'instrument', type: 'balance', room: 'DSP-01' },
    { ...item('eq-bal2', 'BAL-02', 'Balance 60 kg'), kind: 'instrument', type: 'balance', room: 'GRN-01' });
}

beforeAll(async () => {
  t = await freshApp(async (db) => {
    MMS = `${db.schema}_mms`;
    LB = `${db.schema}_lb`;
    await db.owner.unsafe(`
      create schema ${MMS}; create schema ${LB};
      create table ${MMS}.lot_v1 (lot_number text, kind text, material_master_id text, material_code text, product_code text, status text, expiry_date date, retest_date date,
        qc_report_ref text, read_at timestamptz default now(), data_as_of timestamptz default now(), stock numeric, unit text);
      create table ${MMS}.lot_test_v1 (lot_number text, report_ref text, test text, value numeric, unit text, basis text, read_at timestamptz default now(), data_as_of timestamptz default now());
      create table ${MMS}.dispense_v1 (dispense_id uuid default gen_random_uuid(), batch_number text, line_key text, material_code text, material_master_id uuid, lot_number text,
        container_no int, gross numeric, tare numeric, net numeric, unit text, balance_code text, balance_serial text, entry text default 'balance',
        tolerance_result text default 'within', exception_reason text, qa_decided_by text, weighed_by text default 'OP ONE', weighed_at timestamptz default now(),
        verified_by text, status text default 'dispensed', booth_code text, read_at timestamptz default now(), data_as_of timestamptz default now(),
        simulated boolean default false, product text default 'truebatch_liquids');
      create table ${MMS}.dispense_lot_pick_v1 (pick_id uuid default gen_random_uuid(), batch_number text, line_key text, material_code text, material_master_id uuid,
        lot_number text, picked_by text, picked_at timestamptz default now(), product text default 'truebatch_liquids', pick_reason text, change_reason text,
        read_at timestamptz default now(), data_as_of timestamptz default now());
      create table ${LB}.equipment_status_v1 (master_id text, code text, kind text, state text, fit_for_use boolean, blockers text[], warnings text[], in_use_batch text,
        cleaned_at timestamptz, cleaned_by text, checked_at timestamptz default now(), read_at timestamptz default now(), data_as_of timestamptz default now());
      insert into ${LB}.equipment_status_v1 (master_id, code, kind, state, fit_for_use, blockers, warnings) values
        ('eq-bal', 'BAL-01', 'instrument', 'clean', true, '{}', '{}'), ('eq-bal2', 'BAL-02', 'instrument', 'clean', true, '{}', '{}');
      insert into ${MMS}.lot_v1 (lot_number, kind, material_master_id, material_code, status, expiry_date, qc_report_ref) values
        ('PVP-1', 'material', '${PVP}', 'MAT-003', 'approved', '2099-01-31', 'QC-26-301'), ('PVP-2', 'material', '${PVP}', 'MAT-003', 'approved', '2099-01-31', 'QC-26-302'),
        ('API-OK', 'material', 'mat-api', 'MAT-001', 'approved', '2099-01-31', 'QC-26-101'), ('API-2', 'material', 'mat-api', 'MAT-001', 'approved', '2099-01-31', 'QC-26-102');
      insert into ${MMS}.lot_test_v1 (lot_number, report_ref, test, value, unit, basis) values
        ('API-OK', 'QC-26-101', 'Assay', 99.1, '%', 'dried'), ('API-OK', 'QC-26-101', 'LOD', 0.4, '%', 'as is'),
        ('API-2', 'QC-26-102', 'Assay', 98.0, '%', 'dried'), ('API-2', 'QC-26-102', 'LOD', 0.5, '%', 'as is');
      grant usage on schema ${MMS}, ${LB} to truebatch_liquids_app;
      grant select on all tables in schema ${MMS}, ${LB} to truebatch_liquids_app;`);
    provider = connect(TEST_DATABASE_URL, { role: 'truebatch_liquids_app', link: true });
    return links({ mms: provider, logbook: provider }, { mms: MMS, logbook: LB });
  });
  off = await freshApp();
  seedMaster(t);
  seedMaster(off);
  for (const [name, perms] of Object.entries({ author: ['truebatch_liquids.master.author'], issuer: ['truebatch_liquids.batch.issue'], asha: ['truebatch_liquids.batch.operate', 'truebatch_liquids.batch.check'], ravi: ['truebatch_liquids.batch.check'] } as const)) {
    await seedUser(t.owner, name, [...perms]);
    cookies[name] = (await login(t.app, name)).cookie;
    // The stand-in for core knows each person once: the second installation has its own people.
    await seedUser(off.owner, `${name}2`, [...perms]);
    offCookies[name] = (await login(off.app, `${name}2`)).cookie;
  }
});
afterAll(async () => {
  await provider?.end();
  for (const s of [MMS, LB]) if (s) await t.owner.unsafe(`drop schema if exists ${s} cascade`);
  await t?.close();
  await off?.close();
});

const as = (who: string, method: 'GET' | 'POST', url: string, body?: object, a = t) => call(a.app, (a === t ? cookies : offCookies)[who]!, method, url, body);
async function issue(a = t) {
  const res = await as('author', 'POST', '/api/masters', { doc: master() }, a);
  expect(res.statusCode, res.body).toBe(200);
  const { id } = res.json() as { id: number };
  for (const s of ['in_review', 'approved', 'effective']) await a.owner`update master_versions set state = ${s} where id = ${id}`;
  const b = await as('issuer', 'POST', '/api/batches', { masterVersionId: id, proof: proofFor(a === t ? 'issuer' : 'issuer2') }, a);
  expect(b.statusCode, b.body).toBe(200);
  return b.json() as { id: number; batchNo: string };
}
type StepJson = { id: string; state: string; values: Record<string, unknown>; source: Record<string, { from: string; state?: string; shown?: string }>; problems: string[];
  contentHash: string; results: Record<string, { ok: boolean; value?: string; check?: { pass: boolean } }> };
const stepOf = async (id: number, key: string, a = t) => ((await as('asha', 'GET', `/api/batches/${id}`, undefined, a)).json() as { steps: StepJson[] }).steps.find((s) => s.id === key)!;
const act = (id: number, key: string, action: string, body: object = {}, a = t) => as('asha', 'POST', `/api/batches/${id}/steps/${key}/${action}`, body, a);
const record = (id: number, key: string, values: object, a = t) => act(id, key, 'record', { values }, a);
const take = (id: number, key: string) => record(id, key, { dispense: 'mms' });
const done = async (id: number, key: string, a = t) => act(id, key, 'done', { proof: proofFor(a === t ? 'asha' : 'asha2'), contentHash: (await stepOf(id, key, a)).contentHash }, a);
const problems = async (p: ReturnType<typeof record>) => ((await p).json() as { problems: string[] }).problems;
type Req = { batch_number: string; product_code: string; product_master_id: string | null; batch_status: string; line_key: string; step_key: string; step_name: string;
  material_code: string; material_master_id: string | null; role: string; target_quantity: string | null; unit: string | null; tolerance_pct: string | null;
  target_lot_number: string | null; dispensed: boolean; read_at: Date; data_as_of: Date; target_reason: string | null; undone_at: Date | null; undo_reason: string | null; nominal_quantity: string | null };
const published = (batchNo: string, a = t) => a.owner.unsafe<Req[]>(`select *, target_quantity::text as target_quantity, tolerance_pct::text as tolerance_pct
  from ${a.schema}_report.batch_requirement_v1 where batch_number = $1 order by step_key`, [batchNo]);
const weigh = (batchNo: string, line: string, rows: string) => t.owner.unsafe(`insert into ${MMS}.dispense_v1 (batch_number, line_key, material_code, material_master_id, lot_number,
  container_no, gross, tare, net, unit, balance_code, balance_serial, verified_by, booth_code, tolerance_result, qa_decided_by, exception_reason)
  select '${batchNo}', '${line}', x.* from (values ${rows}) x`);
const PVP_ROW = (c: number, gross: string, tare: string, net: string, unit = 'kg', lot = 'PVP-1', bal = 'BAL-01') =>
  `('MAT-003', '${PVP}'::uuid, '${lot}', ${c}, ${gross}, ${tare}, ${net}, '${unit}', '${bal}', 'SN-${bal}', 'OP TWO', 'BTH-1', 'within', null, null)`;

describe('batch_requirement_v1: what each weighing step must dispense, read by MMS', () => {
  it('a new batch lists every weighing step: its line, the engine\'s target and tolerance, the batch status (as batch_fact_v1), not yet dispensed', async () => {
    const b = await issue();
    const rows = await published(b.batchNo);
    expect(rows.map((r) => [r.line_key, r.step_key, r.material_code, r.role, r.target_quantity, r.unit, r.tolerance_pct, r.target_lot_number, r.dispensed, r.target_reason])).toEqual([
      ['pvp', '0.1.0.1', 'MAT-003', 'excipient', '1.000', 'kg', '0.5', null, false, null],
      ['api', '1.1.0.1', 'MAT-001', 'api', null, 'kg', '0.5', null, false, "lot not picked yet in the batch record (target depends on the lot's assay)"],
      ['lactose', '1.1.1.1', 'MAT-002', 'excipient', null, 'kg', '0.5', null, false, 'compensating filler: weigh Examplol first (Granulation › Weigh a material: Examplol): Lactose monohydrate compensates its adjusted quantity']]);
    // target_reason is the view's last column (columns are only ever added at the end).
    const cols = await t.owner.unsafe<{ name: string }[]>(`select attname as name from pg_attribute where attrelid = '${t.schema}_report.batch_requirement_v1'::regclass and attnum > 0 order by attnum`);
    expect(cols.map((c) => c.name).slice(-8, -4)).toEqual(['dispensed', 'read_at', 'data_as_of', 'target_reason']);
    expect(rows.map((r) => r.nominal_quantity)).toEqual([null, NOMINAL_API, NOMINAL_LAC]);
    expect(rows[0]).toMatchObject({ batch_number: b.batchNo, product_code: 'PRD-001', product_master_id: PRD, batch_status: 'IN_PRODUCTION', material_master_id: PVP,
      step_name: 'Binder solution › Weigh a material: Povidone K30' });
    // A master-data id that is not a uuid (the fixture's) is published as null, never as an error.
    expect(rows[1]!.material_master_id).toBeNull();
    expect(rows[0]!.read_at).toBeInstanceOf(Date);
    const [v] = await t.owner.unsafe<{ barrier: boolean }[]>(`select coalesce('security_barrier=true' = any(reloptions), false) as barrier from pg_class
      where relname = 'batch_requirement_v1' and relnamespace = '${t.schema}_report'::regnamespace`);
    expect(v!.barrier).toBe(true);
  });

  it('the app may only add requirement rows (insert-only): its own login cannot change or delete one', async () => {
    const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string }) => e.code);
    expect(await code(t.sql`update batch_requirement set target = 2`)).toBe('42501');
    expect(await code(t.sql`delete from batch_requirement`)).toBe('42501');
    // Not even the database owner: the insert-only trigger refuses it.
    expect(await t.owner`update batch_requirement set target = 2`.then(() => 'ok', (e: Error) => e.message)).toBe('batch_requirement is insert-only');
  });

  it('a target of the lot is worked out when the lot is recorded, names the lot and is the step\'s own target; a filler follows once the API is weighed', async () => {
    const b = await issue();
    await act(b.id, '1.1.0.1', 'start');
    expect((await record(b.id, '1.1.0.1', { lot: 'API-OK' })).statusCode).toBe(200);
    const s = await stepOf(b.id, '1.1.0.1');
    const api = (await published(b.batchNo)).find((r) => r.line_key === 'api')!;
    expect(api).toMatchObject({ target_lot_number: 'API-OK', unit: 'kg', target_reason: null });
    expect(api.target_quantity).toBe(fullTarget((s.results.target as { value: string }).value));
    // The lactose compensates the API's adjusted quantity (T10): known now, and not a target of a lot.
    const lac = (await published(b.batchNo)).find((r) => r.line_key === 'lactose')!;
    expect(lac.target_quantity).not.toBeNull();
    expect(lac.target_lot_number).toBeNull();
  });

  it('a batch whose requirement is not kept yet (issued before) is listed by the per-minute job', async () => {
    const b = await issue();
    await t.owner.unsafe('alter table batch_requirement disable trigger batch_requirement_insert_only');
    await t.owner`delete from batch_requirement where batch_id = ${b.id}`;
    await t.owner.unsafe('alter table batch_requirement enable trigger batch_requirement_insert_only');
    expect(await published(b.batchNo)).toEqual([]);
    expect(await refreshOpen(t.sql)).toBeGreaterThanOrEqual(3);
    expect((await published(b.batchNo)).map((r) => r.line_key)).toEqual(['pvp', 'api', 'lactose']);
    expect(await refreshOpen(t.sql)).toBe(0);
  });
});

describe('the weighing step takes MMS\'s weighings (link on)', () => {
  it('while MMS publishes its weighings the weights and the balance are not typed; none yet: said in words', async () => {
    const b = await issue();
    await act(b.id, '0.1.0.1', 'start');
    expect(await problems(record(b.id, '0.1.0.1', { gross: '1.200', tare: '0.200', balance: 'eq-bal' }))).toEqual([
      'Balance comes from MMS dispensing: weigh in MMS, then take it from MMS here.', 'Gross weight comes from MMS dispensing: weigh in MMS, then take it from MMS here.',
      'Tare weight comes from MMS dispensing: weigh in MMS, then take it from MMS here.']);
    expect((await as('asha', 'GET', `/api/batches/${b.id}/dispense?key=0.1.0.1`)).json()).toEqual({ link: 'ok', lineKey: 'pvp', rows: [], problems: [] });
    expect(await problems(take(b.id, '0.1.0.1'))).toEqual(['MMS has no weighing of MAT-003 Povidone K30 for this line yet: dispense it in MMS, then take it here.']);
  });

  it('"Take from MMS": the lot, the balance, the sums of gross and tare (g as kg exactly); the step\'s own check; signed only while MMS still has the same weighings', async () => {
    const b = await issue();
    await act(b.id, '0.1.0.1', 'start');
    await weigh(b.batchNo, 'pvp', `${PVP_ROW(1, '0.700', '0.100', '0.600')}, ${PVP_ROW(2, '500', '100', '400', 'g')}`);
    // A weighing MMS made for another product's batch record of the same number and line is not this product's.
    await t.owner.unsafe(`insert into ${MMS}.dispense_v1 (batch_number, line_key, material_code, material_master_id, lot_number, container_no, gross, tare, net, unit, balance_code, product)
      values ('${b.batchNo}', 'pvp', 'MAT-003', '${PVP}', 'PVP-2', 9, 5, 1, 4, 'kg', 'BAL-01', 'truebatch')`);
    const shown = (await as('asha', 'GET', `/api/batches/${b.id}/dispense?key=0.1.0.1`)).json() as { link: string; rows: Dispense[]; net: { value: string; unit: string }; lot: string };
    expect(shown).toMatchObject({ link: 'ok', lot: 'PVP-1', net: { value: '1.000', unit: 'kg' } });
    expect(shown.rows.map((r) => [r.containerNo, r.gross, r.tare, r.net, r.unit, r.balanceCode])).toEqual([[1, '0.700', '0.100', '0.600', 'kg', 'BAL-01'], [2, '500.00', '100.00', '400.00', 'g', 'BAL-01']]);
    const r = await take(b.id, '0.1.0.1');
    expect(r.statusCode, r.body).toBe(200);
    const s = await stepOf(b.id, '0.1.0.1');
    expect(s.values).toMatchObject({ lot: 'PVP-1', balance: { itemId: 'eq-bal', code: 'BAL-01' }, gross: { value: '1.200', unit: 'kg' }, tare: { value: '0.200', unit: 'kg' } });
    expect(s.results.net).toMatchObject({ ok: true, value: '1' });
    expect(s.results.netCheck?.check?.pass).toBe(true);
    expect(s.source.lot).toMatchObject({ from: 'mms' });
    expect(s.source.balance).toMatchObject({ from: 'logbook' });
    expect(s.source.gross).toMatchObject({ from: 'mms' });
    expect(s.source.gross!.shown).toMatch(/^MMS dispensing, lot PVP-1, 2 weighings \(net 1\.000 kg\): container 1: gross 0\.700 − tare 0\.100 = net 0\.600 kg on BAL-01 \(S\/N SN-BAL-01\)/);
    // Pulled: never typed over.
    expect(await problems(record(b.id, '0.1.0.1', { gross: '1.300' }))).toEqual(['Gross weight comes from MMS dispensing: weigh in MMS, then take it from MMS here.']);
    // MMS weighs one more container after the weights were taken: the step is not signed until they are taken again.
    await weigh(b.batchNo, 'pvp', PVP_ROW(3, '0.050', '0.010', '0.040'));
    const late = await done(b.id, '0.1.0.1');
    expect(late.statusCode).toBe(409);
    expect((late.json() as { problems: string[] }).problems).toEqual(['MMS dispensing of this line changed since the weights were taken (a weighing added or cancelled there): take them from MMS again, then sign.']);
    await t.owner.unsafe(`update ${MMS}.dispense_v1 set status = 'cancelled' where batch_number = '${b.batchNo}' and container_no = 3`);
    expect((await done(b.id, '0.1.0.1')).statusCode).toBe(200);
    expect((await published(b.batchNo)).find((x) => x.line_key === 'pvp')!.dispensed).toBe(true);
    // material_use_v1 counts the weighing once, as before (the lot and the net).
    // Loop round 3: from_mms tells the other TrueBatch products MMS already took it off the lot (not counted twice).
    const use = await t.owner.unsafe<{ lot_number: string; quantity: string; from_mms: boolean }[]>(`select lot_number, quantity::text, from_mms from ${t.schema}_report.material_use_v1 where batch_number = $1`, [b.batchNo]);
    expect(use).toEqual([{ lot_number: 'PVP-1', quantity: '1', from_mms: true }]);
  });

  it('a target of the lot: MMS must weigh that lot; out of tolerance (decided by QA in MMS) the step\'s own deviation rule holds, with QA\'s decision in the record', async () => {
    const b = await issue();
    await act(b.id, '1.1.0.1', 'start');
    expect((await record(b.id, '1.1.0.1', { lot: 'API-OK' })).statusCode).toBe(200);
    const target = Number((await stepOf(b.id, '1.1.0.1')).results.target!.value);
    const api = (n: number, lot: string, extra = `'within', null, null`) =>
      `('MAT-001', null::uuid, '${lot}', ${n}, ${(target * 0.98 + 0.5).toFixed(3)}, 0.500, ${(target * 0.98).toFixed(3)}, 'kg', 'BAL-01', 'SN-1', 'OP TWO', 'BTH-1', ${extra})`;
    await weigh(b.batchNo, 'api', api(1, 'API-2'));
    expect(await problems(take(b.id, '1.1.0.1'))).toEqual(['MMS weighed lot API-2, but this step\'s target was worked out for lot API-OK: weigh lot API-OK in MMS, or undo the step to weigh another lot.']);
    await t.owner.unsafe(`update ${MMS}.dispense_v1 set status = 'cancelled' where batch_number = '${b.batchNo}'`);
    await weigh(b.batchNo, 'api', api(2, 'API-OK', `'outside_qa_approved', 'QA ONE', 'Short by 2 %; the rest is added from a second container.'`));
    expect((await take(b.id, '1.1.0.1')).statusCode).toBe(200);
    const s = await stepOf(b.id, '1.1.0.1');
    expect(s.values.lot).toBe('API-OK');
    expect(s.results.netCheck?.check?.pass).toBe(false);
    expect(s.source.gross!.shown).toContain('outside tolerance, approved by QA (QA ONE): Short by 2 %; the rest is added from a second container');
    expect(s.problems).toContain('Out of limits: Net against target. Add a deviation note first.');
  });

  it('fix 30 Nov 2026: batch_requirement_v1 ends with undone_at and undo_reason (as every edition; null: the step never undone); a weighing MMS cancelled is never taken', async () => {
    const b = await issue();
    await act(b.id, '1.1.0.1', 'start');
    expect((await record(b.id, '1.1.0.1', { lot: 'API-OK' })).statusCode).toBe(200);
    const target = Number((await stepOf(b.id, '1.1.0.1')).results.target!.value);
    const api = (n: number) => `('MAT-001', null::uuid, 'API-OK', ${n}, ${(target + 0.5).toFixed(3)}, 0.500, ${target.toFixed(3)}, 'kg', 'BAL-01', 'SN-1', 'OP TWO', 'BTH-1', 'within', null, null)`;
    await weigh(b.batchNo, 'api', api(1));
    expect((await published(b.batchNo)).find((r) => r.line_key === 'api')).toMatchObject({ target_lot_number: 'API-OK', dispensed: false, undone_at: null, undo_reason: null });
    // MMS cancels its weighing: it counts for nothing, "Take from MMS" finds none.
    await t.owner.unsafe(`update ${MMS}.dispense_v1 set status = 'cancelled' where batch_number = '${b.batchNo}'`);
    const shown = (await as('asha', 'GET', `/api/batches/${b.id}/dispense?key=1.1.0.1`)).json() as { rows: (Dispense & { beforeUndo?: boolean })[]; problems: string[] };
    expect(shown.rows.map((r) => [r.status, !!r.beforeUndo, counts(r)])).toEqual([['cancelled', false, false]]);
    expect(await problems(take(b.id, '1.1.0.1'))).toEqual([expect.stringMatching(/^MMS has no weighing of MAT-001 .* for this line yet/)]);
    await weigh(b.batchNo, 'api', api(2));
    const r = await take(b.id, '1.1.0.1');
    expect(r.statusCode, r.body).toBe(200);
    expect((await stepOf(b.id, '1.1.0.1')).source.gross).toMatchObject({ from: 'mms' });
    // undone_at and undo_reason are the view's last columns (columns are only ever added at the end).
    const cols = await t.owner.unsafe<{ name: string }[]>(`select attname as name from pg_attribute where attrelid = '${t.schema}_report.batch_requirement_v1'::regclass and attnum > 0 order by attnum`);
    expect(cols.map((c) => c.name).slice(-5)).toEqual(['target_reason', 'undone_at', 'undo_reason', 'dispensing_rooms', 'nominal_quantity']);
  });

  it('round 3 Liquids bug 12: batch_requirement_v1 has dispensing_rooms, the master\'s dispensing rooms (MMS weighs only on booths there)', async () => {
    const b = await issue();
    const rows = await published(b.batchNo) as unknown as { line_key: string; dispensing_rooms: string[] | null }[];
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(r.dispensing_rooms).toEqual(['DSP-01']);
  });

  it('fix 30 Nov 2026 (Tablets TB260013): "Undo: weigh another lot" reaches MMS (batch_requirement_v1.undone_at, undo_reason); the weighing made before it is never taken', async () => {
    const b = await issue();
    await act(b.id, '1.1.0.1', 'start');
    expect((await record(b.id, '1.1.0.1', { lot: 'API-2' })).statusCode).toBe(200);
    const targetNow = async () => Number((await stepOf(b.id, '1.1.0.1')).results.target!.value);
    const api = (n: number, lot: string, target: number) => `('MAT-001', null::uuid, '${lot}', ${n}, ${(target + 0.5).toFixed(3)}, 0.500, ${target.toFixed(3)}, 'kg', 'BAL-01', 'SN-1', 'OP TWO', 'BTH-1', 'within', null, null)`;
    await weigh(b.batchNo, 'api', api(1, 'API-2', await targetNow()));
    expect((await published(b.batchNo)).find((r) => r.line_key === 'api')).toMatchObject({ target_lot_number: 'API-2', undone_at: null, undo_reason: null });
    // Undone (another lot is weighed): the old weighing stays in MMS until MMS gives it back, but it no longer counts here.
    const u = await act(b.id, '1.1.0.1', 'undo', { proof: proofFor('asha'), contentHash: (await stepOf(b.id, '1.1.0.1')).contentHash, reason: 'Lot API-2 too small' });
    expect(u.statusCode, u.body).toBe(200);
    expect((await record(b.id, '1.1.0.1', { lot: 'API-OK' })).statusCode).toBe(200);
    const req = (await published(b.batchNo)).find((r) => r.line_key === 'api')!;
    expect(req).toMatchObject({ target_lot_number: 'API-OK', dispensed: false, undo_reason: 'Lot API-2 too small' });
    expect(req.undone_at).toBeInstanceOf(Date);
    const shown = (await as('asha', 'GET', `/api/batches/${b.id}/dispense?key=1.1.0.1`)).json() as { rows: (Dispense & { beforeUndo?: boolean })[]; problems: string[] };
    expect(shown.rows.map((r) => [r.lotNumber, r.beforeUndo])).toEqual([['API-2', true]]);
    expect(await problems(take(b.id, '1.1.0.1'))).toEqual([expect.stringMatching(/^MMS has no weighing of MAT-001 .* for this line yet/)]);
    // MMS weighs the new lot (and gives the old weighing back: cancelled): taken, signed, and MMS sees it dispensed.
    await t.owner.unsafe(`update ${MMS}.dispense_v1 set status = 'cancelled' where batch_number = '${b.batchNo}' and lot_number = 'API-2'`);
    // (the target of lot API-OK, worked out with its own certificate values)
    await weigh(b.batchNo, 'api', api(2, 'API-OK', await targetNow()));
    const r = await take(b.id, '1.1.0.1');
    expect(r.statusCode, r.body).toBe(200);
    expect((await stepOf(b.id, '1.1.0.1')).values.lot).toBe('API-OK');
    const d = await done(b.id, '1.1.0.1');
    expect(d.statusCode, d.body).toBe(200);
    expect((await published(b.batchNo)).find((x) => x.line_key === 'api')).toMatchObject({ dispensed: true, undo_reason: 'Lot API-2 too small' });
    const use = await t.owner.unsafe<{ lot_number: string }[]>(`select lot_number from ${t.schema}_report.material_use_v1 where batch_number = $1 and material_code = 'MAT-001'`, [b.batchNo]);
    expect(use).toEqual([{ lot_number: 'API-OK' }]);
  });

  it('MMS down: the weights are typed from the balance print, marked typed by hand; "Take from MMS" says MMS does not answer', async () => {
    const b = await issue();
    await act(b.id, '0.1.0.1', 'start');
    await t.owner.unsafe(`alter table ${MMS}.dispense_v1 rename to dispense_rows; create function ${MMS}.dispense_down() returns setof ${MMS}.dispense_rows language plpgsql as $f$ begin raise exception 'busy' using errcode = '57014'; end $f$;
      create view ${MMS}.dispense_v1 as select * from ${MMS}.dispense_down();
      grant select on ${MMS}.dispense_v1 to truebatch_liquids_app`);
    try {
      expect(await problems(take(b.id, '0.1.0.1'))).toEqual(['MMS does not answer now: type the gross and tare weights from the balance print.']);
      expect((await as('asha', 'GET', `/api/batches/${b.id}/dispense?key=0.1.0.1`)).json()).toMatchObject({ link: 'down' });
      expect((await record(b.id, '0.1.0.1', { lot: 'PVP-1', balance: 'eq-bal', gross: '1.200', tare: '0.200' })).statusCode).toBe(200);
    } finally {
      await t.owner.unsafe(`drop view ${MMS}.dispense_v1; drop function ${MMS}.dispense_down(); alter table ${MMS}.dispense_rows rename to dispense_v1`);
    }
    const s = await stepOf(b.id, '0.1.0.1');
    expect(s.source.gross).toEqual({ from: 'hand', link: 'mms', state: 'down' });
    expect(s.source.tare).toEqual({ from: 'hand', link: 'mms', state: 'down' });
    const r = (await as('ravi', 'GET', `/api/batches/${b.id}/review`)).json() as { hand: { field: string; link: string }[] };
    expect(r.hand.map((h) => h.field)).toEqual(expect.arrayContaining(['gross', 'tare']));
  });

  it('MMS linked but publishing no dispense_v1 TrueBatch may read: typed exactly as before (not marked by hand)', async () => {
    const b = await issue();
    await act(b.id, '0.1.0.1', 'start');
    await t.owner.unsafe(`revoke select on ${MMS}.dispense_v1 from truebatch_liquids_app`);
    try {
      expect((await as('asha', 'GET', `/api/batches/${b.id}/dispense?key=0.1.0.1`)).json()).toMatchObject({ link: 'none' });
      expect((await record(b.id, '0.1.0.1', { lot: 'PVP-1', balance: 'eq-bal', gross: '1.200', tare: '0.200' })).statusCode).toBe(200);
    } finally { await t.owner.unsafe(`grant select on ${MMS}.dispense_v1 to truebatch_liquids_app`); }
    const s = await stepOf(b.id, '0.1.0.1');
    expect(s.source.gross).toBeUndefined();
    expect(s.results.net).toMatchObject({ ok: true, value: '1' });
  });
});

// Dispensing ahead (1 Dec 2026, ported from Tablets): MMS picks the lot of a line before the batch record has one
// (report.dispense_lot_pick_v1); the batch record takes it, so a target of the lot is worked out and published for it.
describe('dispensing ahead: the lot MMS picked before the batch record has one (dispense_lot_pick_v1)', () => {
  const pick = (batchNo: string, line: string, lot: string, at: string, o: { product?: string; change?: string } = {}) => t.owner.unsafe(`insert into ${MMS}.dispense_lot_pick_v1
    (batch_number, line_key, material_code, lot_number, picked_by, picked_at, product, pick_reason, change_reason) values ($1, $2, 'MAT-001', $3, 'STORE ONE', $4, $5, 'FEFO', $6)`,
    [batchNo, line, lot, at, o.product ?? 'truebatch_liquids', o.change ?? null]);
  const apiReq = async (batchNo: string) => (await published(batchNo)).find((r) => r.line_key === 'api')!;
  const pickEvents = (id: number) => t.owner<{ person_id: number | null; pick: { lot: string; pickedBy: string } }[]>`
    select person_id, payload->'mmsPick' as pick from step_events where batch_id = ${id} and kind = 'value' and payload ? 'mmsPick' order by id`;

  it('no lot yet: the pick is recorded by the server ("picked in MMS by … at …", the certificate values from MMS), its target worked out and published with the lot; the filler follows', async () => {
    const b = await issue();
    // Another product's pick of the same batch number and line is not this product's; the batch number is matched without case.
    await pick(b.batchNo, 'api', 'API-2', '2026-12-01T04:00:00Z', { product: 'truebatch' });
    await pick(b.batchNo.toLowerCase(), 'api', 'API-OK', '2026-12-01T04:30:00Z');
    expect((await apiReq(b.batchNo)).target_quantity).toBeNull();
    expect(await refreshOpen(t.sql, t.app)).toBeGreaterThanOrEqual(2);
    const s = await stepOf(b.id, '1.1.0.1');
    expect(s.state).toBe('open');
    expect(s.values).toMatchObject({ lot: 'API-OK', assay: { value: '99.1', unit: '%' } });
    expect(s.source.lot).toMatchObject({ from: 'mms' });
    expect(s.source.lot!.shown).toMatch(/^Lot API-OK picked in MMS by STORE ONE at 2026-12-01T04:30:00\.000Z \(FEFO\); MMS lot API-OK: approved/);
    const api = await apiReq(b.batchNo);
    expect(api).toMatchObject({ target_lot_number: 'API-OK', target_reason: null, unit: 'kg' });
    expect(api.target_quantity).toBe(fullTarget((s.results.target as { value: string }).value));
    expect((await published(b.batchNo)).find((r) => r.line_key === 'lactose')!.target_quantity).not.toBeNull();
    // One insert-only value event, by the server (no person), with the pick; taken once.
    expect(await pickEvents(b.id)).toEqual([{ person_id: null, pick: expect.objectContaining({ lot: 'API-OK', pickedBy: 'STORE ONE' }) }]);
    await refreshOpen(t.sql, t.app);
    expect(await pickEvents(b.id)).toHaveLength(1);
    // Every other event keeps a person (0033).
    expect(await t.owner`insert into step_events (batch_id, stage, sub, step, round, kind, payload) values (${b.id}, 1, 1, 0, 1, 'value', '{}')`.then(() => 'ok', (e: { code?: string }) => e.code)).toBe('23514');
  });

  it('a changed pick (a new pick_id) replaces the lot of the earlier pick and the target is worked out again; another lot picked here is refused while the pick stands; an undo takes the pick again', async () => {
    const b = await issue();
    await pick(b.batchNo, 'api', 'API-OK', '2026-12-01T04:30:00Z');
    // Any action on the batch takes the pick, in the same transaction.
    expect((await act(b.id, '1.1.0.1', 'start')).statusCode).toBe(200);
    const first = await apiReq(b.batchNo);
    expect(first.target_lot_number).toBe('API-OK');
    await pick(b.batchNo, 'api', 'API-2', '2026-12-01T05:00:00Z', { change: 'API-OK is short' });
    await refreshOpen(t.sql, t.app);
    const s = await stepOf(b.id, '1.1.0.1');
    expect(s.values).toMatchObject({ lot: 'API-2', assay: { value: '98.0', unit: '%' } });
    expect(s.source.lot!.shown).toContain('Lot API-2 picked in MMS by STORE ONE at 2026-12-01T05:00:00.000Z (changed: API-OK is short)');
    const second = await apiReq(b.batchNo);
    expect(second.target_lot_number).toBe('API-2');
    expect(second.target_quantity).not.toBe(first.target_quantity);
    expect(second.target_quantity).toBe(fullTarget((s.results.target as { value: string }).value));
    expect(await problems(record(b.id, '1.1.0.1', { lot: 'API-OK' }))).toEqual(['Lot API-2 picked in MMS by STORE ONE at 2026-12-01T05:00:00.000Z (changed: API-OK is short) for this line: '
      + 'this step weighs that lot. To weigh lot API-OK, change the pick in MMS (MMS allows it while the line has no weighing).']);
    expect((await record(b.id, '1.1.0.1', { lot: 'API-2' })).statusCode).toBe(200);
    // Undone: the lot standing in MMS is the step's lot again (to weigh another lot, the pick is changed in MMS).
    const u = await act(b.id, '1.1.0.1', 'undo', { proof: proofFor('asha'), contentHash: (await stepOf(b.id, '1.1.0.1')).contentHash, reason: 'Container label unreadable' });
    expect(u.statusCode, u.body).toBe(200);
    expect((await stepOf(b.id, '1.1.0.1')).values.lot).toBe('API-2');
    expect(await apiReq(b.batchNo)).toMatchObject({ target_lot_number: 'API-2', undo_reason: 'Container label unreadable' });
  });

  it('a pick that cannot be used is not recorded (why: the line\'s target_reason); a lot the batch record has already is kept; no pick view TrueBatch may read: as before', async () => {
    const b = await issue();
    await pick(b.batchNo, 'api', 'PVP-1', '2026-12-01T04:30:00Z');
    await refreshOpen(t.sql, t.app);
    expect((await stepOf(b.id, '1.1.0.1')).values.lot).toBeUndefined();
    const api = await apiReq(b.batchNo);
    expect(api).toMatchObject({ target_quantity: null, target_lot_number: null });
    expect(api.target_reason).toMatch(/^lot PVP-1 picked in MMS cannot be used: Lot PVP-1 is MAT-003 in MMS, not MAT-001 /);
    // Recorded here first: a later pick does not replace it.
    const c = await issue();
    await act(c.id, '1.1.0.1', 'start');
    expect((await record(c.id, '1.1.0.1', { lot: 'API-OK' })).statusCode).toBe(200);
    await pick(c.batchNo, 'api', 'API-2', '2026-12-01T04:30:00Z');
    await refreshOpen(t.sql, t.app);
    expect((await stepOf(c.id, '1.1.0.1')).values.lot).toBe('API-OK');
    expect(await pickEvents(c.id)).toEqual([]);
    // MMS publishes no pick view TrueBatch may read: nothing is taken, the lot is picked here as before.
    const d = await issue();
    await pick(d.batchNo, 'api', 'API-2', '2026-12-01T04:30:00Z');
    await t.owner.unsafe(`revoke select on ${MMS}.dispense_lot_pick_v1 from truebatch_liquids_app`);
    try {
      await refreshOpen(t.sql, t.app);
      expect((await stepOf(d.id, '1.1.0.1')).values.lot).toBeUndefined();
      await act(d.id, '1.1.0.1', 'start');
      expect((await record(d.id, '1.1.0.1', { lot: 'API-OK' })).statusCode).toBe(200);
    } finally { await t.owner.unsafe(`grant select on ${MMS}.dispense_lot_pick_v1 to truebatch_liquids_app`); }
  });
});

describe('the weighing step with the MMS link off', () => {
  it('typed exactly as before; "Take from MMS" is refused in words; the requirement is published all the same', async () => {
    const b = await issue(off);
    await act(b.id, '0.1.0.1', 'start', {}, off);
    expect((await as('asha', 'GET', `/api/batches/${b.id}/dispense?key=0.1.0.1`, undefined, off)).json()).toEqual({ link: 'none', lineKey: null, rows: [], problems: [] });
    expect(await problems(record(b.id, '0.1.0.1', { dispense: 'mms' }, off))).toEqual(['Dispensing is not done in MMS for this batch record: type the gross and tare weights.']);
    const hand = { 'lot.released': 'yes', 'lot.expiry': '2099-12-31', 'balance.clean': 'yes', 'balance.calibrated': 'yes', 'balance.inService': 'yes', 'balance.qualified': 'yes' };
    expect((await record(b.id, '0.1.0.1', { lot: 'PVP-1', balance: 'eq-bal', gross: '1.350', tare: '0.350', ...hand }, off)).statusCode).toBe(200);
    const s = await stepOf(b.id, '0.1.0.1', off);
    expect(s.values).toMatchObject({ gross: { value: '1.350', unit: 'kg' }, tare: { value: '0.350', unit: 'kg' } });
    expect(s.source.gross).toBeUndefined();
    expect((await done(b.id, '0.1.0.1', off)).statusCode).toBe(200);
    expect((await published(b.batchNo, off)).map((r) => [r.line_key, r.target_quantity, r.dispensed])).toEqual([['pvp', '1.000', true], ['api', null, false], ['lactose', null, false]]);
  });
});

describe('the stock check of a weighing taken from MMS (end-to-end run 30 Nov 2026)', () => {
  it('MMS took the weighed quantity off the lot when it dispensed it: not asked of what is left again, nor taken off again for the next use of the lot', async () => {
    // MMS dispensed 1 kg of PVP-3 to the batch: its balance after dispensing is 0.4 kg.
    await t.owner.unsafe(`alter table ${MMS}.lot_v1 add column if not exists stock_after_use numeric;
      insert into ${MMS}.lot_v1 (lot_number, kind, material_master_id, material_code, status, expiry_date, qc_report_ref, stock, unit, stock_after_use) values
        ('PVP-3', 'material', '${PVP}', 'MAT-003', 'approved', '2099-01-31', 'QC-26-303', 0.4, 'kg', 0.4)`);
    const b = await issue();
    await act(b.id, '0.1.0.1', 'start');
    await weigh(b.batchNo, 'pvp', PVP_ROW(1, '1.100', '0.100', '1.000', 'kg', 'PVP-3'));
    const r = await take(b.id, '0.1.0.1');
    expect(r.statusCode, r.body).toBe(200);
    const d = await done(b.id, '0.1.0.1');
    expect(d.statusCode, d.body).toBe(200);
    // The next batch weighs the same lot without MMS dispensing (typed): the 1 kg MMS took is not taken off its 0.4 kg again.
    const c = await issue();
    await act(c.id, '0.1.0.1', 'start');
    await t.owner.unsafe(`revoke select on ${MMS}.dispense_v1 from truebatch_liquids_app`);
    try {
      const x = await record(c.id, '0.1.0.1', { lot: 'PVP-3', balance: 'eq-bal', gross: '0.400', tare: '0.100' });
      expect(x.statusCode, x.body).toBe(200);
      // More than the 0.4 kg left is still refused.
      expect(await problems(record(c.id, '0.1.0.1', { gross: '0.600' }))).toEqual([expect.stringMatching(/^Lot PVP-3 has (only )?0.4 kg/)]);
    } finally { await t.owner.unsafe(`grant select on ${MMS}.dispense_v1 to truebatch_liquids_app`); }
  });
});
