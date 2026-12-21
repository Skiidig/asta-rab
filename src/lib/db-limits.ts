/**
 * Batas panjang teks sesuai constraint `CHECK (char_length(...) <= ...)` di
 * `supabase/migrations/0006_security_and_precision.sql` (sumber kebenaran
 * tunggal untuk guard sisi klien: import Excel, helper normalisasi, dan
 * atribut `maxLength` pada dialog formulir).
 *
 * Nilai yang disimpan melebihi batas ini akan ditolak Postgres dengan error
 * `22001` (string_data_right_truncation), jadi semua jalur penulisan harus
 * memvalidasi atau memotong teks sebelum insert/update.
 */
export const DB_LIMITS = {
  projectName: 200,
  projectClient: 200,
  projectLocation: 300,
  documentTitle: 200,
  itemDescription: 2000,
  itemUnit: 64,
  groupName: 250,
  subgroupName: 250,
  itemGroupName: 250,
  catalogName: 200,
  catalogCategory: 100,
  catalogUnit: 64,
  catalogDescription: 2000,
  ahspName: 200,
  ahspCategory: 100,
  ahspUnit: 64,
  ahspDescription: 2000,
  ahspResourceName: 200,
  ahspResourceCategory: 100,
  ahspComponentUnit: 64,
} as const;

/**
 * Batas atas angka `numeric` Postgres untuk kolom RAB (lihat
 * `supabase/schema.sql`): `volume numeric(18,6)` memuat < 1e12 dan
 * `unit_price numeric(16,2)` memuat < 1e14. Batas dipakai eksklusif karena
 * angka JS `number` di dekat batas dibulatkan ke atas oleh representasi
 * biner; nilai yang lolos perbandingan ini pasti muat di kolom.
 */
export const DB_NUMERIC_BOUNDS = {
  rabVolumeExclusive: 1_000_000_000_000,
  rabUnitPriceExclusive: 100_000_000_000_000,
} as const;

/** Potong teks agar tidak melewati batas panjang kolom database. */
export function clampDbText(
  value: string | null | undefined,
  maxLength: number,
): string {
  const text = typeof value === "string" ? value : String(value ?? "");
  return text.length > maxLength ? text.slice(0, maxLength) : text;
}
