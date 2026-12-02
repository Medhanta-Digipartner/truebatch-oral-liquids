import { useEffect, useState } from 'react';
import { api, ApiError, type Me } from '../api.js';
import { SignDialog } from '../components/SignDialog.js';
import {
  blockOf, changed, go, headline, plainClock, plainLine, withoutVerdict, workedLine, plainError, rawOf, sourceWords, stateLabel, stepLink, stepOf, stepTitle, timeLeft, tone, unitOf, useDispense, useLims, useLinked, useLinkedRead, useLogbookItems, valueText, words,
  type BatchDetail, type DispenseRead, type Block, type Deviation, type ExceptionRow, type BlockField, type FloorEvent, type History, type PickItem, type Step, type StepRow, type Stored,
} from '../api-floor.js';
import { Alerts } from './BatchScreen.js';
import { deviationText, exceptionText } from '../../../shared/engine/release.js';
import { FieldInput, type InProcessPicks, type QcPick } from './Fields.js';
import { DemoSkip } from './DemoSkip.js';
import { ReasonDialog } from './ReasonDialog.js';
import { CERTIFICATE, fieldLabel, handEntered, LINK_OF } from '../../../shared/engine/links.js';
import { answersField, inProcessFit, inProcessUnit, ipcCodes, labAsked, labRequestId, sameUnit } from '../../../shared/engine/lims.js';
import { askedFields, cutShort, limitedFields, notYetText } from '../../../shared/engine/batch.js';
import { lineQuantity } from '../../../shared/engine/values.js';
import { plantText } from '../../../shared/plant-time.js';
import { outOfLimitsThen } from '../../../shared/engine/plain.js';
import { dispensingRooms, emptyNote, inLogbook, machineRefusal, roomRefusal } from '../../../shared/engine/picks.js';
import { materialLines } from '../../../shared/master/schema.js';
import { countWords, perPackText, unitName } from '../../../shared/engine/stock.js';
import { counts, WEIGHED } from '../../../shared/engine/dispense.js';
import { neededText, tickText, trainingOf, trainingText, type Skill, type Training } from '../../../shared/engine/training.js';

type Dialog = { kind: 'done' | 'repeat' | 'check' | 'na' | 'send-back' | 'note' | 'release-hold' | 'undo' } | { kind: 'na-sign' | 'undo-sign'; reason: string } | { kind: 'correct'; field: BlockField };
const INVOLVING = ['started', 'value', 'done', 'corrected', 'not_applicable'];
const same = (a: StepRow['key'], b: StepRow['key']) => a.stage === b.stage && a.sub === b.sub && a.step === b.step;

// The value at the end of a worked line ("10.0 mg × 100000 tablets = 1.000 kg" → "1.000 kg").
const endOf = (r: Stored) => (r.ok ? (typeof r.toWeigh === 'string' ? `${r.toWeigh} ${r.unit}` : /=\s*([^=;]+)$/.exec(r.shown)?.[1]?.trim() ?? `${r.value} ${r.unit}`) : '');

/**
 * The material, limits and values the master set for this step, in words; a quantity of a formula line with its amount.
 * `mdUnit`: master data's unit of the material, its name shown for the same unit (nos for units).
 */
function settingsText(doc: BatchDetail['master']['doc'], block: Block, st: Step, row: StepRow, mdUnit: string | null): [string, string][] {
  return block.settings.flatMap((s): [string, string][] => {
    const v = st.settings[s.name];
    const m = v && typeof v === 'object' && 'formula' in v ? materialLines(doc).find((l) => l.key === v.formula) : undefined;
    const what = m && `${m.code} · ${m.name}${'perPack' in m ? ` (${m.kind}, ${perPackText(m, mdUnit)})` : ''}`;
    if (m && s.kind === 'quantity' && 'role' in m && typeof v === 'object' && 'formula' in v) {
      // Worked out by the server once a value is recorded; before that, the batch quantity (an adjusted one needs the lot).
      const r = row.results[s.name] ?? (v.adjusted ? undefined : lineQuantity(doc, [], row.key, m, false, {}));
      return [[s.label, r?.ok ? `${endOf(r)} of ${what}` : `${what}: worked out with the lot's certificate values`]];
    }
    if (m) return [[s.label, what!]];
    if (typeof v === 'string') return v && s.kind !== 'text' ? [[s.label, v]] : [];
    if (!v || !('unit' in v)) return [];
    const u = v.unit ? ` ${v.unit}` : '';
    return [[s.label, v.low && v.high ? `${v.low} to ${v.high}${u}` : v.high ? `not more than ${v.high}${u}` : `at least ${v.low}${u}`]];
  });
}

