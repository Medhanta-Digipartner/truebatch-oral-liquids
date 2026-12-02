# TrueBatch Oral Liquids rules

The 21 TrueBatch Oral Liquids rules (TL-15 and TL-16, compression and punches, are tablets only and left unused). Each is checked once, in the app. Each test that proves a rule starts its name with the rule
ID, e.g. `TL-08 the person who performed a step cannot check it`. `npm run traceability` prints the rule-to-test list;
CI (`npm run traceability -- --check`) fails when a rule has no test, unless its feature comes later (marked
"later" in the Tests column, with the feature it waits for).

Clauses: the binding clauses each rule rests on (US: 21 CFR 211 and Part 11; EU: EudraLex Vol 4 Part I chapters C2, C4, C5 and Annexes A11, A16; A9: Annex 9, liquids; IN: Revised Schedule M Part I (SCHM) and Part IX oral liquids (SCHM-IX); docs: the liquids minimum register), checked against the official texts when the minimum register was made. QA should confirm them before validation.

| Rule | Requirement | Clauses | Tests |
|------|-------------|---------|-------|
| TL-01 | A master is complete before it can be approved: as tablets, plus the liquid batch (L or kg with its density at a stated temperature; a dry syrup in kg with its fill weight and reconstituted volume), the label claim per mL, dose volume, drop, container or g and what it is of, the mixing steps with their limits, and the bulk hold time | US 211.186(a),(b) incl. (b)(2); 211.101(a); 211.110(a); EU C4 4.17, 4.18; A9 8, 9; IN SCHM 17.3.6.1, 17.3.6.2(a)-(k); SCHM-IX 4.3, 4.5 | `test/master-checks.test.ts` |
| TL-02 | A master is checked by a second person and approved by QA; one effective version; a new version needs a change control number | US 211.186(a); 211.100(a); 211.68(b); EU C4 4.3; A11 10; IN SCHM 17.2.4; 8.3; 17.3.6.1 | `test/master-review.test.ts`, `test/links.test.ts` (QMS change control) |
| TL-03 | A batch is issued from the effective master, with a unique number never reused | US 211.188(a); 211.186(a); EU C4 4.2, 4.20 (lead-in); IN SCHM 17.3.8.1; 17.3.10.8-17.3.10.11; 14.32 (new number for rework) | `test/batches.test.ts` |
| TL-04 | Entries are saved at once, with the person and the server time; late entries need a reason | US 211.100(b); 211.188(b)(1); 11.10(e); EU C4 4.8, 4.20(b); A11 12.4; IN SCHM 17.2.7; 17.3.8.3 (lead-in, (c)); 20.4 (omissions) | `test/batches.test.ts`, `test/release.test.ts` |
| TL-05 | TrueBatch keeps its own audit trail | US 11.10(e); EU A11 9, 12.4; IN SCHM 20.4; 17.2.8 ("record of changes and deletions") | `test/batches.test.ts` |
| TL-06 | A correction keeps the original value and its reason, and reaches the steps that used it; nothing is deleted | US 11.10(e); 211.180(a); EU C4 4.9, 4.11; A11 9; IN SCHM 17.2.6, 17.2.7 (retention: expiry + 1 year) | `test/engine.test.ts`, `test/batches.test.ts` |
| TL-07 | E-signatures carry the name, time and meaning, linked to what was signed | US 11.50(a),(b); 11.70; 11.200(a); 211.186(a); 211.188(a); EU A11 14; C4 4.20(h),(i); IN SCHM 17.3.8.3 ("dated and signed"); 17.2.8 | `test/batches.test.ts` |
| TL-08 | Significant steps have a second-person check; the checker is not the performer | US 211.188(b)(11); 211.101(c),(d); 211.103; 211.68(c); EU C4 4.20(c); C5 5.38; A11 6; IN SCHM 14.19; 17.2.8 ("critical data independently checked"); 17.3.8.3(e); 20.6 | `test/engine.test.ts`, `test/batches.test.ts`, `test/master-checks.test.ts`, `test/mywork.test.ts` |
| TL-09 | Steps are done in order; a departure needs a deviation note | US 211.100(b); 11.10(f); EU C5 5.15; C4 4.20(h); IN SCHM 18.2.2; 17.3.8.3(k) | `test/engine.test.ts` |
| TL-10 | Line clearance before each stage, and of each room a stage uses before it is used (owner, 30 Nov 2026) | US 211.67(b)(6); 211.100(a); EU C4 4.18(c); C5 5.40, 5.14; IN SCHM 17.3.8.2; 18.4.1; 18.4.7 | `test/master-checks.test.ts`, `test/engine.test.ts`, `test/designer.test.ts`, `test/links.test.ts` (cleaning facts from the Logbook; typed from the label without it), `test/room-clearance.test.ts` (one line clearance per room) |
| TL-11 | Equipment and rooms are fit for use | US 211.67; 211.68(a); 211.105(b); 211.160(b)(4); 211.188(b)(2); 211.42(c); EU C4 4.20(e); C5 5.9, 5.12; IN SCHM 18.4.3, 18.4.4, 18.4.9; 18.2.4; 17.3.6.2(e) | `test/batches.test.ts` (master data), `test/picks.test.ts` (the machines offered: balances of the master's dispensing rooms, lines in the stage's rooms), `test/master-checks.test.ts` (a stage names its rooms), `test/links.test.ts` (Logbook status; the label questions without it) |
| TL-12 | Only released, in-date lots are used | US 211.84(a); 211.86; 211.87; 211.101(c)(1); EU C5 5.34; IN SCHM 14.14, 14.16, 14.17 | `test/links.test.ts` (MMS lot status, material and dates; the label without it), `test/lims.test.ts` (a lot typed by hand: its CoA from LIMS) |
| TL-13 | The dispensing target comes from the master, adjusted by assay and LOD | US 211.101(a),(b),(d); 211.188(b)(3),(4); EU C5 5.37, 5.39; C4 4.20(d), 4.8; IN SCHM 14.18, 14.20; 17.3.8.3(f); 7 (recalls) | `test/engine.test.ts`, `test/master-checks.test.ts` |
| TL-14 | In-process checks against the master's limits (dissolved and clear, pH, density, viscosity, appearance, bulk assay, particle or droplet size, a dry syrup blend's LOD); a bulk sample for QC is a QA hold; out of limits needs a deviation note | US 211.110(a)-(c) incl. (a)(3),(5),(6); 211.188(b)(5),(10); 211.192; EU C4 4.18(d),(e), 4.20(f); C5 5.43; IN SCHM 17.3.6.2(g),(h); 17.3.8.3(i); 18.4.2; 19.7.5; SCHM-IX 4.3 | `test/engine.test.ts`, `test/liquid-blocks.test.ts`, `e2e/floor.spec.ts`, `test/lims.test.ts` (the bulk test's figures and blend uniformity picked from LIMS for the step's own lab request) |
| TL-17 | Hold times run on the server clock; an overrun needs a deviation note. The bulk hold runs from the end of manufacturing to the end of filling: TrueBatch Oral Liquids publishes when the bulk was ready and its hold, Liquids Packing refuses an issue after it and needs a deviation note for filling after it | US 211.111; EU C4 4.18(f); C5 5.41; A9 9; IN SCHM 17.3.6.2(k); 17.3.8.3(h); 18.4.4; SCHM-IX 4.5 | `test/engine.test.ts`, `test/batches.test.ts`, `test/links.test.ts` (bulk_ready_at, bulk_hold_hours) |
| TL-18 | Yield is calculated and verified, by volume or weight (the bulk in L by its level or by net weight ÷ density, a dry syrup in kg); out of limits blocks release | US 211.103; 211.186(b)(7); 211.188(b)(7); 211.192; EU C4 4.17(d), 4.20(g); C5 5.44; IN SCHM 17.3.6.2(d); 17.3.8.3(j); 18.2.3; 18.4.6 | `test/engine.test.ts`, `test/release.test.ts`, `test/liquid-blocks.test.ts`, `test/links.test.ts` (batch_fact_v1) |
| TL-19 | Rework only as a new batch issued from an approved master | US 211.115(a),(b); EU C5 5.67, 5.68, 5.69; C4 4.20(d); IN SCHM 14.32, 14.33, 14.34; 17.3.8.3(f) | `test/batches.test.ts` |
| TL-20 | The record is complete before production signs | US 211.188(b); EU C4 4.20(i); IN SCHM 17.3.8.3 (lead-in, (d)); 18.5.12 | `test/release.test.ts`, `test/batches.test.ts` |
| TL-21 | QC approval, then QA review and release or rejection by e-signature (of the bulk for filling; the finished pack is released in packing); QC's sign confirms microbial limits and preservative content where the specification has them; all changes and deviations shown; release blocked until linked deviations are closed and every note without a number is closed here or sent to Deviations (owner, 20 Nov 2026) | US 211.22(a); 211.192; 211.165(a),(b); 211.113(a); EU C4 4.27; A9 Principle; A11 9, 15 (only if certifying here); IN SCHM 1 PQS (i); 11.3.6-11.3.9; 18.5.12; 19.8.1; SCHM-IX 1 | `test/release.test.ts`, `test/batches.test.ts`, `test/links.test.ts` (Deviations status; a note without a number closed here or sent), `e2e/release.spec.ts` (Close here), `test/packing.test.ts` and `test/packing-api.test.ts` (packing: QC before QA), `test/lims.test.ts` (QC approval with the batch's CoA from LIMS) |
| TL-22 | A complete copy (PDF) with its signatures and changes | US 11.10(b); 211.180(c); EU A11 8.1, 8.2; C4 4.27; IN SCHM 17.2.8 ("readily available") | `test/batches.test.ts`, `e2e/release.spec.ts` |
| TL-23 | A step that names a training is signed (performed or checked) only by a person Recruitment shows trained in it; while Recruitment cannot be reached the signer confirms it and QA sees it | US 211.25(a); 11.10(i); EU C2 2.11 | `test/training.test.ts`, `e2e/floor.spec.ts` |

