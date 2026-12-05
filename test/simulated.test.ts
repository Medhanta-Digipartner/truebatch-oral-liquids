import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../server/app.js';
import { isSimulated } from '../server/demo.js';
import { takesSimulated } from '../server/dispense.js';
import { serverNow, serverNowMs, setServerTime } from '../web/src/clock.js';
import { fakeMaster, fakeSignOn, freshApp, type TestApp } from './helpers.js';

// A simulated plant (MEDHANTA_SIMULATED=1): health says so and gives the server's time; the screens count "now" from it.

let t: TestApp;
let sim: FastifyInstance;
beforeAll(async () => {
  t = await freshApp();
  sim = await buildApp({ sql: t.sql, signOn: fakeSignOn(), master: fakeMaster(), webRoot: '/nonexistent', simulated: true });
});
afterAll(async () => { await sim.close(); await t.close(); });

describe('a simulated plant', () => {
  it('health says simulated, with the server time, only when the option is on', async () => {
    const on = (await sim.inject({ method: 'GET', url: '/api/health' })).json();
    expect(on).toMatchObject({ status: 'ok', simulated: true });
    expect(Number.isNaN(Date.parse(on.serverTime))).toBe(false);
    const off = (await t.app.inject({ method: 'GET', url: '/api/health' })).json();
    expect(off.simulated).toBeUndefined();
    expect(off.serverTime).toMatch(/Z$/);
    expect([isSimulated({ MEDHANTA_SIMULATED: '1' }), isSimulated({ MEDHANTA_SIMULATED: 'yes' }), isSimulated({})]).toEqual([true, false, false]);
  });

  it('P-9: MMS weighings on a simulated balance are taken in a demo or a simulated plant, refused in a real installation', () => {
    expect(takesSimulated(sim)).toBe(true);
    expect(takesSimulated(t.app)).toBe(false);
    expect([{ demo: true, simulated: false }, { demo: false, simulated: true }, { demo: true, simulated: true }, { demo: false, simulated: false }].map(takesSimulated)).toEqual([true, true, true, false]);
  });

  it('the screens\' clock follows the server time; a missing or bad time changes nothing', () => {
    const ahead = Date.now() + 90 * 86_400_000;
    setServerTime(new Date(ahead).toISOString());
    expect(Math.abs(serverNowMs() - ahead)).toBeLessThan(1000);
    setServerTime(undefined);
    setServerTime('not a time');
    expect(Math.abs(serverNow().getTime() - ahead)).toBeLessThan(1000);
    setServerTime(new Date().toISOString());
    expect(Math.abs(serverNowMs() - Date.now())).toBeLessThan(1000);
  });
});
