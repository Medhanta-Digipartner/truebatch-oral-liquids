import type { FastifyInstance } from 'fastify';
import type { Sql, Tx } from './db.js';
import { loadBatch, type LoadedBatch } from './routes/batches.js';
import { findBlock } from '../shared/blocks/index.js';
import type { MasterDoc } from '../shared/master/schema.js';
import { afterUndo, counts, lineKeyOf, lineKeys, pickWords, requirements, standingPick, taken, targetOfLot, WEIGHED, weighedLine, type Dispense, type LotPick, type Requirement, type Taken } from '../shared/engine/dispense.js';
import { pullLot } from './pull.js';
import { audit } from './audit.js';
import { dispensingRooms, machineRefusal } from '../shared/engine/picks.js';
import { evaluate, isHand, openSteps, sinceUndo, type Source, type StepKey, type StepView, type Value } from '../shared/engine/index.js';

// Plant time zone (as server/routes/batches.ts): a lot's expiry and retest dates are the plant's days.
const PLANT_TZ = process.env.DISPLAY_TZ ?? 'Asia/Kolkata';

// Dispensing in MMS (owner, 29 Nov 2026; shared/engine/dispense.ts). The requirement each weighing step publishes
// (report.batch_requirement_v1) is the engine's target, kept in batch_requirement (insert-only, db/migrations/0039) when
// it changes: after every action on the batch, at issue, and once a minute for every batch not yet finished (so a batch
// issued before this version is listed too).

type Row = { line_key: string; step_key: string; step_name: string; material_code: string; material_master_id: string; role: string;
  target: string | null; unit: string | null; tolerance_pct: string | null; target_lot_number: string | null; target_reason: string | null; nominal: string | null };
const same = (r: Row, q: Requirement) => r.step_key === q.stepKey && r.step_name === q.stepName && r.material_code === q.materialCode && r.material_master_id === q.materialMasterId
  && r.role === q.role && num(r.target) === num(q.target) && r.unit === q.unit && num(r.tolerance_pct) === num(q.tolerance) && r.target_lot_number === q.targetLot && r.target_reason === q.reason
  && num(r.nominal) === num(q.nominal);
// numeric as text: "1.50" and "1.5" are the same number.
const num = (x: string | null) => (x === null ? null : x.includes('.') ? x.replace(/0+$/, '').replace(/\.$/, '') : x);

/** Whether a master has a weighing step MMS may dispense for. */
export const weighs = (doc: MasterDoc) => doc.stages.some((s) => s.steps.some((st) => WEIGHED[st.block.id]));

/**
 * Keeps the batch's requirement as the engine works it out now: one new row per line whose requirement changed. With
 * the app (its MMS link), the lots MMS picked ahead are recorded first (takePicks), so their targets are worked out.
 */
export async function refreshRequirements(tx: Tx | Sql, l: LoadedBatch, app?: FastifyInstance): Promise<number> {
  if (!weighs(l.doc)) return 0;
  const picks = app ? await takePicks(app, tx, l) : { added: 0, reasons: new Map<string, string>() };
  if (picks.added) l = (await loadBatch(tx, l.batch.id))!;
  const want = requirements(l.doc, l.events, l.now).map((q) => (q.target === null && picks.reasons.has(q.lineKey) ? { ...q, reason: picks.reasons.get(q.lineKey)! } : q));
  if (!want.length) return 0;
  const have = new Map((await tx<Row[]>`
    select distinct on (line_key) line_key, step_key, step_name, material_code, material_master_id, role, target::text, unit, tolerance_pct::text, target_lot_number, target_reason, nominal::text
    from batch_requirement where batch_id = ${l.batch.id} order by line_key, id desc`).map((r) => [r.line_key, r]));
  let added = 0;
  for (const q of want) {
    const h = have.get(q.lineKey);
    if (h && same(h, q)) continue;
    await tx`insert into batch_requirement (batch_id, line_key, step_key, step_name, material_code, material_master_id, role, target, unit, tolerance_pct, target_lot_number, target_reason, nominal)
      values (${l.batch.id}, ${q.lineKey}, ${q.stepKey}, ${q.stepName}, ${q.materialCode}, ${q.materialMasterId}, ${q.role}, ${q.target}, ${q.unit}, ${q.tolerance}, ${q.targetLot}, ${q.reason}, ${q.nominal})`;
    added++;
  }
  return added;
}

