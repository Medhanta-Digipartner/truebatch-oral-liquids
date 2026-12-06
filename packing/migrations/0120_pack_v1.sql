-- pack_v1 (auditor round 3, 6 Dec 2026): the pack of each packing master version that is or was in force (approved,
-- effective or retired), so a reader maps a released product to its pack type: one row per version with the finished
-- pack product and its bulk product (both master-data product codes, the codes QLIMS names a sample and a CoA by: a
-- bulk release CoA carries bulk_product_code, a pack's carries product_code), the pack type (bottle, sachet, unit-dose cup, glass ampoule),
-- units per pack (null where the master has none), packs per carton and destination, and how many packing batches of
-- the version QA released (released_batches, last_released_at). For stability coverage per pack (on-going programme).
-- Nothing stored: read from the master versions and the batch events when read. Columns only ever added at the end.

do $$
declare
  rep text := case when current_schema() = 'public' then 'report' else current_schema() || '_report' end;
begin
  perform set_config('search_path', format('%I, %I', rep, current_schema()), true);
end $$;

create view pack_v1 with (security_barrier) as
select md5('truebatch_liquids_packing:master_version:' || v.id)::uuid as master_version_id,
  v.doc->'header'->>'productCode' as product_code, v.doc->'header'->>'productName' as product_name,
  v.doc->'pack'->>'bulkCode' as bulk_product_code, v.doc->'pack'->>'bulkName' as bulk_product_name, v.doc->'pack'->>'type' as pack_type,
  case when v.doc->'pack'->>'unitsPerPack' ~ '^[0-9]{1,6}$' then (v.doc->'pack'->>'unitsPerPack')::int end as units_per_pack,
  case when v.doc->'pack'->>'packsPerCarton' ~ '^[0-9]{1,6}$' then (v.doc->'pack'->>'packsPerCarton')::int end as packs_per_carton,
  v.doc->'pack'->>'destination' as destination, v.version_no as master_version, v.state as master_state,
  coalesce(rl.n, 0) as released_batches, rl.last_at as last_released_at,
  now() as read_at, greatest(v.created_at, (select max(e.at) from master_events e where e.version_id = v.id), rl.last_at) as data_as_of
from master_versions v
left join lateral (
  select count(distinct b.id)::int as n, max(x.at) as last_at
  from batches b join batch_events x on x.batch_id = b.id and x.kind = 'released' where b.master_version_id = v.id
) rl on true
where jsonb_typeof(v.doc->'pack') = 'object' and v.state in ('approved', 'effective', 'retired');

revoke all on pack_v1 from public;
comment on view pack_v1 is 'One row per packing master version in force or once in force: the pack product and its bulk product (master-data codes, as QLIMS names them), pack type, units per pack, packs per carton, destination, and the packing batches QA released of it. For stability coverage per pack type.';

reset search_path;
