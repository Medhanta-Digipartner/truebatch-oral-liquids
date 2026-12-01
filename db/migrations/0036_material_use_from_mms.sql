-- Loop round 3 (1 Dec 2026, port of TrueBatch Tablets): material_use_v1 gains a last column from_mms: true when the
-- weighing's gross weight was taken from MMS dispensing ("Take from MMS": the gross value's source is MMS's weighing), so
-- MMS already took that quantity off the lot. The other TrueBatch products read it when they count every product's live
-- use of a lot before an issue (server/links.ts siblings): a use MMS already booked is not counted twice. Same name,
-- columns and meaning (0031), one column appended, replaced in place. Packing does not migrate this file.
do $$
declare
  rep text := case when current_schema() = 'public' then 'report' else current_schema() || '_report' end;
begin
  perform set_config('search_path', format('%I, %I', rep, current_schema()), true);
end $$;

create or replace view material_use_v1 with (security_barrier) as
select w.batch_number, w.lot_number, w.material_code, w.material_master_id,
  w.quantity - least(w.quantity, greatest(coalesce(w.returned, 0) - coalesce(sum(w.quantity) over (partition by w.batch_id, lower(w.lot_number), w.unit
    order by w.stage desc, w.sub desc, w.step_no desc, w.round desc rows between unbounded preceding and 1 preceding), 0), 0)) as quantity,
  w.unit, w.dispensed_at, w.step, w.event_id, w.status, w.read_at,
  case when w.returned > 0 then greatest(w.data_as_of, w.returned_at) else w.data_as_of end as data_as_of, w.step_name,
  w.from_mms
from (
  select s.batch_id, s.stage, s.sub, s.step as step_no, s.round,
    b.batch_no as batch_number, cur.lot as lot_number, line.l->>'code' as material_code, line.l->>'materialItemId' as material_master_id,
    q.quantity, q.unit, ev.done_at as dispensed_at,
    (v.doc->'stages'->s.stage->>'key') || '/' || (st.step->>'key') as step, cur.event_id,
    case when ev.corrected then 'corrected' else 'dispensed' end as status, now() as read_at, ev.last as data_as_of,
    coalesce(ev.place, (v.doc->'stages'->s.stage->>'name') || ' › ' || (st.step->>'key')) as step_name,
    ret.n as returned, ret.at as returned_at, ev.from_mms
  -- Signed done since it was last undone (an undone weighing is not used until it is signed again).
  from (select distinct d.batch_id, d.stage, d.sub, d.step, d.round from step_events d where d.kind = 'done'
    and not exists (select 1 from step_events u where u.batch_id = d.batch_id and u.stage = d.stage and u.sub = d.sub and u.step = d.step
      and u.round = d.round and u.kind = 'undone' and u.id > d.id)) s
  join batches b on b.id = s.batch_id
  join master_versions v on v.id = b.master_version_id
  cross join lateral (select v.doc->'stages'->s.stage->'steps'->s.step as step) st
  cross join lateral (
    select min(x.at) filter (where x.kind = 'done' and x.id > coalesce((select max(u.id) from step_events u where u.batch_id = s.batch_id and u.stage = s.stage and u.sub = s.sub and u.step = s.step and u.round = s.round and u.kind = 'undone'), 0)) as done_at, bool_or(x.kind = 'corrected') as corrected, max(x.at) as last,
      (array_agg(x.payload->>'where' order by x.id) filter (where x.kind = 'started'))[1] as place,
      (array_agg(x.payload->>'stockUnit' order by x.id desc) filter (where x.payload ? 'stockUnit'))[1] as stock_unit,
      coalesce(((array_agg(x.payload->'source'->'gross' order by x.id desc) filter (where x.kind in ('value', 'corrected') and x.payload->'values' ? 'gross'))[1]
        ->> 'from') = 'mms', false) as from_mms
    from step_events x where x.batch_id = s.batch_id and x.stage = s.stage and x.sub = s.sub and x.step = s.step and x.round = s.round
  ) ev
  cross join lateral (
    select n.id as event_id, n.payload->'results'->'net' as net,
      (select x.payload->'values'->>'lot' from step_events x where x.batch_id = s.batch_id and x.stage = s.stage and x.sub = s.sub and x.step = s.step
         and x.round = s.round and x.kind in ('value', 'corrected') and x.payload->'values' ? 'lot' order by x.id desc limit 1) as lot
    from step_events n where n.batch_id = s.batch_id and n.stage = s.stage and n.sub = s.sub and n.step = s.step and n.round = s.round
      and n.payload->'results' ? 'net' order by n.id desc limit 1
  ) cur
  cross join lateral (select (cur.net->>'value')::numeric as n, cur.net->>'unit' as u, ev.stock_unit as su) r
  cross join lateral (select
    case when lower(r.su) = 'kg' and r.u = 'g' then r.n * 0.001 when lower(r.su) = 'kg' and r.u = 'mg' then r.n * 0.000001 else r.n end as quantity,
    case when lower(r.su) = 'kg' and r.u in ('kg', 'g', 'mg') then r.su
         when r.u = 'units' and lower(r.su) in ('nos', 'no', 'nos.', 'no.', 'units', 'unit', 'pcs', 'pc', 'pieces', 'each', 'ea', 'numbers') then r.su
         else r.u end as unit) q
  left join lateral (
    select l from jsonb_array_elements(v.doc->'formula') l where l->>'key' = (
      select z.value->>'formula' from jsonb_each(st.step->'settings') z where jsonb_typeof(z.value) = 'object' and z.value ? 'formula' limit 1)
  ) line on true
  -- what QA said went back to stores of this lot when terminating the batch
  left join lateral (
    select (x->>'value')::numeric as n, t.at from batch_events t cross join jsonb_array_elements(t.payload->'returns') x
    where t.batch_id = s.batch_id and t.kind = 'rejected' and t.payload ? 'returns' and lower(x->>'lot') = lower(cur.lot) and x->>'unit' = q.unit
    limit 1
  ) ret on true
  where st.step->'block'->>'id' in ('weigh', 'lubricate', 'device-assembly') and (cur.net->>'ok')::boolean
) w;

reset search_path;
