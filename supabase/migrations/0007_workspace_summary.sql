-- ============================================================================
-- 0007 — View ringkasan dokumen RAB untuk pemuatan workspace tanpa rab_items
--
-- Jalankan di Supabase Dashboard → SQL Editor setelah
-- 0006_security_and_precision.sql.
--
-- Aman dijalankan ulang (idempotent) dan memerlukan PostgreSQL 15+
-- (`with (security_invoker = true)`, standar di Supabase) agar seluruh query
-- view tetap mematuhi kebijakan Row Level Security pada `public.rab_documents`
-- dan `public.rab_items`.
-- ============================================================================

create or replace view public.rab_document_summaries
with (security_invoker = true) as
select
  d.id,
  d.project_id,
  d.title,
  d.date,
  d.created_at,
  count(i.id)::bigint as item_count,
  coalesce(sum(i.volume * i.unit_price), 0)::numeric as total
from public.rab_documents d
left join public.rab_items i on i.rab_id = d.id
group by d.id, d.project_id, d.title, d.date, d.created_at;

revoke all on public.rab_document_summaries from anon;
grant select on public.rab_document_summaries to authenticated;
grant select on public.rab_document_summaries to service_role;
