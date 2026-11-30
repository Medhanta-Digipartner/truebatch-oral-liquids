import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pdfJson } from './helpers.js';
import { call, freshApp, handLabels, login, proofFor, seedUser, type TestApp } from './helpers.js';
import { ev, small, T0 } from './engine-fixture.js';
import { anotherClearance, openSteps, roomLines, roomNotCleared, roomOfValue, stepLabel, type StepEvent } from '../shared/engine/index.js';
import { findBlock } from '../shared/blocks/index.js';
import { batchRecordDoc } from '../server/batch-record.js';
import { loadBatch, recordInput } from '../server/routes/batches.js';

// Owner decision 30 Nov 2026 (GMP: every room is checked clear before it is used): a stage worked in several rooms has
// one line clearance per room; a single-room stage, and a stage whose clearance started before the rule, run as before.

const clearance = { key: 'clearance', block: { id: 'line-clearance', version: 1 }, checker: true, settings: {} };
const mixStep = (key: string) => ({ key, block: { id: 'mix', version: 1 }, checker: false, settings: {} });
const doc = small([
  { name: 'Granulation', kind: 'preparation', roomTypes: ['Granulation'], machineTypes: ['stirrer'], role: 'Operator', steps: [clearance, mixStep('mix-1'), mixStep('mix-2')] },
]);
const item = (code: string, room: string, type = 'stirrer', area = 'Granulation') => ({ itemId: `eq-${code}`, code, name: code, version: 1, type, room, area });
const roomItem = (code: string) => ({ itemId: `room-${code}`, code, name: `${code} room`, version: 1, type: 'Granulation', room: code, area: 'Granulation' });
const key = (s: string) => { const [stage, sub, step, round] = s.split('.').map(Number) as [number, number, number, number]; return { stage, sub, step, round }; };
const now = new Date(T0.getTime() + 600 * 60_000);
const cleared = (k: string, room: string, eachRoom = true, check = true): StepEvent[] => [
  ev('started', k, { payload: eachRoom ? { eachRoom: true } : {} }), ev('value', k, { payload: { values: { room: roomItem(room) } } }), ev('done', k),
  ...(check ? [ev('checked', k, { person: 2 })] : []),
];
const view = (events: StepEvent[]) => openSteps(doc, events, now);

describe('one line clearance per room (shared/engine/rooms.ts)', () => {
  it('TL-10 the first room as before; another room only once its own clearance is done and checked', () => {
    let events = cleared('0.1.0.1', 'GRN-01', true, false);
    let v = view(events);
    // The first room: as before (the next step opens when the clearance is done).
    expect(v.steps.find((s) => s.id === '0.1.1.1')!.state).toBe('open');
    expect(roomNotCleared(doc, v.steps, key('0.1.1.1'), 'GRN-01')).toBeNull();
    expect(roomNotCleared(doc, v.steps, key('0.1.1.1'), 'GRN-02')).toBe('Room GRN-02 has no line clearance in Granulation. Every room is cleared before it is used: open the stage\'s line clearance, tap "Clear another room", clear GRN-02, and have it checked.');
    // Another room's clearance: the next round of the clearance step, once the last one is signed done.
    expect(anotherClearance(doc, v.steps, v.stages, 0, 1)).toEqual({ key: key('0.1.0.2') });
    events = [...events, ev('checked', '0.1.0.1', { person: 2 }), ...cleared('0.1.0.2', 'GRN-02', true, false)];
    v = view(events);
    expect(stepLabel(doc, key('0.1.0.2'))).toBe('Granulation › Line clearance (room 2)');
    expect(roomNotCleared(doc, v.steps, key('0.1.1.1'), 'GRN-02')).toBe('The line clearance of room GRN-02 is not checked yet. A second person checks it before GRN-02 is used.');
    // A room is cleared once per stage.
    expect(roomNotCleared(doc, v.steps, key('0.1.0.2'), 'GRN-01')).toBe('GRN-01 already has its line clearance in Granulation. Pick the room not cleared yet.');
    events = [...events, ev('checked', '0.1.0.2', { person: 2 })];
    expect(roomNotCleared(doc, view(events).steps, key('0.1.1.1'), 'GRN-02')).toBeNull();
  });

  it('a clearance started before the rule (no eachRoom on its start) runs as before: a batch in progress is never stopped mid-stage', () => {
    const v = view(cleared('0.1.0.1', 'GRN-01', false));
    expect(roomNotCleared(doc, v.steps, key('0.1.1.1'), 'GRN-02')).toBeNull();
  });

  it('a stage closes only when every room\'s clearance is checked; another clearance needs the last one signed and the stage open', () => {
    const mixed = (k: string, code: string) => [ev('started', k), ev('value', k, { payload: { values: { machine: item(code, code === 'STR-01' ? 'GRN-01' : 'GRN-02'), speed: { value: '100', unit: 'rpm' } } } }), ev('done', k)];
    const base = [...cleared('0.1.0.1', 'GRN-01'), ev('started', '0.1.0.2', { payload: { eachRoom: true } })];
    let v = view(base);
    expect(anotherClearance(doc, v.steps, v.stages, 0, 1)).toEqual({ why: 'Finish and sign the line clearance first; then clear the next room.' });
    const all = [...base, ev('value', '0.1.0.2', { payload: { values: { room: roomItem('GRN-02') } } }), ev('done', '0.1.0.2'), ...mixed('0.1.1.1', 'STR-01'), ...mixed('0.1.2.1', 'STR-02')];
    v = view(all);
    expect(v.stages[0]!.closed).toBe(false);
    v = view([...all, ev('checked', '0.1.0.2', { person: 2 })]);
    expect(v.stages[0]!.closed).toBe(true);
    expect(anotherClearance(doc, v.steps, v.stages, 0, 1)).toEqual({ why: 'Granulation is closed: no other room can be cleared for it now.' });
    expect(roomLines(doc, v.steps)).toEqual([{ stage: 0, sub: 1, where: 'Granulation', cleared: ['GRN-01: cleared and checked', 'GRN-02: cleared and checked'], notCleared: [] }]);
  });

  it('QA sees a room used without its own clearance (a stage started before the rule); a balance in a dispensing room is not a room of the stage', () => {
    const events = [...cleared('0.1.0.1', 'GRN-01', false), ev('started', '0.1.1.1'), ev('value', '0.1.1.1', { payload: { values: { machine: item('STR-02', 'GRN-02') } } })];
    expect(roomLines(doc, view(events).steps)).toEqual([{ stage: 0, sub: 1, where: 'Granulation', cleared: ['GRN-01: cleared and checked'], notCleared: ['GRN-02: used without its own line clearance'] }]);
    const balance = findBlock({ id: 'weigh', version: 1 })!.fields.find((f) => f.name === 'balance')!;
    expect(roomOfValue(doc, balance, item('BAL-01', 'DSP-01', 'balance', 'Dispensing'))).toBeUndefined();
    expect(roomOfValue(doc, balance, item('BAL-02', 'GRN-02', 'balance'))).toBe('GRN-02');
  });
});

