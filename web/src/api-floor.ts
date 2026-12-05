// The floor screens' view of the batch API (server/routes/batches.ts): types, small helpers and plain words.
import { useEffect, useState } from 'react';
import { api, ApiError } from './api.js';
import type { Block, BlockField } from '../../shared/blocks/format.js';
import type { MasterDoc, Step } from '../../shared/master/schema.js';
import type { Action, EventKind, Payload, State, StepKey } from '../../shared/engine/state.js';
import type { Stored, Value } from '../../shared/engine/values.js';
import { unitName, type Returned } from '../../shared/engine/stock.js';
import { handWhy, PROVIDER_NAME, type Source } from '../../shared/engine/links.js';
import { ROOM_CLEARANCE, type RoomLine } from '../../shared/engine/rooms.js';
import { stepTitle as sharedStepTitle, TERMINATED_STATE } from '../../shared/engine/batch.js';
import { plantClock, plantText } from '../../shared/plant-time.js';
import { statusWords } from '../../shared/engine/release.js';
import { product } from './product.js';
import { serverNowMs } from './clock.js';

export type { Block, BlockField, MasterDoc, Step, Action, State, StepKey, Stored, Value, Source, RoomLine };
/** Owner 30 Nov 2026: the room a line clearance round cleared (once recorded), shown with the step. */
export function clearedRoom(doc: MasterDoc, s: Pick<StepRow, 'key' | 'values'>): string | undefined {
  const room = doc.stages[s.key.stage]?.steps[s.key.step]?.block.id === ROOM_CLEARANCE ? s.values.room : undefined;
  return room && typeof room === 'object' && !Array.isArray(room) && 'code' in room ? String(room.code) : undefined;
}

export interface FloorEvent extends StepKey { id: number; kind: EventKind; payload: Payload; person: number | null; personName: string | null; at: string }
export interface StepRow {
  key: StepKey; id: string; stageKey: string; stepKey: string; state: State; needsResign: boolean; blocked?: string; notYet?: string;
  values: Record<string, Value>; results: Record<string, Stored>; inputChanged: FloorEvent[]; events: FloorEvent[];
  contentHash: string; actions: Action[]; problems: string[];
  // Where values came from (a link, or by hand) and the label questions of what was entered by hand.
  source: Record<string, Source>; handFields: BlockField[];
  // Owner 30 Nov 2026: the last line clearance of a stage worked in several rooms: the next room's clearance (its step id).
  anotherRoom?: string;
}
export interface TimerRow { id: string; kind: 'hold' | 'periodic' | 'minimum' | 'duration'; key: StepKey; label: string; from: string; at: string; state: 'running' | 'due soon' | 'due' | 'late'; skipped?: { person: number | null; at: string };
  // A timer that ran over: the deviation notes written for it (their step-event ids).
  notes?: number[] }
export interface StageRow { index: number; key: string; name: string; open: boolean; blocked?: string; closed: boolean }
export interface Deviation { note: number; step: string; reference: string; text: string; open: boolean; status?: string; closedAt?: string | null; filed?: boolean; typed?: boolean }
/** Owner decision 20 Nov 2026: a deviation note without a number, closed here or sent to Deviations (shared/engine/release.ts). */
export interface ExceptionRow { note: number; step: string; text: string; decision: 'open' | 'closed' | 'sent'; where?: string; decided?: { personName?: string; at: string; payload: { reason?: string } } }
export interface BatchDetail {
  now: string;
  batch: { id: number; batchNo: string; issuedAt: string; status: string; open: string[]; late: string[]; deviations: Deviation[]; exceptions: ExceptionRow[]; yieldOut: string[]; contentHash: string; actions: string[]; deviationsLink: string;
    terminated: { personName: string; at: string; payload: { reason?: string; returns?: Returned[] } } | null;
    // What the batch has used of each lot (signed steps), as published to MMS: terminating asks what went back to stores.
    issued: Returned[] };
  master: { id: number; versionNo: number; doc: MasterDoc };
  stages: StageRow[]; timers: TimerRow[]; steps: StepRow[];
  // Each stage's rooms: one line clearance per room, and any room used without its own (shared/engine/rooms.ts).
  rooms: RoomLine[];
}
export interface History { events: FloorEvent[]; replaced: { field: string; was: Value; now: Value; reason: string; person: number | null; at: string; outOfLimits?: string[] }[] }
export interface WorkBadge { kind: 'check' | 'resign' | 'hold' | 'due' | 'late' | 'approve'; step?: string; stage: string; title: string; at?: string; timer?: string }
export interface WorkItem {
  id: number; batchNo: string; productCode: string; productName: string; status: string; issuedAt: string; stagesClosed: number; stageCount: number;
  current: { step: string; stage: string; title: string; state: State } | null; badges: WorkBadge[];
}
export interface PickItem { itemId: string; code: string; name: string; active: boolean; type?: string | null; area?: string | null; room?: string | null;
  // While the Logbook answers: why it is not fit for use now ("Dirty"), marked in the picker; the server refuses it.
  notFit?: string }

