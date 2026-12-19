-- ============================================================================
-- 0008 — Rekonsiliasi skema & hardening hak akses (least privilege)
--
-- Jalankan di Supabase Dashboard → SQL Editor setelah
-- 0007_workspace_summary.sql.
--
-- Non-destruktif: tidak ada baris data yang dihapus atau diubah. Migrasi ini:
--   1. Menyelaraskan kolom (NOT NULL, default, numeric(16,2)) dan CHECK
--      projects.status dengan supabase/schema.sql. Guard di awal membatalkan
--      seluruh perubahan bila ada data lama yang tidak memenuhi syarat.
--   2. Memvalidasi 20 CHECK panjang teks dari 0006 (sebelumnya NOT VALID)
--      agar constraint identik dengan instalasi baru.
--   3. Menyelaraskan index rab_items dengan schema.sql
--      (`rab_items_rab_id_created_at_idx`).
--   4. Mencabut seluruh privilege non-DML (TRUNCATE, REFERENCES, TRIGGER,
--      MAINTAIN, dll.) milik role `authenticated` pada 6 tabel bisnis dan view,
--      lalu memberi kembali hanya DML pada tabel dan SELECT pada view.
--   5. Memastikan view `rab_document_summaries` tetap `security_invoker=true`.
--
-- Aman dijalankan ulang (idempotent).
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 0. Guard non-destruktif: pastikan data lama tidak akan terpotong/ditolak
-- ----------------------------------------------------------------------------
do $$
begin
  if exists (
    select 1 from public.projects
    where user_id is null
  ) then
    raise exception '0008 dibatalkan: projects.user_id masih memiliki nilai NULL.';
  end if;

  if exists (
    select 1 from public.projects
    where status not in ('active', 'planning', 'completed', 'on-hold')
  ) then
    raise exception '0008 dibatalkan: projects.status memiliki nilai di luar daftar yang diizinkan.';
  end if;

  if exists (
    select 1 from public.rab_items
    where unit is null
  ) then
    raise exception '0008 dibatalkan: rab_items.unit masih memiliki nilai NULL.';
  end if;

  if exists (
    select 1 from public.rab_items
    where unit_price is distinct from round(unit_price, 2)
       or unit_price >= 100000000000000
       or unit_price <= -100000000000000
  ) then
    raise exception '0008 dibatalkan: rab_items.unit_price tidak muat di numeric(16,2) tanpa pembulatan.';
  end if;
end;
$$;

-- ----------------------------------------------------------------------------
-- 1. Rekonsiliasi kolom & default (target: supabase/schema.sql)
-- ----------------------------------------------------------------------------
alter table public.projects
  alter column user_id set not null;

alter table public.projects
  alter column status set default 'planning';

alter table public.rab_documents
  alter column title set default 'Dokumen RAB';

alter table public.rab_items
  alter column description set default '';

alter table public.rab_items
  alter column volume set default 1;

alter table public.rab_items
  alter column unit set default 'm2';

alter table public.rab_items
  alter column unit set not null;

-- View bergantung pada kolom unit_price; recreate dalam transaksi yang sama
-- agar perubahan tipe numeric(16,2) tidak menyisakan drift/objek hilang.
drop view if exists public.rab_document_summaries;

alter table public.rab_items
  alter column unit_price type numeric(16, 2);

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

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conrelid = 'public.projects'::regclass
      and conname = 'projects_status_check'
  ) then
    alter table public.projects
      add constraint projects_status_check
      check (status in ('active', 'planning', 'completed', 'on-hold'));
  end if;
end;
$$;

-- ----------------------------------------------------------------------------
-- 2. Validasi CHECK panjang teks dari 0006 (20 constraint)
-- ----------------------------------------------------------------------------
alter table public.projects
  validate constraint projects_name_length_chk,
  validate constraint projects_client_length_chk,
  validate constraint projects_location_length_chk;

alter table public.rab_documents
  validate constraint rab_documents_title_length_chk;

alter table public.rab_items
  validate constraint rab_items_description_length_chk,
  validate constraint rab_items_unit_length_chk,
  validate constraint rab_items_group_name_length_chk,
  validate constraint rab_items_subgroup_name_length_chk,
  validate constraint rab_items_item_group_name_length_chk;

alter table public.price_catalog
  validate constraint price_catalog_name_length_chk,
  validate constraint price_catalog_category_length_chk,
  validate constraint price_catalog_unit_length_chk,
  validate constraint price_catalog_description_length_chk;

alter table public.ahsp_analyses
  validate constraint ahsp_analyses_name_length_chk,
  validate constraint ahsp_analyses_category_length_chk,
  validate constraint ahsp_analyses_unit_length_chk,
  validate constraint ahsp_analyses_description_length_chk;

alter table public.ahsp_components
  validate constraint ahsp_components_resource_name_length_chk,
  validate constraint ahsp_components_resource_category_length_chk,
  validate constraint ahsp_components_unit_length_chk;

-- ----------------------------------------------------------------------------
-- 3. Rekonsiliasi index rab_items
-- ----------------------------------------------------------------------------
create index if not exists rab_items_rab_id_created_at_idx
  on public.rab_items (rab_id, created_at, id);

drop index if exists public.rab_items_rab_id_idx;

-- ----------------------------------------------------------------------------
-- 4. Least privilege: authenticated hanya DML tabel + SELECT view
-- ----------------------------------------------------------------------------
revoke all on table public.projects             from anon, authenticated;
revoke all on table public.rab_documents        from anon, authenticated;
revoke all on table public.rab_items            from anon, authenticated;
revoke all on table public.price_catalog        from anon, authenticated;
revoke all on table public.ahsp_analyses        from anon, authenticated;
revoke all on table public.ahsp_components      from anon, authenticated;
revoke all on table public.rab_document_summaries from anon, authenticated;

grant select, insert, update, delete on table public.projects        to authenticated;
grant select, insert, update, delete on table public.rab_documents   to authenticated;
grant select, insert, update, delete on table public.rab_items       to authenticated;
grant select, insert, update, delete on table public.price_catalog   to authenticated;
grant select, insert, update, delete on table public.ahsp_analyses   to authenticated;
grant select, insert, update, delete on table public.ahsp_components to authenticated;
grant select on table public.rab_document_summaries to authenticated;
grant select on table public.rab_document_summaries to service_role;

-- ----------------------------------------------------------------------------
-- 5. Pastikan view ringkasan tetap menghormati RLS pemanggil
-- ----------------------------------------------------------------------------
alter view public.rab_document_summaries set (security_invoker = true);