describe('one line clearance per room, through the API', () => {
  let t: TestApp;
  const cookies: Record<string, string> = {};
  const as = (who: string, method: 'GET' | 'POST', url: string, body?: object) => call(t.app, cookies[who]!, method as 'GET', url, body);
  type Row = { id: string; state: string; contentHash: string; anotherRoom?: string };
  const detail = async (id: number) => (await as('asha', 'GET', `/api/batches/${id}`)).json() as { steps: Row[]; rooms: unknown[] };
  const act = (who: string, id: number, k: string, action: string, body: object = {}) => as(who, 'POST', `/api/batches/${id}/steps/${k}/${action}`, body);
  const sign = async (who: string, id: number, k: string, action: string) =>
    act(who, id, k, action, { proof: proofFor(who), contentHash: (await detail(id)).steps.find((s) => s.id === k)!.contentHash });
  const clear = async (id: number, k: string, room: string) => {
    expect((await act('asha', id, k, 'start')).statusCode).toBe(200);
    const r = await act('asha', id, k, 'record', { values: { room: `room-${room}`, ...handLabels('room', 'room'), previousRemoved: 'yes', clean: 'yes', cleanedOn: '30/11/2026 09:00', cleanedBy: 'A. Cleaner', noOther: 'yes' } });
    expect(r.statusCode, r.body).toBe(200);
    expect((await sign('asha', id, k, 'done')).statusCode).toBe(200);
  };
  const useMixer = (id: number, k: string, eq: string) => act('asha', id, k, 'record', { values: { machine: eq, ...handLabels('machine', 'machine'), speed: '100' } });
  async function issue(d = doc) {
    const res = await as('author', 'POST', '/api/masters', { doc: d });
    const { id } = res.json() as { id: number };
    for (const s of ['in_review', 'approved', 'effective']) await t.owner`update master_versions set state = ${s} where id = ${id}`;
    const b = await as('issuer', 'POST', '/api/batches', { masterVersionId: id, proof: proofFor('issuer') });
    expect(b.statusCode, b.body).toBe(200);
    return (b.json() as { id: number }).id;
  }

  beforeAll(async () => {
    t = await freshApp();
    t.master.products_.push({ itemId: 'p', code: 'P', name: 'P', version: 1, active: true, strength: '1 mg', dosageForm: 'tablet' });
    t.master.materials_.push({ itemId: 'm', code: 'M', name: 'M', version: 1, active: true, category: null, unit: 'kg' });
    t.master.rooms_.push({ itemId: 'room-GRN-02', code: 'GRN-02', name: 'Granulation room 2', version: 1, active: true, area: 'Granulation', grade: 'D' });
    t.master.equipment_.push(
      { itemId: 'eq-str1', code: 'STR-01', name: 'Stirrer 1', version: 1, active: true, kind: 'equipment', type: 'stirrer', room: 'GRN-01' },
      { itemId: 'eq-str2', code: 'STR-02', name: 'Stirrer 2', version: 1, active: true, kind: 'equipment', type: 'stirrer', room: 'GRN-02' },
    );
    const people = { author: ['truebatch_liquids.master.author', 'truebatch_liquids.view'], issuer: ['truebatch_liquids.batch.issue'], asha: ['truebatch_liquids.batch.operate', 'truebatch_liquids.batch.check'], ravi: ['truebatch_liquids.batch.check'] } as const;
    for (const [name, perms] of Object.entries(people)) {
      await seedUser(t.owner, name, [...perms]);
      cookies[name] = (await login(t.app, name)).cookie;
    }
  });
  afterAll(() => t.close());

  it('TL-10 a machine in a room not cleared is refused, naming the room; "Clear another room" clears it; once checked the machine is used; the PDF shows each room', async () => {
    const id = await issue();
    await clear(id, '0.1.0.1', 'GRN-01');
    expect((await act('asha', id, '0.1.1.1', 'start')).statusCode).toBe(200);
    // The first room's machine: as before.
    expect((await useMixer(id, '0.1.1.1', 'eq-str1')).statusCode).toBe(200);
    expect((await sign('asha', id, '0.1.1.1', 'done')).statusCode).toBe(200);
    expect((await act('asha', id, '0.1.2.1', 'start')).statusCode).toBe(200);
    const refused = await useMixer(id, '0.1.2.1', 'eq-str2');
    expect(refused.statusCode).toBe(400);
    expect(refused.json().problems).toContain('Room GRN-02 has no line clearance in Granulation. Every room is cleared before it is used: open the stage\'s line clearance, tap "Clear another room", clear GRN-02, and have it checked.');
    // The clearance offers the next room.
    expect((await detail(id)).steps.find((s) => s.id === '0.1.0.1')!.anotherRoom).toBe('0.1.0.2');
    await clear(id, '0.1.0.2', 'GRN-02');
    expect((await useMixer(id, '0.1.2.1', 'eq-str2')).json().problems).toContain('The line clearance of room GRN-02 is not checked yet. A second person checks it before GRN-02 is used.');
    expect((await sign('ravi', id, '0.1.0.2', 'check')).statusCode).toBe(200);
    expect((await useMixer(id, '0.1.2.1', 'eq-str2')).statusCode).toBe(200);
    // A room is cleared once: a third clearance of GRN-01 is refused.
    expect((await act('asha', id, '0.1.0.3', 'start')).statusCode).toBe(200);
    const twice = await act('asha', id, '0.1.0.3', 'record', { values: { room: 'room-GRN-01', ...handLabels('room', 'room') } });
    expect(twice.json().problems).toContain('GRN-01 already has its line clearance in Granulation. Pick the room not cleared yet.');
    // Only the next round may start, and not twice at once.
    expect((await act('asha', id, '0.1.0.5', 'start')).statusCode).toBe(409);
    expect((await detail(id)).rooms).toEqual([{ stage: 0, sub: 1, where: 'Granulation', cleared: ['GRN-01: cleared, not checked yet', 'GRN-02: cleared and checked', 'room not recorded: line clearance not finished'], notCleared: [] }]);
    const pdf = pdfJson(batchRecordDoc(await recordInput(t.sql, (await loadBatch(t.sql, id))!), 'VIEWER').content);
    expect(pdf).toContain('Line clearance per room: GRN-01: cleared, not checked yet · GRN-02: cleared and checked');
    expect(pdf).toContain('1.1 Line clearance · room GRN-02');
  });

  it('a single-room stage runs as before: no other room is offered', async () => {
    const one = small([{ name: 'Granulation', kind: 'preparation', roomTypes: ['GRN-01'], machineTypes: ['stirrer'], role: 'Operator', steps: [clearance, mixStep('mix-1')] }]);
    const id = await issue(one);
    await clear(id, '0.1.0.1', 'GRN-01');
    expect((await detail(id)).steps.find((s) => s.id === '0.1.0.1')!.anotherRoom).toBeUndefined();
    expect((await act('asha', id, '0.1.0.2', 'start')).json().problems).toEqual(['Granulation is worked in one room only: its line clearance is done once.']);
    expect((await act('asha', id, '0.1.1.1', 'start')).statusCode).toBe(200);
    expect((await useMixer(id, '0.1.1.1', 'eq-str1')).statusCode).toBe(200);
  });

  it('a batch whose clearance was started before the release keeps working mid-stage', async () => {
    const id = await issue();
    await clear(id, '0.1.0.1', 'GRN-01');
    // As if the clearance had been started by the version before the rule (step events are insert-only: the test
    // writes the old batch the way the version before wrote it).
    await t.owner.unsafe('alter table step_events disable trigger user');
    await t.owner`update step_events set payload = payload - 'eachRoom' where batch_id = ${id} and kind = 'started'`;
    await t.owner.unsafe('alter table step_events enable trigger user');
    expect((await act('asha', id, '0.1.1.1', 'start')).statusCode).toBe(200);
    expect((await useMixer(id, '0.1.1.1', 'eq-str2')).statusCode).toBe(200);
    expect((await detail(id)).rooms).toEqual([{ stage: 0, sub: 1, where: 'Granulation', cleared: ['GRN-01: cleared, not checked yet'], notCleared: ['GRN-02: used without its own line clearance'] }]);
  });
});
