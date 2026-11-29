import type { FastifyInstance } from 'fastify';
import type { Sql, Tx } from './db.js';
import { loadBatch, type LoadedBatch } from './routes/batches.js';
import { findBlock } from '../shared/blocks/index.js';
import type { MasterDoc } from '../shared/master/schema.js';
import { afterUndo, counts, lineKeyOf, requirements, taken, targetOfLot, WEIGHED, weighedLine, type Dispense, type Requirement, type Taken } from '../shared/engine/dispense.js';
import { dispensingRooms, machineRefusal } from '../shared/engine/picks.js';
import type { Source, StepKey, StepView, Value } from '../shared/engine/index.js';

// Dispensing in MMS (owner, 29 Nov 2026; shared/engine/dispense.ts). The requirement each weighing step publishes
// (report.batch_requirement_v1) is the engine's target, kept in batch_requirement (insert-only, db/migrations/0039) when
// it changes: after every action on the batch, at issue, and once a minute for every batch not yet finished (so a batch
// issued before this version is listed too).

type Row = { line_key: string; step_key: string; step_name: string; material_code: string; material_master_id: string; role: string;
  target: string | null; unit: string | null; tolerance_pct: string | null; target_lot_number: string | null; target_reason: string | null };
const same = (r: Row, q: Requirement) => r.step_key === q.stepKey && r.step_name === q.stepName && r.material_code === q.materialCode && r.material_master_id === q.materialMasterId
  && r.role === q.role && num(r.target) === num(q.target) && r.unit === q.unit && num(r.tolerance_pct) === num(q.tolerance) && r.target_lot_number === q.targetLot && r.target_reason === q.reason;
// numeric as text: "1.50" and "1.5" are the same number.
const num = (x: string | null) => (x === null ? null : x.includes('.') ? x.replace(/0+$/, '').replace(/\.$/, '') : x);

/** Whether a master has a weighing step MMS may dispense for. */
export const weighs = (doc: MasterDoc) => doc.stages.some((s) => s.steps.some((st) => WEIGHED[st.block.id]));

/** Keeps the batch's requirement as the engine works it out now: one new row per line whose requirement changed. */
export async function refreshRequirements(tx: Tx | Sql, l: LoadedBatch): Promise<number> {
  if (!weighs(l.doc)) return 0;
  const want = requirements(l.doc, l.events, l.now);
  if (!want.length) return 0;
  const have = new Map((await tx<Row[]>`
    select distinct on (line_key) line_key, step_key, step_name, material_code, material_master_id, role, target::text, unit, tolerance_pct::text, target_lot_number, target_reason
    from batch_requirement where batch_id = ${l.batch.id} order by line_key, id desc`).map((r) => [r.line_key, r]));
  let added = 0;
  for (const q of want) {
    const h = have.get(q.lineKey);
    if (h && same(h, q)) continue;
    await tx`insert into batch_requirement (batch_id, line_key, step_key, step_name, material_code, material_master_id, role, target, unit, tolerance_pct, target_lot_number, target_reason)
      values (${l.batch.id}, ${q.lineKey}, ${q.stepKey}, ${q.stepName}, ${q.materialCode}, ${q.materialMasterId}, ${q.role}, ${q.target}, ${q.unit}, ${q.tolerance}, ${q.targetLot}, ${q.reason})`;
    added++;
  }
  return added;
}