/** Where a value came from, in plain words. */
export const sourceWords = (s: Source | undefined) => (!s ? '' : s.from === 'hand'
  ? `Typed by hand: ${s.state === 'no_request' ? handWhy(s) : `${PROVIDER_NAME[s.link]} ${s.state === 'down' ? 'link is down' : 'is not linked'}`}. A second person checks it.`
  : `From ${PROVIDER_NAME[s.from]}: ${plantText(s.shown)}`);

/** A pick list read through a link (pull, don't type): empty when the link is absent or down, and then the value is typed. */
export function useLinked<T>(url: string | null, list: string): T[] {
  return useLinkedRead<T>(url, list).items;
}
/** The same, and whether the read is still on its way (screen round 2 Dec 2026, D4: "loading lots…", not an empty list). */
export function useLinkedRead<T>(url: string | null, list: string): { items: T[]; loading: boolean } {
  const [read, setRead] = useState<{ url: string | null; items: T[] }>({ url: null, items: [] });
  useEffect(() => {
    if (!url) return;
    let live = true;
    void api<Record<string, T[]>>('GET', url).then((r) => live && setRead({ url, items: r[list] ?? [] }), () => live && setRead({ url, items: [] }));
    return () => { live = false; };
  }, [url, list]);
  return { items: read.items, loading: !!url && read.url !== url };
}

/**
 * LIMS (readers round 2): what LIMS offers for this batch now (GET /api/batches/:id/lims): its approved CoAs, or the
 * results of them in a unit; null while not read, absent or down (then typed by hand). `again` reads it once more.
 */
export interface LimsPicks { link: 'ok' | 'absent' | 'down'; coas: { coaNumber: string; shown: string }[];
  results: { resultId: string; coaNumber: string | null; testName: string | null; reported: string | null; unit: string | null; shown: string;
    // Round 42 (?request=): an in-process result's individual values (in LIMS's order), what `reported` is, its request.
    individual?: string[] | null; figure?: string | null; requestId?: string | null; analysisNumber?: string | null; limitText?: string | null; outsideLab?: string | null;
    // Round 44: the TrueBatch field the result answers (LIMS's in-process specification); null: matched by unit only.
    ipcField?: string | null;
    // Round 45: the code of the lab request's test the result answers (unique within the master); null: the round 44 rule.
    ipcCode?: string | null }[];
  request?: string;
  // Round 43: the step was started before LIMS in-process requests (it has none): its in-process fields are typed.
  noRequest?: boolean;
  // Loop round 3 (B6): QC approved a report of this step's request (its results may still fit no field).
  approved?: boolean }
export function useLims(url: string | null, again?: unknown): LimsPicks | null {
  const [r, setR] = useState<{ url: string; picks: LimsPicks } | null>(null);
  useEffect(() => {
    if (!url) return;
    let live = true;
    void api<LimsPicks>('GET', url).then((p) => live && setR({ url, picks: p }), () => live && setR(null));
    return () => { live = false; };
  }, [url, again]);
  return r && r.url === url && r.picks.link === 'ok' ? r.picks : null;
}

/**
 * Dispensing in MMS (owner, 29 Nov 2026): MMS's weighings for a weighing step's line (GET /api/batches/:id/dispense);
 * null while not read, or while dispensing is not done in MMS or MMS is down (then the weights are typed).
 */
export interface DispenseRead { link: 'ok' | 'none' | 'down'; lineKey: string | null; problems: string[]; net?: { value: string; unit: string }; lot?: string;
  rows: { dispenseId: string; lotNumber: string; containerNo: number | null; gross: string; tare: string; net: string; unit: string; balanceCode: string | null; balanceSerial: string | null;
    entry: string; toleranceResult: string; exceptionReason: string | null; qaDecidedBy: string | null; weighedBy: string | null; weighedAt: string | null; verifiedBy: string | null;
    status: string; boothCode: string | null; simulated?: boolean; beforeUndo?: boolean }[] }