// The step screen: the instruction, only the fields the block needs, the results worked out by the server with their
// worked line, and the actions open to this person. A step waiting for its check shows what was recorded to the
// checker, on their own device (TL-08).
export function StepScreen({ me, d, blocks, row, now, reload }: { me: Me; d: BatchDetail; blocks: Block[]; row: StepRow; now: number; reload: (b?: boolean) => Promise<void> }) {
  const doc = d.master.doc;
  const st = stepOf(doc, row.key);
  const block = blockOf(blocks, st)!;
  const stage = doc.stages[row.key.stage]!;
  const base = `/api/batches/${d.batch.id}/steps/${row.id}`;
  const title = stepTitle(doc, blocks, st);
  const [history, setHistory] = useState<History | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [notice, setNotice] = useState<{ tone: string; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [md, setMd] = useState<Record<'machine' | 'room', PickItem[]>>({ machine: [], room: [] });
  const last = row.events.at(-1)?.id ?? 0;
  // The block's fields and the label questions of what was entered by hand (a link absent or down).
  // A value the master gives limits is required to sign (fix-1130): it is not shown "(if it applies)".
  const shownFields = askedFields(doc, block);
  const limited = new Set(limitedFields(block, shownFields, st.settings).map((f) => f.name));
  const fields = [...shownFields.map((f) => (limited.has(f.name) ? { ...f, optional: false } : f)), ...row.handFields];
  const line = Object.values(st.settings).find((v): v is { formula: string } => typeof v === 'object' && 'formula' in v);
  const material = line && materialLines(doc).find((l) => l.key === line.formula)?.materialItemId;
  const { items: lots, loading: lotsLoading } = useLinkedRead<{ lotNumber: string }>(block.fields.some((f) => f.kind === 'lot') && material ? `/api/mms/lots?material=${encodeURIComponent(material)}&batch=${d.batch.id}&step=${encodeURIComponent(row.id)}` : null, 'lots');
  // The material's unit in master data, as MMS and the refusals name it: a count is shown as master data names it (nos).
  // The step's values wait for it, so a count never reads "units" first and "nos" a moment later.
  const [mdOf, setMdUnit] = useState<{ of: string; unit: string | null } | null>(null);
  const mdUnit = mdOf && mdOf.of === material ? mdOf.unit : null;
  const unitKnown = !material || mdOf?.of === material;
  useEffect(() => {
    if (!material) return;
    let live = true;
    const known = (unit: string | null) => live && setMdUnit({ of: material, unit });
    void api<{ itemId: string; unit?: string | null }[]>('GET', '/api/master/materials').then((m) => known(m.find((x) => x.itemId === material)?.unit?.trim() || null), () => known(null));
    return () => { live = false; };
  }, [material]);
  const shownUnit = (f: BlockField) => unitName(unitOf(f, st), mdUnit);
  // Line clearance: the room's or line's previous batch (TL-10, pull don't type).
  const place = block.gmp === 'line-clearance' ? block.fields.find((f) => f.kind === 'room' || f.kind === 'machine') : undefined;
  const placeId = place && (row.values[place.name] as { itemId?: string } | undefined)?.itemId;
  const [prev, setPrev] = useState<{ of: string; text: string | null } | null>(null);
  useEffect(() => {
    if (!placeId || !block.fields.some((f) => f.name === 'previous')) return;
    let live = true;
    void api<{ previous: { text: string } | null }>('GET', `/api/batches/${d.batch.id}/previous-use?item=${encodeURIComponent(placeId)}`)
      .then((r) => live && setPrev({ of: placeId, text: r.previous?.text ?? null }), () => {});
    return () => { live = false; };
  }, [placeId, d.batch.id, block]);
  const previous = prev && prev.of === placeId ? prev.text : null;
  const deviationPicks = useLinked<{ number: string; title: string | null }>(`/api/batches/${d.batch.id}/deviations`, 'deviations');
  const lotField = block.fields.find((f) => f.kind === 'lot');
  const lotPulled = lotField && row.source[lotField.name] && row.source[lotField.name]!.from !== 'hand';
  // LIMS (readers round 2): a QC result of this batch is picked from its approved CoA; the QC report of a lot typed by
  // hand is picked from the lot's approved CoAs. Null while LIMS is absent or down: typed as before.
  // Round 41: every QC field of the step, each in its own unit, in one read (not only the first one).
  const qcUnits = [...new Set(block.fields.filter((f) => f.qc === true).map((f) => unitOf(f, st)))];
  const limsResults = useLims(qcUnits.length ? `/api/batches/${d.batch.id}/lims?units=${qcUnits.map((u) => encodeURIComponent(u)).join(',')}` : null, last);
  const lotNo = lotField && !lotPulled && typeof row.values[lotField.name] === 'string' ? row.values[lotField.name] as string : null;
  const limsCoas = useLims(lotNo && row.handFields.some((f) => f.name === `${lotField!.name}.report`)
    ? `/api/batches/${d.batch.id}/lims?key=${encodeURIComponent(row.id)}&lot=${encodeURIComponent(lotNo)}` : null, last);
  const optionsFor = (f: BlockField) => (f.kind === 'lot' ? lots.map((l) => l.lotNumber) : lotField && f.name === `${lotField.name}.report` ? limsCoas?.coas.map((c) => c.coaNumber) ?? [] : []);
  // Round 44: a result that names the field it answers (ipcField) is offered to that field only; one that names none by its unit.
  // Round 45: one that names its test's code (ipcCode, unique within the master) only to the field of that code.
  const codes = ipcCodes(doc, row.key.stage, row.key.step, block.fields);
  const resultsFor = (f: BlockField) => (f.qc === true ? limsResults?.results.filter((r) => sameUnit(r.unit, unitOf(f, st)) && answersField(r, f, block.fields, codes)) : undefined);
  // Round 42: in-process QC fields pick from this step's own lab request (opened when the step started); each field is
  // offered the results that fit it (its unit, its number of values, LIMS's figure agreeing) and told why others do not.
  const ipUnits = [...new Set(block.fields.filter((f) => f.qc === 'in_process').map((f) => unitOf(f, st)))];
  const ipResults = useLims(ipUnits.length ? `/api/batches/${d.batch.id}/lims?request=${encodeURIComponent(row.id)}&units=${ipUnits.map((u) => encodeURIComponent(u)).join(',')}` : null, last);
  const coating = typeof st.settings.coating === 'string' ? st.settings.coating : undefined;
  // Dispensing in MMS (owner, 29 Nov 2026): while MMS publishes its weighings for this line, the lot, the balance and the
  // weights are taken from there ("Take from MMS"), never typed; null: typed as before.
  const [readMms, setReadMms] = useState(0);
  // Fix 30 Nov 2026: a refused "Take from MMS" says why next to the button (the notice at the top was out of sight).
  const [takeRefused, setTakeRefused] = useState<string | null>(null);
  useEffect(() => setTakeRefused(null), [row.id]);
  const mms = useDispense(WEIGHED[block.id] ? `/api/batches/${d.batch.id}/dispense?key=${encodeURIComponent(row.id)}` : null, `${last}:${readMms}`);
  const fromMms = (f: BlockField) => !!mms && ['gross', 'tare', 'balance'].includes(f.name);
  const inProcessFor = (f: BlockField): InProcessPicks | undefined => {
    // Round 43: a step started before LIMS in-process requests has none: its in-process fields are typed by hand.
    if (f.qc !== 'in_process' || !ipResults || ipResults.noRequest) return undefined;
    const offered: QcPick[] = [];
    const refused: string[] = [];
    // Round 44: a result of another field's test (ipcField) is not this field's: neither offered nor listed as refused.
    for (const r of ipResults.results.filter((x) => inProcessUnit(x, unitOf(f, st)) && answersField(x, f, block.fields, codes))) {
      const fit = inProcessFit(r, f, unitOf(f, st), block.fields, row.values, coating, codes);
      if ('error' in fit) refused.push(fit.error); else offered.push(r);
    }
    return { request: ipResults.request ?? labRequestId(d.batch.batchNo, row.id), offered, refused, reported: ipResults.results.length > 0 || !!ipResults.approved };
  };
  // A staged list's next stage (content uniformity: 20 more) is asked for only once the step's own calculation says the
  // first stage did not pass (or it holds values already).
  const laterStage = (f: BlockField) => block.fields.some((x) => x.nextStage === f.name) && row.values[f.name] === undefined
    && !Object.values(row.results).some((r) => r.ok && (r as { decision?: unknown }).decision === 'next stage');
  // Only trained people sign (owner, 17 Nov 2026): the signer's training in the step's skill, read when the sign dialog opens.
  const signing = dialog?.kind === 'done' || dialog?.kind === 'repeat' || dialog?.kind === 'check';
  const [training, setTraining] = useState<TrainingRead | null>(null);
  const [trained, setTrained] = useState(false);
  const [askTraining, setAskTraining] = useState(0);
  useEffect(() => {
    setTraining(null);
    setTrained(false);
    if (!signing || !st.training) return;
    let live = true;
    void api<TrainingRead>('GET', `${base}/training`).then((t) => live && setTraining(t), () => live && setTraining({ skill: st.training!, link: 'down', ok: false }));
    return () => { live = false; };
  }, [signing, st.training, base, askTraining]);
  const trainingBlocked = !!st.training && (!training || (training.link === 'ok' ? !training.ok : !trained));

  useEffect(() => {
    let live = true;
    void api<History>('GET', `${base}/events`).then((h) => live && setHistory(h), () => {});
    return () => { live = false; };
  }, [base, last]);
  useEffect(() => {
    if (!block.fields.some((f) => f.kind === 'machine' || f.kind === 'room')) return;
    void api<PickItem[]>('GET', '/api/master/rooms').then((room) => setMd((p) => ({ ...p, room })), () => {});
    if (block.fields.some((f) => f.kind === 'machine')) void api<PickItem[]>('GET', '/api/master/equipment').then((machine) => setMd((p) => ({ ...p, machine })), () => {});
  }, [block]);
  // What each machine or room field offers: as the server accepts it (shared/engine/picks.ts), and while the Logbook
  // is linked only what the Logbook has; an empty picker says what is left out and why.
  const logbook = useLogbookItems(block.fields.some((f) => f.kind === 'machine' || f.kind === 'room'));
  const fits = (f: BlockField) => (f.kind === 'room' ? md.room.filter((r) => r.active && !roomRefusal(stage, r))
    : f.kind === 'machine' ? md.machine.filter((m) => m.active && !machineRefusal(stage, f, m, md.room, dispensingRooms(doc, md.room))) : []);
  const pickOf = (f: BlockField) => inLogbook(fits(f), logbook?.items ?? null);
  // A machine or room not fit for use in the Logbook is marked with why ("Dirty in the Logbook") before it is picked.
  const picksFor = (f: BlockField) => pickOf(f).offered.map((p) => ({ ...p, notFit: logbook?.notFit[p.itemId] }));
  // An empty picker says why (once master data is read) and what the Logbook leaves out; one with choices says nothing.
  const mdRead = md.room.length > 0 && (md.machine.length > 0 || !block.fields.some((x) => x.kind === 'machine'));
  const noteFor = (f: BlockField) => [mdRead && !fits(f).length ? emptyNote(stage, f, md.machine, md.room, dispensingRooms(doc, md.room)) : null, pickOf(f).note];

  const post = (action: string, body: object = {}, key = row.id) => api('POST', `/api/batches/${d.batch.id}/steps/${key}/${action}`, body);
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setNotice(null);
    try { await fn(); } catch (e) { setNotice({ tone: 'bad', text: plainError(e) }); }
    await reload();
    setBusy(false);
  };
  // A signature carries the hash of what is on the screen; if the step changed meanwhile, it reloads and says so.
  const signed = (action: string, extra: object = {}, after?: () => Promise<void>) => async ({ proof }: { proof: string }) => {
    try {
      await post(action, { proof, contentHash: row.contentHash, ...extra, ...(st.training && (action === 'done' || action === 'check') ? { trained } : {}) });
    } catch (e) {
      // The training answer changed since the dialog opened (Recruitment came back or went down): read it again.
      if (e instanceof ApiError && (e.code === 'not_trained' || e.code === 'training_tick')) setAskTraining((n) => n + 1);
      if (!changed(e)) throw e;
      setDialog(null);
      setNotice({ tone: 'bad', text: 'This step changed while you were signing (someone recorded, corrected or checked it). It has been reloaded: look at the values again, then sign again.' });
      return reload();
    }
    setDialog(null);
    setNotice(null);
    await after?.();
    await reload();
  };
  // Fix 30 Nov 2026: changing a value while the step is out of limits needs a reason (the server says so): asked here,
  // then recorded with it; the first value stays in the record.
  const [askWhy, setAskWhy] = useState<{ why: string; done: (reason: string | null) => void } | null>(null);
  const recordValues = async (values: Record<string, unknown>) => {
    try { await post('record', { values }); } catch (e) {
      if (!(e instanceof ApiError) || e.code !== 'reason_needed') throw e;
      const reason = await new Promise<string | null>((done) => setAskWhy({ why: plainError(e), done }));
      setAskWhy(null);
      if (reason === null) throw new Error('Not changed: a value recorded while the step is out of limits changes only with a reason.');
      await post('record', { values, reason });
    }
  };
  const record = async (name: string, raw: unknown) => { await recordValues({ [name]: raw }); await reload(); };

  const rounds = d.steps.filter((s) => same(s.key, row.key));
  const repeatUntil = st.flow.kind === 'repeat-until';
  const stop = st.flow.kind === 'repeat-until' ? st.flow.stop ?? block.stop : undefined;
  const stopFailed = stop !== undefined && tone(row.results[stop]) === 'bad';
  const outCalcs = block.calcs.filter((c) => c.name !== stop && tone(row.results[c.name]) === 'bad');
  const next = rounds.find((r) => r.key.round === row.key.round + 1);
  const can = (a: string) => row.actions.includes(a as never);
  const events = history?.events ?? row.events;
  const names = new Map(events.map((e) => [e.person, e.personName]));
  const by: Record<string, FloorEvent> = {};
  for (const e of events) if ((e.kind === 'value' || e.kind === 'corrected') && e.payload.values) for (const k of Object.keys(e.payload.values)) by[k] = e;
  const lastDone = events.filter((e) => e.kind === 'done').at(-1);
  const sentBack = events.filter((e) => e.kind === 'sent_back').at(-1);
  const involved = events.some((e) => INVOLVING.includes(e.kind) && e.person === me.id);
  const checking = row.state === 'done_awaiting_check';
  const noteNeeded = row.problems.some((p) => /deviation note/.test(p)) || outCalcs.length > 0;
  // Readings out of their band (C3), shown red in the grid.
  const outOf = (f: BlockField) => {
    const units = block.calcs.filter((x) => x.args.readings === `$${f.name}`).flatMap((x) => (row.results[x.name] as { units?: { inBand: boolean }[] } | undefined)?.units ?? []);
    return new Set(units.flatMap((u, i) => (u.inBand ? [] : [i])));
  };
  const periodic = st.everyMinutes ? d.timers.find((t) => t.kind === 'periodic' && same(t.key, row.key) && t.key.round === row.key.round + 1) : undefined;

  // After "done" in a repeat-until step that is not periodic: the next round starts at once.
  const repeat = async () => {
    if (st.everyMinutes) return;
    const fresh = await api<BatchDetail>('GET', `/api/batches/${d.batch.id}`);
    const n = fresh.steps.find((s) => same(s.key, row.key) && s.key.round === row.key.round + 1);
    if (n?.actions.includes('start')) { await post('start', {}, n.id); go(stepLink(d.batch.id, n.id)); }
  };

  const fieldView = (f: BlockField) => {
    const v = row.values[f.name];
    // Line clearance: the previous product and batch of the room or line, pulled from the batches that used it.
    if (f.name === 'previous' && block.gmp === 'line-clearance' && v === undefined && can('record') && previous) {
      return (
        <div key={f.name} className="fl-field">
          <div className="lbl"><span>{f.label}</span></div>
          <div className="recorded"><span>{previous}</span><button className="big" onClick={() => void record(f.name, previous)}>Use this</button></div>
          <p className="muted small">The last batch that used it, from the batch records. If another product used it since, type it below.</p>
          <FieldInput f={f} unit="" disabled={!can('record')} onSave={(raw) => record(f.name, raw)} />
        </div>
      );
    }
    if (laterStage(f)) return null;
    // Loop round 2 (30 Nov 2026, TL260012 "Alcohol content"): an in-process test the lab request does not ask (an optional
    // test whose limit the master does not set) is not waited for from QLIMS: not shown while nothing is recorded.
    if (v === undefined && inProcessFor(f) && !labAsked(block, f.name, st.settings)) return null;
    const unit = shownUnit(f);
    const src = row.source[f.name];
    // Pulled through a link: shown, never typed over. Certificate values come only with an MMS lot. A pick from LIMS
    // may be picked again (another result or CoA, as a correction).
    const pulled = (src && src.from !== 'hand' && src.from !== 'lims' && !LINK_OF[f.kind]) || (lotPulled && CERTIFICATE[f.name] !== undefined) || fromMms(f);
    if (pulled && v === undefined) return null;
    if (!pulled && (can('record') || (v === undefined && row.state === 'open') || (f.count && v !== undefined))) {
      return (
        <div key={f.name}>
          <FieldInput f={f} unit={unit} saved={v} picks={picksFor(f)} note={noteFor(f)} options={optionsFor(f)} loading={f.kind === 'lot' && lotsLoading} results={resultsFor(f)} inProcess={inProcessFor(f)}
            disabled={!can('record')} out={outOf(f)} onSave={can('record') ? (raw) => record(f.name, raw) : undefined} />
          {src && <p className="muted small">{sourceWords(src)}</p>}
          {!can('record') && can('correct') && <button className="big" onClick={() => setDialog({ kind: 'correct', field: f })}>Correct {f.label.toLowerCase()}</button>}
          <Replaced h={history} field={f.name} names={names} mdUnit={mdUnit} />
        </div>
      );
    }
    if (v === undefined && f.optional) return null;
    const e = by[f.name];
    return (
      <div key={f.name} className="fl-field">
        <div className="lbl"><span>{f.label}</span></div>
        <div className="recorded">
          <span>{valueText(v, mdUnit)}</span>
          {e && <span className="by">{e.personName ?? (e.payload.mmsPick ? 'MMS pick' : 'server')}, {plainClock(e.at)}</span>}
          {can('correct') && v !== undefined && !pulled && <button className="big" onClick={() => setDialog({ kind: 'correct', field: f })}>Correct</button>}
        </div>
        {src && <p className="muted small">{sourceWords(src)}</p>}
        <Replaced h={history} field={f.name} names={names} mdUnit={mdUnit} />
      </div>
    );
  };

  const resultRows = [...block.settings.map((s) => [s.name, s.label] as const), ...block.calcs.map((c) => [c.name, c.label] as const)]
    .filter(([n]) => row.results[n]).map(([n, label]) => ({ n, label, r: row.results[n]! }));

  return (
    <>
      <div className="step-title">
        <span className="where">{block.gmp === 'yield' ? `${stage.name} · stage yield` : stage.name}{stage.kind === 'sub-batch' ? ` · sub-batch ${row.key.sub}` : ''}{repeatUntil ? ` · round ${row.key.round}` : ''}</span>
        <h1>{title}</h1>
        <span className={`chip ${row.needsResign ? 'chip-warn' : stateLabel(row.state, d.batch.terminated)[1]}`}>{row.needsResign ? 'Sign again' : stateLabel(row.state, d.batch.terminated)[0]}</span>
        {st.critical && <span className="chip chip-bad">Critical step</span>}
        {st.checker && <span className="chip">Second-person check</span>}
      </div>
      {notice && <p className={`notice ${notice.tone}`} role="alert">{notice.text}</p>}
      <div className="alerts">
        <Alerts d={d} blocks={blocks} now={now} only={row.id} />
        {row.blocked && !d.batch.terminated && <div className="fl-alert info"><span className="tag">Not open yet</span><span>{row.blocked}</span><span /></div>}
        {sentBack && !d.batch.terminated && row.state === 'in_progress' && lastDone && sentBack.id > lastDone.id && (
          <div className="fl-alert bad"><span className="tag">Sent back</span><span>“{sentBack.payload.reason}”<small>by {sentBack.personName}, {plainClock(sentBack.at)}. Correct the value, then sign again.</small></span><span /></div>
        )}
        {row.inputChanged.map((e) => <InputChanged key={e.id} e={e} d={d} blocks={blocks} />)}
        {row.needsResign && !d.batch.terminated && !row.inputChanged.length && <div className="fl-alert warn"><span className="tag">Sign again</span><span>A value of this step was corrected after it was signed: check it and sign the step again.</span><span /></div>}
        {periodic && !d.batch.terminated && <div className={`fl-alert ${periodic.state === 'late' ? 'bad' : 'info'}`}><span className="tag">Next check</span><span>Check {periodic.key.round} (every {st.everyMinutes} min)<small>due {plainClock(periodic.at)}{periodic.skipped ? ' · DEMO: wait skipped' : ''}</small></span>
            <span className="countdown">{Date.parse(periodic.at) > now ? `in ${timeLeft(Date.parse(periodic.at) - now)}` : 'now'}</span></div>}
      </div>
      <DemoSkip me={me} d={d} row={row} reload={() => reload()} />

      {!unitKnown ? <div className="dash-panel" aria-label="Loading the step"><div className="skel skel-line w60" /><div className="skel skel-block" /></div> : (
      <div className="step-grid">
        <div>
          <section className="dash-panel" aria-label="Instruction">
            <p className="instr">{st.instruction || block.instruction}</p>
            {st.training && <p className="muted small">{neededText(st.training, st.checker)}</p>}
            {settingsText(doc, block, st, row, mdUnit).length > 0 && <dl className="fields">{settingsText(doc, block, st, row, mdUnit).map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>}
          </section>
          {checking ? (
            <section className="dash-panel" aria-label="What was recorded">
              <div className="panel-head"><h2>What was recorded</h2>{lastDone && <span className="muted">performed by {lastDone.personName}, {plainClock(lastDone.at)}</span>}</div>
              <table className="recorded-table"><thead><tr><th>Field</th><th>Value</th><th>Recorded by</th></tr></thead>
                <tbody>{fields.filter((f) => row.values[f.name] !== undefined).map((f) => (
                  <tr key={f.name}><td>{f.label}<small className="muted"> {sourceWords(row.source[f.name])}</small></td><td className="v">{valueText(row.values[f.name], mdUnit)}</td><td>{by[f.name] ? `${by[f.name]!.personName ?? (by[f.name]!.payload.mmsPick ? 'MMS pick' : 'server')}, ${plainClock(by[f.name]!.at)}` : '—'}</td></tr>
                ))}</tbody></table>
              {handEntered(row.source) && <p className="notice warn">Entered by hand because a link is off or down: check each value against the status label, the lot label and the QC report.</p>}
              {fields.filter((f) => row.values[f.name] !== undefined).map((f) => <Replaced key={f.name} h={history} field={f.name} names={names} label={f.label} mdUnit={mdUnit} />)}
              {!can('check') && !d.batch.terminated && <p className="notice info">{involved ? 'You performed or recorded this step: a second person checks it on their own device.' : 'Waiting for a second person to check this step.'}</p>}
            </section>
          ) : (
            <section className="dash-panel" aria-label="Record">
              <div className="panel-head"><h2>Record</h2>{can('record') && <span className="muted">each value is saved when you leave the field</span>}</div>
              {ipResults?.noRequest && <p className="notice warn">This step was started before QLIMS in-process requests: type the in-process results from the QC report. They are marked typed by hand; a second person checks them.</p>}
              {mms && <MmsWeighings r={mms} unit={shownUnit(block.fields.find((f) => f.name === 'gross') ?? block.fields[0]!)} can={can('record')} busy={busy}
                refused={takeRefused} onAgain={() => { setTakeRefused(null); setReadMms((n) => n + 1); }}
                onTake={() => void run(async () => { setTakeRefused(null); try { await recordValues({ dispense: 'mms' }); } catch (e) { setTakeRefused(plainError(e)); } })} />}
              {fields.map(fieldView)}
            </section>
          )}
        </div>
        <div>
          {block.gmp === 'yield' && <StageSummary d={d} blocks={blocks} row={row} />}
          <section className="dash-panel" aria-label="Results">
            <div className="panel-head"><h2>Results</h2><span className="muted">worked out by the server</span></div>
            {resultRows.length === 0 ? <p className="muted">The results appear here as soon as the values are saved.</p> : (
              <div className="results">{resultRows.map((x) => <ResultCard key={x.n} label={x.label} r={x.r} mdUnit={mdUnit} big={block.gmp === 'yield'} stop={x.n === row.notYet} terminated={cutShort(d.batch.terminated, row, rounds)} />)}</div>
            )}
          </section>
          {repeatUntil && rounds.length > 0 && (
            <section className="dash-panel" aria-label="Rounds">
              <div className="panel-head"><h2>Rounds</h2><span className="muted">until {block.calcs.find((c) => c.name === stop)?.label.toLowerCase()} passes{st.flow.kind === 'repeat-until' && st.flow.maxRounds ? `, at most ${st.flow.maxRounds}` : ''}</span></div>
              <div className="rounds">{rounds.map((r) => {
                const s = stop ? r.results[stop] : undefined;
                return (
                  <button key={r.id} className={r.id === row.id ? 'round here' : 'round'} onClick={() => go(stepLink(d.batch.id, r.id))}>
                    <b>Round {r.key.round}</b><span>{s?.ok ? (tone(s) === 'ok' ? 'Passed' : cutShort(d.batch.terminated, r, rounds) ? 'Not reached' : 'Not yet') : ''}{s?.ok && headline(s) ? ` · ${headline(s)}` : ''}</span>
                    <span className={`chip ${stateLabel(r.state, d.batch.terminated)[1]}`}>{stateLabel(r.state, d.batch.terminated)[0]}</span>
                  </button>
                );
              })}</div>
            </section>
          )}
          <History_ h={history} block={block} deviations={d.batch.deviations} exceptions={d.batch.exceptions} />
        </div>
      </div>
      )}

      <div className="action-bar">
        {row.state === 'waiting' && !d.batch.terminated && <p className="why">{row.blocked ?? 'This step opens when the step before it is finished.'}</p>}
        {can('start') && <button className="big primary" disabled={busy} onClick={() => void run(() => post('start'))}>{row.key.round > 1 && st.flow.kind === 'repeat-until' ? `Start round ${row.key.round}` : 'Start'}</button>}
        {/* Owner 30 Nov 2026: a stage worked in several rooms clears each room before it is used. */}
        {row.anotherRoom && (<>
          <p className="why">This stage may be worked in more than one room. Clear each room before a machine in it is used.</p>
          <button className="big" disabled={busy} onClick={() => void run(async () => { await post('start', {}, row.anotherRoom); go(stepLink(d.batch.id, row.anotherRoom!)); })}>Clear another room</button>
        </>)}
        {can('done') && (<>
          <p className="why">{row.problems.length ? row.problems.map(words).join(' ') : repeatUntil && stopFailed ? `${block.calcs.find((c) => c.name === stop)?.label} has not passed: sign this round, then repeat.` : row.needsResign ? 'Check the values and results, then sign again.' : 'Sign when every value is recorded.'}</p>
          <button className="big primary" disabled={busy || row.problems.length > 0} onClick={() => setDialog({ kind: repeatUntil && stopFailed ? 'repeat' : 'done' })}>
            {repeatUntil && stopFailed ? (st.everyMinutes ? 'Done: next check later' : `Done, repeat (round ${row.key.round + 1})`) : row.needsResign ? 'Sign again: done' : 'Done'}
          </button>
        </>)}
        {checking && can('check') && (<>
          <p className="why">Check the values against the batch, the lot and the machine. You were not involved in this step.</p>
          <button className="big soft-bad" disabled={busy} onClick={() => setDialog({ kind: 'send-back' })}>Send back</button>
          <button className="big ok" disabled={busy} onClick={() => setDialog({ kind: 'check' })}>Checked</button>
        </>)}
        {next && next.actions.includes('start') && row.id !== next.id && <button className="big primary" onClick={() => go(stepLink(d.batch.id, next.id))}>Repeat: round {next.key.round} →</button>}
        {['done', 'checked', 'not_applicable'].includes(row.state) && !next && !can('release-hold') && <p className="why">This step is finished.</p>}
        {/* A QA hold: QA releases it before the next step (the engine had the action, with no button: found 18 Nov 2026). */}
        {can('release-hold') && (<>
          {/* What QA looks at: a sample only on a sample step (end-to-end batch TA260006, TrueBatch API: a drum's hold said "sample"). */}
          <p className="why">QA hold: look at {block.id === 'qa-sample' ? 'the sample and the record' : 'the recorded values and results'}, then release the hold so the batch can go on.</p>
          <button className="big ok" disabled={busy} onClick={() => setDialog({ kind: 'release-hold' })}>Release the hold</button>
        </>)}
        <span className="spacer" />
        {can('not-applicable') && <button className="big" disabled={busy} onClick={() => setDialog({ kind: 'na' })}>Not applicable</button>}
        {/* Undo the weighing to weigh another lot (reason and signature), while no later step uses it. */}
        {can('undo') && <button className="big" disabled={busy} onClick={() => setDialog({ kind: 'undo' })}>Undo: weigh another lot</button>}
        {can('note') && <button className={noteNeeded ? 'big attn' : 'big'} disabled={busy} onClick={() => setDialog({ kind: 'note' })}>Add deviation note</button>}
      </div>

      {(dialog?.kind === 'done' || dialog?.kind === 'repeat') && (
        <SignDialog meaning="performed" what={`${title} · batch ${d.batch.batchNo}: performed as recorded.`} blocked={trainingBlocked} onCancel={() => setDialog(null)} onSign={signed('done', {}, dialog.kind === 'repeat' ? repeat : undefined)}>
          <Summary row={row} block={block} mdUnit={mdUnit} />
          {st.training && <TrainingCheck skill={st.training} read={training} ticked={trained} onTick={setTrained} />}
        </SignDialog>
      )}
      {dialog?.kind === 'check' && (
        <SignDialog meaning="verified" what={`${title} · batch ${d.batch.batchNo}: checked by a second person.`} blocked={trainingBlocked} onCancel={() => setDialog(null)} onSign={signed('check')}>
          <Summary row={row} block={block} mdUnit={mdUnit} />
          {st.training && <TrainingCheck skill={st.training} read={training} ticked={trained} onTick={setTrained} />}
        </SignDialog>
      )}
      {dialog?.kind === 'release-hold' && (
        <SignDialog meaning="released" what={`${title} · batch ${d.batch.batchNo}: QA hold released, the batch goes on.`} onCancel={() => setDialog(null)} onSign={signed('release-hold')} />
      )}
      {askWhy && (
        <ReasonDialog title="Change a value out of limits" label="Why the value is changed" hint={askWhy.why} submit="Change it" onCancel={() => askWhy.done(null)}
          onSubmit={async (reason) => askWhy.done(reason)} />
      )}
      {dialog?.kind === 'send-back' && (
        <ReasonDialog title="Send back to the performer" label="What must be looked at again" submit="Send back" onCancel={() => setDialog(null)}
          onSubmit={async (reason) => { await post('send-back', { reason }); setDialog(null); await reload(); }} />
      )}
      {dialog?.kind === 'note' && (
        <ReasonDialog title="Deviation note" label="What happened" reference options={deviationPicks} submit="Add the note" hint={outCalcs.length ? `Out of limits: ${outCalcs.map((c) => c.label).join(', ')}.` : undefined}
          onCancel={() => setDialog(null)} onSubmit={async (text, reference) => { await post('note', { text, ...(reference ? { reference } : {}) }); setDialog(null); await reload(); }} />
      )}
      {dialog?.kind === 'na' && (
        <ReasonDialog title="Not applicable" label="Why this step does not apply to this batch" submit="Next: sign" onCancel={() => setDialog(null)}
          onSubmit={async (reason) => setDialog({ kind: 'na-sign', reason })} />
      )}
      {dialog?.kind === 'undo' && (
        <ReasonDialog title="Undo the weighing" label="Why another lot is weighed (the material goes back to its lot)" submit="Next: sign" onCancel={() => setDialog(null)}
          hint="The values recorded stay in the record as undone. The step is then recorded again with the other lot and signed again."
          onSubmit={async (reason) => setDialog({ kind: 'undo-sign', reason })} />
      )}
      {dialog?.kind === 'undo-sign' && (
        <SignDialog meaning="performed" what={`${title} · batch ${d.batch.batchNo}: weighing undone, another lot will be weighed. Reason: “${dialog.reason}”`} onCancel={() => setDialog(null)} onSign={signed('undo', { reason: dialog.reason })} />
      )}
      {dialog?.kind === 'na-sign' && (
        <SignDialog meaning="performed" what={`${title} · batch ${d.batch.batchNo}: not applicable. Reason: “${dialog.reason}”`} onCancel={() => setDialog(null)} onSign={signed('not-applicable', { reason: dialog.reason })} />
      )}
      {dialog?.kind === 'correct' && (
        <Correct f={dialog.field} unit={shownUnit(dialog.field)} mdUnit={mdUnit} saved={row.values[dialog.field.name]} picks={picksFor(dialog.field)}
          options={optionsFor(dialog.field)} results={resultsFor(dialog.field)} inProcess={inProcessFor(dialog.field)}
          onCancel={() => setDialog(null)} onSave={async (raw, reason) => { await post('correct', { values: { [dialog.field.name]: raw }, reason }); setDialog(null); await reload(); }} />
      )}
    </>
  );
}

/** The signer's training in the step's skill, as Recruitment answered when the dialog opened. */
type TrainingRead = { skill: Skill; link: 'ok' | 'absent' | 'down'; ok: boolean; training?: Training; message?: string };
/** MMS's weighings for the line, as MMS recorded them on its balances, and "Take from MMS" (pull, don't type). */
function MmsWeighings({ r, unit, can, busy, refused, onAgain, onTake }: { r: DispenseRead; unit: string; can: boolean; busy: boolean; refused: string | null; onAgain: () => void; onTake: () => void }) {
  const live = r.rows.filter(counts);
  return (
    <div className="fl-field" aria-label="Weighed in MMS">
      <div className="lbl"><span>Weighed in MMS</span><span className="muted small">the weights are taken from MMS, not typed</span></div>
      {r.rows.length === 0 ? <p className="muted">MMS has no weighing for this line yet: dispense it in MMS (booth and balance), then take it here.</p> : (
        // Five narrow columns and the who/when line under each weighing: nothing is cut at 1440 px (display-1201).
        <div className="mms-wrap"><table className="recorded-table mms-table"><thead><tr><th>No.</th><th>Lot</th><th>Net</th><th>Gross − tare</th><th>Balance</th></tr></thead>
          {r.rows.map((x) => {
            const qa = x.entry === 'typed_qa_approved' || x.toleranceResult === 'outside_qa_approved';
            const cls = counts(x) ? '' : 'muted';
            return (
              <tbody key={x.dispenseId} className={cls}>
                <tr className="mms-main">
                  <td>{x.containerNo ?? '—'}</td><td className="nw">{x.lotNumber}</td>
                  <td className="v nw">{x.net} {x.unit}</td><td className="nw">{x.gross} − {x.tare} {x.unit}</td>
                  <td>{x.balanceCode ?? '—'}{x.balanceSerial ? <small className="muted mms-sn">S/N {x.balanceSerial}</small> : null}</td>
                </tr>
                <tr className="mms-who"><td colSpan={5}>
                  <small>Weighed by {x.weighedBy ?? '—'}{x.weighedAt ? `, ${plainClock(x.weighedAt)}` : ''}{x.verifiedBy ? `; verified by ${x.verifiedBy}` : ''}</small>
                  {x.status !== 'dispensed' ? <small> · cancelled</small> : x.beforeUndo ? <small> · weighed before the undo: does not count, MMS gives it back</small> : !counts(x) ? <small> · refused by QA: does not count</small> : null}
                  {qa && <small className="muted"> · {x.entry === 'typed_qa_approved' ? 'typed' : 'outside tolerance'}, approved by QA{x.qaDecidedBy ? ` (${x.qaDecidedBy})` : ''}{x.exceptionReason ? `: ${x.exceptionReason}` : ''}</small>}
                  {x.simulated && <> <small className="chip chip-warn">simulated balance</small></>}
                </td></tr>
              </tbody>
            );
          })}</table></div>
      )}
      {r.net && live.length > 0 && <p><b>Net in MMS: {r.net.value} {unit}</b>{r.lot ? `, lot ${r.lot}` : ''}{live.length > 1 ? ` (${live.length} weighings)` : ''}</p>}
      {r.problems.map((p) => <p key={p} className="notice warn">{p}</p>)}
      {refused && <p className="notice bad" role="alert">Not taken from MMS: {refused}</p>}
      <div className="recorded">
        {can && <button className="big primary" disabled={busy || !live.length || r.problems.length > 0} onClick={onTake}>Take from MMS</button>}
        <button className="big" disabled={busy} onClick={onAgain}>Read MMS again</button>
      </div>
    </div>
  );
}

function TrainingCheck({ skill, read, ticked, onTick }: { skill: Skill; read: TrainingRead | null; ticked: boolean; onTick: (b: boolean) => void }) {
  if (!read) return <p className="muted">Reading your training from TIDE…</p>;
  if (read.link === 'ok') return read.ok ? <p className="notice info">Your training: {trainingText(read.training!)}.</p> : <p className="notice bad">{read.message}</p>;
  return (
    <div className="notice warn">
      <p>TIDE {read.link === 'absent' ? 'is not linked' : 'cannot be reached'}: this step needs a person trained in it. Your signature will be marked “training typed by hand” for QA.</p>
      <label className="check"><input type="checkbox" checked={ticked} onChange={(e) => onTick(e.target.checked)} />{tickText(skill)}</label>
    </div>
  );
}

function ResultCard({ label, r, mdUnit, big, stop, terminated }: { label: string; r: Stored; mdUnit?: string | null; big?: boolean; stop?: boolean; terminated?: boolean }) {
  if (!r.ok) return <div className="result warn"><div className="rh"><span>{label}</span></div><div className="shown">{r.message}</div></div>;
  const t = tone(r);
  const head = headline(r);
  const h = head === null ? null : countWords(head, mdUnit);
  // The stop check of a repeat-until round is not a failure until the rounds run out (the server says which: notYet).
  const cls = stop && t === 'bad' ? '' : t ?? '';
  // The chip is the one verdict: the worked lines lose theirs (owner, 17 Nov 2026).
  // A count in master data's name for the material's unit (nos), as its fields.
  // The card's title is the question: the line does not say it twice ("Filling finished: finished" reads "finished").
  const shown = (x: string) => countWords(plantText(withoutVerdict(stop ? notYetText(x, terminated) : x)), mdUnit)
    .replace(new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: `), '');
  const word = t === 'ok' ? 'Within limits' : t === 'bad' ? (stop ? (terminated ? 'Not reached' : 'Not yet: repeat') : 'Out of limits') : t === 'warn' ? 'Alert' : null;
  const worked = <>{shown(workedLine(r))}{r.check && r.check.shown !== r.shown ? <><br />{shown(r.check.shown)}</> : null}</>;
  const line = plainLine(r);
  return (
    <div className={`result ${cls}${big ? ' big' : ''}`}>
      <div className="rh"><span>{label}</span>{word && <span className={`chip ${cls === 'ok' ? 'chip-ok' : cls === 'bad' ? 'chip-bad' : 'chip-warn'}`}>{word}</span>}</div>
      {h && <div className="rv">{h}</div>}
      {/* A figure leads, with its limit in a few words; the worked line stays one tap away. Without a figure the line is the result. */}
      {h ? (<>
        {line && <div className="plain">{line}</div>}
        <details className="shown"><summary>How it was worked out</summary>{worked}</details>
      </>) : <div className="shown">{worked}</div>}
    </div>
  );
}

function Summary({ row, block, mdUnit }: { row: StepRow; block: Block; mdUnit: string | null }) {
  return (
    <dl className="summary summary-box">
      {block.fields.filter((f) => row.values[f.name] !== undefined).map((f) => <div key={f.name} style={{ display: 'contents' }}><dt>{f.label}</dt><dd>{valueText(row.values[f.name], mdUnit)}</dd></div>)}
      {block.calcs.filter((c) => row.results[c.name]?.ok).map((c) => {
        const r = row.results[c.name]!;
        return <div key={c.name} style={{ display: 'contents' }}><dt>{c.label}</dt><dd>{headline(r) ?? ''} {c.name === row.notYet ? '(not yet: the rounds go on)' : tone(r) === 'bad' ? '(out of limits)' : tone(r) === 'ok' ? '(within limits)' : ''}</dd></div>;
      })}
    </dl>
  );
}

// TL-06: the original value stays, crossed out, with who changed it, when and why.
function Replaced({ h, field, names, label, mdUnit }: { h: History | null; field: string; names: Map<number | null, string | null>; label?: string; mdUnit: string | null }) {
  const list = h?.replaced.filter((r) => r.field === field) ?? [];
  return <>{list.map((r, i) => (
    <p key={i} className="corrected">{label && `${label}: `}<s>{valueText(r.was, mdUnit)}</s> → {valueText(r.now, mdUnit)} · {r.outOfLimits?.length ? 'out of limits, changed before signing' : 'corrected'} by {names.get(r.person) ?? '—'}, {plainClock(r.at)}: “{r.reason}”
      {r.outOfLimits?.length ? <small className="muted"> Out of limits then: {outOfLimitsThen(r.outOfLimits)}</small> : null}</p>
  ))}</>;
}

/** A value this step used was corrected (or worked out again) in another step: which one, by whom, why. */
function InputChanged({ e, d, blocks }: { e: FloorEvent; d: BatchDetail; blocks: Block[] }) {
  const doc = d.master.doc;
  const src = stepOf(doc, e);
  const b = blockOf(blocks, src);
  const what = `“${stepTitle(doc, blocks, src)}”`;
  const fields = Object.keys(e.payload.values ?? {}).map((k) => fieldLabel(b?.fields ?? [], k)).join(', ');
  return (
    <div className="fl-alert warn">
      <span className="tag">Input changed</span>
      <span>{e.kind === 'corrected' ? `${fields} in ${what} was corrected by ${e.personName}, ${plainClock(e.at)}: “${e.payload.reason ?? ''}”.` : `The results of ${what} were worked out again when ${e.personName} signed it again, ${plainClock(e.at)}.`}
        <small>The results here are worked out again with the new value. Check them and sign this step again.</small></span>
      <button className="link dark" onClick={() => go(stepLink(d.batch.id, `${e.stage}.${e.sub}.${e.step}.${e.round}`))}>Open</button>
    </div>
  );
}

function StageSummary({ d, blocks, row }: { d: BatchDetail; blocks: Block[]; row: StepRow }) {
  const doc = d.master.doc;
  const steps = d.steps.filter((s) => s.key.stage === row.key.stage && s.key.sub === row.key.sub && s.id !== row.id);
  return (
    <section className="dash-panel" aria-label="Stage end">
      <div className="panel-head"><h2>Stage end</h2><span className="muted">the steps of this stage</span></div>
      <ul className="checklist-plain">{steps.map((s) => {
        const ok = ['done', 'checked', 'not_applicable'].includes(s.state);
        return <li key={s.id} className={ok ? 'ok' : 'no'}><i>{ok ? '✓' : '✕'}</i><span>{stepTitle(doc, blocks, stepOf(doc, s.key))}{s.key.round > 1 ? ` (round ${s.key.round})` : ''} · {stateLabel(s.state, d.batch.terminated)[0]}</span></li>;
      })}</ul>
    </section>
  );
}

type PickPayload = { lot: string; pickedBy: string | null; pickedAt: string | null; changeReason: string | null };
const pickedText = (p: PickPayload) => `Lot ${p.lot} picked in MMS by ${p.pickedBy ?? '—'}${p.pickedAt ? ` at ${plainClock(p.pickedAt)}` : ''}${p.changeReason ? ` (changed: ${p.changeReason})` : ''}`;

function History_({ h, block, deviations, exceptions }: { h: History | null; block: Block; deviations: Deviation[]; exceptions: ExceptionRow[] }) {
  if (!h) return <section className="dash-panel"><div className="skel skel-line w30" /><div className="skel skel-line w60" /></section>;
  const trained = (e: FloorEvent) => { const t = trainingOf(e); return t ? ` · ${trainingText(t)}` : ''; };
  const fields = (e: FloorEvent) => Object.keys(e.payload.values ?? {}).map((k) => fieldLabel(block.fields, k)).join(', ');
  // Fix 30 Nov 2026: each value as recorded, so a value typed again before signing keeps its first value in the history.
  const valued = (e: FloorEvent) => Object.entries(e.payload.values ?? {}).map(([k, x]) => `${fieldLabel(block.fields, k)} ${valueText(x as Parameters<typeof valueText>[0])}`).join(', ');
  const what = (e: FloorEvent) => ({
    // Dispensing ahead (1 Dec 2026): a lot MMS picked, recorded by the server with its certificate values.
    started: 'Started', value: e.payload.mmsPick ? `${pickedText(e.payload.mmsPick as PickPayload)}: recorded ${valued(e)} (by the server)` : e.payload.outOfLimits?.length ? `Changed ${valued(e)} (out of limits before): “${e.payload.reason ?? ''}”` : `Recorded ${valued(e)}`, done: `Signed: performed${trained(e)}`, checked: `Signed: verified (second person)${trained(e)}`, sent_back: `Sent back: “${e.payload.reason}”`,
    corrected: `Corrected ${fields(e)}: “${e.payload.reason}”`, not_applicable: `Not applicable: “${e.payload.reason}”`, late: 'Ran over its time (recorded by the server)',
    // The deviation's number and status, read live: the one written with the note, or the one Deviations filed from it.
    note: `Deviation note${((x) => (x ? ` ${deviationText(x)}` : e.payload.reference ? ` ${e.payload.reference}` : ''))(deviations.find((x) => x.note === e.id))}: “${e.payload.text}”${((x) => (x ? ` · ${exceptionText(x, plainClock)}` : ''))(exceptions.find((x) => x.note === e.id))}`, qa_released_hold: 'QA released the hold',
    demo_wait_skipped: `DEMO: wait skipped by ${e.personName ?? '—'} at ${plainClock(e.at)}: ${String(e.payload.label ?? '')}`,
    undone: `Weighing undone (signed), to weigh another lot: “${e.payload.reason}”`,
  })[e.kind];
  return (
    <section className="dash-panel" aria-label="History">
      <div className="panel-head"><h2>History</h2><span className="muted">who did what, on the server clock</span></div>
      {h.events.length === 0 ? <p className="muted">Nothing recorded yet.</p> : (
        <ol className="timeline">{h.events.map((e) => (
          <li key={e.id} className={e.kind === 'note' ? 'note' : undefined}><time>{plainClock(e.at)}</time><span>{what(e)}{e.personName && e.kind !== 'demo_wait_skipped' && <> · <b>{e.personName}</b></>}</span></li>
        ))}</ol>
      )}
    </section>
  );
}

function Correct({ f, unit, mdUnit, saved, picks, options, results, inProcess, onSave, onCancel }: { f: BlockField; unit: string; mdUnit: string | null; saved: StepRow['values'][string] | undefined; picks: PickItem[];
  options: string[]; results?: QcPick[]; inProcess?: InProcessPicks; onSave: (raw: unknown, reason: string) => Promise<void>; onCancel: () => void }) {
  const [raw, setRaw] = useState<unknown>(rawOf(saved));
  return (
    <ReasonDialog title={`Correct: ${f.label}`} label="Reason for the correction" submit="Save the correction" onCancel={onCancel}
      hint={`Now: ${valueText(saved, mdUnit)}. The original value stays in the record, crossed out, with your reason; the step must be signed again.`}
      onSubmit={(reason) => onSave(raw, reason)}>
      <FieldInput f={f} unit={unit} saved={saved} picks={picks} options={options} results={results} inProcess={inProcess} onChange={setRaw} />
    </ReasonDialog>
  );
}
