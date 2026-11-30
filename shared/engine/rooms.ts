/**
 * Owner decision 30 Nov 2026 (GMP: every room is checked clear before it is used): a stage worked in several rooms has
 * one line clearance per room. The stage's line clearance step takes one round per room: the first as the master gives
 * it (unchanged: a single-room stage runs as before), then "Clear another room" adds the next round. A machine (or a
 * room) standing in another room is used in the stage only once that room's clearance is done and checked by a second
 * person. A balance in one of the master's dispensing rooms is dispensing, not a room of the stage.
 *
 * A batch in progress is never stopped mid-stage: the rule holds for a stage (copy) whose line clearance was started
 * by this version (its "started" event says `eachRoom`); one started before runs as it did.
 */
import { findBlock } from '../blocks/index.js';
import type { BlockField } from '../blocks/format.js';
import type { MasterDoc } from '../master/schema.js';
import type { State, StepEvent, StepKey } from './state.js';

/** The block whose rounds clear the rooms of a stage (packing clears its line with its own blocks: one line per batch). */
export const ROOM_CLEARANCE = 'line-clearance';
// At most this many rooms in one stage (a stage names at most 20 areas or rooms).
export const MOST_ROOMS = 20;

/** The stage's line clearance step (its first), or -1. */
export const clearanceStep = (doc: MasterDoc, stage: number) => doc.stages[stage]?.steps.findIndex((t) => t.block.id === ROOM_CLEARANCE) ?? -1;
/** Whether the step is a room's line clearance (one round per room). */
export const clearsRoom = (doc: MasterDoc, k: Pick<StepKey, 'stage' | 'step'>) => doc.stages[k.stage]?.steps[k.step]?.block.id === ROOM_CLEARANCE;

