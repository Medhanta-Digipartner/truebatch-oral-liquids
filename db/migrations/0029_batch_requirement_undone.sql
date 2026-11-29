-- Dispensing in MMS (end-to-end run 30 Nov 2026, TrueBatch Tablets): "Undo: weigh another lot" on a weighing step did
-- not reach MMS, which kept its weighing of the old lot as done, so the line could never be weighed again for the new lot.
-- batch_requirement_v1 gets two columns at its end:
--   undone_at: when the weighing step was last undone (null: never). Every MMS weighing of the line made before it is
--     void: TrueBatch never takes it (shared/engine/dispense.ts afterUndo), its material goes back to its lot in MMS,
--     and the line is weighed again (for target_lot_number when set).
--   undo_reason: the reason signed with that undo, for the person at the booth.
-- This edition has no undo of a weighing step yet: both columns read null until it has one. They are published all the
-- same, so MMS reads the same view in every TrueBatch edition.
-- Every other column as 0028, in the same order; the SELECT is the same in every TrueBatch edition.

do $$
declare
  rep text := case when current_schema() = 'public' then 'report' else current_schema() || '_report' end;
begin
  perform set_config('search_path', format('%I, %I', rep, current_schema()), true);
end $$;

create or replace view batch_requirement_v1 with (security_barrier) as
select b.batch_no as batch_number, v.doc->'header'->>'productCode' as product_code,
  case when v.doc->'header'->>'productItemId' ~* '^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$' then (v.doc->'header'->>'productItemId')::uuid end as product_master_id,
  f.status as batch_status, r.line_key, r.step_key, r.step_name, r.material_code,
  case when r.material_master_id ~* '^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$' then r.material_master_id::uuid end as material_master_id,
  r.role, r.target as target_quantity, r.unit, r.tolerance_pct, r.target_lot_number,
  coalesce(d.dispensed, false) as dispensed, now() as read_at, greatest(r.at, d.last) as data_as_of,
  case when r.target is null then r.target_reason end as target_reason,
  d.undone_at, d.undo_reason
from (select distinct on (batch_id, line_key) * from batch_requirement order by batch_id, line_key, id desc) r
join batches b on b.id = r.batch_id
join master_versions v on v.id = b.master_version_id
left join batch_fact_v1 f on f.batch_number = b.batch_no
left join lateral (
  select coalesce(max(x.id) filter (where x.kind = 'done') > coalesce(max(x.id) filter (where x.kind = 'undone'), 0), false) as dispensed,
    max(x.at) filter (where x.kind in ('done', 'undone')) as last,
    max(x.at) filter (where x.kind = 'undone') as undone_at,
    (array_agg(x.payload->>'reason' order by x.id desc) filter (where x.kind = 'undone'))[1] as undo_reason
  from step_events x where x.batch_id = r.batch_id and x.stage = split_part(r.step_key, '.', 1)::int and x.sub = split_part(r.step_key, '.', 2)::int
    and x.step = split_part(r.step_key, '.', 3)::int and x.round = split_part(r.step_key, '.', 4)::int
) d on true;

reset search_path;
