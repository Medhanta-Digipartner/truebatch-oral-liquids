import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { Sql, Tx } from '../db.js';
import { audit } from '../audit.js';
import { parseId, requirePermission, type SessionUser } from '../auth.js';
import { usableItem } from '../master.js';
import { dispensingRooms, machineRefusal, roomRefusal } from '../../shared/engine/picks.js';
import { atReadability, counts, pickRefusal, pickWords, WEIGHED, type Taken } from '../../shared/engine/dispense.js';
import { dispenseChanged, dispenses, refreshRequirements, standingPickOf, takeFromMms, takenValues, weighs } from '../dispense.js';
import { handProblem, lineOf, mfgDateProblem, pullBulk, pullCoa, pullInProcess, pullItem, pullLot, pullQcResult, pulledWords, usableCoas, usableInProcess, usableResults } from '../pull.js';
import { SignError, authenticateSigner, contentHash, sign, signBody } from '../signatures.js';
import { masterVersion } from './masters.js';
import { batchRecordDoc, type RecordInput, type Signature } from '../batch-record.js';
import { render, sendPdf } from '../pdf.js';
import { findBlock } from '../../shared/blocks/index.js';
import { PACKING_LINE } from '../../shared/blocks/format.js';
import { blocking, masterChecks } from '../../shared/master/checks.js';
import type { MasterDoc } from '../../shared/master/schema.js';
import { Dec } from '../../shared/templates/index.js';
import {
  lotLeftRefusal, issuedTyped, ACTIONS, BATCH_ACTIONS, NOTE_ACTIONS, NOTE_EVENTS, CERTIFICATE, DEVIATION_DONE, LINK_OF, bulkRefusal, MATERIAL_USE, batchRefusal, filedKey, inLotUnit, issuedLots, bulkLeft, lotPickOrder, returnProblems, returnsOf, usedQuantity, usesOfLot, takenFromMms, stepLabel, stepPlace, stepTitle, handFields, isHand, batchView, doneProblems, limitedMissing, evaluate, lateItems, timerNotes, openSteps, parseKey, readValue, refusal, review, timers,
  trainingCheck, trainingTyped, undoRefusal, outOfLimitsChange, fieldLabel, coaText, resultText, inProcessText, isPick, keyId, labRequestId, labAsked, labTests, ipcCodes, currentValues, endsTheRounds, requestRound, type Training,
  anotherClearance, askedFields, clearsRoom, roomLines, roomNotCleared, roomOfValue, chargeLots, chargeLotRefusal,
  type Action, type BatchAction, type BatchEvent, type BulkChecked, type BulkDeviation, type BulkIssue, type BulkDeviations, type DeviationStatus, type LinkState, type Source, type StageView, type Stored, type StepEvent, type StepKey, type StepView, type Timer, type Value,
  lineQuantity,
} from '../../shared/engine/index.js';

// Plant time zone: the batch number's year is the plant's year.
const PLANT_TZ = process.env.DISPLAY_TZ ?? 'Asia/Kolkata';

class StepError extends Error {
  constructor(public status: number, public code: string, public problems: string[] = []) { super(code); }
}
function send(reply: FastifyReply, e: unknown) {
  if (e instanceof StepError) return reply.code(e.status).send({ error: e.code, problems: e.problems });
  if (e instanceof SignError) return reply.code(e.code === 'wrong_credentials' ? 401 : e.code === 'not_allowed' ? 403 : 409).send({ error: e.code });
  throw e;
}

export interface LoadedBatch {
  batch: { id: number; batchNo: string; masterVersionId: number; issuedBy: number; issuedAt: Date };
  doc: MasterDoc;
  events: (StepEvent & { personName: string | null })[];
  batchEvents: (BatchEvent & { personName: string })[];
  now: Date;
}

/** The batch, its master document and every step event, with the database time. */
export async function loadBatch(q: Sql | Tx, id: number): Promise<LoadedBatch | null> {
  const [b] = await q<(LoadedBatch['batch'] & { doc: MasterDoc; now: Date })[]>`
    select b.id::int, b.batch_no as "batchNo", b.master_version_id::int as "masterVersionId", b.issued_by::int as "issuedBy",
      b.issued_at as "issuedAt", v.doc, now() as now
    from batches b join master_versions v on v.id = b.master_version_id where b.id = ${id}`;
  if (!b) return null;
  const events = await q<LoadedBatch['events']>`
    select e.id::int, e.stage, e.sub, e.step, e.round, e.kind, e.payload, e.person_id::int as person, u.full_name as "personName", e.at
    from step_events e left join users u on u.id = e.person_id where e.batch_id = ${id} order by e.id`;
  const batchEvents = await q<LoadedBatch['batchEvents']>`
    select e.id::int, e.kind, e.payload, e.person_id::int as person, u.full_name as "personName", e.at
    from batch_events e join users u on u.id = e.person_id where e.batch_id = ${id} and e.kind <> 'stage_closed' order by e.id`;
  const { doc, now, ...batch } = b;
  return { batch, doc, events: [...events], batchEvents: [...batchEvents], now };
}

// What a batch-level signer is shown: the record as it stands, by its last events (the signature is refused if
// anything was added since).
const batchContent = (l: LoadedBatch) => ({ batch: l.batch.id, batchNo: l.batch.batchNo, lastStepEvent: l.events.at(-1)?.id ?? 0, lastBatchEvent: l.batchEvents.at(-1)?.id ?? 0 });
/** Every signature of the batch: its issue, its steps and its batch-level decisions, in order. */
const batchSignatures = (q: Sql, id: number) => q<Signature[]>`
  select s.object_type as "objectType", s.object_id::int as "objectId", s.printed_name as "printedName", s.meaning, s.signed_at as "signedAt",
    case when e.id is not null then concat_ws('.', e.stage, e.sub, e.step, e.round) end as step
  from signatures s left join step_events e on s.object_type = 'step_event' and e.id = s.object_id
  where (s.object_type = 'batch' and s.object_id = ${id})
     or e.batch_id = ${id}
     or (s.object_type = 'batch_event' and s.object_id in (select b.id from batch_events b where b.batch_id = ${id}))
  order by s.signed_at, s.id`;
/** What the batch record PDF is made from: the batch with its master version, issuer and signatures. */
export async function recordInput(q: Sql, l: LoadedBatch, master?: FastifyInstance['master']): Promise<RecordInput> {
  const v = await masterVersion(q, l.batch.masterVersionId);
  const [issuer] = await q<{ name: string }[]>`select full_name as name from users where id = ${l.batch.issuedBy}`;
  return { ...l, versionNo: v!.versionNo, issuedByName: issuer?.name ?? '', signatures: [...await batchSignatures(q, l.batch.id)], ...(master ? { units: await materialUnits(master) } : {}) };
}
/** Master data's unit of each material, by item id; none when master data does not answer. */
async function materialUnits(master: FastifyInstance['master']): Promise<Map<string, string>> {
  try { return new Map((await master.materials()).flatMap((m) => (m.unit?.trim() ? [[m.itemId, m.unit.trim()] as const] : []))); } catch { return new Map(); }
}
const batchHash = (l: LoadedBatch) => contentHash('batch', l.batch.id, batchContent(l));
const view = (l: LoadedBatch, read?: ReadonlyMap<string, DeviationStatus> | null) => batchView(l.doc, l.events, l.batchEvents, l.now, read);
/**
 * TL-21: the batch's deviation references as the Deviations system has them now, and (owner, 17 Nov 2026) the
 * deviation filed from each note written without one, found by the note's source_ref (keyed filedKey(note)); null when
 * the link does not answer.
 */
async function deviationsRead(app: FastifyInstance, l: LoadedBatch): Promise<{ read: Map<string, DeviationStatus> | null; link: LinkState }> {
  const notes = l.events.filter((e) => e.kind === 'note');
  const refs = [...new Set(notes.flatMap((e) => (e.payload.reference ? [e.payload.reference] : [])))];
  const r = await app.links.deviations.byNumbers(refs);
  if (r.state !== 'ok') return { read: null, link: r.state };
  const read = new Map<string, DeviationStatus>(r.value);
  const bare = notes.filter((e) => !e.payload.reference);
  if (!bare.length) return { read, link: 'ok' };
  const f = await app.links.deviations.bySourceRefs(bare.map((e) => `${app.product.id}:note:${e.id}`));
  if (f.state !== 'ok') return { read: null, link: f.state };
  for (const e of bare) {
    const d = f.value.get(`${app.product.id}:note:${e.id}`);
    if (d) read.set(filedKey(e.id), { status: d.status, closedAt: d.closedAt, number: d.number });
  }
  return { read, link: 'ok' };
}

/**
 * Packing (whole-suite run, S24): the open deviations of the bulk batch packed, read through TrueBatch Oral Liquids' deviation
 * notes of that batch (their number, or the deviation Deviations filed from a note without one) and the Deviations
 * system (their status, and the deviations naming the bulk batch there). null for a manufacturing batch or before the
 * bulk batch is recorded; a link that does not answer: state absent or down, and QA confirms by hand at release.
 */
export async function bulkDeviations(app: FastifyInstance, l: LoadedBatch): Promise<BulkDeviations | null> {
  const bulk = l.doc.pack ? l.events.map((e) => e.payload.values?.bulk).filter((x): x is string => typeof x === 'string').at(-1) : undefined;
  if (!bulk) return null;
  const notes = await app.links.truebatch_liquids.notes(bulk);
  if (notes.state !== 'ok') return { bulk, state: notes.state, link: 'truebatch_liquids', open: [] };
  const numbered = notes.value.filter((n) => n.reference);
  const bare = notes.value.filter((n) => !n.reference);
  const dv = app.links.deviations;
  const [byNo, filed, named] = await Promise.all([dv.byNumbers(numbered.map((n) => n.reference!)), dv.bySourceRefs(bare.map((n) => n.sourceRef)), dv.byBatch(bulk)]);
  if (byNo.state !== 'ok' || filed.state !== 'ok' || named.state !== 'ok') {
    return { bulk, state: [byNo, filed, named].find((r) => r.state !== 'ok')!.state, link: 'deviations', open: [] };
  }
  const all = new Map<string, BulkDeviation>();
  for (const n of numbered) {
    const d = byNo.value.get(n.reference!);
    // A number typed in TrueBatch Oral Liquids that Deviations does not know: its status is TrueBatch Oral Liquids' (closed by QA there).
    all.set(n.reference!, { number: n.reference!, status: d?.status ?? n.status ?? 'open', title: d?.title ?? n.note, step: n.step });
  }
  for (const n of bare) {
    const d = filed.value.get(n.sourceRef);
    if (d && !all.has(d.number)) all.set(d.number, { number: d.number, status: d.status, title: d.title ?? n.note, step: n.step });
  }
  for (const d of named.value) if (!all.has(d.number)) all.set(d.number, { number: d.number, status: d.status, title: d.title, step: null });
  return { bulk, state: 'ok', open: [...all.values()].filter((d) => !DEVIATION_DONE.includes(d.status)) };
}

/**
 * Packing (bug fix, 17 Nov 2026): the issues of a bulk batch to the OTHER packing batches of this product (all but
 * `except`): the bulk each was issued (its first step's current values) less what went back unused when QA
 * terminated it (the terminate event's returns, stock.ts bulkIssued). Locked per bulk batch for the transaction, so
 * two issues at once cannot both take what is left.
 */
