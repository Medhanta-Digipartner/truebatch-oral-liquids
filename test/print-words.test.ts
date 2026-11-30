// Loop round 2 (1 Dec 2026): words of the printed record (server/pdf.ts printWords).
import { describe, expect, it } from 'vitest';
import { printWords } from '../server/pdf.js';

describe('printed record words', () => {
  it('a pH reads "pH 2.3", never "pH: 2.3 pH"; a range "pH 9.0 to 9.6"', () => {
    expect(printWords('pH: 2.3 pH')).toBe('pH 2.3');
    expect(printWords('pH: 9.3 pH (limit 9.0 to 9.6 pH)')).toBe('pH 9.3 (limit pH 9.0 to 9.6)');
    expect(printWords('9.3 pH; limit 9.0 to 9.6 pH')).toBe('pH 9.3; limit pH 9.0 to 9.6');
  });
  it('a count of one is singular ("Rejects: closure: 1 unit"); other counts unchanged', () => {
    expect(printWords('Rejects: closure: 1 units')).toBe('Rejects: closure: 1 unit');
    expect(printWords('11 units, 0.1 units, 21 units')).toBe('11 units, 0.1 units, 21 units');
  });
});
