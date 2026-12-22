-- ============================================================================
-- 0010 — Cascade harga katalog → komponen AHSP yang tertaut
--
-- Jalankan di Supabase Dashboard → SQL Editor setelah
-- 0009_ahsp_overhead_ppn.sql.
--
-- Aturan bisnis:
--   * Komponen AHSP yang dibuat dari item katalog menyimpan `catalog_item_id`.
--   * Saat `price_catalog.unit_price` berubah, seluruh komponen AHSP milik
--     pengguna yang sama dengan `catalog_item_id` tersebut wajib memakai harga
--     baru — tanpa nilai basi (stale) — sehingga total analisa AHSP langsung
--     mengikuti harga master terbaru.
--   * Komponen yang tidak tertaut (input manual) dan item RAB (snapshot) tidak
--     disentuh.
--
-- Keamanan:
--   * Fungsi trigger `security definer` dengan `search_path = ''`; update
--     dibatasi eksplisit ke analisa milik `NEW.user_id` sehingga RLS antar
--     pengguna tidak pernah dilampaui.
--   * EXECUTE dicabut dari public/anon/authenticated (trigger tetap berjalan).
--
-- Idempotent: aman dijalankan ulang.
-- ============================================================================

create or replace function public.sync_ahsp_component_prices_on_catalog_update()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.unit_price is distinct from old.unit_price then
    update public.ahsp_components ac
       set unit_price = new.unit_price
      from public.ahsp_analyses a
     where a.id = ac.analysis_id
       and a.user_id = new.user_id
       and ac.catalog_item_id = new.id
       and ac.unit_price is distinct from new.unit_price;
  end if;
  return new;
end;
$$;

revoke all on function public.sync_ahsp_component_prices_on_catalog_update()
  from public, anon, authenticated;

drop trigger if exists price_catalog_sync_ahsp_price on public.price_catalog;
create trigger price_catalog_sync_ahsp_price
  after update of unit_price on public.price_catalog
  for each row execute function public.sync_ahsp_component_prices_on_catalog_update();

comment on function public.sync_ahsp_component_prices_on_catalog_update() is
  'Menyelaraskan unit_price komponen AHSP tertaut saat harga katalog berubah (cascade harga master).';
