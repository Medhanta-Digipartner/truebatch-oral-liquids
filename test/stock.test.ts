import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect, type Sql } from '../server/db.js';
import { links } from '../server/links.js';
import { PACKING } from '../packing/product.js';
import { PACKING_APP_ROLE } from '../packing/migrate.js';
import { bulkIssueProblem, bulkLeft, inLotUnit, issuedLots, lotPickOrder, materialUses, returnProblems, unitName, type StepView } from '../shared/engine/index.js';
import { call, freshApp, handLabels, login, proofFor, seedUser, TEST_DATABASE_URL, type TestApp } from './helpers.js';
import { pack, packing } from './packing-fixture.js';

// A packing material lot is not issued beyond what MMS shows available (owner, 16 Nov 2026): MMS's balance of the lot
// (lot_v1.stock, a fake provider schema read with packing's restricted login) less what packing already used from it
// (its material_use_v1). MMS down, or an MMS whose lot_v1 gives no stock: nothing is compared, as before.

let t: TestApp;
let provider: Sql;
let MMS = '';
let SIB = '';
const cookies: Record<string, string> = {};
const item = (itemId: string, c: string, name: string) => ({ itemId, code: c, name, version: 1, active: true });
const P = (...codes: string[]) => codes.map((c) => `truebatch_liquids_packing.${c}` as const);

beforeAll(async () => {
  t = await freshApp(async (db) => {
    MMS = `${db.schema}_mms`;
    await db.owner.unsafe(`
      create schema ${MMS};
      create table ${MMS}.lot_v1 (lot_number text, kind text, material_master_id text, material_code text, product_master_id text, product_code text, status text,
        expiry_date date, retest_date date, qc_report_ref text, read_at timestamptz default now(), data_as_of timestamptz default now(), stock numeric, unit text);
      create table ${MMS}.lot_test_v1 (lot_number text, report_ref text, test text, value numeric, unit text, basis text, read_at timestamptz default now(), data_as_of timestamptz default now());
      insert into ${MMS}.lot_v1 (lot_number, kind, material_master_id, material_code, status, expiry_date, qc_report_ref, stock, unit) values
        ('CTN-1', 'material', 'pm-ctn', 'PM-205', 'approved', '2099-01-31', 'QC-26-201', 1000, 'nos'),
        ('CTN-OLD', 'material', 'pm-ctn', 'PM-205', 'approved', '2099-01-31', 'QC-26-202', null, null);
      grant usage on schema ${MMS} to ${PACKING_APP_ROLE};
      grant select on all tables in schema ${MMS} to ${PACKING_APP_ROLE};`);
    // Loop round 3: another TrueBatch product (Capsules Packing) and its live material_use_v1.
    SIB = `${db.schema}_capp`;
    await db.owner.unsafe(`
      create schema ${SIB};
      create table ${SIB}.material_use_v1 (batch_number text, lot_number text, quantity numeric, unit text, from_mms boolean);
      grant usage on schema ${SIB} to ${PACKING_APP_ROLE};
      grant select on all tables in schema ${SIB} to ${PACKING_APP_ROLE};`);
    provider = connect(TEST_DATABASE_URL, { role: PACKING_APP_ROLE, link: true });
    return links({ mms: provider }, { mms: MMS }, [{ product: 'truebatch_capsules_packing', sql: provider, schema: SIB }]);
  }, PACKING);
  t.master.products_.push({ ...item('pk-1', 'PK-001', 'Examplol 120 mg/5 mL syrup, 60 mL bottle'), strength: '120 mg/5 mL', dosageForm: 'syrup' },
    { ...item('prd-1', 'PRD-001', 'Examplol 120 mg/5 mL syrup'), strength: '120 mg/5 mL', dosageForm: 'syrup' });
  for (const m of packing().pack!.materials) t.master.materials_.push({ ...item(m.materialItemId, m.code, m.name), category: 'packing', unit: m.unit === 'units' ? 'nos' : m.unit });
  t.master.equipment_.push({ ...item('ln-1', 'BL-01', 'Blister line 1'), kind: 'equipment', type: 'filling line', room: 'PK-01' },
    { ...item('ln-2', 'BL-02', 'Blister line 2'), kind: 'equipment', type: 'filling line', room: 'PK-02' },
    { ...item('ln-3', 'BL-03', 'Blister line 3'), kind: 'equipment', type: 'filling line', room: 'PK-03' },
    { ...item('ln-4', 'BL-04', 'Blister line 4'), kind: 'equipment', type: 'filling line', room: 'PK-04' });
  for (const [name, perms] of Object.entries({ author: P('master.author'), issuer: P('batch.issue'), op1: P('batch.operate'), chk1: P('batch.check'), qa1: P('qa.release') })) {
    await seedUser(t.owner, name, perms);
    cookies[name] = (await login(t.app, name)).cookie;
  }
});
afterAll(async () => {
  await provider?.end();
  await t.owner.unsafe(`drop schema if exists ${MMS} cascade; drop schema if exists ${SIB} cascade`);
  await t.close();
});

