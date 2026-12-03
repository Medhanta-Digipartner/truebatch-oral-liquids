import { describe, expect, it } from 'vitest';
import { Dec } from '../shared/templates/index.js';
import { groupedNumbers, withoutVerdict } from '../shared/engine/plain.js';
import { lotLeftRefusal } from '../shared/engine/stock.js';
import { lineName, type MasterDoc } from '../shared/master/schema.js';
import { lineWords, withItemNames } from '../shared/master/refs.js';
import { describeMaster } from '../web/src/designer/describe.js';
import { tablet as fixture } from './engine-fixture.js';

// Screen round end (3 Dec 2026, port of TrueBatch Tablets): D9 (worked lines without thousands separators), D10 (a lot
// refusal in the lot's unit, not the field's), D11 (a line removed before D8 named by its key), D12 (the same material
// on two lines listed twice alike) and the plain view's "dispensing rooms" for one room.

describe('D9: worked lines group whole numbers as the pages do', () => {
  it('"50.0 mg × 25000 units" reads "25,000 units"; decimals, codes, lots and dates stay', () => {
    expect(withoutVerdict('50.0 mg × 25000 units = 1250.000 g')).toBe('50.0 mg × 25,000 units = 1250.000 g');
    expect(groupedNumbers('1234567 units; 123456 nos')).toBe('12,34,567 units; 1,23,456 nos');
    expect(groupedNumbers('12500.000 g; TB260030; RM-30001; lot 240015; batch 260030; 2026-12-03; 1234 units'))
      .toBe('12500.000 g; TB260030; RM-30001; lot 240015; batch 260030; 2026-12-03; 1234 units');
  });
});

describe('D10: a lot refusal says the quantities in the unit of the field typed', () => {
  const had = (l: string, o: Partial<{ stock: Dec; used: Dec; others: Dec; all: Dec | null }> = {}) =>
    ({ left: new Dec(l), stock: new Dec(l), used: new Dec(0), others: new Dec(0), all: null, ...o });
  it('0.25 kg available of a lot, the field in g: "250 g ... Take at most 250 g"', () => {
    expect(lotLeftRefusal('P26-0001', had('0.25'), 'kg', { value: '300', unit: 'g' }, { value: '300', unit: 'g' }, 'This product'))
      .toBe('Lot P26-0001 has 250 g available in MMS (250 g in stock less 0 g already used in This product): 300 g cannot be taken from it. Take at most 250 g, or another lot.');
  });
  it('the other products\' use in the field\'s unit too; a return counted back may be typed on top', () => {
    expect(lotLeftRefusal('P26-0002', had('0.25', { stock: new Dec('1'), used: new Dec('0.5'), others: new Dec('0.25') }), 'kg', { value: '400', unit: 'g' }, { value: '300', unit: 'g' }, 'This product'))
      .toBe('Lot P26-0002 has 250 g available in MMS (1000 g in stock less 500 g already used in This product and 250 g in the other TrueBatch products): 300 g cannot be taken from it. Take at most 350 g, or another lot.');
  });
  it('a count keeps master data\'s count name; a field of another kind keeps the lot\'s unit', () => {
    expect(lotLeftRefusal('CTN-1', had('1000'), 'nos', { value: '1200', unit: 'units' }, { value: '1200', unit: 'units' }, 'This product'))
      .toBe('Lot CTN-1 has 1000 nos available in MMS (1000 nos in stock less 0 nos already used in This product): 1200 nos cannot be taken from it. Take at most 1000 nos, or another lot.');
    expect(lotLeftRefusal('FOIL-1', had('2'), 'kg', { value: '30', unit: 'm' }, { value: '30', unit: 'm' }, 'This product'))
      .toMatch(/^Lot FOIL-1 has 2 kg available in MMS .*Take at most 2 kg, or another lot\.$/);
  });
});

describe('D11: a line removed before the names were kept is named from master data', () => {
  it('by the item code its key was made from; the key only when no item matches', () => {
    const d = fixture();
    const st = d.stages.flatMap((s) => s.steps).find((t) => Object.values(t.settings).some((v) => typeof v === 'object' && v !== null && 'formula' in v))!;
    const name = Object.entries(st.settings).find(([, v]) => typeof v === 'object' && v !== null && 'formula' in v)![0];
    st.settings = { ...st.settings, [name]: { formula: 'api-bcl' } };
    expect(lineWords(d, 'api-bcl')).toBe('api-bcl (removed)');
    const named = withItemNames(d, [{ code: 'API-BCL', name: 'Bicalutamide' }]);
    expect(lineWords(named, 'api-bcl')).toBe('Bicalutamide (removed)');
    expect(lineWords(withItemNames(d, []), 'api-bcl')).toBe('api-bcl (removed)');
    const kept = { ...d, removed: { 'line:api-bcl': 'Bicalutamide BP' } } as MasterDoc;
    expect(lineWords(withItemNames(kept, [{ code: 'API-BCL', name: 'Bicalutamide' }]), 'api-bcl')).toBe('Bicalutamide BP (removed)');
    const t = fixture();
    expect(withItemNames(t, [{ code: 'API-BCL', name: 'Bicalutamide' }])).toBe(t);
  });
});

describe('D12: the same material on two lines says which one', () => {
  it('lists and messages name the place or layer; a line alone keeps its name', () => {
    const d = fixture();
    const one = d.formula[d.formula.length - 1]!;
    const other = { place: 'intragranular' as const };
    d.formula = [...d.formula, { ...one, key: `${one.key}-2`, ...other }];
    expect(lineWords(d, `${one.key}-2`)).toMatch(new RegExp(`^${one.name.replace(/[()]/g, '.')} \\(.+\\)$`));
    expect(lineName(d, one)).not.toBe(lineName(d, d.formula.at(-1)!));
    expect(lineWords(d, d.formula[0]!.key)).toBe(d.formula[0]!.name);
  });
});

describe('Plain view: one room is a room', () => {
  it('"the dispensing room RM-301" for one; "rooms" for more', () => {
    const one = fixture();
    one.header = { ...one.header, dispensingRooms: ['RM-301'] };
    const two = fixture();
    two.header = { ...two.header, dispensingRooms: ['RM-301', 'RM-302'] };
    const text = (d: MasterDoc) => describeMaster(d).flatMap((s) => s.lines.map((l) => l.text)).join('\n');
    expect(text(one)).toContain('Weighed in the dispensing room RM-301.');
    expect(text(two)).toContain('Weighed in the dispensing rooms RM-301, RM-302.');
  });
});
