-- ============================================================================
-- 0009 — AHSP Overhead & Profit (%) dan PPN per Dokumen RAB
--
-- Jalankan di Supabase Dashboard → SQL Editor setelah
-- 0008_privilege_and_schema_reconcile.sql.
--
-- Non-destruktif & backward-compatible:
--   1. `ahsp_analyses.overhead_profit_percent` numeric(5,2) default 0
--      (0..100). Baris lama otomatis 0 sehingga total AHSP tidak berubah.
--   2. `rab_documents.ppn_enabled` boolean default false dan `ppn_rate`
--      numeric(5,2) default 11.00 (0..100). Dokumen lama tetap tanpa PPN.
--   3. View `rab_document_summaries` memuat subtotal, ppn_amount, dan total
--      (grand total) dengan `security_invoker = true`; `authenticated` hanya
--      mendapat SELECT.
--
-- Aman dijalankan ulang (idempotent).
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Kolom baru + default aman untuk data lama
-- ----------------------------------------------------------------------------
alter table public.ahsp_analyses
  add column if not exists overhead_profit_percent numeric(5, 2) not null default 0;

alter table public.rab_documents
  add column if not exists ppn_enabled boolean not null default false;

alter table public.rab_documents
  add column if not exists ppn_rate numeric(5, 2) not null default 11.00;

-- ----------------------------------------------------------------------------
-- 2. CHECK constraint persen 0..100 (idempotent)
-- ----------------------------------------------------------------------------
do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conrelid = 'public.ahsp_analyses'::regclass
      and conname = 'ahsp_analyses_overhead_profit_percent_check'
  ) then
    alter table public.ahsp_analyses
      add constraint ahsp_analyses_overhead_profit_percent_check
      check (overhead_profit_percent >= 0 and overhead_profit_percent <= 100);
  end if;

  if not exists (
    select 1
    from pg_constraint
    where conrelid = 'public.rab_documents'::regclass
      and conname = 'rab_documents_ppn_rate_check'
  ) then
    alter table public.rab_documents
      add constraint rab_documents_ppn_rate_check
      check (ppn_rate >= 0 and ppn_rate <= 100);
  end if;
end;
$$;

-- ----------------------------------------------------------------------------
-- 3. View ringkasan: subtotal, PPN, dan grand total (tetap security_invoker)
-- ----------------------------------------------------------------------------
drop view if exists public.rab_document_summaries;

create or replace view public.rab_document_summaries
with (security_invoker = true) as
select
  d.id,
  d.project_id,
  d.title,
  d.date,
  d.created_at,
  d.ppn_enabled,
  d.ppn_rate,
  count(i.id)::bigint as item_count,
  coalesce(sum(i.volume * i.unit_price), 0)::numeric as subtotal,
  case
    when d.ppn_enabled then
      round(
        coalesce(sum(i.volume * i.unit_price), 0)::numeric * d.ppn_rate / 100,
        2
      )
    else 0::numeric
  end as ppn_amount,
  case
    when d.ppn_enabled then
      coalesce(sum(i.volume * i.unit_price), 0)::numeric
      + round(
          coalesce(sum(i.volume * i.unit_price), 0)::numeric * d.ppn_rate / 100,
          2
        )
    else coalesce(sum(i.volume * i.unit_price), 0)::numeric
  end as total
from public.rab_documents d
left join public.rab_items i on i.rab_id = d.id
group by
  d.id,
  d.project_id,
  d.title,
  d.date,
  d.created_at,
  d.ppn_enabled,
  d.ppn_rate;

-- ----------------------------------------------------------------------------
-- 4. Hak akses view: authenticated hanya SELECT (least privilege)
-- ----------------------------------------------------------------------------
revoke all on table public.rab_document_summaries from anon, authenticated;
grant select on table public.rab_document_summaries to authenticated;
grant select on table public.rab_document_summaries to service_role;

alter view public.rab_document_summaries set (security_invoker = true);
