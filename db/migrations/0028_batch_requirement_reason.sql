-- Dispensing in MMS (29 Nov 2026, agreed with MMS): batch_requirement_v1 gets one column at its end, target_reason:
-- null when target_quantity is set; while the target is not known yet, why, in short plain words MMS shows to the person
-- at the booth ("lot not picked yet in the batch record (target depends on the lot's assay)", "worked out from the
-- granule weight after drying", "compensating filler: worked out after the lines it compensates", "step not applicable
-- for this batch"; shared/engine/dispense.ts targetReason). Worked out in the app with the target and kept with it in
-- batch_requirement (a new nullable column; no row is changed: rows kept before it read null until the per-minute job
-- keeps the line again, within a minute). Every other column as 0027, in the same order; the SELECT is the same in
-- every TrueBatch edition.
alter table batch_requirement add column target_reason text;
grant insert (target_reason) on batch_requirement to truebatch_liquids_app;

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
  case when r.target is null then r.target_reason end as target_reason
from (select distinct on (batch_id, line_key) * from batch_requirement order by batch_id, line_key, id desc) r
join batches b on b.id = r.batch_id
join master_versions v on v.id = b.master_version_id
left join batch_fact_v1 f on f.batch_number = b.batch_no
left join lateral (
  select coalesce(max(x.id) filter (where x.kind = 'done') > coalesce(max(x.id) filter (where x.kind = 'undone'), 0), false) as dispensed,
    max(x.at) filter (where x.kind in ('done', 'undone')) as last
  from step_events x where x.batch_id = r.batch_id and x.stage = split_part(r.step_key, '.', 1)::int and x.sub = split_part(r.step_key, '.', 2)::int
    and x.step = split_part(r.step_key, '.', 3)::int and x.round = split_part(r.step_key, '.', 4)::int
) d on true;

reset search_path;
