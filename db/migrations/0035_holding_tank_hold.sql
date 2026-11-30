-- Loop round 2 (30 Nov 2026, TL260012): a holding tank holding the bulk for packing is not "dirty". The Logbook decides an
-- item's status from the uses TrueBatch publishes; the holding tank's use ended with the batch (production approval) while
-- the bulk still waited in it for packing, so the Logbook showed it dirty and the next batch could not use it only once
-- it was cleaned with the bulk in it.
-- equipment_use_v1, every column as 0016 in the same order, with holds_bulk (new, at the end): true for the holding tank
-- of a bulk-transfer step (its field "to"). That use stays open while the bulk is held: from the transfer until the bulk
-- hold ends (bulk_ready_at + bulk_hold_hours, as batch_fact_v1) or the batch is rejected; its step_name says the hold
-- ("Holding the bulk for packing (hold 72 h from 1 Dec 2026, 02:40 IST)"). TrueBatch Oral Liquids Packing names the tank
-- when it fills the bulk (packing/migrations/0116): the Logbook ends the hold at that later use (its D-88), so the tank
-- is dirty once packing has emptied it.
-- batch_fact_v1, every column as 0018, with holding_tank (new, at the end): the code of that tank, which Packing pulls.
do $$
declare
  rep text := case when current_schema() = 'public' then 'report' else current_schema() || '_report' end;
begin
  perform set_config('search_path', format('%I, %I', rep, current_schema()), true);
end $$;

create or replace view equipment_use_v1 with (security_barrier) as
select b.batch_no as batch_number, u.value->>'code' as equipment_code, u.value->>'type' as equipment_type, u.value->>'room' as room_code,
  (v.doc->'stages'->u.stage->>'key') || '/' || (v.doc->'stages'->u.stage->'steps'->u.step->>'key') as step,
  u.started_at,
  case when u.holds then coalesce(d.rejected_at, case when hb.hold_end <= now() then hb.hold_end end)
       when c.closed then least(c.at, d.at) else d.at end as ended_at, now() as read_at, greatest(u.last, c.at, d.at) as data_as_of,
  case when u.holds then 'Holding the bulk for packing' || case when hb.hours is null then '' else ' (hold ' || trim_scale(hb.hours)::text || ' h'
         || case when hb.ready_at is null then '' else ' from ' || to_char(hb.ready_at at time zone 'Asia/Kolkata', 'FMDD Mon YYYY, HH24:MI') || ' IST' end || ')' end
       when u.clearance_only then v.doc->'stages'->u.stage->>'name'
       else coalesce(u.place, (v.doc->'stages'->u.stage->>'name') || ' › ' || (v.doc->'stages'->u.stage->'steps'->u.step->>'key')) end as step_name,
  u.holds as holds_bulk