const as = (who: string, method: 'GET' | 'POST', url: string, body?: object) => call(t.app, cookies[who]!, method, url, body);
type Detail = { steps: { id: string; actions: string[]; contentHash: string }[] };
const hash = async (id: number, key: string) => ((await as('op1', 'GET', `/api/batches/${id}`)).json() as Detail).steps.find((s) => s.id === key)!.contentHash;
// A packing batch on its own line, the bulk typed from its labels (no TrueBatch Oral Liquids link here), its bulk received.
async function batch(line: string) {
  const res = await as('author', 'POST', '/api/masters', { doc: master() });
  const mv = (res.json() as { id: number }).id;
  for (const s of ['in_review', 'approved', 'effective']) await t.owner`update master_versions set state = ${s} where id = ${mv}`;
  const b = await as('issuer', 'POST', '/api/batches', { masterVersionId: mv, proof: proofFor('issuer'),
    values: { line, ...handLabels('line', 'machine'), bulk: 'TL260001', quantity: '615', readyAt: '2026-11-15T06:00:00Z', holdHours: '168', mfgDate: '2026-11-03', 'bulk.released': 'yes', 'bulk.product': 'yes' } });
  expect(b.statusCode, b.body).toBe(200);
  const id = (b.json() as { id: number }).id;
  expect((await as('op1', 'POST', `/api/batches/${id}/steps/0.1.0.1/record`, { values: { received: 'yes' } })).statusCode).toBe(200);
  expect((await as('op1', 'POST', `/api/batches/${id}/steps/0.1.0.1/done`, { proof: proofFor('op1'), contentHash: await hash(id, '0.1.0.1') })).statusCode).toBe(200);
  const c = await as('chk1', 'POST', `/api/batches/${id}/steps/0.1.0.1/check`, { proof: proofFor('chk1'), contentHash: await hash(id, '0.1.0.1') });
  expect(c.statusCode, c.body).toBe(200);
  return id;
}
// The pack with its cartons issued first (the issue steps run in order): the carton issue step is 0.1.1.1.
const master = () => { const m = pack().materials; return packing({ materials: [m.find((x) => x.key === 'carton')!, ...m.filter((x) => x.key !== 'carton')] }); };
const CARTON = '0.1.1.1';
const record = (id: number, values: object) => as('op1', 'POST', `/api/batches/${id}/steps/${CARTON}/record`, { values });

