import { DB_LIMITS, clampDbText } from "../db-limits";
import type { RabUnit } from "../../types";

/** Normalisasi teks nullable dari database menjadi string kosong. */
export function asText(value: string | null | undefined): string {
  return value ?? "";
}

/** Parsing angka non-negatif; nilai tidak valid atau negatif menjadi 0. */
export function asNonNegativeNumber(
  value: number | string | null | undefined,
): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

/**
 * Satuan disimpan sebagai teks bebas: satuan kustom (mis. `"m'"`, `"Point"`)
 * dipertahankan apa adanya saat dibaca kembali, hanya fallback ke `"unit"`
 * bila kosong. Teks dipotong ke batas kolom DB (`itemUnit`, 64 karakter)
 * agar data lama yang melebihi batas tidak menyebar ke penulisan berikutnya.
 */
export function asUnit(value: string | null | undefined): RabUnit {
  return clampDbText(asText(value).trim(), DB_LIMITS.itemUnit) || "unit";
}

/** Ubah nama proyek/dokumen menjadi potongan nama berkas ASCII yang aman. */
export function slugifyFileName(
  source: string,
  fallback: string,
  maxLength = 60,
): string {
  const slug = source
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, maxLength)
    .replace(/_+$/g, "");

  return slug || fallback;
}
