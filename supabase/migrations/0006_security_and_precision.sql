-- ============================================================================
-- 0006 — Hardening keamanan RLS, hak akses tabel, search_path, & presisi volume
--
-- Jalankan di Supabase Dashboard → SQL Editor setelah 0005_rab_item_structure.sql.
-- Aman dijalankan ulang (idempotent) dan dirancang tidak mematahkan data yang
-- sudah ada.
--
-- Ringkasan perubahan:
--   1. Memperlebar `rab_items.volume` dari `numeric(14, 3)` menjadi
--      `numeric(18, 6)` agar volume >3 desimal (mis. 0.9375, 312.0625) tidak
--      dibulatkan diam-diam oleh PostgreSQL.
--   2. Memastikan RLS aktif (`ENABLE ROW LEVEL SECURITY`) dan mencabut hak
--      akses `anon` pada `projects`, `rab_documents`, `rab_items`.
--   3. Memperketat policy INSERT/UPDATE `ahsp_components` agar
--      `catalog_item_id` (jika diisi) wajib milik pengguna yang sama.
--   4. Mengunci `search_path = ''` dan memakai `pg_catalog.now()` pada fungsi
--      trigger `public.set_updated_at()`.
--   5. Menambahkan constraint `CHECK (char_length(...) <= ...)` pada kolom
--      teks utama dengan `NOT VALID` sehingga data lama tidak gagal migrasi
--      namun seluruh INSERT/UPDATE baru divalidasi.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Presisi volume item RAB (6 angka di belakang koma, selaras AHSP)
-- ----------------------------------------------------------------------------

alter table public.rab_items
  alter column volume type numeric(18, 6);

-- ----------------------------------------------------------------------------
-- 2. Pastikan RLS aktif & cabut hak akses anon pada tabel inti
-- ----------------------------------------------------------------------------

alter table public.projects        enable row level security;
alter table public.rab_documents   enable row level security;
alter table public.rab_items       enable row level security;
alter table public.price_catalog   enable row level security;
alter table public.ahsp_analyses   enable row level security;
alter table public.ahsp_components enable row level security;

revoke all on table public.projects      from anon;
revoke all on table public.rab_documents from anon;
revoke all on table public.rab_items     from anon;

grant select, insert, update, delete on table public.projects      to authenticated;
grant select, insert, update, delete on table public.rab_documents to authenticated;
grant select, insert, update, delete on table public.rab_items     to authenticated;

grant all on table public.projects      to service_role;
grant all on table public.rab_documents to service_role;
grant all on table public.rab_items     to service_role;

-- ----------------------------------------------------------------------------
-- 3. Perketat kepemilikan `catalog_item_id` pada `ahsp_components`
-- ----------------------------------------------------------------------------

drop policy if exists "ahsp_components_insert_own" on public.ahsp_components;
create policy "ahsp_components_insert_own" on public.ahsp_components
  for insert to authenticated
  with check (
    exists (
      select 1 from public.ahsp_analyses a
      where a.id = ahsp_components.analysis_id and a.user_id = auth.uid()
    )
    and (
      ahsp_components.catalog_item_id is null
      or exists (
        select 1 from public.price_catalog c
        where c.id = ahsp_components.catalog_item_id and c.user_id = auth.uid()
      )
    )
  );

drop policy if exists "ahsp_components_update_own" on public.ahsp_components;
create policy "ahsp_components_update_own" on public.ahsp_components
  for update to authenticated
  using (
    exists (
      select 1 from public.ahsp_analyses a
      where a.id = ahsp_components.analysis_id and a.user_id = auth.uid()
    )
  )
  with check (
    exists (
      select 1 from public.ahsp_analyses a
      where a.id = ahsp_components.analysis_id and a.user_id = auth.uid()
    )
    and (
      ahsp_components.catalog_item_id is null
      or exists (
        select 1 from public.price_catalog c
        where c.id = ahsp_components.catalog_item_id and c.user_id = auth.uid()
      )
    )
  );

-- ----------------------------------------------------------------------------
-- 4. Pin `search_path` pada fungsi trigger `public.set_updated_at()`
-- ----------------------------------------------------------------------------

create or replace function public.set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = pg_catalog.now();
  return new;
end;
$$;

-- ----------------------------------------------------------------------------
-- 5. Batas panjang teks yang wajar (NOT VALID agar aman untuk data lama)
-- ----------------------------------------------------------------------------

