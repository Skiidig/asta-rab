import {
  clampCoefficient,
  clampUnitPrice,
  normalizeOverheadProfitPercent,
  normalizeResourceCategory,
  normalizeAhspCategory,
  type AhspAnalysisInput,
  type AhspComponentInput,
} from "@/lib/ahsp";
import { clampDbText, DB_LIMITS } from "@/lib/db-limits";
import { quantizeRabUnitPrice, quantizeRabVolume } from "@/lib/rab-calc";
import type {
  AhspAnalysis,
  AhspAnalysisDetail,
  AhspComponent,
} from "@/types";

import { getSupabaseClient } from "./client";
import { mapSupabaseError, type SupabaseErrorLike } from "./errors";
import { fetchAllPages, type PageResponse } from "./paginate";
import { asNonNegativeNumber, asText, asUnit } from "./shared";

export const AHSP_ANALYSIS_COLUMNS =
  "id, user_id, name, category, unit, description, overhead_profit_percent, created_at, updated_at";
export const AHSP_COMPONENT_COLUMNS =
  "id, analysis_id, catalog_item_id, resource_name, resource_category, unit, coefficient, unit_price, created_at, updated_at";

/**
 * Akses data AHSP (`public.ahsp_analyses` + `public.ahsp_components`).
 *
 * Semua query tunduk pada RLS: analisis hanya milik pengguna yang masuk, dan
 * komponen mengikuti kepemilikan analisisnya.
 */

export interface AhspAnalysisRow {
  id: string;
  user_id: string;
  name: string;
  category: string;
  unit: string;
  description: string | null;
  overhead_profit_percent?: number | string | null;
  created_at: string;
  updated_at: string;
}

export interface AhspComponentRow {
  id: string;
  analysis_id: string;
  catalog_item_id: string | null;
  resource_name: string;
  resource_category: string;
  unit: string;
  coefficient: number | string;
  unit_price: number | string;
  created_at: string;
  updated_at: string;
}