describe('a packing material lot is not issued beyond what MMS shows available', () => {
  let first = 0;
  let second = 0;
  beforeAll(async () => {
    first = await batch('ln-1');
    second = await batch('ln-2');
    for (const id of [first, second]) { const r = await as('op1', 'POST', `/api/batches/${id}/steps/${CARTON}/start`); expect(r.statusCode, r.body).toBe(200); }
  });

  it('TL-P4 a quantity within MMS\'s stock is issued; one above it is refused, with what MMS has and what is already used', async () => {
    const over = await record(first, { lot: 'CTN-1', issued: '1200', matches: 'yes' });
    expect(over.statusCode).toBe(409);
    expect(over.json()).toMatchObject({ problems: ['Lot CTN-1 has 1000 nos available in MMS (1000 nos in stock less 0 nos already used in TrueBatch Oral Liquids Packing): '
      + '1200 nos cannot be taken from it. Take at most 1000 nos, or another lot.'] });
    expect((await record(first, { lot: 'CTN-1', issued: '600', matches: 'yes' })).statusCode).toBe(200);
    const done = await as('op1', 'POST', `/api/batches/${first}/steps/${CARTON}/done`, { proof: proofFor('op1'), contentHash: await hash(first, CARTON) });
    expect(done.statusCode, done.body).toBe(200);
  });

  it('TL-P4 what packing already used of the lot is taken off; a step\'s own quantity is not counted twice', async () => {
    expect((await record(second, { lot: 'CTN-1', issued: '500', matches: 'yes' })).json()).toMatchObject({ problems: [
      'Lot CTN-1 has 400 nos available in MMS (1000 nos in stock less 600 nos already used in TrueBatch Oral Liquids Packing): 500 nos cannot be taken from it. Take at most 400 nos, or another lot.'] });
    expect((await record(second, { lot: 'CTN-1', issued: '400', matches: 'yes' })).statusCode).toBe(200);
    // Typing the quantity again counts it once: still within the stock.
    expect((await record(second, { issued: '400' })).statusCode).toBe(200);
    // Signing it done checks again: MMS's balance fell meanwhile (e.g. an issue in MMS).
    await t.owner.unsafe(`update ${MMS}.lot_v1 set stock = 900 where lot_number = 'CTN-1'`);
    const done = await as('op1', 'POST', `/api/batches/${second}/steps/${CARTON}/done`, { proof: proofFor('op1'), contentHash: await hash(second, CARTON) });
    expect(done.json()).toMatchObject({ error: 'not_in_stock', problems: [expect.stringMatching(/^Lot CTN-1 has 300 nos available in MMS .*Take at most 300 nos, or another lot\.$/)] });
    await t.owner.unsafe(`update ${MMS}.lot_v1 set stock = 1000 where lot_number = 'CTN-1'`);
  });

  it('TL-P4 MMS down, or an MMS whose lot_v1 gives no stock yet: nothing is compared, as before', async () => {
    // A lot without stock in MMS's view.
    expect((await record(second, { lot: 'CTN-OLD', issued: '5000', matches: 'yes' })).statusCode).toBe(200);
    await t.owner.unsafe(`revoke select on all tables in schema ${MMS} from ${PACKING_APP_ROLE}`);
    try {
      expect((await record(second, { lot: 'CTN-1', ...handLabels('lot', 'lot'), issued: '5000', matches: 'yes' })).statusCode).toBe(200);
    } finally {
      await t.owner.unsafe(`grant select on all tables in schema ${MMS} to ${PACKING_APP_ROLE}`);
    }
  });

  it('TL-21 what a terminated batch gave back to stores is available again (owner, 16 Nov 2026)', async () => {
    const b = (await as('qa1', 'GET', `/api/batches/${first}`)).json() as { batch: { contentHash: string; issued: object[] } };
    // The bulk issued to it first (what went back of them can be issued again: bulkLeft), then its lots.
    expect(b.batch.issued).toEqual([{ lot: 'TL260001', material: 'bulk PRD-001 · Examplol 120 mg/5 mL syrup', value: '615', unit: 'L' },
      { lot: 'CTN-1', material: expect.stringMatching(/^PM-205 /), value: '600', unit: 'nos' }]);
    const r = await as('qa1', 'POST', `/api/batches/${first}/terminate`, { proof: proofFor('qa1'), contentHash: b.batch.contentHash, reason: 'Line down',
      returns: [{ lot: 'TL260001', value: '615', unit: 'L' }, { lot: 'CTN-1', value: '200', unit: 'nos' }] });
    expect(r.statusCode, r.body).toBe(200);
    // 1000 in stock less 400 still used by the terminated batch: 600 available for the other one.
    expect((await record(second, { lot: 'CTN-1', issued: '601', matches: 'yes' })).json()).toMatchObject({ problems: [expect.stringMatching(/^Lot CTN-1 has 600 nos available in MMS \(1000 nos in stock less 400 nos already used/)] });
    expect((await record(second, { lot: 'CTN-1', issued: '600', matches: 'yes' })).statusCode).toBe(200);
  });

  it('TB-P4 bug fix (18 Nov 2026): what the other TrueBatch products used of the lot counts too (MMS lot_v1.stock_after_use); the lower of it and this product\'s own count', async () => {
    // A leaflet lot on the demo: 1980 nos in MMS, 490 issued by another packing product, so 1490 left for this one.
    await t.owner.unsafe(`alter table ${MMS}.lot_v1 add column stock_after_use numeric;
      insert into ${MMS}.lot_v1 (lot_number, kind, material_master_id, material_code, status, expiry_date, qc_report_ref, stock, unit, stock_after_use)
        values ('CTN-2', 'material', 'pm-ctn', 'PM-205', 'approved', '2099-01-31', 'QC-26-203', 1980, 'nos', 1490)`);
    const after = (lot: string, n: number | null) => t.owner.unsafe(`update ${MMS}.lot_v1 set stock_after_use = ${n} where lot_number = '${lot}'`);
    const third = await batch('ln-3');
    expect((await as('op1', 'POST', `/api/batches/${third}/steps/${CARTON}/start`)).statusCode).toBe(200);
    const correct = (values: object) => as('op1', 'POST', `/api/batches/${third}/steps/${CARTON}/correct`, { values, reason: 'Wrong quantity' });
    try {
      expect((await record(third, { lot: 'CTN-2', issued: '1500', matches: 'yes' })).json()).toMatchObject({ error: 'not_in_stock', problems: [
        'Lot CTN-2 has 1490 nos available in MMS (after use in all TrueBatch products): 1500 nos cannot be taken from it. Take at most 1490 nos, or another lot.'] });
      expect((await record(third, { lot: 'CTN-2', issued: '1490', matches: 'yes' })).statusCode).toBe(200);
      const done = await as('op1', 'POST', `/api/batches/${third}/steps/${CARTON}/done`, { proof: proofFor('op1'), contentHash: await hash(third, CARTON) });
      expect(done.statusCode, done.body).toBe(200);
      // MMS has read this use: 0 left after use. A correction of the same step counts its own quantity once.
      await after('CTN-2', 0);
      expect((await correct({ issued: '1491' })).json()).toMatchObject({ problems: [expect.stringMatching(/^Lot CTN-2 has 1490 nos available in MMS \(after use in all TrueBatch products\): 1491 nos/)] });
      expect((await correct({ issued: '1490' })).statusCode).toBe(200);
      // MMS has not read this product's latest use yet (stock_after_use still the full stock): its own use counts live.
      // CTN-1: 1000 in stock, 400 used by the terminated batch.
      await after('CTN-1', 1000);
      expect((await correct({ lot: 'CTN-1', issued: '700' })).json()).toMatchObject({ problems: [
        'Lot CTN-1 has 600 nos available in MMS (1000 nos in stock less 400 nos already used in TrueBatch Oral Liquids Packing): 700 nos cannot be taken from it. Take at most 600 nos, or another lot.'] });
      // Once MMS has read the uses, another product's (100 nos) too, the next issue is refused with MMS's figure.
      await after('CTN-1', 500);
      expect((await correct({ lot: 'CTN-1', issued: '600' })).json()).toMatchObject({ problems: [
        'Lot CTN-1 has 500 nos available in MMS (after use in all TrueBatch products): 600 nos cannot be taken from it. Take at most 500 nos, or another lot.'] });
      // Another product used all of it: nothing to take.
      await after('CTN-1', -138);
      expect((await correct({ lot: 'CTN-1', issued: '1' })).json()).toMatchObject({ problems: [
        'Lot CTN-1 has 0 nos available in MMS (after use in all TrueBatch products): 1 nos cannot be taken from it. Take another lot.'] });
      // MMS gives no figure (a link of MMS down, or not read lately): this product's own use only, as before.
      await after('CTN-1', null);
      expect((await correct({ lot: 'CTN-1', issued: '600' })).statusCode).toBe(200);

      // Round 2 (1 Dec 2026): the lot pick list takes off what this product used. CTN-1: 1000 in stock, 400 + 600 used
      // (signed done): nothing left, not offered. CTN-OLD: MMS gives no stock, offered. A small lot that cannot cover the step's
      // 600 comes last; MMS's stock after use counts too (CTN-2 used up by another product: not offered).
      await t.owner.unsafe(`insert into ${MMS}.lot_v1 (lot_number, kind, material_master_id, material_code, status, expiry_date, qc_report_ref, stock, unit)
        values ('CTN-0', 'material', 'pm-ctn', 'PM-103', 'approved', '2099-01-31', 'QC-26-204', 10, 'nos')`);
      await after('CTN-2', null);
      type Lots = { link: string; lots: { lotNumber: string; left: string | null; unit: string | null }[] };
      const pick = async (q = '') => ((await as('op1', 'GET', `/api/mms/lots?material=pm-ctn${q}`)).json() as Lots).lots;
      expect((await pick()).map((l) => [l.lotNumber, l.left, l.unit])).toEqual([['CTN-0', '10', 'nos'], ['CTN-2', '1980', 'nos'], ['CTN-OLD', null, null]]);
      // For the third batch's step its own 600 of CTN-1 is not counted against it: 600 left, it covers the step.
      expect((await pick(`&batch=${third}&step=${CARTON}`)).map((l) => [l.lotNumber, l.left])).toEqual([['CTN-1', '600'], ['CTN-2', '1980'], ['CTN-OLD', null], ['CTN-0', '10']]);
      await after('CTN-2', 0);
      expect((await pick(`&batch=${third}&step=${CARTON}`)).map((l) => l.lotNumber)).toEqual(['CTN-1', 'CTN-OLD', 'CTN-0']);
    } finally {
      await t.owner.unsafe(`alter table ${MMS}.lot_v1 drop column if exists stock_after_use`);
    }
  });

  it('loop round 3 (1 Dec 2026, a lot at −0.428 kg): every TrueBatch product\'s live use counts, and two products issuing the last stock of a lot cannot both pass', async () => {
    // 1000 nos in MMS; Capsules Packing has used 545 (MMS has not read it yet), and 300 it took through MMS dispensing
    // (already off MMS's stock: not counted again). 455 are left for this product.
    await t.owner.unsafe(`insert into ${MMS}.lot_v1 (lot_number, kind, material_master_id, material_code, status, expiry_date, qc_report_ref, stock, unit)
        values ('CTN-R', 'material', 'pm-ctn', 'PM-205', 'approved', '2099-01-31', 'QC-26-205', 1000, 'nos');
      insert into ${SIB}.material_use_v1 values ('TCP260009', 'CTN-R', 545, 'nos', false), ('TCP260009', 'ctn-r', 300, 'nos', true)`);
    const fourth = await batch('ln-4');
    expect((await as('op1', 'POST', `/api/batches/${fourth}/steps/${CARTON}/start`)).statusCode).toBe(200);
    expect((await record(fourth, { lot: 'CTN-R', issued: '456', matches: 'yes' })).json()).toMatchObject({ error: 'not_in_stock', problems: [
      'Lot CTN-R has 455 nos available in MMS (1000 nos in stock less 0 nos already used in TrueBatch Oral Liquids Packing and 545 nos in the other TrueBatch products): 456 nos cannot be taken from it. Take at most 455 nos, or another lot.'] });
    type Lots = { lots: { lotNumber: string; left: string | null }[] };
    expect(((await as('op1', 'GET', `/api/mms/lots?material=pm-ctn&batch=${fourth}&step=${CARTON}`)).json() as Lots).lots.find((l) => l.lotNumber === 'CTN-R')?.left).toBe('455');
    // The race: Capsules Packing is booking the last 455 under MMS's lock of the lot when this product issues 455 too.
    const other = await t.owner.reserve();
    try {
      await other`select pg_advisory_lock(hashtextextended('medhanta-lot:ctn-r', 0))`;
      let settled = false;
      const mine = record(fourth, { lot: 'CTN-R', issued: '455', matches: 'yes' }).then((r) => { settled = true; return r; });
      await new Promise((r) => setTimeout(r, 400));
      expect(settled).toBe(false);   // waits for the other product's issue
      await t.owner.unsafe(`insert into ${SIB}.material_use_v1 values ('TCP260010', 'CTN-R', 455, 'nos', false)`);
      await other`select pg_advisory_unlock(hashtextextended('medhanta-lot:ctn-r', 0))`;
      expect((await mine).json()).toMatchObject({ error: 'not_in_stock', problems: [
        'Lot CTN-R has 0 nos available in MMS (1000 nos in stock less 0 nos already used in TrueBatch Oral Liquids Packing and 1000 nos in the other TrueBatch products): 455 nos cannot be taken from it. Take another lot.'] });
    } finally {
      other.release();
    }
    // The other product's link down: MMS's own figure and this product's use only (as before), never an error.
    await t.owner.unsafe(`revoke select on all tables in schema ${SIB} from ${PACKING_APP_ROLE}`);
    try {
      expect((await record(fourth, { lot: 'CTN-R', issued: '455', matches: 'yes' })).statusCode).toBe(200);
    } finally {
      await t.owner.unsafe(`grant select on all tables in schema ${SIB} to ${PACKING_APP_ROLE}`);
    }
  });

  it('round 2 (1 Dec 2026): the pick list leaves out lots with nothing left and puts those that cannot cover the need last, else in MMS\'s order', () => {
    const lot = (lotNumber: string, left: string | null, need: string | null) => ({ lotNumber, left, need });
    expect(lotPickOrder([lot('A', '0', '5'), lot('B', '2', '5'), lot('C', null, '5'), lot('D', '5', '5'), lot('E', '-1', null), lot('F', '1', null)]).map((x) => x.lotNumber))
      .toEqual(['C', 'D', 'F', 'B']);
  });

  it('a quantity is counted in the lot\'s unit as MMS counts it: the same kind by a power of ten, never across kinds', () => {
    expect(inLotUnit({ value: '600.5', unit: 'g' }, 'kg')?.toString()).toBe('0.6005');
    expect(inLotUnit({ value: '12', unit: 'units' }, 'Nos')?.toString()).toBe('12');
    expect(inLotUnit({ value: '1.5', unit: 'L' }, 'mL')?.toString()).toBe('1500');
    expect(inLotUnit({ value: '12', unit: 'm' }, 'kg')).toBeNull();
    expect(inLotUnit({ value: '12', unit: 'g' }, 'nos')).toBeNull();
  });

  it('a terminated batch\'s returns are taken off its uses of the same lot and unit, the last step first, never below 0 (as material_use_v1)', () => {
    // A sachet pack: its laminate and a second foil counted in metres, and the carton.
    const foil = (key: string, code: string) => ({ key, materialItemId: `pm-${key}`, code, name: `Sachet laminate ${key}`, kind: 'sachet foil' as const, printed: false, coded: false, perPack: '0.1', unit: 'm' as const });
    const doc = packing({ type: 'sachet', closure: 'none', materials: [foil('foil', 'PM-101'), foil('pvc', 'PM-102'), ...pack().materials] });
    const at = (kind: string) => doc.stages.flatMap((st, stage) => st.steps.map((t, step) => ({ t, stage, step })))
      .find((x) => x.t.block.id === 'pack-material-issue' && (x.t.settings.material as { formula: string }).formula === kind)!;
    const use = (kind: string, lot: string, value: string, unit: string, stockUnit?: string) => {
      const { stage, step } = at(kind);
      return { key: { stage, sub: 1, step, round: 1 }, id: `${stage}.1.${step}.1`, values: { lot, issued: { value, unit } }, results: {},
        events: [{ kind: 'done', payload: stockUnit ? { stockUnit } : {} }] } as unknown as StepView;
    };
    const steps = [use('foil', 'L-1', '100', 'm'), use('pvc', 'l-1', '50', 'm'), use('carton', 'C-1', '105', 'units', 'nos')];
    // What QA is asked about: per lot and unit as published (a count in master data's name for it).
    expect(issuedLots(doc, steps)).toEqual([{ lot: 'L-1', material: expect.stringMatching(/^PM-101 /), value: '150', unit: 'm' }, { lot: 'C-1', material: expect.stringMatching(/^PM-205 /), value: '105', unit: 'nos' }]);
    const net = (returns: { lot: string; value: string; unit: string }[]) => materialUses(doc, steps, returns.map((r) => ({ ...r, material: '' }))).map((u) => `${u.lot} ${u.quantity.value} ${u.quantity.unit}`);
    expect(net([{ lot: 'L-1', value: '80', unit: 'm' }, { lot: 'C-1', value: '5', unit: 'nos' }])).toEqual(['L-1 70 m', 'l-1 0 m', 'C-1 100 nos']);
    expect(net([{ lot: 'L-1', value: '150', unit: 'm' }, { lot: 'C-1', value: '5', unit: 'units' }])).toEqual(['L-1 0 m', 'l-1 0 m', 'C-1 105 nos']);
    // Validated: one answer per lot, 0 up to what the batch used of it.
    const issued = issuedLots(doc, steps);
    expect(returnProblems(issued, [{ lot: 'L-1', value: '0', unit: 'm' }, { lot: 'C-1', value: '105', unit: 'nos' }])).toEqual([]);
    expect(returnProblems(issued, [{ lot: 'L-1', value: '151', unit: 'm' }, { lot: 'X-9', value: '1', unit: 'm' }])).toEqual(['Lot X-9 (m) was not issued to this batch.',
      'Lot L-1: 150 m was issued to this batch; 151 m cannot have gone back to stores.', expect.stringMatching(/^Say how much of lot C-1 \(PM-205 · .*\) went back to stores unused: 0 if none\.$/)]);
    expect(returnProblems([], [])).toEqual([]);
  });

  it('packing (bug fix, 17 Nov 2026): what is left of a bulk batch is its good quantity less the other packing batches\' issues, net of what a terminated one gave back; a part issue up to it', () => {
    const others = [{ batchNo: 'TLP260001', quantity: '300', returned: null }, { batchNo: 'TLP260002', quantity: '100', returned: '40' }, { batchNo: 'TLP260003', quantity: '50', returned: '50' }];
    const left = bulkLeft('480', others);
    expect(left).toEqual({ issued: '360', left: '120' });
    expect(bulkLeft('480', [])).toEqual({ issued: '0', left: '480' });
    expect(bulkLeft('300', others)).toEqual({ issued: '360', left: '0' });
    expect(bulkIssueProblem('TL260001', null, '480', left)).toBeNull();
    expect(bulkIssueProblem('TL260001', '120', '480', left)).toBeNull();
    expect(bulkIssueProblem('TL260001', '50.5', '480', left)).toBeNull();
    expect(bulkIssueProblem('TL260001', '120.1', '480', left)).toBe('Only 120 L of bulk batch TL260001 are left to issue (480 L good, 360 L already issued to other packing batches): issue 120 L or less.');
    expect(bulkIssueProblem('TL260001', '0', '480', left, 'kg')).toBe('Bulk issued: give more than 0 kg.');
    expect(bulkIssueProblem('TL260001', null, '300', bulkLeft('300', others))).toBe('All 300 L of bulk batch TL260001 are already issued to other packing batches: nothing is left to issue.');
  });

  it('a quantity field shows master data\'s name for the same unit (nos for units), never another unit', () => {
    expect(unitName('units', 'nos')).toBe('nos');
    expect(unitName('kg', 'kg')).toBe('kg');
    expect(unitName('g', 'kg')).toBe('g');
    expect(unitName('m', 'nos')).toBe('m');
    expect(unitName('units', null)).toBe('units');
  });
});
