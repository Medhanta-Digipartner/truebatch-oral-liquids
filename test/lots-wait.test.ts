import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect, type Sql } from '../server/db.js';
import { links } from '../server/links.js';
import { TEST_DATABASE_URL } from './helpers.js';

// Screen round 2 Dec 2026 (D4: a packing-material lot pick list took 5-10 s): the other TrueBatch products' use of the
// lots is read once per product for all the lots, the products at the same time; the pick list waits a short time and
// leaves a slower product out (as a product whose link is down), an issue waits for every product.

let owner: Sql;
const S = `t_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
const FAST = `${S}_fast`;
const SLOW = `${S}_slow`;

beforeAll(async () => {
  owner = connect(TEST_DATABASE_URL);
  await owner.unsafe(`
    create schema ${FAST};
    create table ${FAST}.material_use_v1 (batch_number text, lot_number text, quantity numeric, unit text, from_mms boolean);
    insert into ${FAST}.material_use_v1 values ('TP1', 'LOT-A', 10, 'm', false), ('TP1', 'lot-b', 4, 'm', false), ('TP2', 'LOT-B', 1, 'm', true), ('TP3', 'LOT-C', 7, 'm', false);
    create schema ${SLOW};
    create table ${SLOW}.uses (batch_number text, lot_number text, quantity numeric, unit text);
    insert into ${SLOW}.uses values ('TC1', 'LOT-A', 2, 'm');
    create view ${SLOW}.material_use_v1 as select u.* from ${SLOW}.uses u, lateral (select pg_sleep(1.5)) z;`);
});
afterAll(async () => {
  await owner.unsafe(`drop schema if exists ${FAST} cascade; drop schema if exists ${SLOW} cascade`);
  await owner.end();
});

describe('the other products\' use of lots (D4)', () => {
  it('reads all the lots at once per product; the pick list does not wait for a slow product', async () => {
    const l = links({}, {}, [{ product: 'truebatch_packing', sql: owner, schema: FAST }, { product: 'truebatch_api', sql: owner, schema: SLOW }]);
    const all = await l.siblings.usesOf(['LOT-A', 'LOT-B']);
    expect(all.off).toEqual([]);
    expect(all.uses.map((u) => [u.product, u.lotNumber.toUpperCase(), u.quantity]).sort()).toEqual([
      ['truebatch_api', 'LOT-A', '2'], ['truebatch_packing', 'LOT-A', '10'], ['truebatch_packing', 'LOT-B', '4']]);
    const t0 = Date.now();
    const quick = await l.siblings.usesOf(['LOT-A', 'LOT-B'], 300);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(quick.off).toEqual(['truebatch_api']);
    expect(quick.uses.map((u) => u.product)).toEqual(['truebatch_packing', 'truebatch_packing']);
  });
});