export function mapAhspAnalysisRow(row: AhspAnalysisRow): AhspAnalysis {
  const overheadProfitPercent = normalizeOverheadProfitPercent(
    row.overhead_profit_percent,
  );
  return {
    id: row.id,
    name: asText(row.name).trim() || "Tanpa nama",
    category: normalizeAhspCategory(row.category),
    unit: asUnit(row.unit),
    description: asText(row.description),
    ...(overheadProfitPercent > 0 ? { overheadProfitPercent } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at ?? row.created_at,
  };
}

export function mapAhspComponentRow(row: AhspComponentRow): AhspComponent {
  return {
    id: row.id,
    analysisId: row.analysis_id,
    catalogItemId: row.catalog_item_id ?? null,
    resourceName: asText(row.resource_name).trim(),
    resourceCategory: normalizeResourceCategory(row.resource_category),
    unit: asUnit(row.unit),
    coefficient: asNonNegativeNumber(row.coefficient),
    unitPrice: asNonNegativeNumber(row.unit_price),
    createdAt: row.created_at,
    updatedAt: row.updated_at ?? row.created_at,
  };
}

function ahspError(action: string, error: SupabaseErrorLike | null) {
  return mapSupabaseError(`Gagal ${action}`, error, {
    PGRST205: "Fitur AHSP belum tersedia di server. Silakan coba lagi nanti.",
    "23503":
      "Item katalog yang dipilih sudah tidak tersedia. Pilih item lain atau isi komponen secara manual.",
  });
}

function analysisColumns(input: AhspAnalysisInput) {
  return {
    name: clampDbText(input.name.trim(), DB_LIMITS.ahspName),
    category: clampDbText(
      normalizeAhspCategory(input.category),
      DB_LIMITS.ahspCategory,
    ),
    unit: clampDbText(input.unit, DB_LIMITS.ahspUnit),
    description:
      clampDbText(input.description.trim(), DB_LIMITS.ahspDescription) || null,
    ...(input.overheadProfitPercent !== undefined
      ? {
          overhead_profit_percent: normalizeOverheadProfitPercent(
            input.overheadProfitPercent,
          ),
        }
      : {}),
  };
}

function componentColumns(input: AhspComponentInput) {
  return {
    catalog_item_id: input.catalogItemId,
    resource_name: clampDbText(
      input.resourceName.trim(),
      DB_LIMITS.ahspResourceName,
    ),
    resource_category: clampDbText(
      normalizeResourceCategory(input.resourceCategory),
      DB_LIMITS.ahspResourceCategory,
    ),
    unit: clampDbText(input.unit, DB_LIMITS.ahspComponentUnit),
    coefficient: clampCoefficient(quantizeRabVolume(input.coefficient)),
    unit_price: clampUnitPrice(quantizeRabUnitPrice(input.unitPrice)),
  };
}

/* -------------------------------------------------------------------------- */
/*  Reads                                                                     */
/* -------------------------------------------------------------------------- */

/** Semua analisis milik pengguna beserta komponennya (berhalaman penuh). */
export async function fetchAhspAnalyses(): Promise<AhspAnalysisDetail[]> {
  const supabase = getSupabaseClient();

  const analysisPage = async (
    from: number,
    to: number,
  ): Promise<PageResponse<AhspAnalysisRow>> => {
    const { data, error } = await supabase
      .from("ahsp_analyses")
      .select(AHSP_ANALYSIS_COLUMNS)
      .order("name", { ascending: true })
      .order("id", { ascending: true })
      .range(from, to);
    return { data: (data as AhspAnalysisRow[] | null) ?? null, error };
  };

  const componentPage = async (
    from: number,
    to: number,
  ): Promise<PageResponse<AhspComponentRow>> => {
    const { data, error } = await supabase
      .from("ahsp_components")
      .select(AHSP_COMPONENT_COLUMNS)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .range(from, to);
    return { data: (data as AhspComponentRow[] | null) ?? null, error };
  };

  const [analysisRows, componentRows] = await Promise.all([
    fetchAllPages<AhspAnalysisRow>("analisis AHSP", analysisPage),
    fetchAllPages<AhspComponentRow>("komponen AHSP", componentPage),
  ]);

  const componentsByAnalysis = new Map<string, AhspComponent[]>();
  for (const row of componentRows) {
    const component = mapAhspComponentRow(row);
    const list = componentsByAnalysis.get(component.analysisId) ?? [];
    list.push(component);
    componentsByAnalysis.set(component.analysisId, list);
  }

  return analysisRows.map((row) => {
    const analysis = mapAhspAnalysisRow(row);
    return {
      ...analysis,
      components: componentsByAnalysis.get(analysis.id) ?? [],
    };
  });
}

/** Satu analisis AHSP beserta seluruh komponennya, atau `null` bila tidak ada. */
export async function fetchAhspAnalysisById(
  id: string,
): Promise<AhspAnalysisDetail | null> {
  const supabase = getSupabaseClient();

  const analysisPromise = supabase
    .from("ahsp_analyses")
    .select(AHSP_ANALYSIS_COLUMNS)
    .eq("id", id)
    .maybeSingle();

  const componentPage = async (
    from: number,
    to: number,
  ): Promise<PageResponse<AhspComponentRow>> => {
    const { data, error } = await supabase
      .from("ahsp_components")
      .select(AHSP_COMPONENT_COLUMNS)
      .eq("analysis_id", id)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .range(from, to);
    return { data: (data as AhspComponentRow[] | null) ?? null, error };
  };

  const [analysisResult, componentResult] = await Promise.allSettled([
    analysisPromise,
    fetchAllPages<AhspComponentRow>("komponen AHSP", componentPage),
  ]);

  if (analysisResult.status === "rejected") {
    throw analysisResult.reason;
  }

  const { data: analysisRow, error: analysisError } = analysisResult.value;
  if (analysisError) {
    if (analysisError.code === "22P02") return null;
    throw ahspError("memuat analisis AHSP", analysisError);
  }
  if (!analysisRow) return null;

  if (componentResult.status === "rejected") {
    throw componentResult.reason;
  }

  return {
    ...mapAhspAnalysisRow(analysisRow as AhspAnalysisRow),
    components: componentResult.value.map(mapAhspComponentRow),
  };
}

/* -------------------------------------------------------------------------- */
/*  Analysis writes                                                           */
/* -------------------------------------------------------------------------- */

export async function createAhspAnalysisRecord(
  input: AhspAnalysisInput,
): Promise<AhspAnalysis> {
  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from("ahsp_analyses")
    .insert(analysisColumns(input))
    .select(AHSP_ANALYSIS_COLUMNS)
    .single();

  if (error) throw ahspError("menyimpan analisis AHSP", error);
  if (!data) throw new Error("Analisis tersimpan tetapi tidak dapat dibaca kembali.");

  return mapAhspAnalysisRow(data as AhspAnalysisRow);
}

export async function updateAhspAnalysisRecord(
  id: string,
  input: AhspAnalysisInput,
): Promise<AhspAnalysis> {
  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from("ahsp_analyses")
    .update(analysisColumns(input))
    .eq("id", id)
    .select(AHSP_ANALYSIS_COLUMNS)
    .single();

  if (error) throw ahspError("memperbarui analisis AHSP", error);
  if (!data) throw new Error("Analisis AHSP tidak ditemukan.");

  return mapAhspAnalysisRow(data as AhspAnalysisRow);
}

export async function deleteAhspAnalysisRecord(id: string): Promise<void> {
  const supabase = getSupabaseClient();
  const { error } = await supabase.from("ahsp_analyses").delete().eq("id", id);
  if (error) throw ahspError("menghapus analisis AHSP", error);
}

/* -------------------------------------------------------------------------- */
/*  Component writes                                                          */
/* -------------------------------------------------------------------------- */

export async function createAhspComponentRecord(
  analysisId: string,
  input: AhspComponentInput,
): Promise<AhspComponent> {
  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from("ahsp_components")
    .insert({ analysis_id: analysisId, ...componentColumns(input) })
    .select(AHSP_COMPONENT_COLUMNS)
    .single();

  if (error) throw ahspError("menyimpan komponen AHSP", error);
  if (!data) throw new Error("Komponen tersimpan tetapi tidak dapat dibaca kembali.");

  return mapAhspComponentRow(data as AhspComponentRow);
}

export async function updateAhspComponentRecord(
  id: string,
  input: AhspComponentInput,
): Promise<AhspComponent> {
  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from("ahsp_components")
    .update(componentColumns(input))
    .eq("id", id)
    .select(AHSP_COMPONENT_COLUMNS)
    .single();

  if (error) throw ahspError("memperbarui komponen AHSP", error);
  if (!data) throw new Error("Komponen AHSP tidak ditemukan.");

  return mapAhspComponentRow(data as AhspComponentRow);
}

/**
 * Selaraskan harga komponen AHSP yang tertaut ke item katalog setelah harga
 * master berubah. RLS membatasi update ke komponen milik pengguna sendiri.
 */
export async function syncAhspComponentPricesForCatalogItem(
  catalogItemId: string,
  unitPrice: number,
): Promise<void> {
  const supabase = getSupabaseClient();
  const { error } = await supabase
    .from("ahsp_components")
    .update({ unit_price: clampUnitPrice(quantizeRabUnitPrice(unitPrice)) })
    .eq("catalog_item_id", catalogItemId);

  if (error) throw ahspError("menyelaraskan harga komponen AHSP", error);
}

export async function deleteAhspComponentRecord(id: string): Promise<void> {
  const supabase = getSupabaseClient();
  const { error } = await supabase.from("ahsp_components").delete().eq("id", id);
  if (error) throw ahspError("menghapus komponen AHSP", error);
}