/**
 * Screen round part 3 (2 Dec 2026, ported from Tablets): whether a weighing step's target is known now. MMS lets the
 * stores pick the lot of any line without a target (a compensating filler waiting for its API too), so such a pick is
 * taken as well.
 */
const targetKnown = (l: LoadedBatch, v: StepView, st: { block: { id: string } }) => !!evaluate(l.doc, l.events, v.key, v.values)[WEIGHED[st.block.id]!]?.ok;

/** The pick a step's lot was recorded from (takePicks), if it was. */
const pickOf = (v: StepView) => { const s = v.source.lot; return s && !isHand(s) && s.from === 'mms' && s.ref ? s.ref : null; };

/**
 * Dispensing ahead (1 Dec 2026, ported from Tablets): MMS picks the lot of a line before the batch record has one
 * (report.dispense_lot_pick_v1). For a weigh step whose target depends on its lot (targetOfLot), or whose target is not
 * known yet (screen round part 3: MMS offers the pick for any line without a target), not signed since it was
 * last undone and applicable, with NO lot recorded yet (or a lot recorded from an earlier pick), MMS's standing pick of
 * the line is recorded in the batch record by the server (one insert-only value event without a person: the lot with
 * its certificate values, read from MMS as any lot is, pullLot; its source "Lot … picked in MMS by … at …" with the
 * pick's id), so the target is worked out for it and published with target_lot_number. A new pick of the same line
 * (MMS's changed pick) replaces a lot recorded from an earlier pick. A pick that cannot be used (pullLot's refusal: not
 * released, expired, another material…) is not recorded: its words are the line's target_reason (`reasons`). Off, not
 * readable or down: nothing is recorded (the lot is picked here).
 */