export function useDispense(url: string | null, again?: unknown): DispenseRead | null {
  const [r, setR] = useState<{ url: string; read: DispenseRead } | null>(null);
  useEffect(() => {
    if (!url) return;
    let live = true;
    void api<DispenseRead>('GET', url).then((x) => live && setR({ url, read: x }), () => live && setR(null));
    return () => { live = false; };
  }, [url, again]);
  return r && r.url === url && r.read.link === 'ok' ? r.read : null;
}

/**
 * The master-data ids of the machines and rooms the Logbook has, for their pick lists (shared/engine/picks.ts,
 * inLogbook), and for each one not fit for use the headline of why ("Dirty"), marked in the picker; null while the
 * Logbook link is absent or down, or not read yet (then every item is offered).
 */
export interface LogbookItems { items: string[]; notFit: Record<string, string> }
export function useLogbookItems(on: boolean): LogbookItems | null {
  const [items, setItems] = useState<LogbookItems | null>(null);
  useEffect(() => {
    if (!on) return;
    let live = true;
    void api<{ link: string } & LogbookItems>('GET', '/api/logbook/items').then((r) => live && setItems(r.link === 'ok' ? { items: r.items, notFit: r.notFit ?? {} } : null), () => {});
    return () => { live = false; };
  }, [on]);
  return items;
}

