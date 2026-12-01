-- Fix round 3 (1 Dec 2026, EQL-STK-01 held by TL260013 after its bulk was filled): packing_batch_v1, every column as 0113
-- in the same order, with four new ones at the end, so the Logbook can end a holding tank's hold once the bulk in it is
-- all issued to packing (its D-89). They come from what every packing batch has recorded since the start, so they are
-- there for a batch issued before the tank was recorded (0116) too:
--   bulk_batch_number  the bulk batch issued to this packing batch (the issue step's "bulk"); null for a master without
--                      a bulk issue step
--   bulk_issued        the bulk it was issued, less what went back unused when QA terminated it (as the app's bulkIssues)
--   bulk_unit          its unit (L or kg)
--   bulk_done_at       when this packing batch was done with the bulk: its filling stage closed (the stage with a fill
--                      step), or the batch was approved or terminated, whichever first; null while it still fills
do $$
declare
  rep text := case when current_schema() = 'public' then 'report' else current_schema() || '_report' end;
begin
  perform set_config('search_path', format('%I, %I', rep, current_schema()), true);
end $$;

create or replace view packing_batch_v1 with (security_barrier) as
select md5('truebatch_liquids_packing:batch:' || b.id)::uuid as batch_id, b.batch_no as batch_number, f.v->>'bulk' as coded_batch_number,
  v.doc->'header'->>'productCode' as product_code, v.doc->'pack'->>'bulkCode' as bulk_product_code, v.doc->'pack'->>'type' as pack_type,
  1 as units_per_pack, f.v->>'mfgDate' as mfg_date, fr.r->'expiry'->>'expiry' as expiry_month,
  (g.v->'packs'->>'value')::numeric as packs, (g.v->'cartons'->>'value')::numeric as cartons,
  case when e.released then 'RELEASED' when e.rejected then 'REJECTED' when e.qc then 'QC_APPROVED'
       when e.produced is not null then 'PRODUCTION_APPROVED' else 'IN_PRODUCTION' end as status,
  b.issued_at, e.produced as completed_at, coalesce(e.released, false) as released, now() as read_at, greatest(b.issued_at, s.last, e.last) as data_as_of,
  -- A liquid pack is one container in its carton: the finished shipper cartons are the shippers (an older record may
  -- have only the optional shippers field).
  coalesce(nullif(g.v->'shippers'->>'value', ''), nullif(g.v->'cartons'->>'value', ''))::numeric as shippers,
  case when gd.done then round(nullif(g.v->'packs'->>'value', '')::numeric, 0) end as good_quantity, 'packs'::text as good_unit,
  case when gd.done and (gr.r->'yield'->>'ok')::boolean then round(nullif(gr.r->'yield'->>'value', '')::numeric, 2) end as yield_percent,
  rl.at as released_at, rl.by as released_by,
  case when bi.bulk then f.v->>'bulk' end as bulk_batch_number,
  case when bi.bulk then round(greatest(nullif(f.v->'quantity'->>'value', '')::numeric - coalesce(rt.returned, 0), 0), 3) end as bulk_issued,
  case when bi.bulk then f.v->'quantity'->>'unit' end as bulk_unit,
  case when bi.bulk and f.v ? 'bulk' then least(fc.at, dn.at) end as bulk_done_at
from batches b
join master_versions v on v.id = b.master_version_id
left join lateral (
  select bool_or(x.kind = 'released') as released, bool_or(x.kind = 'rejected') as rejected, bool_or(x.kind = 'qc_approved') as qc,
    min(x.at) filter (where x.kind = 'production_approved') as produced, max(x.at) as last
  from batch_events x where x.batch_id = b.id
) e on true
left join lateral (select max(x.at) as last from step_events x where x.batch_id = b.id) s on true
-- QA's release: the time of the 'released' batch event and the name its e-signature printed (null until released).
left join lateral (
  select x.at, (select g.printed_name from signatures g where g.object_type = 'batch_event' and g.object_id = x.id and g.meaning = 'released') as by
  from batch_events x where x.batch_id = b.id and x.kind = 'released' order by x.id limit 1
) rl on true
left join lateral (
  select (st.i - 1)::int as stage, (sp.j - 1)::int as step
  from jsonb_array_elements(v.doc->'stages') with ordinality st(x, i), jsonb_array_elements(st.x->'steps') with ordinality sp(y, j)
  where sp.y->'block'->>'id' in ('liquid-finished-goods', 'powder-finished-goods') order by st.i, sp.j limit 1
) fg on true
-- The current values of a step instance (round 1, sub 1): the latest value or correction of each field.
left join lateral (
  select jsonb_object_agg(k, val) as v from (
    select distinct on (x.key) x.key as k, x.value as val
    from step_events y cross join lateral jsonb_each(y.payload->'values') x
    where y.batch_id = b.id and y.stage = 0 and y.sub = 1 and y.step = 0 and y.round = 1 and y.kind in ('value', 'corrected')
    order by x.key, y.id desc) q
) f on true
left join lateral (
  select y.payload->'results' as r from step_events y
  where y.batch_id = b.id and y.stage = 0 and y.sub = 1 and y.step = 0 and y.round = 1 and y.payload ? 'results' order by y.id desc limit 1
) fr on true
left join lateral (
  select jsonb_object_agg(k, val) as v from (
    select distinct on (x.key) x.key as k, x.value as val
    from step_events y cross join lateral jsonb_each(y.payload->'values') x
    where y.batch_id = b.id and y.stage = fg.stage and y.sub = 1 and y.step = fg.step and y.round = 1 and y.kind in ('value', 'corrected')
    order by x.key, y.id desc) q
) g on true
-- Whether the finished goods step is done (signed, and not sent back since), and its results as last recorded.
left join lateral (
  select (select z.kind from step_events z where z.batch_id = b.id and z.stage = fg.stage and z.sub = 1 and z.step = fg.step and z.round = 1
    and z.kind in ('done', 'sent_back') order by z.id desc limit 1) = 'done' as done
) gd on true
left join lateral (
  select y.payload->'results' as r from step_events y
  where y.batch_id = b.id and y.stage = fg.stage and y.sub = 1 and y.step = fg.step and y.round = 1 and y.payload ? 'results' order by y.id desc limit 1
) gr on true
-- The first step issues the bulk (liquid-bulk-issue, powder-bulk-issue).
cross join lateral (select v.doc->'stages'->0->'steps'->0->'block'->>'id' in ('liquid-bulk-issue', 'powder-bulk-issue') as bulk) bi
-- What went back unused of the bulk when QA terminated the batch (its terminate event's returns).
left join lateral (
  select (x->>'value')::numeric as returned from batch_events z cross join jsonb_array_elements(z.payload->'returns') x
  where z.batch_id = b.id and z.kind = 'rejected' and z.payload ? 'returns' and lower(x->>'lot') = lower(f.v->>'bulk') and x->>'unit' in ('L', 'kg') limit 1
) rt on true
-- The filling stage (the stage with a fill step) closed: the bulk is filled.
left join lateral (
  select min(z.at) as at from jsonb_array_elements(v.doc->'stages') with ordinality m(st, i)
  join batch_events z on z.batch_id = b.id and z.kind = 'stage_closed' and z.payload->>'stage' = (m.i - 1)::text
  where exists (select 1 from jsonb_array_elements(m.st->'steps') s
                where s->'block'->>'id' in ('liquid-fill', 'liquid-fill-stirred', 'liquid-fill-unit', 'powder-fill', 'powder-fill-sachet'))
) fc on true
-- Approved or terminated.
left join lateral (
  select min(z.at) as at from batch_events z where z.batch_id = b.id and z.kind in ('production_approved', 'rejected')
) dn on true
where v.doc ? 'pack';
