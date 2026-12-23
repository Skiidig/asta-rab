import { clampDbText, DB_LIMITS } from "@/lib/db-limits";
import { normalizeCatalogCategory, type CatalogItemInput } from "@/lib/catalog";
import { quantizeRabUnitPrice } from "@/lib/rab-calc";
import type { CatalogItem } from "@/types";

import { getSupabaseClient } from "./client";
import { mapSupabaseError, type SupabaseErrorLike } from "./errors";
import { fetchAllPages, type PageResponse } from "./paginate";
import { asNonNegativeNumber, asText, asUnit } from "./shared";

/**
 * Akses data katalog harga (`public.price_catalog`).
 *
 * Semua query tunduk pada RLS: baris selalu milik pengguna yang sedang masuk,
 * dan `user_id` diisi otomatis oleh database (`default auth.uid()`).
 */

export interface CatalogRow {
  id: string;
  user_id: string;
  name: string;
  category: string;
  unit: string;
  unit_price: number | string;
  description: string | null;
  created_at: string;
  updated_at: string;
}

export function mapCatalogRow(row: CatalogRow): CatalogItem {
  return {
    id: row.id,
    name: asText(row.name).trim() || "Tanpa nama",
    category: normalizeCatalogCategory(row.category),
    unit: asUnit(row.unit),
    unitPrice: asNonNegativeNumber(row.unit_price),
    description: asText(row.description),
    createdAt: row.created_at,
    updatedAt: row.updated_at ?? row.created_at,
  };
}

function catalogError(action: string, error: SupabaseErrorLike | null) {
  return mapSupabaseError(`Gagal ${action}`, error, {
    PGRST205: "Fitur katalog harga belum tersedia di server. Silakan coba lagi nanti.",
  });
}

function catalogColumns(input: CatalogItemInput) {
  return {
    name: clampDbText(input.name.trim(), DB_LIMITS.catalogName),
    category: clampDbText(
      normalizeCatalogCategory(input.category),
      DB_LIMITS.catalogCategory,
    ),
    unit: clampDbText(input.unit, DB_LIMITS.catalogUnit),
    unit_price: quantizeRabUnitPrice(input.unitPrice),
    description:
      clampDbText(input.description.trim(), DB_LIMITS.catalogDescription) || null,
  };
}

export const CATALOG_COLUMNS =
  "id, user_id, name, category, unit, unit_price, description, created_at, updated_at";

/** Daftar katalog milik pengguna, urut nama (berhalaman penuh). */
export async function fetchCatalogItems(): Promise<CatalogItem[]> {
  const supabase = getSupabaseClient();
  const rows = await fetchAllPages<CatalogRow>(
    "katalog harga",
    async (from, to): Promise<PageResponse<CatalogRow>> => {
      const { data, error } = await supabase
        .from("price_catalog")
        .select(CATALOG_COLUMNS)
        .order("name", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to);
      return { data: (data as CatalogRow[] | null) ?? null, error };
    },
  );

  return rows.map(mapCatalogRow);
}

export async function createCatalogItemRecord(
  input: CatalogItemInput,
): Promise<CatalogItem> {
  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from("price_catalog")
    .insert(catalogColumns(input))
    .select(CATALOG_COLUMNS)
    .single();

  if (error) throw catalogError("menyimpan item katalog", error);
  if (!data) throw new Error("Item katalog tersimpan tetapi tidak dapat dibaca kembali.");

  return mapCatalogRow(data as CatalogRow);
}

export async function updateCatalogItemRecord(
  id: string,
  input: CatalogItemInput,
): Promise<CatalogItem> {
  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from("price_catalog")
    .update(catalogColumns(input))
    .eq("id", id)
    .select(CATALOG_COLUMNS)
    .single();

  if (error) throw catalogError("memperbarui item katalog", error);
  if (!data) throw new Error("Item katalog tidak ditemukan.");

  return mapCatalogRow(data as CatalogRow);
}

export async function deleteCatalogItemRecord(id: string): Promise<void> {
  const supabase = getSupabaseClient();
  const { error } = await supabase.from("price_catalog").delete().eq("id", id);
  if (error) throw catalogError("menghapus item katalog", error);
}