export async function bulkIssues(tx: Tx | Sql, bulk: string, except = '', lock = false): Promise<BulkIssue[]> {
  if (lock) await tx`select pg_advisory_xact_lock(hashtext(${`bulk:${bulk.toLowerCase()}`}))`;
  return await tx<BulkIssue[]>`
    select b.batch_no as "batchNo", t.quantity, r.returned
    from batches b
    cross join lateral (select e.payload->'values'->>'bulk' as bulk from step_events e where e.batch_id = b.id and e.stage = 0 and e.step = 0 and e.round = 1
      and e.kind in ('value', 'corrected') and e.payload->'values' ? 'bulk' order by e.id desc limit 1) k
    cross join lateral (select e.payload->'values'->'quantity'->>'value' as quantity from step_events e where e.batch_id = b.id and e.stage = 0 and e.step = 0 and e.round = 1
      and e.kind in ('value', 'corrected') and e.payload->'values' ? 'quantity' order by e.id desc limit 1) t
    left join lateral (select x->>'value' as returned from batch_events e cross join jsonb_array_elements(e.payload->'returns') x
      where e.batch_id = b.id and e.kind = 'rejected' and e.payload ? 'returns' and lower(x->>'lot') = lower(k.bulk) and x->>'unit' in ('L', 'kg') limit 1) r on true
    where lower(k.bulk) = ${bulk.toLowerCase()} and b.batch_no <> ${except} and t.quantity is not null`;
}

/**
 * Round 42: the lab request a step instance opens when it starts, kept with its "started" event (insert-only, as every
 * step event): the stage and step in words and the in-process tests of the step, in the units of this step. Published
 * by report.lab_request_v1 (db/migrations/0020, 0021, 0022) with its id '<batch>/<step key>'; null for a step without such
 * a test. Round 45: each test has its code, unique within the master (ipcCodes).
 */
export function labRequestOf(doc: MasterDoc, key: StepKey): { stage: string; step: string; tests: ReturnType<typeof labTests> } | null {
  const stage = doc.stages[key.stage];
  const st = stage?.steps[key.step];
  const block = st && findBlock(st.block);
  if (!stage || !st || !block) return null;
  const tests = labTests(block.fields, (f) => { const u = f.unit?.startsWith('$') ? st.settings[f.unit.slice(1)] : f.unit; return typeof u === 'string' ? u : ''; },
    ipcCodes(doc, key.stage, key.step, block.fields));
  // Loop round 1 (30 Nov 2026): only the tests the master asks for (an optional test with a limit: once the master sets it).
  const asks = tests.filter((t) => labAsked(block, t.name, st.settings));
  if (!asks.length) return null;
  const extra = [stage.kind === 'sub-batch' ? `sub-batch ${key.sub}` : '', st.flow.kind === 'repeat-until' ? `round ${key.round}` : ''].filter(Boolean).join(', ');
  return { stage: stage.name, step: `${stepTitle(doc, st)}${extra ? ` (${extra})` : ''}`, tests: asks };
}

/**
 * Round 43: what an in-process pick of this step instance needs from the other rounds of the step: the results they
 * picked already for its in-process fields (one result fills one round), and the round and time each request of the
 * step opened (its "started" event). A step without rounds says only when its request opened.
 */
function otherRounds(doc: MasterDoc, events: readonly StepEvent[], key: StepKey, batchNo: string) {
  const st = doc.stages[key.stage]?.steps[key.step];
  const fields = (st && findBlock(st.block)?.fields.filter((f) => f.qc === 'in_process').map((f) => f.name)) ?? [];
  const mine = events.filter((e) => e.stage === key.stage && e.sub === key.sub && e.step === key.step);
  const taken = new Set<string>();
  for (const round of new Set(mine.map((e) => e.round))) {
    if (round === key.round) continue;
    const c = currentValues(mine.filter((e) => e.round === round));
    for (const name of fields) { const s = c.source[name]; if (s && s.from === 'lims' && s.ref) taken.add(s.ref); }
  }
  const rounds = st?.flow.kind === 'repeat-until';
  const step = requestRound(labRequestId(batchNo, keyId({ ...key, round: 1 })))?.step;
  const sampled = (request: string) => {
    const r = requestRound(request);
    if (!r || r.step !== step) return undefined;
    const started = mine.find((e) => e.round === r.round && e.kind === 'started');
    return { ...(rounds ? { round: r.round } : {}), ...(started ? { at: started.at.toISOString() } : {}) };
  };
  return { taken, sampled };
}

/**
 * Round 43 (found by the Injectables edition): a step started before round 42 opened no lab request (its "started" event
 * has no labRequest), so LIMS never samples it and a pick could never come: its in-process fields are typed by hand
 * (marked "started before LIMS in-process requests", checked by a second person and listed for QA, as when LIMS is
 * down). A step not started yet (issue) is not one.
 */
/**
 * Loop round 3 (B7): a unit of the `units` query. Fastify decodes the query once; an older screen encoded each unit twice
 * (one more decode), a unit sent once-encoded is plain now ("%"): decoding it again would throw "URI malformed" (500).
 */
const unitParam = (u: string) => { try { return decodeURIComponent(u); } catch { return u; } };
const noLabRequest = (v: StepView) => { const s = v.events.find((e) => e.kind === 'started'); return !!s && !s.payload.labRequest; };

// What a signer is shown of a step, and its hash: the signature is refused if the step changed since (PL-05).
const stepContent = (batchId: number, v: StepView) => ({ batch: batchId, step: v.id, values: v.values, results: v.results });
const stepHash = (batchId: number, v: StepView) => contentHash('batch_step', batchId, stepContent(batchId, v));

/**
 * Loop round 1 (30 Nov 2026, TIP260009 cleared another line than the one it was issued to): a packing batch runs on the
 * line it was issued to (the issue step's line). A later step that names a packing line (line clearance before and
 * after packing) takes only that line.
 */
function issuedLineRefusal(doc: MasterDoc, events: readonly StepEvent[], key: StepKey, f: { kind: string; label: string; types?: readonly string[] }, item: { itemId: string; code: string }): string | null {
  if (!doc.pack || (key.stage === 0 && key.step === 0) || f.kind !== 'machine' || f.types?.join() !== PACKING_LINE.join()) return null;
  const issue = findBlock(doc.stages[0]!.steps[0]!.block);
  const field = issue?.fields.find((x) => x.kind === 'machine' && x.types?.join() === PACKING_LINE.join())?.name;
  if (!field) return null;
  const line = currentValues(events.filter((e) => e.stage === 0 && e.sub === 1 && e.step === 0 && e.round === 1)).values[field] as { itemId?: string; code?: string } | undefined;
  if (!line?.itemId || line.itemId === item.itemId) return null;
  return `${f.label}: this batch was issued to line ${line.code}, not ${item.code}. Clear and record line ${line.code}.`;
}

/**
 * Reads the values of a step. Machines and rooms are read from master data now (PL-08) and must fit the stage; then,
 * like lots, through their link (Logbook, MMS): pulled when it answers, else typed by hand with the label questions
 * (server/pull.ts). A pulled value cannot be typed over; certificate values come with the lot.
 */
