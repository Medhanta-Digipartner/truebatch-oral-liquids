-- Dispensing ahead (1 Dec 2026, ported from Tablets): the lot MMS picked for a line before the batch record has one
-- (report.dispense_lot_pick_v1) is recorded by the server, as one insert-only 'value' event without a person (as a
-- 'late' event is), its payload naming the pick (mmsPick: the pick's id, lot, who picked it in MMS and when;
-- server/dispense.ts takePicks). Every other event keeps a person. TrueBatch Oral Liquids Packing runs this too (the
-- same step_events table); it records no such event.
alter table step_events drop constraint step_events_check;
alter table step_events add constraint step_events_check
  check ((person_id is null) = (kind = 'late' or (kind = 'value' and payload ? 'mmsPick')));
