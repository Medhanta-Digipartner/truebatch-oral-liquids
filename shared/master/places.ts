/**
 * The master against master data's machines and rooms (TL-11): a step that records a machine is offered on the floor
 * only the machines of its type standing in a room its stage allows (balances also in the master's dispensing rooms),
 * shared/engine/picks.ts. When no machine of master data fits, the floor's picker would be empty: the master check
 * warns while the master is written. A warning, not an error: master data changes (a machine is moved or added) without
 * a new master version, and the floor checks it again.
 */
import { findBlock } from '../blocks/index.js';
import { dispensingRooms, fitsType, isBalance, machineRefusal, type PickMachine, type PickRoom } from '../engine/picks.js';
import { weighedLine } from '../engine/dispense.js';
import { perBatch } from '../engine/values.js';
import { Dec } from '../templates/index.js';
import type { Problem } from './checks.js';
import type { MasterDoc } from './schema.js';

/** A balance's readability and its unit (g or kg) from master data (core instrument_v1, D-166); null where not given. */
export interface BalanceFigures { readability?: string | number | null; weightUnit?: string | null }
export interface PlaceData { equipment: readonly (PickMachine & BalanceFigures & { active?: boolean })[]; rooms: readonly (PickRoom & { active?: boolean })[] }

export function placeChecks(doc: MasterDoc, md: PlaceData): Problem[] {
  const out: Problem[] = [];
  const machines = md.equipment.filter((m) => m.active !== false);
  const rooms = md.rooms.filter((r) => r.active !== false);
  const dispensing = dispensingRooms(doc, rooms);
  doc.stages.forEach((s, si) => s.steps.forEach((t, ti) => {
    const block = findBlock(t.block);
    for (const f of block?.fields ?? []) {
      if (f.kind !== 'machine' || f.optional) continue;
      if (machines.some((m) => machineRefusal(s, f, m, rooms, dispensing) === null)) continue;
      // The machines of the right type, wherever they stand: the author sees where they are.
      const typed = machines.filter((m) => machineRefusal({ ...s, roomTypes: [], machineTypes: [] }, f, m, rooms) === null);
      const where = typed.slice(0, 3).map((m) => `${m.code} stands in ${m.room ?? 'no room'}`).join('; ') + (typed.length > 3 ? `; and ${typed.length - 3} more` : '');
      const allowed = [...s.roomTypes, ...(isBalance(f) ? dispensing : [])].join(', ');
      const what = f.label.toLowerCase();
      out.push({ level: 'warning', path: `stages[${si}].steps[${ti}]`, rule: 'TL-11', message: !typed.length
        ? `Master data has no ${what} (no machine of its type): the floor could not record this step. Engineering adds it in master data`
        : s.machineTypes.length && !typed.some((m) => s.machineTypes.some((x) => x.toLowerCase() === (m.type ?? '').toLowerCase())) && !isBalance(f)
          ? `No ${what} is offered on the floor: the stage allows only the machine types ${s.machineTypes.join(', ')}. Add its type to the stage's machine types (${where})`
          : `No ${what} stands in a room this stage allows (${allowed}): ${where}. Allow its room in the stage settings, or engineering moves it in master data` });
    }
  }));
  out.push(...balanceChecks(doc, machines, dispensing));
  return out;
}

/**
 * Round 4 (API TA260015: MMS refused every booth of an approved master; every edition): the balance fineness check
 * alone, for the server: an error (balanceChecks) when no balance in the master's dispensing rooms can weigh a line.
 * The check answer, "Send for review" and approval refuse it (server/routes/masters.ts); a batch of an effective
 * master still issues (master data may have changed since), and MMS checks the booth again at weighing.
 */
export function finenessChecks(doc: MasterDoc, md: PlaceData): Problem[] {
  return balanceChecks(doc, md.equipment.filter((m) => m.active !== false), dispensingRooms(doc, md.rooms.filter((r) => r.active !== false)));
}

/** A balance's readability in g; null when master data does not give it. */
export function readabilityG(m: BalanceFigures): Dec | null {
  const r = m.readability === null || m.readability === undefined || m.readability === '' ? null : new Dec(String(m.readability));
  if (!r || !r.isPositive() || r.isZero()) return null;
  const u = (m.weightUnit ?? '').trim().toLowerCase();
  return u === 'kg' ? r.times(1000) : u === 'g' ? r : u === 'mg' ? r.div(1000) : null;
}
const gText = (g: Dec) => `${Number(g.toPrecision(3))} g`;

/**
 * Round 3 Liquids (TL260014, the gap behind bug 12): a weighing whose tolerance needs a finer balance than any balance
 * of the master's dispensing rooms. MMS weighs a line only on a booth of those rooms whose balance reads to a tenth of
 * the tolerance or finer (± 0.5 % of 10 g = ± 0.05 g needs 0.005 g): the master check says so while the master is
 * written. Balances without a readability in master data are not judged (no warning while one of them stands there).
 * The nominal batch quantity of the line is used (an assay-adjusted target differs by a few per cent). A warning, as
 * TL-11: master data changes (a finer balance is added) without a new master version, and MMS checks it again.
 */
export function balanceChecks(doc: MasterDoc, machines: readonly (PickMachine & BalanceFigures)[], dispensing: readonly string[]): Problem[] {
  const out: Problem[] = [];
  const there = machines.filter((m) => dispensing.some((r) => r.toLowerCase() === (m.room ?? '').toLowerCase()));
  doc.stages.forEach((s, si) => s.steps.forEach((t, ti) => {
    const f = findBlock(t.block)?.fields.find((x) => x.kind === 'machine' && isBalance(x));
    const line = f && weighedLine(doc, t);
    const tol = typeof t.settings.tolerance === 'string' && /^\d+(\.\d+)?$/.test(t.settings.tolerance.trim()) ? new Dec(t.settings.tolerance.trim()) : null;
    if (!f || !line || !tol || tol.isZero()) return;
    const q = perBatch(line.mg, doc);
    if (!q.ok || q.unit !== 'kg') return;
    const bandG = new Dec(q.value).times(1000).times(tol).div(100);
    const need = bandG.div(10);
    const balances = there.filter((m) => fitsType(f, m));
    const known = balances.map((m) => ({ m, r: readabilityG(m) }));
    if (!balances.length || known.some((k) => !k.r)) return;
    if (known.some((k) => k.r!.lte(need))) return;
    const finest = known.reduce((a, b) => (b.r!.lt(a.r!) ? b : a));
    out.push({ level: 'error', path: `stages[${si}].steps[${ti}]`, rule: 'TL-11', message: `Formula line ${doc.formula.indexOf(line) + 1}, ${line.code} ${line.name}: ± ${tol.toString()} % of ${gText(bandG.times(100).div(tol))} is ± ${gText(bandG)}, which needs a balance reading to ${gText(need)} or finer (a tenth of the tolerance); the finest balance in the master's dispensing rooms (${dispensing.join(', ')}) is ${finest.m.code}, reading to ${gText(finest.r!)}. MMS would refuse every booth for this line: widen the tolerance, or engineering puts a finer balance in a dispensing room (master data).` });
  }));
  return out;
}
