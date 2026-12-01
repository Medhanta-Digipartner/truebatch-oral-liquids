import type { Block } from './format.js';

// Sieve or mill through a screen; the screen is checked intact before and after (C4).
// Version 1: the screen size was typed on the floor (kept for the masters and batch records made with it).
export const sieveV1: Block = {
  id: 'sieve', version: 1, name: 'Sieve or mill', checker: true,
  instruction: 'Check the screen, sieve or mill the material, and check the screen again.',
  fields: [
    { name: 'machine', label: 'Sifter or mill', kind: 'machine', types: ['sift', 'sieve', 'mill', 'screen'] },
    { name: 'screen', label: 'Screen size', kind: 'text' },
    { name: 'intactBefore', label: 'Screen intact before use', kind: 'yes-no' },
    { name: 'intactAfter', label: 'Screen intact after use', kind: 'yes-no' },
  ],
  settings: [],
  calcs: [
    { name: 'integrity', label: 'Screen integrity', template: 'C4', args: { question: 'Screen intact before and after use', answers: ['$intactBefore', '$intactAfter'], expected: ['yes'] } },
  ],
};

// Version 2 (loop round 5, 1 Dec 2026: "Delump through the 2 mm screen" took a typed "1.0 mm"): the master sets the
// screen size, as the mill and sift blocks of TrueBatch Tablets do; the floor confirms the screen fitted is the one
// shown (C4). A different screen fails the check: the step is not signed without a deviation note.
export const sieve: Block = {
  id: 'sieve', version: 2, name: 'Sieve or mill', checker: true,
  instruction: 'Check that the screen fitted is the one shown and is intact. Sieve or mill the material, then check the screen again.',
  fields: [
    { name: 'machine', label: 'Sifter or mill', kind: 'machine', types: ['sift', 'sieve', 'mill', 'screen'] },
    { name: 'screenOk', label: 'Screen fitted is the size shown', kind: 'yes-no' },
    { name: 'intactBefore', label: 'Screen intact before use', kind: 'yes-no' },
    { name: 'intactAfter', label: 'Screen intact after use', kind: 'yes-no' },
  ],
  settings: [{ name: 'screen', label: 'Screen size (aperture or mesh)', kind: 'text' }],
  calcs: [
    { name: 'screenCheck', label: 'Screen size', template: 'C4', args: { question: 'Screen fitted is the size shown', answers: ['$screenOk'], expected: ['yes'] } },
    { name: 'integrity', label: 'Screen integrity', template: 'C4', args: { question: 'Screen intact before and after use', answers: ['$intactBefore', '$intactAfter'], expected: ['yes'] } },
  ],
};