## Packing rules (TrueBatch Oral Liquids Packing)

The 10 packing rules of the liquids minimum register, section E (TL-P1 to TL-P9 from tablets, P1-P4 and P6 adapted, and
TL-P10 filling; filling happens in packing: "TrueBatch Oral Liquids Packing", a separate product with the shared engine). Each uses the mechanisms of the rules above: the master and its
check (TL-01, TL-02), issue (TL-03), entries, signatures and second-person checks (TL-04 to TL-08), deviation notes
(TL-09), in-process checks and periodic checks (TL-14), reconciliation that blocks release (TL-18) and QA
release (TL-21, TL-22), which apply to the packing record unchanged (QC approves it, then QA releases it). The tests
name the packing rule; the tests of the shared rules cover the packing record through the same engine and routes.

| Rule | Requirement | Clauses | Tests |
|------|-------------|---------|-------|
| TL-P1 | A packing master per product, container and size (and destination): the bottle, closure, measuring device and fill (nominal fill + excess, or a dry syrup's fill weight), its packing materials with codes, where the batch number, dates and MRP are printed, line clearance before and after, and IPCs with limits | US 211.186(b) incl. (b)(8); EU C4 4.19; A9 8; IN SCHM 17.3.7; SCHM-IX 4.3, 4.4 | `test/packing.test.ts` |
| TL-P2 | A packing record per packing batch, linked to the RELEASED bulk batch, issued in L (or kg) with when it was ready and its hold (refused after it): quantities, responsible people, checks, specimens and problems | US 211.188(b)(6),(8),(9),(13); EU C4 4.21; A9 9; IN SCHM 17.3.9; SCHM-IX 4.5 | `test/packing.test.ts`, `test/packing-api.test.ts` (bulk released and in its hold, read from TrueBatch Oral Liquids; typed from its labels without the link), `e2e/packing.spec.ts` |
| TL-P3 | Line clearance before and after packing, checked by a second person | US 211.130(e); 211.188(b)(6); EU C4 4.19(f),(g), C5 5.50; IN SCHM 17.3.9.2, 18.5.2 | `test/packing.test.ts` |
| TL-P4 | Printed and other packing materials issued only by their signed and checked step, from a released lot of the master's material; every component checked against the packing master at line start; bottles washed or air-rinsed before filling | US 211.125(a),(b),(f), 211.130(d); 211.94(c); EU C5 5.52; IN SCHM-IX 2.8 | `test/packing.test.ts` |
| TL-P5 | Coding (batch number, dates, MRP) checked at the start and at intervals; the camera challenged; packs inspected on line; line samples never returned; the customer's serialisation checked (codes of this batch, no serial twice, reconciled), never generated | US 211.122(g), 211.130(c), 211.134; EU C5 5.55-5.60; IN SCHM 18.5.4-18.5.9 | `test/packing.test.ts` |
| TL-P6 | The bulk reconciled by volume or weight (issued = containers × fill target + samples + rejects + bulk left) and every printed material reconciled (issued = used + destroyed + returned); a gap needs a deviation note and blocks release until its number is linked; batch-coded leftovers destroyed and recorded | US 211.125(c)-(e), 211.192; EU C4 4.21(h), C5 5.61, 5.62; IN SCHM 18.2.3, 18.5.10, 18.5.11 | `test/packing.test.ts`, `test/packing-api.test.ts` |
| TL-P7 | One active packing order per line; the line is named on the record, with the product and batch | US 211.130(a); EU C5 5.49, 5.51; IN SCHM 18.5.1, 18.5.3 | `test/packing-api.test.ts` |
| TL-P8 | The expiry is worked out from the approved shelf life and the bulk's date of manufacture, never typed | US 211.137; EU C4 4.16; IN SCHM 17.3.1.2 | `test/packing.test.ts`, `test/links.test.ts` (`batch_fact_v1.manufactured_on`: the date the first step started), `test/packing-api.test.ts` (read from it; a typed date in the future refused) |
| TL-P9 | Label data per destination (India domestic: dates and MRP); the coding check compares the printed data with the batch record | IN SCHM 17.3.1.2; US 211.137 (expiry) | `test/packing.test.ts` |
| TL-P10 | Filling keeps the product uniform and the fill right: 10 containers per round at the start, at the master's interval, after a stoppage and at the end, mean and each against limits; a suspension or emulsion stirred during filling; the filling room's temperature recorded (India: not above 30 °C); a dry syrup filled by weight with the room's humidity; a round out of limits or after the bulk hold needs a deviation note | US 211.110(a)(3); 211.188(b)(5); EU C5 5.43; A9 8; IN SCHM 18.4.2; SCHM-IX 4.3, 4.4 | `test/packing.test.ts`, `test/liquid-blocks.test.ts` |

## Notes: safety rules built into the calculation templates

These notes record which TrueBatch rule each template safety rule protects. They are not rule rows, and they add no
rules to the table above. Each safety rule refuses with a plain-English message. Each has its own tests in
`test/templates/` (the test names start with the template ID). The templates are described in
`shared/templates/README.md`.

- **TL-13 (dispensing):**
  - **Same basis (C5, built into T9).** A hydrate or solvate molecular weight in the salt factor (T11) together with
    a water, LOD or solvent correction of the assay (T9) is refused, because it counts the water twice (about 6.7 %
    too much pantoprazole).
    A salt, ester, hydrate or compound factor is also refused when the certificate states the potency "as parent"
    (µg of parent drug per mg of material) or "as element" (% Ca, % Zn, % Fe), because that factor is already
    inside the potency.
  - **Molecules per salt formula unit (T11).** The salt factor uses the MW of the salt divided by the number of drug
    molecules per formula unit (2 for hemifumarates and for calcium salts with two anions), so a hemi-salt cannot
    double the dose. A hemi-salt left at 1 molecule per unit with the MW of the whole formula unit (at least twice
    the other form's) is refused.
  - **No negative filler (T10).** A compensating excipient that would go below zero is refused: the batch weight
    cannot be kept, and a deviation is needed.
  - **An adjusted line is weighed adjusted.** A weighing of a line adjusted for the lot, or compensated by a filler,
    whose target is the plain batch quantity is refused by the master check (pick "…, adjusted for the lot"). A master
    made before this rule that weighs a compensated line at its plain quantity puts that line in at its standard
    quantity: its excess is 0, so the filler is weighed at its own formula quantity (T10: filler = standard −
    Σ (adjusted − standard)), with the reason in its worked line; the filler never waits for an adjustment no step makes.
  - **Potency units are never a mass.** IU, CFU and activity units never convert to a mass. They become a weight
    only through the lot's content per gram (T18).
- **TL-14 (in-process checks against the master's limits):**
  - **No weight-variation method for coated tablets other than film-coated (T14).** Uniformity of dosage units by
    weight variation is refused for sugar-coated and other coated tablets. It is also refused below 25 mg or 25 %
    of the unit, and for products set to "individual results only".
- **TL-16 (coating solutions):**
  - **No negative water or solvent (T17).** A liquid make-up whose water or solvent to add would be negative (the
    target solids are higher than the ingredients allow) is refused.