const same = (a: string | undefined, b: string | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
/** A room in a master's dispensing rooms (a version from before that setting: a room of the Dispensing area). */
const dispensing = (doc: MasterDoc, room: string, area: unknown) =>
  doc.header.dispensingRooms ? doc.header.dispensingRooms.some((r) => same(r, room)) : area === 'Dispensing';

/**
 * The room a recorded machine or room stands in (the code master data gave it when recorded), when it is a room of
 * the stage: not for a balance in one of the master's dispensing rooms, nor a value with no room.
 */
export function roomOfValue(doc: MasterDoc, f: Pick<BlockField, 'kind' | 'types'>, v: unknown): string | undefined {
  if ((f.kind !== 'machine' && f.kind !== 'room') || !v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const x = v as { room?: unknown; area?: unknown };
  if (typeof x.room !== 'string' || !x.room) return undefined;
  return f.types?.includes('balance') && dispensing(doc, x.room, x.area) ? undefined : x.room;
}

/** A step instance as the rule reads it (shared/engine/batch.ts StepView). */
export interface RoomRow { key: StepKey; state: State; values: Record<string, unknown>; events: readonly Pick<StepEvent, 'kind' | 'payload'>[] }
export interface Cleared { round: number; room?: string; state: State }
export interface StageRooms {
  stage: number; sub: number;
  // The line clearance step of the stage.
  step: number;
  // The rule holds (the clearance was started by this version).
  eachRoom: boolean;
  // One line clearance per round: the room it cleared (once recorded) and its state.
  cleared: Cleared[];
  // The rooms the stage's other steps used (their machines and rooms), each once.
  used: string[];
}

/** The rooms of one stage copy: what its line clearance rounds cleared, and what its other steps used. */
export function stageRooms(doc: MasterDoc, rows: readonly RoomRow[], stage: number, sub: number): StageRooms | null {
  const step = clearanceStep(doc, stage);
  if (step < 0) return null;
  const mine = rows.filter((r) => r.key.stage === stage && r.key.sub === sub);
  const rounds = mine.filter((r) => r.key.step === step).sort((a, b) => a.key.round - b.key.round);
  const roomField = findBlock(doc.stages[stage]!.steps[step]!.block)?.fields.find((f) => f.kind === 'room');
  const cleared = rounds.map((r) => ({ round: r.key.round, state: r.state, ...(roomField && roomOfValue(doc, roomField, r.values[roomField.name]) ? { room: roomOfValue(doc, roomField, r.values[roomField.name])! } : {}) }));
  const used: string[] = [];
  for (const r of mine.filter((x) => x.key.step !== step)) {
    const block = findBlock(doc.stages[stage]!.steps[r.key.step]!.block);
    for (const f of block?.fields ?? []) {
      const room = roomOfValue(doc, f, r.values[f.name]);
      if (room && !used.some((u) => same(u, room))) used.push(room);
    }
  }
  const eachRoom = rounds[0]?.events.some((e) => e.kind === 'started' && e.payload.eachRoom === true) ?? false;
  return { stage, sub, step, eachRoom, cleared, used };
}

const where = (doc: MasterDoc, k: Pick<StepKey, 'stage' | 'sub'>) => `${doc.stages[k.stage]!.name}${doc.stages[k.stage]!.kind === 'sub-batch' ? ` (sub-batch ${k.sub})` : ''}`;

/**
 * Why a machine or room standing in `room` cannot be recorded in this step now; null when it can. The line clearance
 * itself: a room is cleared once per stage. Another step: a room other than the first one cleared needs its own line
 * clearance, done and checked.
 */
export function roomNotCleared(doc: MasterDoc, rows: readonly RoomRow[], key: StepKey, room: string): string | null {
  const s = stageRooms(doc, rows, key.stage, key.sub);
  if (!s) return null;
  if (key.step === s.step) {
    return s.cleared.some((c) => c.round !== key.round && same(c.room, room))
      ? `${room} already has its line clearance in ${where(doc, key)}. Pick the room not cleared yet.` : null;
  }
  const first = s.cleared[0]?.room;
  if (!s.eachRoom || !first || same(first, room)) return null;
  const c = s.cleared.find((x) => same(x.room, room));
  if (c?.state === 'checked') return null;
  if (c) return `The line clearance of room ${room} is not checked yet. A second person checks it before ${room} is used.`;
  return `Room ${room} has no line clearance in ${where(doc, key)}. Every room is cleared before it is used: open the stage's line clearance, tap "Clear another room", clear ${room}, and have it checked.`;
}

/**
 * The next round of a stage copy's line clearance (another room), when it may be started now; else why not. Possible
 * while the stage is open and not closed, once the last clearance is signed done.
 */
export function anotherClearance(doc: MasterDoc, rows: readonly RoomRow[], stages: readonly { index: number; open: boolean; closed: boolean }[], stage: number, sub: number):
  { key: StepKey } | { why: string } {
  const s = stageRooms(doc, rows, stage, sub);
  if (!s) return { why: 'This stage has no line clearance step.' };
  const st = stages.find((x) => x.index === stage);
  if (!st?.open || st.closed) return { why: `${where(doc, { stage, sub })} is ${st?.closed ? 'closed' : 'not open'}: no other room can be cleared for it now.` };
  const last = s.cleared.at(-1);
  if (!last || !['done', 'done_awaiting_check', 'checked'].includes(last.state)) return { why: 'Finish and sign the line clearance first; then clear the next room.' };
  if (s.cleared.length >= MOST_ROOMS) return { why: `A stage clears at most ${MOST_ROOMS} rooms.` };
  return { key: { stage, sub, step: s.step, round: last.round + 1 } };
}

/** A room's line clearance in words, for production approval, QA's review and the PDF. */
export function clearedText(c: Cleared): string {
  const state = c.state === 'checked' ? 'cleared and checked' : c.state === 'done_awaiting_check' ? 'cleared, not checked yet'
    : c.state === 'done' ? 'cleared' : 'line clearance not finished';
  return `${c.room ?? 'room not recorded'}: ${state}`;
}
export interface RoomLine { stage: number; sub: number; where: string; cleared: string[]; notCleared: string[] }
/**
 * Each stage copy's rooms: every line clearance (one per room) and the rooms used without their own line clearance
 * (a stage started before the rule, or a room of a step recorded so). Only stages with a line clearance started.
 */
export function roomLines(doc: MasterDoc, rows: readonly RoomRow[]): RoomLine[] {
  const out: RoomLine[] = [];
  doc.stages.forEach((st, si) => {
    for (let sub = 1; sub <= (st.kind === 'sub-batch' ? st.count ?? 1 : 1); sub++) {
      const s = stageRooms(doc, rows, si, sub);
      if (!s || !s.cleared.some((c) => c.state !== 'waiting' && c.state !== 'open')) continue;
      const started = s.cleared.filter((c) => c.state !== 'waiting' && c.state !== 'open');
      const notCleared = s.used.filter((u) => !started.some((c) => same(c.room, u)));
      out.push({ stage: si, sub, where: where(doc, { stage: si, sub }), cleared: started.map(clearedText), notCleared: notCleared.map((u) => `${u}: used without its own line clearance`) });
    }
  });
  return out;
}