do $$
begin
  -- projects
  if not exists (
    select 1 from pg_constraint where conname = 'projects_name_length_chk'
  ) then
    alter table public.projects
      add constraint projects_name_length_chk
      check (char_length(name) <= 200) not valid;
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'projects_client_length_chk'
  ) then
    alter table public.projects
      add constraint projects_client_length_chk
      check (client is null or char_length(client) <= 200) not valid;
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'projects_location_length_chk'
  ) then
    alter table public.projects
      add constraint projects_location_length_chk
      check (location is null or char_length(location) <= 300) not valid;
  end if;

  -- rab_documents
  if not exists (
    select 1 from pg_constraint where conname = 'rab_documents_title_length_chk'
  ) then
    alter table public.rab_documents
      add constraint rab_documents_title_length_chk
      check (char_length(title) <= 200) not valid;
  end if;

  -- rab_items
  if not exists (
    select 1 from pg_constraint where conname = 'rab_items_description_length_chk'
  ) then
    alter table public.rab_items
      add constraint rab_items_description_length_chk
      check (char_length(description) <= 2000) not valid;
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'rab_items_unit_length_chk'
  ) then
    alter table public.rab_items
      add constraint rab_items_unit_length_chk
      check (char_length(unit) <= 64) not valid;
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'rab_items_group_name_length_chk'
  ) then
    alter table public.rab_items
      add constraint rab_items_group_name_length_chk
      check (group_name is null or char_length(group_name) <= 250) not valid;
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'rab_items_subgroup_name_length_chk'
  ) then
    alter table public.rab_items
      add constraint rab_items_subgroup_name_length_chk
      check (subgroup_name is null or char_length(subgroup_name) <= 250) not valid;
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'rab_items_item_group_name_length_chk'
  ) then
    alter table public.rab_items
      add constraint rab_items_item_group_name_length_chk
      check (item_group_name is null or char_length(item_group_name) <= 250) not valid;
  end if;

  -- price_catalog
  if not exists (
    select 1 from pg_constraint where conname = 'price_catalog_name_length_chk'
  ) then
    alter table public.price_catalog
      add constraint price_catalog_name_length_chk
      check (char_length(name) <= 200) not valid;
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'price_catalog_category_length_chk'
  ) then
    alter table public.price_catalog
      add constraint price_catalog_category_length_chk
      check (char_length(category) <= 100) not valid;
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'price_catalog_unit_length_chk'
  ) then
    alter table public.price_catalog
      add constraint price_catalog_unit_length_chk
      check (char_length(unit) <= 64) not valid;
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'price_catalog_description_length_chk'
  ) then
    alter table public.price_catalog
      add constraint price_catalog_description_length_chk
      check (description is null or char_length(description) <= 2000) not valid;
  end if;

  -- ahsp_analyses
  if not exists (
    select 1 from pg_constraint where conname = 'ahsp_analyses_name_length_chk'
  ) then
    alter table public.ahsp_analyses
      add constraint ahsp_analyses_name_length_chk
      check (char_length(name) <= 200) not valid;
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'ahsp_analyses_category_length_chk'
  ) then
    alter table public.ahsp_analyses
      add constraint ahsp_analyses_category_length_chk
      check (char_length(category) <= 100) not valid;
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'ahsp_analyses_unit_length_chk'
  ) then
    alter table public.ahsp_analyses
      add constraint ahsp_analyses_unit_length_chk
      check (char_length(unit) <= 64) not valid;
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'ahsp_analyses_description_length_chk'
  ) then
    alter table public.ahsp_analyses
      add constraint ahsp_analyses_description_length_chk
      check (description is null or char_length(description) <= 2000) not valid;
  end if;

  -- ahsp_components
  if not exists (
    select 1 from pg_constraint where conname = 'ahsp_components_resource_name_length_chk'
  ) then
    alter table public.ahsp_components
      add constraint ahsp_components_resource_name_length_chk
      check (char_length(resource_name) <= 200) not valid;
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'ahsp_components_resource_category_length_chk'
  ) then
    alter table public.ahsp_components
      add constraint ahsp_components_resource_category_length_chk
      check (char_length(resource_category) <= 100) not valid;
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'ahsp_components_unit_length_chk'
  ) then
    alter table public.ahsp_components
      add constraint ahsp_components_unit_length_chk
      check (char_length(unit) <= 64) not valid;
  end if;
end;
$$;