async function readValues(app: FastifyInstance, tx: Tx, doc: MasterDoc, key: StepKey, raw: Record<string, unknown>, now: Date, current: StepView, batchNo: string, events: readonly StepEvent[] = []) {
  const stage = doc.stages[key.stage]!;
  const step = stage.steps[key.step]!;
  const block = findBlock(step.block)!;
  // Packing: a bulk quantity typed while the bulk batch's good quantity comes from TrueBatch Oral Liquids (a part issue) is
  // read with the bulk batch again, up to what is left of it (pullBulk).
  const bulkField = block.fields.find((f) => f.kind === 'bulk');
  const quantityPulled = (s?: Source) => !!s && !isHand(s);
  const taken = new Set<string>();
  if (bulkField && 'quantity' in raw && !(bulkField.name in raw) && quantityPulled(current.source.quantity) && typeof current.values[bulkField.name] === 'string') {
    raw = { [bulkField.name]: current.values[bulkField.name], ...raw };
  }
  const out: Record<string, Value> = {};
  const source: Record<string, Source> = {};
  const cleared: string[] = [];
  const problems: string[] = [];
  // 0. Dispensing in MMS (owner, 29 Nov 2026; server/dispense.ts): "Take from MMS" ({ dispense: 'mms' }) takes the lot,
  // the balance and the sums of the gross and tare weights of MMS's weighings for the step's line; the lot and the
  // balance are then read below as if picked. While MMS publishes its weighings they are never typed here; MMS down:
  // typed from the balance print and marked typed by hand (a second person checks, QA's review lists them).
  let fromMms: Taken | null = null;
  let mmsDown = false;
  if (WEIGHED[block.id]) {
    if ('dispense' in raw) {
      const { dispense, ...rest } = raw;
      if (dispense !== 'mms') throw new StepError(400, 'invalid_values', ['dispense: only "mms" (take the weighings from MMS)']);
      const t = await takeFromMms(app, doc, key, current, batchNo);
      if (!t.ok) throw new StepError(409, 'not_dispensed', t.problems);
      fromMms = t.take;
      raw = { ...rest, ...(t.lot ? { lot: t.lot } : {}), balance: t.balance };
    } else {
      const weights = block.fields.filter((f) => ['gross', 'tare', 'balance'].includes(f.name) && f.name in raw);
      const d = weights.length ? await dispenses(app, doc, key, batchNo, current.events) : null;
      if (d?.state === 'ok') throw new StepError(400, 'invalid_values', weights.map((f) => `${f.label} comes from MMS dispensing: weigh in MMS, then take it from MMS here.`));
      mmsDown = d?.state === 'down';
    }
  }
  // 1. the linked values: machines, rooms and lots
  for (const [name, x] of Object.entries(raw)) {
    const f = block.fields.find((y) => y.name === name);
    if (!f || !LINK_OF[f.kind]) continue;
    let pulled;
    if (f.kind === 'machine' || f.kind === 'room') {
      const rooms = await app.master.rooms();
      const item = f.kind === 'machine' ? usableItem(await app.master.equipment(), String(x), 'machine') : usableItem(rooms, String(x), 'room');
      const type = 'type' in item ? item.type : item.area;
      const no = 'type' in item ? machineRefusal(stage, f, item, rooms, dispensingRooms(doc, rooms)) : roomRefusal(stage, item);
      if (no) { problems.push(no); continue; }
      // Loop round 1 (30 Nov 2026, TIP260009): a packing batch runs on the line it was issued to.
      const otherLine = 'type' in item ? issuedLineRefusal(doc, events, key, f, item) : null;
      if (otherLine) { problems.push(otherLine); continue; }
      // The area of the room it stands in, so a later stage that runs in that area keeps it in use by the batch (equipment_use_v1).
      const room = 'room' in item ? item.room : item.code;
      const area = 'area' in item ? item.area : rooms.find((r) => r.code === room)?.area ?? null;
      // Owner 30 Nov 2026: each room of a stage has its own line clearance, done and checked, before it is used.
      const inRoom = roomOfValue(doc, f, { room, area });
      const unclear = inRoom ? roomNotCleared(doc, openSteps(doc, events, now).steps, key, inRoom) : null;
      if (unclear) { problems.push(unclear); continue; }
      out[name] = { itemId: item.itemId, code: item.code, name: item.name, version: item.version, type, room, area };
      pulled = await pullItem(app, block, f, item, batchNo, doc.header.productCode);
    } else {
      const v = readValue(f, x, '');
      if (typeof v !== 'string') { problems.push((v as { error: string }).error); continue; }
      // Dispensing ahead (1 Dec 2026): while MMS's pick of the line stands, the step weighs that lot (MMS's pick rules);
      // the same lot is recorded as the pick (a changed pick in MMS then follows, server/dispense.ts takePicks).
      const pick = f.kind === 'lot' && WEIGHED[block.id] ? await standingPickOf(app, doc, key, batchNo) : null;
      const refused = pickRefusal(pick ?? undefined, v);
      if (refused) { problems.push(refused); continue; }
      // Loop round 3b: a charge takes the lot its line's weighing took in this batch (by hand too), never another.
      const notWeighed = f.kind === 'lot' && block.gmp === 'charge-in' ? chargeLotRefusal(chargeLots(doc, openSteps(doc, events, now).steps, key, isWeighing), v) : null;
      if (notWeighed) { problems.push(notWeighed); continue; }
      out[name] = v;
      pulled = f.kind === 'bulk' ? await pullBulk(app, doc, block, v, raw.quantity, () => bulkIssues(tx, v, batchNo, true), now) : await pullLot(app, doc, step, block, v, current.values, now, PLANT_TZ);
      if (pick && !isHand(pulled.source)) pulled = { ...pulled, source: { ...pulled.source, shown: `${pickWords(pick)}; ${pulled.source.shown}`, ref: pick.pickId } };
    }
    problems.push(...pulled.problems);
    for (const n of pulled.taken ?? []) taken.add(n);
    source[name] = pulled.source;
    Object.assign(out, pulled.values);
    Object.assign(source, pulled.sources);
    cleared.push(...pulled.cleared ?? []);
  }
  // 2. everything typed, with the questions of what is now entered by hand
  const sources = { ...current.source, ...source };
  // Only the fields the step asks (askedFields): a cap check's closure is the packing master's, never recorded here.
  const fields = [...askedFields(doc, block), ...handFields(block.fields, sources)];
  const lot = block.fields.find((f) => f.kind === 'lot');
  for (const [name, x] of Object.entries(raw)) {
    const f = fields.find((y) => y.name === name);
    if (!f) { problems.push(`There is no field ${name}`); continue; }
    if (LINK_OF[f.kind]) continue;
    // The bulk issued, read with the bulk batch above (a part issue, up to what is left).
    if (taken.has(name)) continue;
    const setting = f.unit?.startsWith('$') ? step.settings[f.unit.slice(1)] : f.unit;
    // A QC result (readers round 2): picked from this batch's approved CoA in LIMS while it answers (a new pick replaces
    // an earlier one, as a correction); absent or down, typed by hand below, with a second-person check.
    // An in-process result (round 42): picked from an approved in-process report of this step's lab request in LIMS
    // (a list: its individual values; a staged list may fill the other stage's field too); absent or down, typed below.
    if (f.qc === 'in_process' && noLabRequest(current)) {
      // Round 43: started before LIMS in-process requests: typed by hand below (a pick is refused: no request to pick from).
      if (isPick(x)) { problems.push(`${f.label}: this step was started before QLIMS in-process requests: type it from the QC report.`); continue; }
      source[name] = { from: 'hand', link: 'lims', state: 'no_request' };
    } else if (f.qc === 'in_process') {
      const unitOf = (y: typeof f) => { const u = y.unit?.startsWith('$') ? step.settings[y.unit.slice(1)] : y.unit; return typeof u === 'string' ? u : ''; };
      const coating = typeof step.settings.coating === 'string' ? step.settings.coating : undefined;
      const o = otherRounds(doc, events, key, batchNo);
      const q = await pullInProcess(app, block, f, x, unitOf, { batchNo, productCode: doc.header.productCode, request: labRequestId(batchNo, keyId(key)) }, { ...current.values, ...out }, coating,
        o.taken, o.sampled, ipcCodes(doc, key.stage, key.step, block.fields));
      if (q.problems.length) { problems.push(...q.problems); continue; }
      if (!isHand(q.source)) { Object.assign(out, q.values); Object.assign(source, q.sources); continue; }
      source[name] = q.source;
    }
    if (f.qc === true) {
      const q = await pullQcResult(app, f, block.fields, x, typeof setting === 'string' ? setting : '', batchNo, doc.header.productCode, ipcCodes(doc, key.stage, key.step, block.fields));
      if (q.problems.length) { problems.push(...q.problems); continue; }
      source[name] = q.source;
      if (q.value) { out[name] = q.value; continue; }
    }
    const was = source[name] ?? current.source[name];
    // While the step's lot is typed by hand (its link off or down), the lot's date and certificate values are typed from
    // its label, whatever an earlier lot from MMS gave (they are never signed with this lot: doneProblems).
    const lotHand = lot && (name.startsWith(`${lot.name}.`) || CERTIFICATE[name]) && isHand(sources[lot.name]);
    if (was && !isHand(was) && !lotHand) { problems.push(`${f.label} ${pulledWords(was)}`); continue; }
    if (lot && CERTIFICATE[name]) {
      const from = sources[lot.name];
      if (!from) { problems.push(`${f.label}: record the lot first`); continue; }
      if (!isHand(from)) { problems.push(`${f.label} comes from MMS with the lot and cannot be typed`); continue; }
    }
    // Whole seconds, as the time templates read them (T13).
    if (f.kind === 'timer') { out[name] = `${now.toISOString().slice(0, 19)}Z`; continue; }
    const v = readValue(f, x, typeof setting === 'string' ? setting : '');
    if (typeof v === 'object' && !Array.isArray(v) && 'error' in v) { problems.push(v.error); continue; }
    const no = typeof v !== 'string' ? null : name.includes('.') ? handProblem(f, v, now, PLANT_TZ)
      : name === 'mfgDate' && block.packing ? mfgDateProblem(f, v, now, PLANT_TZ) : null;
    if (no) { problems.push(no); continue; }
    // The QC report or certificate number of a lot typed by hand: while LIMS answers, an approved CoA of this lot and
    // material there (picked; kept with its LIMS reference); absent or down, typed, and marked so.
    if (lot && name === `${lot.name}.report` && typeof v === 'string') {
      const line = lineOf(doc, step);
      const c = await pullCoa(app, v, { kind: 'MATERIAL', lot: String(out[lot.name] ?? current.values[lot.name] ?? ''), materialId: line?.materialItemId, materialCode: line?.code });
      if (c.problems.length) { problems.push(...c.problems); continue; }
      source[name] = c.source;
      out[name] = c.values.coaNumber ?? v;
      continue;
    }
    out[name] = v as Value;
  }
  if (problems.length) throw new StepError(400, 'invalid_values', problems);
  if (fromMms) { const t = takenValues(fromMms); Object.assign(out, t.values); Object.assign(source, t.source); }
  if (mmsDown) for (const n of ['gross', 'tare']) if (out[n] !== undefined && !source[n]) source[n] = { from: 'hand', link: 'mms', state: 'down' };
  return { values: out, source, cleared };
}

const withoutKeys = <T>(o: Record<string, T>, keys: readonly string[]) => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));

const reason = z.string().trim().min(1).max(1000);
const values = z.record(z.string(), z.unknown());
const BODIES: Record<Action, z.ZodTypeAny> = {
  start: z.object({}),
  // Fix 30 Nov 2026: a reason, needed to change a value recorded while the step is out of limits (outOfLimitsChange).
  record: z.object({ values, reason: reason.optional() }),
  // trained: the signer ticked "I am trained in …" while Recruitment was not reachable (shared/engine/training.ts).
  done: signBody.extend({ trained: z.boolean().optional() }),
  check: signBody.extend({ trained: z.boolean().optional() }),
  'send-back': z.object({ reason }),
  correct: z.object({ values, reason }),
  'not-applicable': signBody.extend({ reason }),
  'release-hold': signBody,
  note: z.object({ text: reason, reference: z.string().trim().min(1).max(60).optional() }),
  undo: signBody.extend({ reason }),
};
const BATCH_BODIES: Record<BatchAction, z.ZodTypeAny> = {
  'production-approve': signBody,
  'qc-approve': signBody.extend({ reportNo: z.string().trim().min(1).max(60) }),
  // Packing (S24): what QA checked of the bulk batch's deviations, typed, when a link did not answer.
  release: signBody.extend({ bulkChecked: z.string().trim().max(500).optional() }),
  reject: signBody.extend({ reason }),
  // Per lot the batch used: how much went back to stores unused (stock.ts issuedLots, returnProblems).
  terminate: signBody.extend({ reason, returns: z.array(z.object({ lot: z.string().max(60), value: z.string().trim().regex(/^\d+(\.\d+)?$/, 'a quantity, 0 or more'), unit: z.string().max(20) })).max(200).optional() }),
  'close-deviation': z.object({ note: z.number().int().positive(), reason }),
  // Owner decision 20 Nov 2026: a note without a number, closed here (reason, e-signature) or sent to Deviations.
  'close-exception': signBody.extend({ note: z.number().int().positive(), reason }),
  // Fix 30 Nov 2026: sent with a reason, confirmed in a dialog (no longer one click).
  'send-exception': z.object({ note: z.number().int().positive(), reason }),
};
// GET /api/batches/:id shows the last few events of each step; the full history is per step.
const LAST_EVENTS = 5;
/**
 * Owner 30 Nov 2026: whether a stage may be worked in more than one room (master data's active rooms of its areas or
 * codes): only then is another room's line clearance offered. Master data not answering: offered (the room picked is
 * still checked against the stage).
 */
async function manyRooms(app: FastifyInstance, doc: MasterDoc, stage: number): Promise<boolean> {
  const s = doc.stages[stage]!;
  if (!s.roomTypes.length) return true;
  try {
    return (await app.master.rooms()).filter((r) => r.active !== false && !roomRefusal(s, r)).length > 1;
  } catch {
    return true;
  }
}
const NAMES = Object.keys(ACTIONS) as Action[];
const BATCH_NAMES = Object.keys(BATCH_ACTIONS) as BatchAction[];
const flowOf = (doc: MasterDoc, k: StepKey) => doc.stages[k.stage]!.steps[k.step]!.flow.kind;
// The batch's events (all of them): whether a weighing can be undone depends on the steps after it (undoRefusal).
const context = (doc: MasterDoc, v: StepView, user: SessionUser, all: readonly StepEvent[] = v.events) => ({ state: v.state, events: v.events, flow: flowOf(doc, v.key), user, undo: undoRefusal(doc, all, v.key) });
const FIRST: StepKey = { stage: 0, sub: 1, step: 0, round: 1 };
/**
 * Packing (TL-P2, TL-P7): a master whose first step is recorded at issue (the line, the released bulk batch, the
 * tablets issued) is issued with those values, read as any step's values are (pulled while a link answers, else
 * typed with the label questions and checked by a second person). One active packing order per line: a line with a
 * batch still in production takes no other.
 */