from (
  -- each machine or room once per batch (its value as the step that names it first recorded it); the step that names
  -- it last, the latest started (the Logbook's "last used by … (stage › step)"); the stages that name it
  select n.batch_id, (array_agg(n.stage order by n.started_at desc nulls last, n.stage desc, n.sub desc, n.step desc, n.round desc))[1] as stage,
    (array_agg(n.step order by n.started_at desc nulls last, n.stage desc, n.sub desc, n.step desc, n.round desc))[1] as step,
    (array_agg(n.value order by n.started_at nulls last, n.stage, n.sub, n.step, n.round))[1] as value,
    (array_agg(n.place order by n.started_at desc nulls last, n.stage desc, n.sub desc, n.step desc, n.round desc))[1] as place,
    min(n.recorded_at) as started_at, max(n.at) as last, array_agg(distinct n.stage) as stages, bool_and(n.clearance) as clearance_only,
    bool_or(n.hold) as holds
  from (
    select x.batch_id, x.stage, x.sub, x.step, x.round, x.value, x.at, x.recorded_at, t.started_at, t.place,
      coalesce(xv.doc->'stages'->x.stage->'steps'->x.step->'block'->>'id' in ('line-clearance', 'pack-clearance', 'pack-clearance-after'), false) as clearance,
      -- the holding tank the bulk is transferred to
      coalesce(x.field = 'to' and xv.doc->'stages'->x.stage->'steps'->x.step->'block'->>'id' = 'bulk-transfer', false) as hold
    from (
      -- recorded_at: when this item was first recorded in this field of the step (a correction to it keeps that time)
      select distinct on (e.batch_id, e.stage, e.sub, e.step, e.round, f.key) e.batch_id, e.stage, e.sub, e.step, e.round, f.key as field, f.value, e.at,
        min(e.at) over (partition by e.batch_id, e.stage, e.sub, e.step, e.round, f.key, f.value->>'code') as recorded_at
      from step_events e cross join lateral jsonb_each(e.payload->'values') f
      where e.kind in ('value', 'corrected') and jsonb_typeof(f.value) = 'object' and f.value ? 'itemId'
        -- a weighing instrument (a machine whose type names a balance, the rule of shared/engine/picks.ts) is no use
        and not (f.value->>'room' is distinct from f.value->>'code' and lower(coalesce(f.value->>'type', '')) like '%balance%')
      order by e.batch_id, e.stage, e.sub, e.step, e.round, f.key, e.id desc
    ) x
    join batches xb on xb.id = x.batch_id
    join master_versions xv on xv.id = xb.master_version_id
    cross join lateral (
      select min(y.at) as started_at, (array_agg(y.payload->>'where' order by y.id))[1] as place from step_events y
      where y.batch_id = x.batch_id and y.stage = x.stage and y.sub = x.sub and y.step = x.step and y.round = x.round and y.kind = 'started'
    ) t
  ) n
  group by n.batch_id, n.value->>'code'
) u
join batches b on b.id = u.batch_id
join master_versions v on v.id = b.master_version_id
-- the stages that name it or may run in its room (a room's area is its type; a machine's, the area recorded with it): all closed?
cross join lateral (
  select bool_and(z.at is not null) as closed, max(z.at) as at
  from jsonb_array_elements(v.doc->'stages') with ordinality m(st, i)
  left join batch_events z on z.batch_id = u.batch_id and z.kind = 'stage_closed' and z.payload->>'stage' = (m.i - 1)::text
  where (m.i - 1)::int = any(u.stages) or exists (
    select 1 from jsonb_array_elements_text(m.st->'roomTypes') r
    where lower(r) in (lower(u.value->>'room'), lower(coalesce(u.value->>'area', case when u.value->>'room' = u.value->>'code' then u.value->>'type' end))))
) c
left join lateral (
  select min(z.at) as at, min(z.at) filter (where z.kind = 'rejected') as rejected_at
  from batch_events z where z.batch_id = u.batch_id and z.kind in ('production_approved', 'rejected')
) d on true
-- a holding tank: when the bulk was ready (the master's last stage closed), its hold and when the hold ends
left join lateral (
  select r.at as ready_at, h.hours, r.at + h.hours * interval '1 hour' as hold_end
  from (select (select x.at from batch_events x where x.batch_id = u.batch_id and x.kind = 'stage_closed'
                  and (x.payload->>'stage')::int = jsonb_array_length(v.doc->'stages') - 1 order by x.id limit 1) as at) r,
       (select (select (st.x->'produces'->>'holdHours')::numeric from jsonb_array_elements(v.doc->'stages') with ordinality st(x, i)
                  where st.x ? 'produces' order by st.i desc limit 1) as hours) h
) hb on u.holds;


create or replace view batch_fact_v1 with (security_barrier) as
select md5('truebatch_liquids:batch:' || b.id)::uuid as batch_id, b.batch_no as batch_number, v.doc->'header'->>'productCode' as product_code,
  null::text as strength, md5('truebatch_liquids:master_version:' || v.id)::uuid as mbr_version_id, v.version_no::text as family_code,
  'PROCESSING'::text as record_kind,
  case when e.released then 'RELEASED' when e.rejected then 'REJECTED' when e.qc then 'QC_APPROVED'
       when e.produced is not null then 'PRODUCTION_APPROVED' else 'IN_PRODUCTION' end as status,
  b.issued_at, e.produced as completed_at, coalesce(e.released, false) as released,
  now() as read_at, greatest(b.issued_at, s.last, e.last) as data_as_of,
  (s.started at time zone 'Asia/Kolkata')::date as manufactured_on,
  v.doc->'header'->>'productName' as product_name, v.version_no as master_version,
  round(nullif(y.output->>'value', '')::numeric, 3) as good_quantity, y.output->>'unit' as good_unit,
  round(nullif(y.r->'yield'->>'value', '')::numeric, 2) as yield_percent,
  rl.at as released_at, rl.by as released_by,
  rd.at as bulk_ready_at,
  (select (st.x->'produces'->>'holdHours')::numeric from jsonb_array_elements(v.doc->'stages') with ordinality st(x, i)
     where st.x ? 'produces' order by st.i desc limit 1) as bulk_hold_hours,
  ht.code as holding_tank
from batches b
join master_versions v on v.id = b.master_version_id
left join lateral (
  select bool_or(x.kind = 'released') as released, bool_or(x.kind = 'rejected') as rejected, bool_or(x.kind = 'qc_approved') as qc,
    min(x.at) filter (where x.kind = 'production_approved') as produced, max(x.at) as last
  from batch_events x where x.batch_id = b.id
) e on true
left join lateral (
  select max(x.at) as last, min(x.at) filter (where x.kind = 'started') as started from step_events x where x.batch_id = b.id
) s on true
left join lateral (
  select x.at, (select g.printed_name from signatures g where g.object_type = 'batch_event' and g.object_id = x.id and g.meaning = 'released') as by
  from batch_events x where x.batch_id = b.id and x.kind = 'released' order by x.id limit 1
) rl on true
-- The holding tank the bulk was last transferred to (bulk-transfer, field "to"), as last recorded.
left join lateral (
  select e.payload->'values'->'to'->>'code' as code from step_events e
  where e.batch_id = b.id and e.kind in ('value', 'corrected') and e.payload->'values'->'to' ? 'code'
    and v.doc->'stages'->e.stage->'steps'->e.step->'block'->>'id' = 'bulk-transfer'
  order by e.id desc limit 1
) ht on true
-- The end of manufacturing: the master's last stage closed.
left join lateral (
  select x.at from batch_events x where x.batch_id = b.id and x.kind = 'stage_closed'
    and (x.payload->>'stage')::int = jsonb_array_length(v.doc->'stages') - 1 order by x.id limit 1
) rd on true
-- The batch's bulk yield (the master's last yield step): its values and results as last recorded, once the step is
-- done (signed, and not sent back since); null before.
left join lateral (
  select (st.i - 1)::int as stage, (sp.j - 1)::int as step
  from jsonb_array_elements(v.doc->'stages') with ordinality st(x, i), jsonb_array_elements(st.x->'steps') with ordinality sp(y, j)
  where sp.y->'block'->>'id' in ('bulk-yield', 'bulk-yield-weight', 'stage-yield') order by st.i desc, sp.j desc limit 1
) tr on true
left join lateral (
  select r.r, coalesce(vl.v->'output', r.r->'output') as output
  from (select (select z.kind from step_events z where z.batch_id = b.id and z.stage = tr.stage and z.step = tr.step
                 and z.kind in ('done', 'sent_back') order by z.id desc limit 1) = 'done' as ok) dn,
  lateral (select jsonb_object_agg(k, val) filter (where (val->>'ok')::boolean) as r from (
      select distinct on (x.key) x.key as k, x.value as val
      from step_events y cross join lateral jsonb_each(y.payload->'results') x
      where dn.ok and y.batch_id = b.id and y.stage = tr.stage and y.step = tr.step and y.payload ? 'results'
      order by x.key, y.id desc) q) r,
  lateral (select jsonb_object_agg(k, val) as v from (
      select distinct on (x.key) x.key as k, x.value as val
      from step_events y cross join lateral jsonb_each(y.payload->'values') x
      where dn.ok and y.batch_id = b.id and y.stage = tr.stage and y.step = tr.step and y.payload ? 'values'
      order by x.key, y.id desc) q) vl
) y on true;

reset search_path;