/** Every batch not yet released or rejected: its requirement as worked out now (the per-minute job, server/late.ts). */
export async function refreshOpen(sql: Sql): Promise<number> {
  // A database without the table (TrueBatch Oral Liquids Packing: nothing it records is weighed) has nothing to keep.
  const [t] = await sql<{ ok: boolean }[]>`select to_regclass('batch_requirement') is not null as ok`;
  if (!t?.ok) return 0;
  let added = 0;
  for (const { id } of await sql<{ id: number }[]>`select b.id::int from batches b where not exists
      (select 1 from batch_events e where e.batch_id = b.id and e.kind in ('released', 'rejected')) order by b.id`) {
    added += await sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(${id}::bigint)`;
      const l = await loadBatch(tx, id);
      return l ? refreshRequirements(tx, l) : 0;
    });
  }
  return added;
}

/**
 * MMS's weighings for a weighing step: 'none' when dispensing is not done in MMS (no link, or MMS publishes no
 * dispense_v1 TrueBatch may read: the weights are typed as before), 'down' when MMS does not answer, else the rows.
 */
export async function dispenses(app: FastifyInstance, doc: MasterDoc, key: StepKey, batchNo: string, events: readonly { kind: string; at: Date | string }[] = []): Promise<{ state: 'none' } | { state: 'down'; lineKey: string } | { state: 'ok'; lineKey: string; rows: Dispense[] }> {
  const st = doc.stages[key.stage]?.steps[key.step];
  const lineKey = st && WEIGHED[st.block.id] ? lineKeyOf(doc, key) : undefined;
  if (!lineKey || !batchNo) return { state: 'none' };
  const r = await app.links.mms.dispenses(batchNo, lineKey, app.product.id);
  if (r.state === 'down') return { state: 'down', lineKey };
  if (r.state !== 'ok' || r.value === 'none') return { state: 'none' };
  // The weighings made before the step was last undone never count (afterUndo).
  return { state: 'ok', lineKey, rows: afterUndo(r.value, events) };
}

/** The unit a weighing step's gross and tare are recorded in (the block's; kg). */
export const weightUnit = (doc: MasterDoc, key: StepKey) => {
  const st = doc.stages[key.stage]?.steps[key.step];
  return (st && findBlock(st.block)?.fields.find((f) => f.name === 'gross')?.unit) || 'kg';
};

/**
 * "Take from MMS": the step's lot, balance, gross and tare from MMS's weighings for its line (their sums). The lot and
 * the balance are then read as if picked (the lot from MMS with its certificate values, the balance from master data and
 * the Logbook). Every balance MMS used must be one this step
 * may use. Refused in words when they cannot be taken (shared/engine/dispense.ts taken).
 */
export async function takeFromMms(app: FastifyInstance, doc: MasterDoc, key: StepKey, current: StepView, batchNo: string):
  Promise<{ ok: true; take: Taken; lot?: string; balance: string } | { ok: false; problems: string[] }> {
  const d = await dispenses(app, doc, key, batchNo, current.events);
  if (d.state === 'none') return { ok: false, problems: ['Dispensing is not done in MMS for this batch record: type the gross and tare weights.'] };
  if (d.state === 'down') return { ok: false, problems: ['MMS does not answer now: type the gross and tare weights from the balance print.'] };
  const stage = doc.stages[key.stage]!;
  const st = stage.steps[key.step]!;
  const line = weighedLine(doc, st)!;
  const lot = typeof current.values.lot === 'string' ? current.values.lot : null;
  const t = taken(d.rows, { code: line.code, name: line.name, materialItemId: line.materialItemId }, weightUnit(doc, key), targetOfLot(doc, st) ? lot : null, app.demo);
  if (!t.ok) return t;
  const f = findBlock(st.block)!.fields.find((x) => x.name === 'balance');
  const [equipment, rooms] = await Promise.all([app.master.equipment(), app.master.rooms()]);
  const problems: string[] = [];
  let balance = '';
  for (const b of t.value.balances) {
    const m = equipment.find((e) => e.code.toLowerCase() === b.code.toLowerCase());
    if (!m || !m.active) { problems.push(`Balance ${b.code} that MMS weighed on is ${m ? 'not active' : 'not'} in master data.`); continue; }
    const no = f ? machineRefusal(stage, f, m, rooms, dispensingRooms(doc, rooms)) : null;
    if (no) { problems.push(`MMS weighed on balance ${b.code}: ${no.replace(/[\s.]+$/, '')}.`); continue; }
    if (b.code.toLowerCase() === t.value.balanceCode.toLowerCase()) balance = m.itemId;
  }
  if (problems.length) return { ok: false, problems };
  return { ok: true, take: t.value, balance, ...(lot?.trim().toUpperCase() === t.value.lot.toUpperCase() ? {} : { lot: t.value.lot }) };
}

/** The gross and tare taken from MMS, with where they came from (kept with the record, PL-07). */
export function takenValues(t: Taken): { values: Record<string, Value>; source: Record<string, Source> } {
  const source: Source = { from: 'mms', asOf: t.asOf, shown: t.shown, ref: t.ref };
  return { values: { gross: { value: t.gross, unit: t.unit }, tare: { value: t.tare, unit: t.unit } }, source: { gross: source, tare: source } };
}

/**
 * Signing a step whose weights were taken from MMS: MMS's weighings for the line must still be the ones taken (none
 * added or cancelled since); while MMS does not answer, what was taken stands.
 */
export async function dispenseChanged(app: FastifyInstance, doc: MasterDoc, v: StepView, batchNo: string): Promise<string | null> {
  const s = v.source.gross;
  if (!s || s.from !== 'mms' || !s.ref) return null;
  const d = await dispenses(app, doc, v.key, batchNo, v.events);
  if (d.state !== 'ok') return null;
  const now = d.rows.filter(counts).map((r) => r.dispenseId).sort();
  return now.join(',') === s.ref.split(',').sort().join(',') ? null
    : 'MMS dispensing of this line changed since the weights were taken (a weighing added or cancelled there): take them from MMS again, then sign.';
}