async function issueValues(app: FastifyInstance, tx: Tx, doc: MasterDoc, raw: Record<string, unknown> | undefined, now: Date) {
  const block = findBlock(doc.stages[0]!.steps[0]!.block)!;
  const current = openSteps(doc, [], now).steps[0]!;
  const typed = await readValues(app, tx, doc, FIRST, raw ?? {}, now, current, '');
  const needed = [...block.atIssue!.map((n) => block.fields.find((f) => f.name === n)!), ...handFields(block.fields, typed.source)];
  const missing = needed.filter((f) => !f.optional && typed.values[f.name] === undefined).map((f) => `${f.label} is not recorded`);
  const results = evaluate(doc, [], FIRST, typed.values);
  const refused = Object.values(results).flatMap((r) => (r.ok ? [] : [r.message]));
  if (missing.length || refused.length) throw new StepError(400, 'invalid_values', [...missing, ...refused]);
  const field = block.fields.find((f) => f.kind === 'machine')?.name ?? '';
  const line = typed.values[field] as { itemId: string; code: string } | undefined;
  if (line) {
    await tx`select pg_advisory_xact_lock(hashtext(${`line:${line.itemId}`}))`;
    const others = await tx<{ id: number }[]>`
      select distinct e.batch_id::int as id from step_events e
      where e.stage = 0 and e.step = 0 and e.round = 1 and e.kind in ('value', 'corrected') and e.payload->'values'->${field}->>'itemId' = ${line.itemId}
        and not exists (select 1 from batch_events x where x.batch_id = e.batch_id and x.kind in ('production_approved', 'released', 'rejected'))`;
    for (const { id } of others) {
      const l = (await loadBatch(tx, id))!;
      if (view(l).status === 'in production' && (openSteps(l.doc, l.events, l.now).steps[0]!.values[field] as { itemId?: string } | undefined)?.itemId === line.itemId) {
        throw new StepError(409, 'line_in_use', [`Line ${line.code} has an active packing order: batch ${l.batch.batchNo} (${l.doc.header.productCode}) is still being packed. One packing order per line.`]);
      }
    }
  }
  return { ...typed, results };
}

/** "My work": what in this batch waits for the person, and where the batch stands. Null when nothing does. */
function myWork(l: LoadedBatch, user: SessionUser) {
  const { stages, steps } = openSteps(l.doc, l.events, l.now);
  const bv = view(l);
  const title = (v: StepView) => stepTitle(l.doc, l.doc.stages[v.key.stage]!.steps[v.key.step]!);
  const stageName = (i: number) => l.doc.stages[i]?.name ?? '';
  const badges: { kind: 'check' | 'resign' | 'hold' | 'due' | 'late' | 'approve'; step?: string; stage: string; title: string; at?: Date; timer?: string }[] = [];
  for (const v of steps) {
    // TL-08: the checker's own list holds only steps the person was not involved in.
    if (!refusal('check', context(l.doc, v, user))) badges.push({ kind: 'check', step: v.id, stage: stageName(v.key.stage), title: title(v) });
    if (v.needsResign && user.permissions.includes('truebatch_liquids.batch.operate')) badges.push({ kind: 'resign', step: v.id, stage: stageName(v.key.stage), title: title(v) });
    // A QA hold done and waiting for QA: on QA's own list (the next step waits for it).
    if (!refusal('release-hold', context(l.doc, v, user))) badges.push({ kind: 'hold', step: v.id, stage: stageName(v.key.stage), title: title(v) });
  }
  // A periodic check's badge names the check: "Coding check due in 59 min".
  const check = (t: Timer) => (t.kind === 'periodic' ? stepTitle(l.doc, l.doc.stages[t.key.stage]!.steps[t.key.step]!) : t.label);
  for (const t of timers(l.doc, l.events, l.now)) {
    if (t.kind === 'periodic' && t.state !== 'late') badges.push({ kind: 'due', step: `${t.key.stage}.${t.key.sub}.${t.key.step}.${t.key.round - 1}`, stage: stageName(t.key.stage), title: check(t), at: t.at, timer: t.kind });
  }
  for (const { timer: t } of lateItems(l.doc, l.events, l.now).filter((x) => !x.notes.length)) {
    badges.push({ kind: 'late', stage: stageName(t.key.stage), title: check(t), at: t.at, timer: t.kind });
  }
  if (!batchRefusal('production-approve', bv, user)) badges.push({ kind: 'approve', stage: '', title: 'Production approval' });
  const now = steps.find((s) => s.state === 'in_progress') ?? steps.find((s) => s.state === 'open');
  const operates = user.permissions.includes('truebatch_liquids.batch.operate') && bv.status === 'in production';
  if (!operates && !badges.length) return null;
  return {
    id: l.batch.id, batchNo: l.batch.batchNo, productCode: l.doc.header.productCode, productName: l.doc.header.productName, status: bv.status,
    issuedAt: l.batch.issuedAt, stagesClosed: stages.filter((s) => s.closed).length, stageCount: stages.length,
    current: now ? { step: now.id, stage: stageName(now.key.stage), title: title(now), state: now.state } : null, badges,
  };
}

/** The unit master data gives the step's material, read now; none when master data does not answer. */
async function stockUnit(app: FastifyInstance, doc: MasterDoc, key: StepKey): Promise<string | undefined> {
  const st = doc.stages[key.stage]!.steps[key.step]!;
  const line = MATERIAL_USE.includes(st.block.id) ? lineOf(doc, st) : undefined;
  return line && (await materialUnits(app.master)).get(line.materialItemId);
}

/**
 * A lot is not used beyond what MMS shows available (owner, 16 Nov 2026): MMS's balance of the lot less what this
 * product has already used from it (material_use_v1, as MMS takes it off; shared/engine/stock.ts). Checked while MMS
 * answers for a lot pulled from it; a lot typed by hand (MMS absent or down) is not compared. The step's own earlier
 * quantity is not counted twice.
 * What the other TrueBatch products used of the same lot (bug fix, 18 Nov 2026): MMS's lot_v1.stock_after_use (MMS
 * D-70), the lot's stock after the use by every TrueBatch product, read by MMS about every minute; the lower of it and
 * the live count is what is available.
 * Loop round 3 (1 Dec 2026, lot PKG-ALU-BL P26-0027 at −0.428 kg: Capsules Packing issued 0.455 kg 9 s after Tablets
 * Packing left 0.027 kg): the live count takes off every linked TrueBatch product's use now (their material_use_v1,
 * links.siblings), and the check runs under MMS's lock of the lot (links.mms.lockLot), held until this transaction has
 * committed (`held`: the route releases it after the commit): an issue of the same lot by any product, or by MMS, waits
 * and then counts this one. No two issues can both pass on the last stock. MMS not answering the lock in time: refused,
 * try again.
 */
type Held = (() => Promise<void>)[];
/** A weighing block (gmp 'weighing': weigh, lubricate ...), the steps a charge takes its lot from. */
const isWeighing = (block: { id: string; version: number }) => findBlock(block)?.gmp === 'weighing';
async function stockProblem(app: FastifyInstance, tx: Tx, l: LoadedBatch, v: StepView, values: Record<string, Value>, results: Record<string, Stored>,
  source: Record<string, Source>, held: Held): Promise<string | null> {
  const st = l.doc.stages[v.key.stage]!.steps[v.key.step]!;
  const lot = values.lot;
  if (!MATERIAL_USE.includes(st.block.id) || typeof lot !== 'string' || !source.lot || isHand(source.lot)) return null;
  // Weights taken from MMS dispensing are already off the lot in MMS: not asked of it again.
  if (takenFromMms(source)) return null;
  const q = usedQuantity(l.doc, st, values, results, openSteps(l.doc, l.events, l.now).steps);
  if (!q) return null;
  const locked = await app.links.mms.lockLot(lot);
  if (locked.state === 'down' && (await app.links.mms.lot(lot)).state === 'ok') return `Lot ${lot} is being issued by another product or by MMS just now; try again in a moment.`;
  if (locked.state !== 'ok') return null;
  held.push(locked.value.release);
  const r = locked.value.lot;
  if (!r?.stock || !r.unit) return null;
  const unit = r.unit;
  const want = inLotUnit(q, unit);
  if (!want) return null;
  const had = (await lotsLeft(tx, [{ ...r, lotNumber: lot }], { batch: l, step: v.id }, await othersUse(app, [lot], [{ lotNumber: lot, unit }]))).get(lot.toLowerCase());
  if (!had) return null;
  const available = had.left;
  if (want.lte(available)) return null;
  // Loop round 3: the other TrueBatch products' live use named with this product's.
  // D10 (screen round 3 Dec 2026): said in the unit of the field typed, not the lot's.
  return lotLeftRefusal(lot, had, unit, (st.block.id === 'pack-material-issue' ? issuedTyped(values) : null) ?? q, q, app.product.name);
}

/**
 * Loop round 3: what the other TrueBatch products use of each lot now, in the lot's unit, by lot number in lower case.
 * `waitMs` (the pick list, screen round 2 Dec 2026, D4): a product slower than that is left out, as a product whose link
 * is down; MMS's stock after use stands for it. An issue waits for every product.
 */
async function othersUse(app: FastifyInstance, lotNumbers: readonly string[], units: readonly { lotNumber: string; unit?: string | null }[], waitMs?: number): Promise<Map<string, Dec>> {
  const out = new Map<string, Dec>();
  const unitOf = (lot: string) => units.find((x) => x.lotNumber.toLowerCase() === lot.toLowerCase())?.unit;
  const wanted = lotNumbers.filter((lot) => unitOf(lot));
  if (!wanted.length) return out;
  const { uses } = await app.links.siblings.usesOf(wanted, waitMs);
  for (const lot of wanted) {
    const unit = unitOf(lot)!;
    out.set(lot.toLowerCase(), uses.filter((u) => u.lotNumber.toLowerCase() === lot.toLowerCase())
      .reduce((a, u) => a.plus(inLotUnit({ value: u.quantity, unit: u.unit }, unit) ?? 0), new Dec(0)));
  }
  return out;
}

/** D4: how long the lot pick list waits for the other TrueBatch products' use of the lots. */
export const PICK_LIST_WAIT_MS = 700;

/** The quantity a weighing step weighs: its target as worked out, else its formula line's batch quantity before any adjustment. */
function stepNeed(doc: MasterDoc, v: StepView): { value: string; unit: string } | undefined {
  const t = v.results.target;
  if (t?.ok) return { value: t.value, unit: t.unit };
  const set = doc.stages[v.key.stage]?.steps[v.key.step]?.settings.target;
  const line = typeof set === 'object' && set !== null && 'formula' in set ? doc.formula.find((l) => l.key === set.formula) : undefined;
  const q = line ? lineQuantity(doc, [], v.key, line, false, {}) : undefined;
  return q?.ok ? { value: q.value, unit: q.unit } : undefined;
}