export async function takePicks(app: FastifyInstance, tx: Tx | Sql, l: LoadedBatch): Promise<{ added: number; reasons: Map<string, string> }> {
  const reasons = new Map<string, string>();
  const keys = lineKeys(l.doc);
  const open = openSteps(l.doc, l.events, l.now).steps.filter((v) => {
    const st = l.doc.stages[v.key.stage]?.steps[v.key.step];
    return !!st && !!keys.get(v.id) && v.state !== 'not_applicable' && !sinceUndo(v.events).some((e) => e.kind === 'done')
      && (typeof v.values.lot !== 'string' || !!pickOf(v)) && (targetOfLot(l.doc, st) || !!pickOf(v) || !targetKnown(l, v, st));
  });
  if (!open.length) return { added: 0, reasons };
  const r = await app.links.mms.lotPicks(l.batch.batchNo, app.product.id);
  if (r.state !== 'ok' || r.value === 'none') return { added: 0, reasons };
  let added = 0;
  for (const v of open) {
    const lineKey = keys.get(v.id)!;
    const p = standingPick(r.value, lineKey);
    if (!p || pickOf(v) === p.pickId) continue;
    const st = l.doc.stages[v.key.stage]!.steps[v.key.step]!;
    const block = findBlock(st.block);
    const lot = block?.fields.find((f) => f.kind === 'lot');
    if (!block || !lot) continue;
    const pulled = await pullLot(app, l.doc, st, block, p.lotNumber.trim(), v.values, l.now, PLANT_TZ);
    if (isHand(pulled.source)) { reasons.set(lineKey, `lot ${p.lotNumber.trim()} picked in MMS: its certificate values cannot be read from MMS now`); continue; }
    if (pulled.problems.length) { reasons.set(lineKey, `lot ${p.lotNumber.trim()} picked in MMS cannot be used: ${pulled.problems.join(' ')}`); continue; }
    const values: Record<string, Value> = { [lot.name]: p.lotNumber.trim(), ...pulled.values };
    const source: Record<string, Source> = { [lot.name]: { ...pulled.source, shown: `${pickWords(p)}; ${pulled.source.shown}`, ref: p.pickId }, ...pulled.sources };
    const uses: number[] = [];
    // Loop round 2 (1 Dec 2026): a certificate value of the earlier pick's lot the new lot has none of goes with it.
    const cleared = pulled.cleared ?? [];
    const kept = Object.fromEntries(Object.entries(v.values).filter(([k]) => !cleared.includes(k)));
    const payload = { values, ...(cleared.length ? { cleared } : {}), results: evaluate(l.doc, l.events, v.key, { ...kept, ...values }, uses), uses, source,
      mmsPick: { pickId: p.pickId, lot: p.lotNumber.trim(), pickedBy: p.pickedBy, pickedAt: p.pickedAt, reason: p.pickReason, changeReason: p.changeReason } };
    const [e] = await tx<{ id: number }[]>`insert into step_events (batch_id, stage, sub, step, round, kind, payload)
      values (${l.batch.id}, ${v.key.stage}, ${v.key.sub}, ${v.key.step}, ${v.key.round}, 'value', ${tx.json(payload as never)}) returning id::int`;
    await audit(tx, { actorId: null, action: 'step.value', objectType: 'batch', objectId: l.batch.id, new: { step: v.id, event: e!.id, ...payload } });
    added++;
  }
  return { added, reasons };
}

/** The pick MMS has standing for a weighing step's line now, for a lot recorded by hand here; null: none (or not known). */
export async function standingPickOf(app: FastifyInstance, doc: MasterDoc, key: StepKey, batchNo: string): Promise<LotPick | null> {
  const st = doc.stages[key.stage]?.steps[key.step];
  // Screen round part 3: any weighing line MMS may have picked a lot for (not only a target of the lot).
  const lineKey = st && WEIGHED[st.block.id] ? lineKeyOf(doc, key) : undefined;
  if (!lineKey || !batchNo) return null;
  const r = await app.links.mms.lotPicks(batchNo, app.product.id);
  return r.state === 'ok' && r.value !== 'none' ? standingPick(r.value, lineKey) ?? null : null;
}

/** Every batch not yet released or rejected: its requirement as worked out now (the per-minute job, server/late.ts). */
export async function refreshOpen(sql: Sql, app?: FastifyInstance): Promise<number> {
  // A database without the table (TrueBatch Oral Liquids Packing: nothing it records is weighed) has nothing to keep.
  const [t] = await sql<{ ok: boolean }[]>`select to_regclass('batch_requirement') is not null as ok`;
  if (!t?.ok) return 0;
  let added = 0;
  for (const { id } of await sql<{ id: number }[]>`select b.id::int from batches b where not exists
      (select 1 from batch_events e where e.batch_id = b.id and e.kind in ('released', 'rejected')) order by b.id`) {
    added += await sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(${id}::bigint)`;
      const l = await loadBatch(tx, id);
      return l ? refreshRequirements(tx, l, app) : 0;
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
/** P-9 (5 Dec 2026): a weighing on MMS's simulated balance is taken in a demo installation and in a simulated plant
 * (MEDHANTA_SIMULATED=1, whose MMS booths are simulated); a real installation (neither) still refuses it. */
export const takesSimulated = (app: Pick<FastifyInstance, 'demo' | 'simulated'>) => app.demo || app.simulated;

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
  const t = taken(d.rows, { code: line.code, name: line.name, materialItemId: line.materialItemId }, weightUnit(doc, key), targetOfLot(doc, st) ? lot : null, takesSimulated(app));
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