// ---- routes: #/ (My work), #/batch/12, #/batch/12/step/0.1.0.1, #/batch/12/approve, #/release (To review), #/release/12 ----
export interface Route { batch?: number; step?: string; approve?: boolean; release?: number | 'list' }
export function parseRoute(hash: string): Route {
  const r = /^#\/release(?:\/(\d+))?$/.exec(hash);
  if (r) return { release: r[1] ? Number(r[1]) : 'list' };
  const m = /^#\/batch\/(\d+)(?:\/(?:step\/([\d.]+)|(approve)))?$/.exec(hash);
  return m ? { batch: Number(m[1]), ...(m[2] ? { step: m[2] } : {}), ...(m[3] ? { approve: true } : {}) } : {};
}
export function useRoute(): Route {
  const [hash, setHash] = useState(window.location.hash);
  useEffect(() => {
    const on = () => { setHash(window.location.hash); window.scrollTo(0, 0); };
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return parseRoute(hash);
}
export const go = (to: string) => { window.location.hash = to; };
export const batchLink = (id: number) => `#/batch/${id}`;
export const stepLink = (id: number, step: string) => `#/batch/${id}/step/${step}`;
export const releaseLink = (id: number) => `#/release/${id}`;
export const pdfLink = (id: number) => `/api/batches/${id}/pdf`;

// ---- the block library, read once ----
let blocks: Promise<Block[]> | null = null;
export function useBlocks(): Block[] | null {
  const [b, setB] = useState<Block[] | null>(null);
  useEffect(() => {
    blocks ??= api<Block[]>('GET', '/api/blocks').catch((e) => { blocks = null; throw e; });
    void blocks.then(setB, () => {});
  }, []);
  return b;
}
export const stepOf = (doc: MasterDoc, k: StepKey) => doc.stages[k.stage]!.steps[k.step]!;
export const blockOf = (all: Block[], st: Step) => all.find((b) => b.id === st.block.id && b.version === st.block.version);
export const keyOf = (k: StepKey) => `${k.stage}.${k.sub}.${k.step}.${k.round}`;

/** A step as people name it, as the server does (shared/engine/batch.ts). */
export const stepTitle = (doc: MasterDoc, _all: Block[], st: Step) => sharedStepTitle(doc, st);
/** The unit a number field is recorded in: written in the block, or a setting of the master step ("$unit"). */
export function unitOf(f: BlockField, st: Step): string {
  if (!f.unit?.startsWith('$')) return f.unit ?? '';
  const s = st.settings[f.unit.slice(1)];
  return typeof s === 'string' ? s : '';
}

// ---- words ----
export const STATE_LABEL: Record<State, [string, string]> = {
  waiting: ['Waiting', ''],
  open: ['Ready to start', 'chip-info'],
  in_progress: ['In progress', 'chip-warn'],
  done_awaiting_check: ['Waiting for check', 'chip-warn'],
  done: ['Done', 'chip-ok'],
  checked: ['Checked', 'chip-ok'],
  not_applicable: ['Not applicable', ''],
};
/** A step's state as a chip; a terminated batch's unfinished step says so, never "Ready to start" (as the PDF). */
export function stateLabel(state: State, terminated: unknown): [string, string] {
  const t = terminated ? TERMINATED_STATE[state] : undefined;
  return t ? [t[0]!.toUpperCase() + t.slice(1), ''] : STATE_LABEL[state];
}
/** A batch status in words (a packing batch is "packing complete"); `capital` for a chip. */
export const statusText = (status: string, capital = false) => statusWords(status, product.packing, capital);
export const STATUS_CHIP: Record<string, string> = {
  'in production': 'chip-info', 'manufacturing complete': 'chip-warn', 'production approved': 'chip-ok', 'QC approved': 'chip-ok', released: 'chip-ok', rejected: 'chip-bad',
};

const isItem = (v: Value): v is { itemId: string; code: string; name: string; version: number } => typeof v === 'object' && !Array.isArray(v) && 'itemId' in v;
/** A recorded value in words; `stockUnit`: master data's unit of the step's material, its name shown for the same unit (nos for units). */
export function valueText(v: Value | undefined, stockUnit?: string | null): string {
  if (v === undefined) return '—';
  if (Array.isArray(v)) return v.map((x) => x.value).join(', ') + (v[0]?.unit ? ` ${unitName(v[0].unit, stockUnit)}` : '');
  if (isItem(v)) return `${v.code} · ${v.name}`;
  if (typeof v === 'object') return `${v.value}${v.unit ? ` ${unitName(v.unit, stockUnit)}` : ''}`;
  return plantText(v);
}
/** What an input holds for a recorded value. */
export function rawOf(v: Value | undefined): string | string[] {
  if (v === undefined) return '';
  if (Array.isArray(v)) return v.map((x) => x.value);
  if (isItem(v)) return v.itemId;
  return typeof v === 'object' ? v.value : v;
}

// Plant time as every screen shows it: "15 Nov, 10:21 IST" (the year only when not this year).
export const plainClock = (iso: string) => plantClock(iso);

/** Time left (or past) in words: "12 min", "1 h 05 min"; under 10 minutes with seconds. */
export function timeLeft(ms: number): string {
  const s = Math.round(Math.abs(ms) / 1000);
  if (s < 600) return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')} min`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h} h ${String(m % 60).padStart(2, '0')} min` : `${Math.floor(h / 24)} days ${h % 24} h`;
}

/** The server's clock, ticking every second (the offset is taken from the last batch read; before it, from health). */
export function useServerNow(serverNow: string | undefined): number {
  const [offset, setOffset] = useState<number>();
  const [tick, setTick] = useState(Date.now());
  useEffect(() => { if (serverNow) setOffset(Date.parse(serverNow) - Date.now()); }, [serverNow]);
  useEffect(() => { const t = setInterval(() => setTick(Date.now()), 1000); return () => clearInterval(t); }, []);
  return offset === undefined ? tick - Date.now() + serverNowMs() : tick + offset;
}

/** A result's headline (shared/engine/plain.ts, as the PDF). */
export { headline, plainLine, withoutVerdict, workedLine } from '../../shared/engine/plain.js';
export function tone(r: Stored | undefined): 'ok' | 'bad' | 'warn' | null {
  if (!r) return null;
  if (!r.ok) return 'warn';
  const checks = Object.entries(r).filter(([k, v]) => /check$/i.test(k) && v && typeof v === 'object') as [string, { pass: boolean; level: string }][];
  if (!checks.length) return null;
  if (checks.some(([, c]) => !c.pass)) return 'bad';
  return checks.some(([, c]) => c.level === 'alert') ? 'warn' : 'ok';
}

/** A server message in plain words: times in plant time, each sentence ended. */
export const words = (t: string) => plantText(t).replace(/([^.])$/, '$1.');

/** Plain words for a refused action. */
export function plainError(e: unknown): string {
  if (!(e instanceof ApiError)) return (e as Error).message;
  if (e.problems.length) return e.problems.map(words).join(' ');
  return {
    batch_closed: 'The batch record is closed to changes.',
    content_changed: 'Someone changed this record while you were looking at it. It has been reloaded: look at it again.',
    forbidden: 'You do not have the permission for this.',
    connection_off: e.message,
  }[e.code] ?? e.message;
}
export const changed = (e: unknown) => e instanceof ApiError && e.code === 'content_changed';