/**
 * What is left of MMS lots for this product, by lot number in lower case (stockProblem; the pick list, round 2, 1 Dec
 * 2026): MMS's stock less what this product's batches used of each lot (a terminated batch's returns given back; weights
 * taken from MMS dispensing are already off the lot in MMS) and (round 3) what the other TrueBatch products use of it now
 * (`others`), and no more than MMS's stock after the use by every TrueBatch product when MMS gives it. `here`: a step's
 * own use is not counted twice. A lot without stock or unit in MMS: absent.
 */
async function lotsLeft(q: Sql | Tx, lots: readonly { lotNumber: string; stock?: string | null; unit?: string | null; stockAfterUse?: string | null }[],
  here?: { batch: LoadedBatch; step: string }, others: ReadonlyMap<string, Dec> = new Map()): Promise<Map<string, { left: Dec; stock: Dec; used: Dec; others: Dec; all: Dec | null }>> {
  const want = new Map(lots.filter((x) => x.stock && x.unit).map((x) => [x.lotNumber.toLowerCase(), { lot: x, used: new Dec(0), mine: new Dec(0) }]));
  const out = new Map<string, { left: Dec; stock: Dec; used: Dec; others: Dec; all: Dec | null }>();
  if (!want.size) return out;
  const ids = await q<{ id: number }[]>`select distinct batch_id::int as id from step_events
    where kind in ('value', 'corrected') and lower(payload->'values'->>'lot') = any(${[...want.keys()]})`;
  for (const { id } of ids) {
    const b = id === here?.batch.batch.id ? here.batch : (await loadBatch(q, id))!;
    const steps = openSteps(b.doc, b.events, b.now).steps;
    for (const w of want.values()) {
      for (const u of usesOfLot(b.doc, steps, w.lot.lotNumber, returnsOf(b.batchEvents))) {
        if (takenFromMms(u.step.source)) continue;
        const n = inLotUnit(u.quantity, w.lot.unit!) ?? 0;
        if (id === here?.batch.batch.id && u.step.id === here.step) w.mine = w.mine.plus(n);
        else w.used = w.used.plus(n);
      }
    }
  }
  for (const [k, w] of want) {
    const stock = new Dec(w.lot.stock!);
    const elsewhere = others.get(k) ?? new Dec(0);
    const own = Dec.max(stock.minus(w.used).minus(elsewhere), 0);
    const all = w.lot.stockAfterUse ? Dec.max(new Dec(w.lot.stockAfterUse).plus(w.mine), 0) : null;
    out.set(k, { left: all && all.lte(own) ? all : own, stock, used: w.used, others: elsewhere, all });
  }
  return out;
}

/**
 * A stage closed by this action, recorded once as a batch event 'stage_closed' (the engine works it out: every step
 * done, checked or not applicable). A machine or room is in use by the batch until the last stage that names it, or
 * may run in its room, has closed (equipment_use_v1).
 */
async function recordClosedStages(tx: Tx, id: number, before: readonly StageView[], person: number) {
  const l = (await loadBatch(tx, id))!;
  for (const s of openSteps(l.doc, l.events, l.now).stages) {
    if (!s.closed || before[s.index]?.closed) continue;
    const [e] = await tx<{ id: number }[]>`
      insert into batch_events (batch_id, kind, payload, person_id) values (${id}, 'stage_closed', ${tx.json({ stage: s.index })}, ${person})
      on conflict do nothing returning id::int`;
    if (e) await audit(tx, { actorId: person, action: 'batch.stage_closed', objectType: 'batch', objectId: id, new: { event: e.id, stage: s.index, name: s.name } });
  }
}

