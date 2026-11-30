import { describe, expect, it } from 'vitest';
import { findBlock } from '../shared/blocks/index.js';
import { labAsked, limitSetting } from '../shared/engine/lims.js';

// Loop round 1 (30 Nov 2026): a bulk test whose master limits only pH and assay asks QC for those two, not all six.
describe('a lab request asks only the in-process tests the master asks for', () => {
  const block = findBlock({ id: 'bulk-test', version: 1 })!;
  const ip = block.fields.filter((f) => f.qc === 'in_process').map((f) => f.name);
  const settings = { phLimit: { min: '4.0', max: '5.0' }, assayLimit: { min: '98', max: '102' } };
  it('an optional test with a fixed unit goes to QC only when the master sets its limit', () => {
    expect(limitSetting(block.fields.find((f) => f.name === 'ph')!, block.calcs)).toBe('phLimit');
    expect(ip.filter((n) => labAsked(block, n, settings))).toEqual(['ph', 'assay']);
    expect(ip.filter((n) => labAsked(block, n, {}))).toEqual([]);
  });
  it('a test whose unit the master names, or a required one, is asked as before', () => {
    const lab = findBlock({ id: 'lab-tests', version: 1 });
    if (lab) for (const f of lab.fields.filter((x) => x.qc === 'in_process')) expect(labAsked(lab, f.name, {})).toBe(true);
  });
});
