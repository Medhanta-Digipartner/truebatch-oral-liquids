import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshDb, seedUser, type TestDb } from './helpers.js';

// Loop round 2 (30 Nov 2026, TL260012 in holding tank EQL-STK-01): the holding tank a bulk is transferred to holds it for
// packing. equipment_use_v1 keeps that use open after the batch is done (holds_bulk), until the bulk hold runs out or the
// batch is rejected; the Logbook ends it at packing's use (its D-88). batch_fact_v1 names the tank (holding_tank), which
// Packing pulls with the bulk (db/migrations/0035_holding_tank_hold.sql).
let db: TestDb;
let user: number;
const transfer = { block: { id: 'bulk-transfer', version: 1 }, key: 'transfer', settings: { unit: 'L' } };
const mix = { block: { id: 'dissolve', version: 1 }, key: 'mix', settings: {} };
const doc = { header: { productCode: 'PRD-001', productName: 'Examplol syrup' },
  stages: [{ key: 'make', name: 'Manufacturing', steps: [mix, transfer], produces: { holdHours: '72' } }], formula: [] };
const tank = { itemId: 'eq-ht', code: 'HT-01', name: 'Holding tank 1', type: 'Holding tank', room: 'LQ-01', area: 'Liquids' };
const vessel = { itemId: 'eq-mv', code: 'MV-01', name: 'Mixing vessel 1', type: 'Mixing vessel', room: 'LQ-01', area: 'Liquids' };

async function batch(no: string, opts: { readyHoursAgo?: number; rejected?: boolean } = {}) {
  const [v] = await db.owner<{ id: number }[]>`insert into master_versions (version_no, state, doc, created_by) values (1, 'draft', ${db.owner.json(doc)}, ${user}) returning id::int`;
  const [b] = await db.owner<{ id: number }[]>`insert into batches (batch_no, master_version_id, issued_by, issued_at) values (${no}, ${v!.id}, ${user}, now() - interval '5 days') returning id::int`;
  const ev = (step: number, kind: string, payload: object, hoursAgo: number) =>
    db.owner`insert into step_events (batch_id, stage, sub, step, round, kind, payload, person_id, at) values (${b!.id}, 0, 1, ${step}, 1, ${kind}, ${db.owner.json(payload as never)}, ${user}, now() - make_interval(hours => ${hoursAgo}))`;
  await ev(0, 'started', {}, 100); await ev(0, 'value', { values: { machine: vessel } }, 100); await ev(0, 'done', {}, 99);
  await ev(1, 'started', {}, 98); await ev(1, 'value', { values: { from: vessel, to: tank } }, 98); await ev(1, 'done', {}, 97);
  const ready = opts.readyHoursAgo ?? 96;
  await db.owner`insert into batch_events (batch_id, kind, payload, person_id, at) values (${b!.id}, 'production_approved', '{}', ${user}, now() - make_interval(hours => ${ready}))`;
  // The master's last stage closed (the bulk was ready) when the batch was approved.
  await db.owner`insert into batch_events (batch_id, kind, payload, person_id, at) values (${b!.id}, 'stage_closed', ${db.owner.json({ stage: 0 })}, ${user}, now() - make_interval(hours => ${ready}))`;
  if (opts.rejected) await db.owner`insert into batch_events (batch_id, kind, payload, person_id, at) values (${b!.id}, 'rejected', '{}', ${user}, now() - interval '1 hour')`;
  return b!.id;
}
const uses = (no: string) => db.owner.unsafe(`select equipment_code, ended_at is not null as ended, step_name, holds_bulk from ${db.schema}_report.equipment_use_v1 where batch_number = $1 order by equipment_code`, [no]);

beforeAll(async () => {
  db = await freshDb();
  user = await seedUser(db.owner, 'asha', []);
});
afterAll(async () => db?.close());

describe('a holding tank holds the bulk for packing (loop round 2)', () => {
  it('TL-10 the holding tank stays in use after the batch is done while the bulk is held; the vessel ends with the batch; batch_fact_v1 names the tank', async () => {
    const id = await batch('TL269001', { readyHoursAgo: 24 });
    // Ready 24 h ago, released since: the hold of 72 h runs on.
    await db.owner`insert into batch_events (batch_id, kind, payload, person_id, at) values (${id}, 'qc_approved', '{}', ${user}, now() - interval '20 hours')`;
    await db.owner`insert into batch_events (batch_id, kind, payload, person_id, at) values (${id}, 'released', '{}', ${user}, now() - interval '19 hours')`;
    const rows = await uses('TL269001');
    expect(rows).toEqual([
      { equipment_code: 'HT-01', ended: false, holds_bulk: true, step_name: expect.stringMatching(/^Holding the bulk for packing \(hold 72 h from \d{1,2} \w{3} \d{4}, \d{2}:\d{2} IST\)$/) },
      { equipment_code: 'MV-01', ended: true, holds_bulk: false, step_name: expect.any(String) }]);
    const [f] = await db.owner.unsafe(`select holding_tank from ${db.schema}_report.batch_fact_v1 where batch_number = 'TL269001'`);
    expect(f).toEqual({ holding_tank: 'HT-01' });
  });

  it('TL-10 the hold ends when the bulk hold has run out, or when the batch is rejected', async () => {
    await batch('TL269002', { readyHoursAgo: 100 });
    expect((await uses('TL269002')).find((r) => r.equipment_code === 'HT-01')).toMatchObject({ ended: true, holds_bulk: true });
    await batch('TL269003', { rejected: true });
    expect((await uses('TL269003')).find((x) => x.equipment_code === 'HT-01')).toMatchObject({ ended: true, holds_bulk: true });
  });
});
