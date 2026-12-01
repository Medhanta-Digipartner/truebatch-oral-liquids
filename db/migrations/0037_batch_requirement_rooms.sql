-- Round 3 Liquids bug 12 (TL260014): MMS refused the 10 g lines on its booth in RM-301, then weighed them on a booth in
-- RM-101, outside the master's dispensing rooms, and TrueBatch refused that weighing (the line was stuck).
-- batch_requirement_v1 gets one column at its end:
--   dispensing_rooms: the room codes of the master's dispensing rooms (header.dispensingRooms; text[]), so MMS offers
--     and accepts only booths standing in them. Null for a version from before that setting (MMS then allows any booth).
-- Every other column as 0029, in the same order; the SELECT is the same in every TrueBatch edition.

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
  d.undone_at, d.undo_reason,
  case when jsonb_typeof(v.doc->'header'->'dispensingRooms') = 'array'
    then array(select jsonb_array_elements_text(v.doc->'header'->'dispensingRooms')) end as dispensing_rooms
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
