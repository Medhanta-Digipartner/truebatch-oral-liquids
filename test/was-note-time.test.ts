// Loop round 5 (1 Dec 2026, Injectables D15, every edition): the "was" note of a value changed while out of limits
// printed raw UTC time stamps ("2026-12-01T04:46:30Z − 2026-12-01T04:46:29Z = 0 min"); it says plant time.
import { describe, expect, it } from 'vitest';
import { outOfLimitsThen } from '../shared/engine/index.js';

describe('the "was" note of a changed value says its times in plant time', () => {
  it('a time worked from two time stamps prints them as plant time, never raw UTC', () => {
    const out = ['Filtration time: 2026-12-01T04:46:30Z − 2026-12-01T04:46:29Z = 0 min: OUT OF LIMITS (below the lower limit)'];
    expect(outOfLimitsThen(out, true)).toBe('Filtration time: 1 Dec 2026, 10:16 IST − 1 Dec 2026, 10:16 IST = 0 min: OUT OF LIMITS (below the lower limit)');
    expect(outOfLimitsThen(['Gross: 1.500 kg: OUT OF LIMITS', 'Net: 1.2 kg: OUT OF LIMITS'])).toBe('Gross: 1.500 kg: OUT OF LIMITS; Net: 1.2 kg: OUT OF LIMITS');
  });
});
