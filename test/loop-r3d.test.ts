import { describe, expect, it } from 'vitest';
import { findBlock } from '../shared/blocks/index.js';
import { inCalcOrder } from '../server/batch-record.js';

// Loop round 3 (found by Capsules, 1 Dec 2026): display.
describe('loop round 3 (from Capsules): display', () => {
  it('results in the PDF in the order of the block, whatever order the record keeps them in', () => {
    const block = findBlock({ id: 'weigh', version: 1 })!;
    const names = block.calcs.map((c) => c.name);
    expect(inCalcOrder(block, Object.fromEntries([...names].reverse().map((n) => [n, n]))).map(([n]) => n)).toEqual(names);
    // A result that is not a calculation (the target) keeps its place.
    expect(inCalcOrder(block, { netCheck: 1, target: 2, net: 3 }).map(([n]) => n)).toEqual(['net', 'target', 'netCheck']);
  });
});