export function batchRoutes(app: FastifyInstance, sql: Sql) {
  const anyUser = { preHandler: requirePermission() };

  // TL-03: issue a batch from an effective master version, with the next number of the year (never reused).
  app.post('/api/batches', { preHandler: requirePermission('truebatch_liquids.batch.issue') }, async (req, reply) => {
    const b = z.object({ masterVersionId: z.number().int().positive(), proof: z.string().min(1).max(2000), values: z.record(z.string(), z.unknown()).optional() }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'invalid' });
    const user = req.user!;
    try {
      const signer = await authenticateSigner(sql, app.proofKey, user, b.data, { objectType: 'master_version', objectId: b.data.masterVersionId, meaning: 'issued' });
      return await sql.begin(async (tx) => {
        const v = await masterVersion(tx, b.data.masterVersionId, true);
        if (v?.state !== 'effective') throw new StepError(409, 'not_effective', ['Only an effective master version can be issued.']);
        // Approval will refuse a version with errors; until that workflow exists, issuing checks it too.
        // A version approved before its stages had to name their rooms (TL-11) still issues: its stages allow any room.
        // So does one approved before it had to name its dispensing rooms: its balances are those of the Dispensing area.
        const errors = masterChecks(v.doc).filter((p) => blocking(p) && !(p.rule === 'TL-11' && (p.path.endsWith('.roomTypes') || p.path === 'header.dispensingRooms'))
          // So does a packing version approved before an unprinted material had to be counted back (loop round 2): its issue stays all used.
          && !(p.rule === 'TL-P6' && p.message.includes('has no count-back step')));
        if (errors.length) throw new StepError(409, 'master_has_errors', errors.map((p) => `${p.path}: ${p.message}`));
        const atIssue = findBlock(v.doc.stages[0]?.steps[0]?.block ?? { id: '', version: 0 })?.atIssue;
        const facts = atIssue ? await issueValues(app, tx, v.doc, b.data.values, (await tx<{ now: Date }[]>`select now() as now`)[0]!.now) : null;
        const [c] = await tx<{ n: number; yy: string }[]>`
          insert into batch_counters (year, last_no) values (extract(year from now() at time zone ${PLANT_TZ})::int, 1)
          on conflict (year) do update set last_no = batch_counters.last_no + 1
          returning last_no as n, right(year::text, 2) as yy`;
        const batchNo = `${app.batchPrefix}${c!.yy}${String(c!.n).padStart(4, '0')}`;
        const [row] = await tx<{ id: number }[]>`
          insert into batches (batch_no, master_version_id, issued_by) values (${batchNo}, ${v.id}, ${user.id}) returning id::int`;
        const content = { batchNo, masterVersionId: v.id, masterId: v.masterId, versionNo: v.versionNo, product: v.doc.header.productCode, ...(facts ? { facts: facts.values } : {}) };
        await sign(tx, { signer, objectType: 'batch', objectId: row!.id, meaning: 'issued', content, shownHash: contentHash('batch', row!.id, content) });
        await audit(tx, { actorId: user.id, action: 'batch.issued', objectType: 'batch', objectId: row!.id, new: content });
        if (facts) {
          // The batch facts are the first step's values, by the issuer: the step is then finished on the floor.
          const payload = { values: facts.values, results: facts.results, uses: [], ...(Object.keys(facts.source).length ? { source: facts.source } : {}) };
          for (const [kind, p] of [['started', { where: stepPlace(v.doc, { stage: 0, sub: 1, step: 0, round: 1 }) }], ['value', payload]] as const) {
            const [e] = await tx<{ id: number }[]>`insert into step_events (batch_id, stage, sub, step, round, kind, payload, person_id)
              values (${row!.id}, 0, 1, 0, 1, ${kind}, ${tx.json(p as never)}, ${user.id}) returning id::int`;
            await audit(tx, { actorId: user.id, action: `step.${kind}`, objectType: 'batch', objectId: row!.id, new: { step: '0.1.0.1', event: e!.id, ...p } });
          }
        }
        // Dispensing in MMS: what each weighing step of the new batch must dispense (report.batch_requirement_v1).
        if (weighs(v.doc)) await refreshRequirements(tx, (await loadBatch(tx, row!.id))!, app);
        return { id: row!.id, batchNo };
      });
    } catch (e) {
      return send(reply, e);
    }
  });

  // My work: the batches still in production (or waiting for production approval) with what waits for this person.
  app.get('/api/batches', anyUser, async (req) => {
    const ids = await sql<{ id: number }[]>`
      select b.id::int from batches b
      where not exists (select 1 from batch_events e where e.batch_id = b.id and e.kind in ('production_approved', 'released', 'rejected'))
      order by b.issued_at desc limit 100`;
    const out = [];
    for (const { id } of ids) {
      const l = await loadBatch(sql, id);
      const w = l && myWork(l, req.user!);
      if (w) out.push(w);
    }
    return out;
  });

  // Done on the floor: the latest batches the person recorded or signed a step of whose steps are all done (waiting for
  // production approval, or approved, released or rejected) and that are not in their work list, so the finished
  // record stays one tap away from My work (owner, 17 Nov 2026).
  app.get('/api/batches/finished', anyUser, async (req) => {
    const ids = await sql<{ id: number }[]>`
      select b.id::int from batches b
      where exists (select 1 from step_events e where e.batch_id = b.id and e.person_id = ${req.user!.id})
      order by b.issued_at desc limit 20`;
    const out = [];
    for (const { id } of ids) {
      const l = (await loadBatch(sql, id))!;
      if (view(l).status === 'in production' || myWork(l, req.user!)) continue;
      if (out.length < 10) out.push({ id, batchNo: l.batch.batchNo, productCode: l.doc.header.productCode, productName: l.doc.header.productName, status: view(l).status });
    }
    return out;
  });

  // To review: for QC the production-approved batches, for QA the QC-approved ones (TL-21), oldest decision first; for
  // QA also the batches still in production, which QA may terminate.
  app.get('/api/batches/to-review', { preHandler: requirePermission('truebatch_liquids.qc.approve', 'truebatch_liquids.qa.release') }, async (req) => {
    const qa = req.user!.permissions.includes('truebatch_liquids.qa.release');
    const ids = await sql<{ id: number }[]>`
      select b.id::int from batches b
      where (${qa} or exists (select 1 from batch_events e where e.batch_id = b.id and e.kind = 'production_approved'))
        and not exists (select 1 from batch_events e where e.batch_id = b.id and e.kind in ('released', 'rejected'))
      order by b.issued_at limit 200`;
    const out = [];
    for (const { id } of ids) {
      const l = (await loadBatch(sql, id))!;
      const bv = view(l, (await deviationsRead(app, l)).read);
      const waiting = bv.status === 'production approved' ? 'QC' : bv.status === 'QC approved' ? 'QA' : 'production';
      if (!req.user!.permissions.includes(waiting === 'QC' ? 'truebatch_liquids.qc.approve' : 'truebatch_liquids.qa.release')) continue;
      const last = l.batchEvents.filter((e) => !NOTE_EVENTS.includes(e.kind)).at(-1);
      out.push({ id, batchNo: l.batch.batchNo, productCode: l.doc.header.productCode, productName: l.doc.header.productName, status: bv.status, waiting,
        since: last?.at ?? l.batch.issuedAt, by: last?.personName ?? '', openDeviations: bv.deviations.filter((d) => d.open).length,
        actions: BATCH_NAMES.filter((a) => !NOTE_ACTIONS.includes(a) && !batchRefusal(a, bv, req.user!)) });
    }
    return out;
  });

  // The batch with, per step, its state, current values, why it is not open, the actions open to this person, and
  // the timers. All computed from the step events; nothing is stored.
  app.get<{ Params: { id: string } }>('/api/batches/:id', anyUser, async (req, reply) => {
    const id = parseId(req.params.id);
    const l = id === null ? null : await loadBatch(sql, id);
    if (!l) return reply.code(404).send({ error: 'not_found' });
    const v = await masterVersion(sql, l.batch.masterVersionId);
    const { stages, steps } = openSteps(l.doc, l.events, l.now);
    const dv = await deviationsRead(app, l);
    const bv = view(l, dv.read);
    // Owner 30 Nov 2026: the last line clearance of a stage worked in several rooms offers the next room's clearance.
    const another = new Map<string, string>();
    for (const s of steps) {
      if (!clearsRoom(l.doc, s.key) || steps.some((x) => x.key.stage === s.key.stage && x.key.sub === s.key.sub && x.key.step === s.key.step && x.key.round > s.key.round)) continue;
      const next = anotherClearance(l.doc, steps, stages, s.key.stage, s.key.sub);
      if ('key' in next && await manyRooms(app, l.doc, s.key.stage)) another.set(s.id, keyId(next.key));
    }
    // A released or rejected batch takes no more step actions and runs no more timers (a terminated one included).
    const decided = bv.status === 'released' || bv.status === 'rejected';
    // Jan check J-1: once production has approved the record its timers are history (QA's review lists them); before
    // that, a timer that ran over carries the deviation notes written for it, so the screen shows the note, not "needed".
    const approved = decided || bv.status === 'production approved' || bv.status === 'QC approved';
    return {
      batch: { ...l.batch, ...bv, deviationsLink: dv.link, contentHash: batchHash(l), actions: BATCH_NAMES.filter((a) => !NOTE_ACTIONS.includes(a) && !batchRefusal(a, bv, req.user!)),
        terminated: l.batchEvents.find((e) => e.payload.terminated) ?? null,
        // What the batch has used of each lot: what terminating it asks about (the quantities that went back to stores).
        issued: issuedLots(l.doc, steps) },
      // The server time: the screens count timers down on the server clock.
      now: l.now, master: { id: v!.id, masterId: v!.masterId, versionNo: v!.versionNo, doc: l.doc }, stages,
      timers: approved ? [] : timers(l.doc, l.events, l.now).map((t) => {
        const notes = t.state === 'late' ? timerNotes(l.events, t).map((e) => e.id) : [];
        return notes.length ? { ...t, notes } : t;
      }),
      steps: steps.map((s) => {
        const { events, replaced: _, ...current } = s;
        return {
          ...current, // The last events, and every demo skip (end-to-end run 30 Nov 2026: production approval listed 5 skipped waits, QA's
          // review 6: an early skip had fallen out of the last events).
          events: [...events.slice(0, -LAST_EVENTS).filter((e) => e.kind === 'demo_wait_skipped'), ...events.slice(-LAST_EVENTS)], contentHash: stepHash(l.batch.id, s),
          // The label questions of what was entered by hand (shared/engine/links.ts).
          handFields: handFields(findBlock(l.doc.stages[s.key.stage]!.steps[s.key.step]!.block)?.fields ?? [], s.source),
          actions: decided ? [] : NAMES.filter((a) => !refusal(a, context(l.doc, s, req.user!, l.events))),
          problems: s.state === 'in_progress' ? doneProblems(l.doc, s, l.now) : [],
          ...(!decided && another.has(s.id) ? { anotherRoom: another.get(s.id) } : {}),
        };
      }),
      // Each stage's rooms: one line clearance per room, and any room used without its own (production approval, QA).
      rooms: roomLines(l.doc, steps),
    };
  });

  // The full history of one step, with every correction (the original value, the new one, the reason).
  app.get<{ Params: { id: string; key: string } }>('/api/batches/:id/steps/:key/events', anyUser, async (req, reply) => {
    const id = parseId(req.params.id);
    const l = id === null ? null : await loadBatch(sql, id);
    const s = l && openSteps(l.doc, l.events, l.now).steps.find((x) => x.id === req.params.key);
    return s ? { events: s.events, replaced: s.replaced, inputChanged: s.inputChanged } : reply.code(404).send({ error: 'not_found' });
  });

  // TL-21: what QA reviews in the release screen: corrections, sent-backs, late items, values out of limits with
  // their notes, deviation notes and their status, steps not applicable, and every signature of the batch.
  app.get<{ Params: { id: string } }>('/api/batches/:id/review', anyUser, async (req, reply) => {
    const id = parseId(req.params.id);
    const l = id === null ? null : await loadBatch(sql, id);
    if (!l) return reply.code(404).send({ error: 'not_found' });
    const signatures = await batchSignatures(sql, l.batch.id);
    const names = new Map(l.events.map((e) => [e.person, e.personName]));
    const dv = await deviationsRead(app, l);
    const r = review(l.doc, l.events, l.batchEvents, l.now, dv.read);
    // Deviations that name this batch in the Deviations system but no note of the record links.
    const named = await app.links.deviations.byBatch(l.batch.batchNo);
    const unlinked = named.state === 'ok' ? named.value.filter((d) => !r.deviations.some((x) => x.reference === d.number)) : [];
    return { status: view(l, dv.read).status, ...r, deviationsLink: dv.link, unlinked, bulk: await bulkDeviations(app, l), signatures,
      corrections: r.corrections.map((c) => ({ ...c, personName: names.get(c.person) ?? null })),
      hand: r.hand.map((h) => ({ ...h, personName: names.get(h.person) ?? null })),
      trainingTyped: r.trainingTyped.map((h) => ({ ...h, personName: names.get(h.person) ?? null })) };
  });

  // The deviations that name this batch in the Deviations system, for the note's pick list (pull, don't type).
  app.get<{ Params: { id: string } }>('/api/batches/:id/deviations', anyUser, async (req, reply) => {
    const id = parseId(req.params.id);
    const [b] = id === null ? [] : await sql<{ batchNo: string }[]>`select batch_no as "batchNo" from batches where id = ${id}`;
    if (!b) return reply.code(404).send({ error: 'not_found' });
    const r = await app.links.deviations.byBatch(b.batchNo);
    return { link: r.state, deviations: r.state === 'ok' ? r.value : [] };
  });

  // TL-10, pull don't type (owner, 17 Nov 2026): the batch that last used a room or line before this one, from this
  // product's own records, for the line clearance's "previous product and batch" (one tap; typed only when unknown).
  app.get<{ Params: { id: string }; Querystring: { item?: string } }>('/api/batches/:id/previous-use', anyUser, async (req, reply) => {
    const id = parseId(req.params.id);
    const item = String(req.query.item ?? '');
    if (id === null || !item) return reply.code(404).send({ error: 'not_found' });
    const [u] = await sql<{ batchNo: string; productCode: string | null; productName: string | null }[]>`
      select b.batch_no as "batchNo", v.doc->'header'->>'productCode' as "productCode", v.doc->'header'->>'productName' as "productName"
      from step_events e join batches b on b.id = e.batch_id join master_versions v on v.id = b.master_version_id
      where e.batch_id <> ${id} and e.kind in ('value', 'corrected') and b.issued_at < (select issued_at from batches where id = ${id})
        and exists (select 1 from jsonb_each(e.payload->'values') f where jsonb_typeof(f.value) = 'object' and f.value->>'itemId' = ${item})
      order by e.at desc limit 1`;
    return { previous: u ? { ...u, text: `${[u.productCode, u.productName].filter(Boolean).join(' · ')}, batch ${u.batchNo}` } : null };
  });

  // Before a step that names a training is signed: the person's training in it, as Recruitment answers now (the sign
  // dialog shows it; the signature reads it again). Link off or down: the dialog asks for the tick.
  app.get<{ Params: { id: string; key: string } }>('/api/batches/:id/steps/:key/training', anyUser, async (req, reply) => {
    const id = parseId(req.params.id);
    const key = parseKey(req.params.key);
    const l = id === null || key === null ? null : await loadBatch(sql, id);
    const st = key && l?.doc.stages[key.stage]?.steps[key.step];
    if (!l || !st) return reply.code(404).send({ error: 'not_found' });
    if (!st.training) return { skill: null };
    const read = await app.links.recruitment.training(req.user!.username, st.training.code);
    const t = trainingCheck(st.training, req.user!.fullName, read, false);
    return { skill: st.training, link: read.state, ok: t.ok, ...(t.ok ? { training: t.training } : { message: t.message }) };
  });

  // The skills Recruitment trains people in, for the designer's "Training needed" pick list (pull, don't type).
  app.get('/api/recruitment/skills', anyUser, async () => {
    const r = await app.links.recruitment.skills();
    return { link: r.state, skills: r.state === 'ok' ? r.value : [] };
  });

  // The lots of a material MMS has released and in date today, for the lot's pick list. Round 2 (1 Dec 2026): what this
  // product used of each lot is taken off (lotsLeft); a lot with nothing left is not offered, and with `batch` and `step`
  // the lots that cannot cover the step's need (its target, or the quantity typed) come last.
  app.get<{ Querystring: { material?: string; batch?: string; step?: string } }>('/api/mms/lots', anyUser, async (req) => {
    const r = await app.links.mms.usable(String(req.query.material ?? ''), new Date().toLocaleDateString('en-CA', { timeZone: PLANT_TZ }));
    if (r.state !== 'ok') return { link: r.state, lots: [] };
    const id = req.query.batch ? parseId(req.query.batch) : null;
    const key = req.query.step ? parseKey(req.query.step) : null;
    const b = id === null || key === null ? null : await loadBatch(sql, id);
    const v = b && key ? openSteps(b.doc, b.events, b.now).steps.find((x) => x.id === keyId(key)) : undefined;
    const issued = v?.values.issued;
    const need = b && v ? stepNeed(b.doc, v) ?? (typeof issued === 'object' && !Array.isArray(issued) && 'value' in issued && issued.unit ? { value: issued.value, unit: issued.unit } : undefined) : undefined;
    // Loop round 3b: a charge step is offered only the lots its line's weighing took in this batch (pulled, not picked).
    const charged = b && v && findBlock(b.doc.stages[v.key.stage]!.steps[v.key.step]!.block)?.gmp === 'charge-in'
      ? chargeLots(b.doc, openSteps(b.doc, b.events, b.now).steps, v.key, isWeighing) : null;
    const offered = charged ? r.value.filter((x) => charged.lots.some((y) => y.toLowerCase() === x.lotNumber.toLowerCase())) : r.value;
    const left = await lotsLeft(sql, offered, b && v ? { batch: b, step: v.id } : undefined, await othersUse(app, offered.map((x) => x.lotNumber), offered, PICK_LIST_WAIT_MS));
    const lots = offered.map(({ stock, unit, stockAfterUse, ...lot }) => {
      const l = left.get(lot.lotNumber.toLowerCase());
      const n = need && unit ? inLotUnit(need, unit) : null;
      return { ...lot, left: l ? l.left.toString() : null, unit: l ? unit ?? null : null, need: l && n ? n.toString() : null };
    });
    return { link: 'ok', lots: lotPickOrder(lots).map(({ need: _, ...x }) => x) };
  });

  // LIMS (readers round 2): the approved CoAs of this batch (QC approval), or of a lot typed by hand at a step (`key`,
  // `lot`: its QC report or certificate number), and the results of this batch's approved CoAs in a unit (a QC result
  // field), for the pick lists. Only what may be used is offered; the server checks a pick again when it is recorded.
  app.get<{ Params: { id: string }; Querystring: { key?: string; lot?: string; unit?: string; units?: string; request?: string } }>('/api/batches/:id/lims', anyUser, async (req, reply) => {
    const id = parseId(req.params.id);
    const l = id === null ? null : await loadBatch(sql, id);
    if (!l) return reply.code(404).send({ error: 'not_found' });
    const key = req.query.key ? parseKey(req.query.key) : null;
    const st = key ? l.doc.stages[key.stage]?.steps[key.step] : undefined;
    if (req.query.lot && st) {
      const line = lineOf(l.doc, st);
      const r = await usableCoas(app, { kind: 'MATERIAL', lot: req.query.lot, materialId: line?.materialItemId, materialCode: line?.code });
      return { link: r.link, coas: r.coas.map((c) => ({ coaNumber: c.coaNumber, shown: coaText(c) })), results: [] };
    }
    const want = { kind: 'PRODUCT' as const, batchNo: l.batch.batchNo, productCode: l.doc.header.productCode };
    // Round 42: `request` (a step key) gives the results of that step's lab request (its in-process fields) in `units`,
    // with their individual values; each field then checks its own fit (shared/engine/lims.ts inProcessFit) and (round
    // 44) is offered only the results that answer it (ipcField, answersField; round 45: ipcCode).
    const reqKey = req.query.request ? parseKey(req.query.request) : null;
    if (req.query.request !== undefined) {
      if (!reqKey || !l.doc.stages[reqKey.stage]?.steps[reqKey.step]) return reply.code(404).send({ error: 'not_found' });
      const request = labRequestId(l.batch.batchNo, keyId(reqKey));
      // Round 43: a step started before LIMS in-process requests has none: its in-process fields are typed (noRequest).
      const v = openSteps(l.doc, l.events, l.now).steps.find((s) => s.id === keyId(reqKey));
      if (v && noLabRequest(v)) return { link: 'ok', request, noRequest: true, coas: [], results: [] };
      const units = (req.query.units ?? '').split(',').filter(Boolean).map(unitParam);
      // Round 43: an earlier round's sample too, not one another round picked; it says which round it was sampled in.
      const o = otherRounds(l.doc, l.events, reqKey, l.batch.batchNo);
      const r = await usableInProcess(app, { batchNo: want.batchNo, productCode: want.productCode, request }, units, o.taken);
      return { link: r.link, request, approved: r.approved, coas: [], results: r.results.map((x) => ({ resultId: x.resultId, coaNumber: x.coaNumber, testName: x.testName, reported: x.reported, unit: x.unit,
        individual: x.individual ?? null, figure: x.figure ?? null, requestId: x.requestId ?? null, ipcField: x.ipcField ?? null, ipcCode: x.ipcCode ?? null, analysisNumber: x.analysisNumber, limitText: x.limitText, outsideLab: x.outsideLab,
        shown: inProcessText(x, x.requestId ?? request, o.sampled(x.requestId ?? request)) })) };
    }
    // Round 41: `units` (comma-separated, each URI-encoded) gives the results for every QC field of a step in one read.
    const units = req.query.units !== undefined ? req.query.units.split(',').map(unitParam) : req.query.unit !== undefined ? [req.query.unit] : null;
    if (units) {
      const r = await usableResults(app, want, units);
      return { link: r.link, coas: [], results: r.results.map((x) => ({ resultId: x.resultId, coaNumber: x.coaNumber, testName: x.testName, reported: x.reported, unit: x.unit, ipcField: x.ipcField ?? null, ipcCode: x.ipcCode ?? null, shown: resultText(x) })) };
    }
    const r = await usableCoas(app, want);
    return { link: r.link, coas: r.coas.map((c) => ({ coaNumber: c.coaNumber, shown: coaText(c) })), results: [] };
  });

  // Dispensing in MMS (owner, 29 Nov 2026): MMS's weighings for a weighing step's line, for the step screen (shown, then
  // taken with "Take from MMS"; the server takes them again when recorded). link 'none': dispensing is not done in MMS
  // (the weights are typed); 'down': MMS does not answer (typed, marked by hand). `problems`: why they cannot be taken now.
  app.get<{ Params: { id: string }; Querystring: { key?: string } }>('/api/batches/:id/dispense', anyUser, async (req, reply) => {
    const id = parseId(req.params.id);
    const l = id === null ? null : await loadBatch(sql, id);
    const key = req.query.key ? parseKey(req.query.key) : null;
    const v = l && key ? openSteps(l.doc, l.events, l.now).steps.find((s) => s.id === keyId(key)) : undefined;
    if (!l || !key || !v) return reply.code(404).send({ error: 'not_found' });
    const d = await dispenses(app, l.doc, key, l.batch.batchNo, v.events);
    if (d.state !== 'ok') return { link: d.state, lineKey: 'lineKey' in d ? d.lineKey : null, rows: [], problems: [] };
    const t = d.rows.some(counts) ? await takeFromMms(app, l.doc, key, v, l.batch.batchNo) : null;
    return { link: 'ok', lineKey: d.lineKey, rows: d.rows.map(atReadability), problems: t && !t.ok ? t.problems : [], ...(t?.ok ? { net: { value: t.take.net, unit: t.take.unit }, lot: t.take.lot } : {}) };
  });

  // The machines and rooms the Logbook has (their master-data ids), for the pick lists: while the link answers, only
  // these are offered (any other is refused, server/pull.ts); absent or down, every one is offered and typed by hand.
  app.get('/api/logbook/items', anyUser, async () => {
    const r = await app.links.logbook.known();
    const known = r.state === 'ok' ? r.value : [];
    return { link: r.state, items: known.map((k) => k.id), notFit: Object.fromEntries(known.filter((k) => k.notFit).map((k) => [k.id, k.notFit])) };
  });

  // Packing: the bulk batches TrueBatch Oral Liquids has released of a product, for the issue's pick list (pull, don't type).
  app.get<{ Querystring: { product?: string } }>('/api/bulk-batches', { preHandler: requirePermission('truebatch_liquids.batch.issue') }, async (req) => {
    const r = await app.links.truebatch_liquids.released(String(req.query.product ?? ''));
    // With the good quantity: what the other packing batches were already issued of each, and what is left to issue.
    const batches = r.state !== 'ok' ? [] : await Promise.all(r.value.map(async (b) => ({ batchNo: b.batchNo, mfgDate: b.mfgDate, goodQuantity: b.goodQuantity, goodUnit: b.goodUnit,
      ...(b.goodQuantity ? bulkLeft(b.goodQuantity, await bulkIssues(sql, b.batchNo)) : {}) })));
    return { link: r.state, batches };
  });

  // TL-22: the batch record as a PDF: a complete copy with its values, calculations, changes, notes and signatures.
  app.get<{ Params: { id: string } }>('/api/batches/:id/pdf', anyUser, async (req, reply) => {
    const id = parseId(req.params.id);
    const l = id === null ? null : await loadBatch(sql, id);
    if (!l) return reply.code(404).send({ error: 'not_found' });
    const def = batchRecordDoc({ ...await recordInput(sql, l, app.master), deviationsRead: (await deviationsRead(app, l)).read, bulk: await bulkDeviations(app, l) }, req.user!.fullName, new Date(), app.demo);
    return sendPdf(reply, `${l.doc.pack ? 'packing' : 'batch'}-record-${l.batch.batchNo}`, await render(def));
  });

  // Production approval, QC approval, release or rejection (each an e-signature), QA terminating a batch (a signed
  // rejection: equipment_use_v1 then ends every open use of the batch), and QA closing a deviation note.
  for (const action of BATCH_NAMES) {
    const rule = BATCH_ACTIONS[action];
    app.post<{ Params: { id: string } }>(`/api/batches/:id/${action}`, anyUser, async (req, reply) => {
      const id = parseId(req.params.id);
      const body = BATCH_BODIES[action].safeParse(req.body);
      if (id === null || !body.success) return reply.code(400).send({ error: 'invalid', problems: body.error?.issues.map((i) => `${i.path.join('.')}: ${i.message}`) ?? [] });
      const b = body.data as { proof?: string; contentHash?: string; reportNo?: string; reason?: string; note?: number; bulkChecked?: string; returns?: { lot: string; value: string; unit: string }[] };
      const user = req.user!;
      try {
        const signer = rule.meaning ? await authenticateSigner(sql, app.proofKey, user, { proof: b.proof! }, { objectType: 'batch', objectId: id, meaning: rule.meaning }) : null;
        return await sql.begin(async (tx) => {
          await tx`select pg_advisory_xact_lock(${id}::bigint)`;
          const l = await loadBatch(tx, id);
          if (!l) throw new StepError(404, 'not_found');
          const dv = await deviationsRead(app, l);
          const no = batchRefusal(action, view(l, dv.read), user, b.note);
          if (no) throw new StepError(no.status, no.error, no.problems);
          // Sent to Deviations only where there is a Deviations system to file it (owner decision 20 Nov 2026).
          if (action === 'send-exception' && dv.link === 'absent') throw new StepError(409, 'not_linked', ['DIVE is not linked: close it here.']);
          // Packing (S24): the bulk batch's deviations, all closed in the Deviations system, or confirmed by QA by hand.
          const bulk = action === 'release' ? await bulkDeviations(app, l) : null;
          const held = bulkRefusal(bulk, b.bulkChecked);
          if (held.length) throw new StepError(409, 'not_ready', held);
          const checked: BulkChecked | null = bulk && { bulk: bulk.bulk, state: bulk.state, ...(bulk.link && bulk.state !== 'ok' ? { link: bulk.link, typed: b.bulkChecked!.trim() } : {}) };
          if (signer && b.contentHash !== batchHash(l)) throw new StepError(409, 'content_changed', ['The batch record changed since you opened it.']);
          // Terminate: what went back to stores unused of each lot the batch used; material_use_v1 gives it back to MMS.
          const issued = action === 'terminate' ? issuedLots(l.doc, openSteps(l.doc, l.events, l.now).steps) : [];
          const wrong = returnProblems(issued, b.returns ?? []);
          if (wrong.length) throw new StepError(400, 'invalid_values', wrong);
          const returns = issued.map((x) => ({ ...x, value: b.returns!.find((r) => r.lot.toLowerCase() === x.lot.toLowerCase() && r.unit === x.unit)!.value }));
          // QC approval (readers round 2): while LIMS answers, the report number is an approved CoA of this batch there
          // (picked, kept with its LIMS reference); absent or down, typed by hand and marked so for QA.
          const qc = action === 'qc-approve' ? await pullCoa(app, b.reportNo!, { kind: 'PRODUCT', batchNo: l.batch.batchNo, productCode: l.doc.header.productCode }) : null;
          if (qc?.problems.length) throw new StepError(409, 'not_in_lims', qc.problems);
          const payload = { ...(action === 'terminate' ? { terminated: true } : {}), ...(returns.length ? { returns } : {}), ...(b.reportNo ? { reportNo: (qc?.values.coaNumber as string | undefined) ?? b.reportNo } : {}),
            ...(qc ? { source: qc.source } : {}), ...(b.reason ? { reason: b.reason } : {}), ...(b.note ? { note: b.note } : {}), ...(checked ? { bulk: checked } : {}) };
          const [ev] = await tx<{ id: number }[]>`
            insert into batch_events (batch_id, kind, payload, person_id) values (${id}, ${rule.event}, ${tx.json(payload)}, ${user.id}) returning id::int`;
          if (signer && rule.meaning) {
            const content = { ...batchContent(l), action, ...payload };
            await sign(tx, { signer, objectType: 'batch_event', objectId: ev!.id, meaning: rule.meaning, content, shownHash: contentHash('batch_event', ev!.id, content) });
          }
          await audit(tx, { actorId: user.id, action: `batch.${rule.event}`, objectType: 'batch', objectId: id, new: { event: ev!.id, ...payload }, reason: b.reason ?? null });
          return { ok: true, eventId: ev!.id };
        });
      } catch (e) {
        return send(reply, e);
      }
    });
  }

  // One route per action. Each does the same five things: read the step's events, work out its state, check the
  // action is allowed (state, permission, checker not the performer), insert one event (and its signature), audit.
  for (const action of NAMES) {
    const rule = ACTIONS[action];
    app.post<{ Params: { id: string; key: string } }>(`/api/batches/:id/steps/:key/${action}`, anyUser, async (req, reply) => {
      const id = parseId(req.params.id);
      const key = parseKey(req.params.key);
      const body = BODIES[action].safeParse(req.body);
      if (id === null || key === null || !body.success) return reply.code(400).send({ error: 'invalid', problems: body.error?.issues.map((i) => `${i.path.join('.')}: ${i.message}`) ?? [] });
      const b = body.data as { proof?: string; contentHash?: string; reason?: string; text?: string; reference?: string; values?: Record<string, unknown>; trained?: boolean };
      const user = req.user!;
      // Loop round 3: MMS's lock of a lot this action issues from, released once the transaction has committed (stockProblem).
      const held: Held = [];
      try {
        const signer = rule.meaning ? await authenticateSigner(sql, app.proofKey, user, { proof: b.proof! }, { objectType: 'batch', objectId: id, meaning: rule.meaning }) : null;
        return await sql.begin(async (tx) => {
          await tx`select pg_advisory_xact_lock(${id}::bigint)`;
          // 1. the step's events, 2. its state
          const l = await loadBatch(tx, id);
          if (!l) throw new StepError(404, 'not_found');
          const before = openSteps(l.doc, l.events, l.now);
          let v = before.steps.find((s) => s.id === req.params.key);
          // Owner 30 Nov 2026: the next round of a stage's line clearance clears another room (shared/engine/rooms.ts).
          if (!v && action === 'start' && clearsRoom(l.doc, key) && key.round > 1) {
            const next = anotherClearance(l.doc, before.steps, before.stages, key.stage, key.sub);
            if ('why' in next) throw new StepError(409, 'wrong_state', [next.why]);
            if (next.key.round !== key.round) throw new StepError(404, 'no_such_step');
            if (!await manyRooms(app, l.doc, key.stage)) throw new StepError(409, 'wrong_state', [`${l.doc.stages[key.stage]!.name} is worked in one room only: its line clearance is done once.`]);
            const st = l.doc.stages[key.stage]!;
            v = { key, id: keyId(key), stageKey: st.key, stepKey: st.steps[key.step]!.key, state: 'open', needsResign: false, events: [], ...currentValues([]), inputChanged: [] };
          }
          if (!v) throw new StepError(404, 'no_such_step');
          // Once production has approved the record it is closed to changes; notes stay possible until QA decides.
          const decided = l.batchEvents.find((e) => e.kind === 'released' || e.kind === 'rejected');
          if (decided || (action !== 'note' && l.batchEvents.some((e) => e.kind === 'production_approved'))) {
            throw new StepError(409, 'batch_closed', [decided ? `The batch is ${decided.payload.terminated ? 'terminated' : decided.kind}.` : 'Production has approved the batch record.']);
          }
          // 3. allowed?
          const no = refusal(action, context(l.doc, v, user, l.events));
          if (no) throw new StepError(no.status, no.error, [no.message]);
          if (action === 'done') { const p = doneProblems(l.doc, v, l.now); if (p.length) throw new StepError(409, 'not_ready', p); }
          // End-to-end run 29 Nov 2026: a step signed with a value the master gives limits left empty is not checked, nor
          // its QA hold released: it is sent back to record the value.
          if (action === 'check' || action === 'release-hold') {
            const m = limitedMissing(l.doc, v);
            if (m.length) throw new StepError(409, 'not_ready', m.map((x) => `${x} is not recorded: the master sets its limits. Send the step back to record it.`));
          }
          if (signer && b.contentHash !== stepHash(id, v)) throw new StepError(409, 'content_changed', ['The step changed since you opened it.']);
          let payload: Record<string, unknown> = {};
          const uses: number[] = [];
          if (b.values) {
            const typed = await readValues(app, tx, l.doc, key, b.values, l.now, v, l.batch.batchNo, l.events);
            // Loop round 2 (1 Dec 2026): a value of the previous lot the new lot has none of goes with the lot change (pullLot).
            const values = { ...withoutKeys(v.values, typed.cleared), ...typed.values };
            payload = { values: typed.values, ...(typed.cleared.length ? { cleared: typed.cleared } : {}), results: evaluate(l.doc, l.events, key, values, uses), uses,
              ...(Object.keys(typed.source).length ? { source: typed.source } : {}) };
            const no = await stockProblem(app, tx, l, v, values, payload.results as Record<string, Stored>, { ...withoutKeys(v.source, typed.cleared), ...typed.source }, held);
            if (no) throw new StepError(409, 'not_in_stock', [no]);
            // Fix 30 Nov 2026: a value recorded over another while the step is out of limits needs a reason; the first value
            // stays in the record (a corrected out-of-limit reading). Otherwise a record carries no reason.
            const change = action === 'record' ? outOfLimitsChange(l.doc, v, typed.values, payload.results as Record<string, Stored>) : { fields: [], out: [], now: [], within: false };
            if (change.fields.length && !b.reason) {
              const block = findBlock(l.doc.stages[key.stage]!.steps[key.step]!.block);
              const now = change.now.length ? ` With the new value${change.within ? ', back within limits' : ''}: ${change.now.join('; ')}.` : '';
              throw new StepError(409, 'reason_needed', [`Recorded: ${change.out.join('; ')}.${now} Changing ${change.fields.map((f) => fieldLabel(block?.fields ?? [], f)).join(', ')} needs a reason: the first value stays in the record and QA sees the change.`]);
            }
            if (change.fields.length) payload.outOfLimits = change.out;
            else if (action === 'record') delete b.reason;
          }
          if (action === 'done') { const no = await stockProblem(app, tx, l, v, v.values, v.results, v.source, held); if (no) throw new StepError(409, 'not_in_stock', [no]); }
          // Dispensing in MMS: the weighings taken are still MMS's (none added or cancelled there since).
          if (action === 'done') { const no = await dispenseChanged(app, l.doc, v, l.batch.batchNo); if (no) throw new StepError(409, 'dispense_changed', [no]); }
          // Signed again after an input changed: the results worked out again, as shown, are stored with the signature.
          if (action === 'done' && v.inputChanged.length) payload = { results: evaluate(l.doc, l.events, key, v.values, uses), uses };
          // Only trained people sign (owner, 17 Nov 2026): the signer's training in the step's skill, read from Recruitment now.
          const skill = l.doc.stages[key.stage]!.steps[key.step]!.training;
          if (skill && (action === 'done' || action === 'check')) {
            const t = trainingCheck(skill, user.fullName, await app.links.recruitment.training(user.username, skill.code), b.trained === true);
            if (!t.ok) throw new StepError(409, t.error, [t.message]);
            payload.training = t.training;
          }
          if (b.reason) payload.reason = b.reason;
          if (b.text) payload.text = b.text;
          // Where the note was written, in words, for the deviation filed from it (deviation_note_v1.step).
          if (action === 'note') payload.where = stepLabel(l.doc, key);
          // Where the step is, in words, for the uses other products read (equipment_use_v1, material_use_v1: step_name).
          if (action === 'start') payload.where = stepPlace(l.doc, key);
          // Owner 30 Nov 2026: a line clearance started from this version holds its stage to one clearance per room.
          if (action === 'start' && clearsRoom(l.doc, key)) payload.eachRoom = true;
          // Round 42: a step with in-process QC fields opens its lab request as it starts (report.lab_request_v1).
          if (action === 'start') { const lab = labRequestOf(l.doc, key); if (lab) payload.labRequest = lab; }
          // Round 43: the round that ends the step's rounds (a step without rounds: when signed) closes the requests of the
          // step no round picked (cancelled in lab_request_v1).
          if (action === 'done' && labRequestOf(l.doc, key) && endsTheRounds(v, l.doc.stages[key.stage]!.steps[key.step]!)) payload.labClosed = true;
          // A material used: its unit in master data as read at signing (material_use_v1 gives MMS the quantity in it).
          if (action === 'done') { const unit = await stockUnit(app, l.doc, key); if (unit) payload.stockUnit = unit; }
          if (b.reference) {
            // The reference must be a deviation of the Deviations system while it answers; else typed, and QA closes it by hand.
            const r = await app.links.deviations.byNumbers([b.reference]);
            const d = r.state === 'ok' ? r.value.get(b.reference) : undefined;
            if (r.state === 'ok' && !d) throw new StepError(409, 'unknown_deviation', [`${b.reference} is not in DIVE: pick one of the deviations of this batch, or check the number.`]);
            payload.reference = b.reference;
            payload.source = { reference: d ? { from: 'deviations', asOf: null, shown: `${d.number}: ${d.title ?? ''} (${d.status})` } : { from: 'hand', link: 'deviations', state: r.state as 'absent' | 'down' } };
          }
          // 4. one event, and its signature
          const [ev] = await tx<{ id: number }[]>`
            insert into step_events (batch_id, stage, sub, step, round, kind, payload, person_id)
            values (${id}, ${key.stage}, ${key.sub}, ${key.step}, ${key.round}, ${rule.event}, ${tx.json(payload as never)}, ${user.id})
            returning id::int`;
          if (signer && rule.meaning) {
            const content = { ...stepContent(id, v), action, ...(b.reason ? { reason: b.reason } : {}), ...(payload.training ? { training: payload.training as Training } : {}) };
            await sign(tx, { signer, objectType: 'step_event', objectId: ev!.id, meaning: rule.meaning, content, shownHash: contentHash('step_event', ev!.id, content) });
          }
          // 5. audit
          await audit(tx, { actorId: user.id, action: `step.${rule.event}`, objectType: 'batch', objectId: id, new: { step: v.id, event: ev!.id, ...payload }, reason: b.reason ?? null });
          await recordClosedStages(tx, id, before.stages, user.id);
          // Dispensing in MMS: the batch's requirement as the engine works it out now (report.batch_requirement_v1).
          if (weighs(l.doc)) await refreshRequirements(tx, (await loadBatch(tx, id))!, app);
          return { ok: true, eventId: ev!.id };
        });
      } catch (e) {
        return send(reply, e);
      } finally {
        for (const release of held) await release();
      }
    });
  }
}

declare module 'fastify' {
  interface FastifyInstance {
    batchPrefix: string;
  }
}
