-- ============================================================================
-- 0011 — Rekonsiliasi constraint & index `rab_items` untuk database lama
--
-- Jalankan di Supabase Dashboard → SQL Editor setelah
-- 0010_catalog_price_cascade.sql.
--
-- Latar belakang:
--   `supabase/schema.sql` (instalasi baru) sudah memiliki `rab_items.volume`
--   dan `rab_items.unit_price` NOT NULL dengan CHECK >= 0, plus index
--   `rab_documents(project_id)`. Database yang dimigrasikan dari 0002–0009
--   bisa saja belum memiliki constraint/index tersebut. Migrasi ini
--   menyelaraskannya secara non-destruktif dan idempotent.
--
-- Keamanan data:
--   * Guard membatalkan migrasi bila ada volume/harga NULL (tidak menghapus
--     atau menebak data).
--   * CHECK ditambahkan `NOT VALID` agar baris lama tidak menggagalkan
--     migrasi; INSERT/UPDATE baru tetap divalidasi ketat. Setelah data lama
--     terbukti bersih, jalankan `VALIDATE CONSTRAINT` manual.
-- ============================================================================

do $$
begin
  if exists (select 1 from public.rab_items where volume is null) then
    raise exception '0011 dibatalkan: rab_items.volume masih memiliki nilai NULL.';
  end if;
  if exists (select 1 from public.rab_items where unit_price is null) then
    raise exception '0011 dibatalkan: rab_items.unit_price masih memiliki nilai NULL.';
  end if;
  if exists (select 1 from public.rab_items where volume < 0) then
    raise exception '0011 dibatalkan: rab_items.volume memiliki nilai negatif.';
  end if;
  if exists (select 1 from public.rab_items where unit_price < 0) then
    raise exception '0011 dibatalkan: rab_items.unit_price memiliki nilai negatif.';
  end if;
end;
$$;

alter table public.rab_items
  alter column volume set default 1,
  alter column volume set not null,
  alter column unit_price set default 0,
  alter column unit_price set not null;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conrelid = 'public.rab_items'::regclass
      and conname = 'rab_items_volume_check'
  ) then
    alter table public.rab_items
      add constraint rab_items_volume_check
      check (volume >= 0) not valid;
  end if;

  if not exists (
    select 1
    from pg_constraint
    where conrelid = 'public.rab_items'::regclass
      and conname = 'rab_items_unit_price_check'
  ) then
    alter table public.rab_items
      add constraint rab_items_unit_price_check
      check (unit_price >= 0) not valid;
  end if;
end;
$$;

create index if not exists rab_documents_project_id_idx
  on public.rab_documents (project_id);

-- Data lama sudah dipastikan bersih oleh guard di atas, jadi kedua CHECK
-- dapat langsung divalidasi (idempoten bila constraint sudah validated).
alter table public.rab_items validate constraint rab_items_volume_check;
alter table public.rab_items validate constraint rab_items_unit_price_check;
