import type { Block } from './format.js';

// Packing (loop round 2, 1 Dec 2026: blister trays and lidding foil issued 6,650, packs 6,560, and MMS booked all 6,650
// as used): what is left unused of a packing material that is not printed is counted back at the end and goes back to
// stores, as a printed material's reconciliation returns it. material_use_v1 gives MMS the quantity issued less this
// count, once this step is signed done. A printed material is reconciled instead (printed-reconciliation).
export const packMaterialReturn: Block = {
  id: 'pack-material-return', version: 1, name: 'Count back a packing material', checker: true, packing: true, title: 'Count back {material}',
  instruction: 'Count or weigh what is left unused and undamaged of this material and send it back to stores. Give 0 if none is left.',
  fields: [
    { name: 'returned', label: 'Returned to stores unused', kind: 'number', unit: '$unit' },
  ],
  settings: [
    { name: 'material', label: 'Packing material', kind: 'material' },
    { name: 'unit', label: 'Unit', kind: 'text' },
    { name: 'issued', label: 'Quantity issued', kind: 'quantity' },
  ],
  calcs: [
    { name: 'used', label: 'Used (issued less returned)', template: 'T1', args: { a: '$issued', b: '$returned', names: ['quantity issued', 'quantity returned'], asWritten: true } },
  ],
};
