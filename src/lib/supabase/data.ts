import {
  DEFAULT_PPN_RATE,
  calculateRabTotals,
  normalizePercent,
  quantizeRabUnitPrice,
  quantizeRabVolume,
  sanitizeNumber,
  sumAmounts,
} from "@/lib/rab-calc";
import { DB_LIMITS, clampDbText } from "@/lib/db-limits";
import { fetchAllPages, type PageResponse } from "./paginate";
import { normalizeProjectStatus } from "@/lib/status";
import type {
  Project,
  ProjectStatus,
  RabDocument,
  RabUnit,
  RabWorkItem,
} from "@/types";

import { getSupabaseClient } from "./client";
import { mapSupabaseError, type SupabaseErrorLike } from "./errors";
import { asNonNegativeNumber, asText, asUnit } from "./shared";

/** Kolom eksplisit agar query tidak menarik kolom yang tidak dipakai UI. */
export const PROJECT_COLUMNS =
  "id, name, client, location, date, status, created_at";
export const DOCUMENT_COLUMNS =
  "id, project_id, title, date, created_at, ppn_enabled, ppn_rate";
export const DOCUMENT_SUMMARY_COLUMNS =
  "id, project_id, title, date, created_at, ppn_enabled, ppn_rate, item_count, subtotal, ppn_amount, total";
export const RAB_ITEM_COLUMNS =
  "id, rab_id, description, volume, unit, unit_price, created_at, group_name, subgroup_name, item_group_name, sort_order";

/* -------------------------------------------------------------------------- */
/*  Raw row types                                                             */
/* -------------------------------------------------------------------------- */

export interface ProjectRow {
  id: string;
  name: string;
  client: string | null;
  location: string | null;
  date: string | null;
  status: string;
  created_at: string;
}

export interface RabDocumentRow {
  id: string;
  project_id: string;
  title: string;
  date: string | null;
  created_at: string;
  ppn_enabled?: boolean | null;
  ppn_rate?: number | string | null;
}

export interface RabDocumentSummaryRow extends RabDocumentRow {
  item_count: number | string;
  subtotal?: number | string | null;
  ppn_amount?: number | string | null;
  total: number | string;
}

interface RabItemTotalRow {
  rab_id: string;
  volume: number | string;
  unit_price: number | string;
}

export interface RabItemRow {
  id: string;
  rab_id: string;
  description: string;
  volume: number | string;
  unit: string;
  unit_price: number | string;
  created_at: string;
  /** Kolom struktur (migrasi 0005); NULL untuk dokumen lama. */
  group_name: string | null;
  subgroup_name: string | null;
  item_group_name: string | null;
  sort_order: number | null;
}

/* -------------------------------------------------------------------------- */
/*  Domain mapping                                                            */
/* -------------------------------------------------------------------------- */

/** ISO date accepted by a Postgres `date` column, or `null`. */
export function normalizeDate(value: string | null | undefined) {
  const trimmed = (value ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return null;
  const parsed = new Date(`${trimmed}T00:00:00Z`);
  if (!Number.isFinite(parsed.getTime())) return null;
  // `Date` rolls impossible calendar dates over (Feb 30 -> Mar 2), so the
  // parsed components must round-trip exactly or the date is not real.
  const isRealCalendarDate =
    parsed.getUTCFullYear() === Number(trimmed.slice(0, 4)) &&
    parsed.getUTCMonth() + 1 === Number(trimmed.slice(5, 7)) &&
    parsed.getUTCDate() === Number(trimmed.slice(8, 10));
  return isRealCalendarDate ? trimmed : null;
}

/** Stable, human-friendly number derived from the row id and creation year. */
function documentNumber(createdAt: string, id: string) {
  const parsed = new Date(createdAt);
  const year = Number.isFinite(parsed.getTime())
    ? parsed.getFullYear()
    : new Date().getFullYear();
  return `RAB-${year}-${id.replace(/-/g, "").slice(0, 8).toUpperCase()}`;
}

export function mapProjectRow(row: ProjectRow): Project {
  return {
    id: row.id,
    name: row.name,
    client: asText(row.client),
    location: asText(row.location),
    startDate: asText(row.date),
    status: normalizeProjectStatus(row.status),
    createdAt: row.created_at,
    documentCount: 0,
    totalRab: 0,
  };
}

export function mapDocumentRow(row: RabDocumentRow): RabDocument {
  const document: RabDocument = {
    id: row.id,
    number: documentNumber(row.created_at, row.id),
    title: asText(row.title) || "Dokumen RAB",
    projectId: row.project_id,
    projectName: "",
    date: asText(row.date),
    total: 0,
    itemCount: 0,
    createdAt: row.created_at,
  };

  // Dokumen lama (kolom PPN belum ada / nonaktif tarif default) tetap
  // menghasilkan bentuk objek yang persis sama seperti sebelumnya.
  if (row.ppn_enabled === true) {
    document.ppnEnabled = true;
    document.ppnRate = normalizePercent(
      row.ppn_rate ?? DEFAULT_PPN_RATE,
      DEFAULT_PPN_RATE,
    );
  } else if (row.ppn_rate !== null && row.ppn_rate !== undefined) {
    const ppnRate = normalizePercent(row.ppn_rate, DEFAULT_PPN_RATE);
    if (ppnRate !== DEFAULT_PPN_RATE) document.ppnRate = ppnRate;
  }

  return document;
}

export function mapDocumentSummaryRow(row: RabDocumentSummaryRow): RabDocument {
  const summary: RabDocument = {
    ...mapDocumentRow(row),
    itemCount: Math.trunc(asNonNegativeNumber(row.item_count)),
    total: asNonNegativeNumber(row.total),
  };

  if (row.ppn_enabled === true) {
    summary.subtotal = asNonNegativeNumber(row.subtotal);
    summary.ppnAmount = asNonNegativeNumber(row.ppn_amount);
  }

  return summary;
}

export function mapWorkItemRow(row: RabItemRow): RabWorkItem {
  const item: RabWorkItem = {
    id: row.id,
    description: asText(row.description),
    volume: asNonNegativeNumber(row.volume),
    unit: asUnit(row.unit),
    unitPrice: asNonNegativeNumber(row.unit_price),
  };

  // Hanya sertakan konteks struktur bila ada, agar dokumen lama tetap persis
  // seperti sebelumnya (tanpa field tambahan yang bernilai null).
  const groupName = asText(row.group_name).trim();
  const subgroupName = asText(row.subgroup_name).trim();
  const itemGroupName = asText(row.item_group_name).trim();

  if (groupName) item.groupName = groupName;
  if (subgroupName) item.subgroupName = subgroupName;
  if (itemGroupName) item.itemGroupName = itemGroupName;
  if (typeof row.sort_order === "number" && Number.isFinite(row.sort_order)) {
    item.sortOrder = row.sort_order;
  }

  return item;
}

/* -------------------------------------------------------------------------- */
/*  Derived workspace                                                         */
/* -------------------------------------------------------------------------- */

export interface WorkspaceData {
  projects: Project[];
  documents: RabDocument[];
  /**
   * Item pekerjaan per dokumen yang sudah dimuat ke memori.
   *
   * Kunci yang tidak ada (`undefined`) menandakan item dokumen belum dimuat
   * (lazy load), berbeda dari `[]` yang menandakan dokumen sudah dimuat dan
   * memang memiliki 0 item.
   */
  items: Record<string, RabWorkItem[]>;
}

export const EMPTY_WORKSPACE: WorkspaceData = {
  projects: [],
  documents: [],
  items: {},
};

/**
 * Recompute every value derived from other records: item totals, document
 * counts, project names, and per-project document totals. Documents whose
 * project is missing are dropped so the relationship graph stays consistent.
 *
 * Untuk dokumen yang itemnya belum dimuat (`workspace.items[id] === undefined`),
 * `total` dan `itemCount` dari ringkasan server dipertahankan apa adanya.
 */
export function recomputeWorkspace(workspace: WorkspaceData): WorkspaceData {
  const projectById = new Map(
    workspace.projects.map((project) => [project.id, project]),
  );

  const documents = workspace.documents
    .filter((document) => projectById.has(document.projectId))
    .map((document) => {
      const loadedItems = workspace.items[document.id];
      const hasLoadedItems = Array.isArray(loadedItems);
      const projectName = projectById.get(document.projectId)?.name ?? "";

      if (!hasLoadedItems) {
        return {
          ...document,
          projectName,
          total: sanitizeNumber(document.total),
          itemCount: Math.max(0, Math.trunc(sanitizeNumber(document.itemCount))),
        };
      }

      const totals = calculateRabTotals(loadedItems, {
        ppnEnabled: document.ppnEnabled === true,
        ppnRate: document.ppnRate,
      });
      const next: RabDocument = {
        ...document,
        projectName,
        total: totals.grandTotal,
        itemCount: loadedItems.length,
      };

      if (document.ppnEnabled === true) {
        next.subtotal = totals.subtotal;
        next.ppnAmount = totals.ppnAmount;
      } else {
        delete next.subtotal;
        delete next.ppnAmount;
      }

      return next;
    })
    .sort(
      (a, b) =>
        b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id),
    );

  const documentIds = new Set(documents.map((document) => document.id));
  const items = Object.fromEntries(
    Object.entries(workspace.items).filter(
      ([documentId, entry]) =>
        documentIds.has(documentId) && Array.isArray(entry),
    ),
  );

  const documentCount = new Map<string, number>();
  const documentTotals = new Map<string, number[]>();

  for (const document of documents) {
    documentCount.set(
      document.projectId,
      (documentCount.get(document.projectId) ?? 0) + 1,
    );
    const list = documentTotals.get(document.projectId) ?? [];
    list.push(document.total);
    documentTotals.set(document.projectId, list);
  }

  return {
    projects: workspace.projects.map((project) => ({
      ...project,
      documentCount: documentCount.get(project.id) ?? 0,
      totalRab: sumAmounts(documentTotals.get(project.id) ?? []),
    })),
    documents,
    items,
  };
}

/* -------------------------------------------------------------------------- */
/*  Errors                                                                    */
/* -------------------------------------------------------------------------- */

function queryError(label: string, error: SupabaseErrorLike | null) {
  return mapSupabaseError(`Gagal memuat ${label}`, error);
}

function writeError(action: string, error: SupabaseErrorLike | null) {
  return mapSupabaseError(`Gagal ${action}`, error);
}

/* -------------------------------------------------------------------------- */
/*  Reads                                                                     */
/* -------------------------------------------------------------------------- */

const MISSING_SUMMARY_VIEW_CODES = new Set(["PGRST205", "42P01", "42703"]);

function isMissingSummaryViewError(error: SupabaseErrorLike | null): boolean {
  const code = error?.code?.trim().toUpperCase();
  if (code && MISSING_SUMMARY_VIEW_CODES.has(code)) return true;

  const raw = `${error?.message ?? ""} ${error?.details ?? ""}`;
  if (
    /rab_document_summaries/i.test(raw) &&
    /does not exist|could not find|schema cache/i.test(raw)
  ) {
    return true;
  }

  // View lama belum memiliki kolom PPN (migrasi 0009); fallback ke tabel.
  return (
    /\bcolumn\b/i.test(raw) &&
    /\b(ppn_enabled|ppn_rate|subtotal|ppn_amount|item_count|total)\b/i.test(raw) &&
    /does not exist|could not find|schema cache/i.test(raw)
  );
}

async function fetchDocumentSummaries(): Promise<RabDocument[]> {
  const supabase = getSupabaseClient();
  let missingSummaryView = false;

  const summaryPage = async (
    from: number,
    to: number,
  ): Promise<PageResponse<RabDocumentSummaryRow>> => {
    const { data, error } = await supabase
      .from("rab_document_summaries")
      .select(DOCUMENT_SUMMARY_COLUMNS)
      .order("created_at", { ascending: false })
      .order("id", { ascending: true })
      .range(from, to);

    if (error && isMissingSummaryViewError(error)) {
      missingSummaryView = true;
    }

    return { data: (data as RabDocumentSummaryRow[] | null) ?? null, error };
  };

  try {
    const summaryRows = await fetchAllPages<RabDocumentSummaryRow>(
      "ringkasan dokumen RAB",
      summaryPage,
    );
    return summaryRows.map(mapDocumentSummaryRow);
  } catch (caught) {
    if (!missingSummaryView) throw caught;
  }

  // Fallback aman bila migrasi 0007 (`public.rab_document_summaries`) belum
  // diterapkan di Supabase: ambil `rab_documents` + kolom ringkas `rab_items`
  // agar total & jumlah item tetap akurat sambil tetap memuat item penuh secara
  // malas (lazy) per dokumen.
  const documentPage = async (
    from: number,
    to: number,
  ): Promise<PageResponse<RabDocumentRow>> => {
    const { data, error } = await supabase
      .from("rab_documents")
      .select(DOCUMENT_COLUMNS)
      .order("created_at", { ascending: false })
      .order("id", { ascending: true })
      .range(from, to);
    return { data: (data as RabDocumentRow[] | null) ?? null, error };
  };

  const itemTotalPage = async (
    from: number,
    to: number,
  ): Promise<PageResponse<RabItemTotalRow>> => {
    const { data, error } = await supabase
      .from("rab_items")
      .select("rab_id, volume, unit_price")
      .order("id", { ascending: true })
      .range(from, to);
    return { data: (data as RabItemTotalRow[] | null) ?? null, error };
  };

  const [documentRows, itemTotalRows] = await Promise.all([
    fetchAllPages<RabDocumentRow>("dokumen RAB", documentPage),
    fetchAllPages<RabItemTotalRow>("ringkasan item pekerjaan", itemTotalPage),
  ]);

  const counts = new Map<string, number>();
  const itemsByDocument = new Map<string, { volume: number; unitPrice: number }[]>();
  for (const row of itemTotalRows) {
    counts.set(row.rab_id, (counts.get(row.rab_id) ?? 0) + 1);
    const list = itemsByDocument.get(row.rab_id) ?? [];
    list.push({
      volume: asNonNegativeNumber(row.volume),
      unitPrice: asNonNegativeNumber(row.unit_price),
    });
    itemsByDocument.set(row.rab_id, list);
  }

  return documentRows.map((row) => {
    const base = mapDocumentRow(row);
    const ppnEnabled = row.ppn_enabled === true;
    const totalsForDocument = calculateRabTotals(
      itemsByDocument.get(row.id) ?? [],
      {
        ppnEnabled,
        ppnRate: base.ppnRate ?? DEFAULT_PPN_RATE,
      },
    );
    const summary: RabDocument = {
      ...base,
      itemCount: counts.get(row.id) ?? 0,
      total: totalsForDocument.grandTotal,
    };

    if (ppnEnabled) {
      summary.subtotal = totalsForDocument.subtotal;
      summary.ppnAmount = totalsForDocument.ppnAmount;
    }

    return summary;
  });
}

/**
 * Fetch the workspace summary (projects + document summaries) with paginated
 * reads, without downloading `rab_items`.
 *
 * Baris `rab_items` dimuat malas per dokumen melalui `fetchDocumentItems(rabId)`
 * ketika editor, perbandingan, duplikasi, atau ekspor membutuhkannya.
 */
export async function fetchWorkspace(): Promise<WorkspaceData> {
  const supabase = getSupabaseClient();

  const projectPage = async (
    from: number,
    to: number,
  ): Promise<PageResponse<ProjectRow>> => {
    const { data, error } = await supabase
      .from("projects")
      .select(PROJECT_COLUMNS)
      .order("created_at", { ascending: false })
      .order("id", { ascending: true })
      .range(from, to);
    return { data: (data as ProjectRow[] | null) ?? null, error };
  };

  const [projectRows, documents] = await Promise.all([
    fetchAllPages<ProjectRow>("daftar proyek", projectPage),
    fetchDocumentSummaries(),
  ]);

  const projects = projectRows.map(mapProjectRow);

  return recomputeWorkspace({ projects, documents, items: {} });
}

/**
 * Muat seluruh item pekerjaan untuk satu dokumen RAB secara bertahap
 * (paginated) memakai indeks `rab_items(rab_id, sort_order)`.
 */
export async function fetchDocumentItems(rabId: string): Promise<RabWorkItem[]> {
  const supabase = getSupabaseClient();

  const itemPage = async (
    from: number,
    to: number,
  ): Promise<PageResponse<RabItemRow>> => {
    const { data, error } = await supabase
      .from("rab_items")
      .select(RAB_ITEM_COLUMNS)
      .eq("rab_id", rabId)
      .order("sort_order", { ascending: true, nullsFirst: false })
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .range(from, to);
    return { data: (data as RabItemRow[] | null) ?? null, error };
  };

  const rows = await fetchAllPages<RabItemRow>("item pekerjaan", itemPage);
  return rows.map(mapWorkItemRow);
}

/* -------------------------------------------------------------------------- */
/*  Project writes                                                            */
/* -------------------------------------------------------------------------- */

export interface ProjectWrite {
  name: string;
  client: string;
  location: string;
  startDate: string;
  status: ProjectStatus;
}

function projectColumns(input: ProjectWrite) {
  return {
    name: clampDbText(input.name.trim(), DB_LIMITS.projectName),
    client: clampDbText(input.client.trim(), DB_LIMITS.projectClient) || null,
    location:
      clampDbText(input.location.trim(), DB_LIMITS.projectLocation) || null,
    date: normalizeDate(input.startDate),
    status: normalizeProjectStatus(input.status),
  };
}

export async function createProjectRecord(
  input: ProjectWrite,
): Promise<Project> {
  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from("projects")
    .insert(projectColumns(input))
    .select(PROJECT_COLUMNS)
    .single();

  if (error) throw writeError("menyimpan proyek", error);
  if (!data) throw new Error("Proyek tersimpan tetapi tidak dapat dibaca kembali.");

  return mapProjectRow(data as ProjectRow);
}

export async function updateProjectRecord(
  id: string,
  input: ProjectWrite,
): Promise<Project> {
  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from("projects")
    .update(projectColumns(input))
    .eq("id", id)
    .select(PROJECT_COLUMNS)
    .single();

  if (error) throw writeError("memperbarui proyek", error);
  if (!data) throw new Error("Proyek tidak ditemukan.");

  return mapProjectRow(data as ProjectRow);
}

export async function deleteProjectRecord(id: string): Promise<void> {
  const supabase = getSupabaseClient();
  const { error } = await supabase.from("projects").delete().eq("id", id);
  if (error) throw writeError("menghapus proyek", error);
}

/* -------------------------------------------------------------------------- */
/*  Document writes                                                           */
/* -------------------------------------------------------------------------- */

export interface DocumentWrite {
  projectId: string;
  title: string;
  date: string;
  ppnEnabled?: boolean;
  ppnRate?: number;
}

export interface DocumentPatch {
  projectId?: string;
  title?: string;
  date?: string;
  ppnEnabled?: boolean;
  ppnRate?: number;
}

export async function createDocumentRecord(
  input: DocumentWrite,
): Promise<RabDocument> {
  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from("rab_documents")
    .insert({
      project_id: input.projectId,
      title: clampDbText(
        input.title.trim() || "Dokumen RAB Baru",
        DB_LIMITS.documentTitle,
      ),
      date: normalizeDate(input.date),
      ...(input.ppnEnabled !== undefined
        ? { ppn_enabled: input.ppnEnabled }
        : {}),
      ...(input.ppnRate !== undefined
        ? { ppn_rate: normalizePercent(input.ppnRate, DEFAULT_PPN_RATE) }
        : {}),
    })
    .select(DOCUMENT_COLUMNS)
    .single();

  if (error) throw writeError("menyimpan dokumen RAB", error);
  if (!data) {
    throw new Error("Dokumen RAB tersimpan tetapi tidak dapat dibaca kembali.");
  }

  return mapDocumentRow(data as RabDocumentRow);
}

export async function updateDocumentRecord(
  id: string,
  patch: DocumentPatch,
): Promise<RabDocument> {
  const columns: Record<string, unknown> = {};

  if (patch.projectId !== undefined) columns.project_id = patch.projectId;
  if (patch.title !== undefined) {
    columns.title = clampDbText(
      patch.title.trim() || "Dokumen RAB",
      DB_LIMITS.documentTitle,
    );
  }
  if (patch.date !== undefined) columns.date = normalizeDate(patch.date);
  if (patch.ppnEnabled !== undefined) {
    columns.ppn_enabled = patch.ppnEnabled;
  }
  if (patch.ppnRate !== undefined) {
    columns.ppn_rate = normalizePercent(patch.ppnRate, DEFAULT_PPN_RATE);
  }

  if (Object.keys(columns).length === 0) {
    throw new Error("Tidak ada perubahan dokumen yang dikirim.");
  }

  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from("rab_documents")
    .update(columns)
    .eq("id", id)
    .select(DOCUMENT_COLUMNS)
    .single();

  if (error) throw writeError("memperbarui dokumen RAB", error);
  if (!data) throw new Error("Dokumen RAB tidak ditemukan.");

  return mapDocumentRow(data as RabDocumentRow);
}

export async function deleteDocumentRecord(id: string): Promise<void> {
  const supabase = getSupabaseClient();
  const { error } = await supabase.from("rab_documents").delete().eq("id", id);
  if (error) throw writeError("menghapus dokumen RAB", error);
}

/* -------------------------------------------------------------------------- */
/*  Work item writes                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Nilai awal opsional untuk baris item baru.
 *
 * Dipakai ketika pengguna memilih item dari Katalog Harga: nama, satuan, dan
 * harga disalin (snapshot) ke baris `rab_items`. Tidak ada referensi ke tabel
 * katalog, sehingga perubahan atau penghapusan katalog tidak menyentuh dokumen
 * RAB yang sudah dibuat.
 */
export interface WorkItemPreset {
  /** ID dari klien (dipakai ulang saat retry agar tidak menggandakan item). */
  id?: string;
  description?: string;
  volume?: number;
  unit?: RabUnit;
  unitPrice?: number;
  /** Konteks hierarki (hasil import atau tombol tambah di dalam kelompok). */
  groupName?: string | null;
  subgroupName?: string | null;
  itemGroupName?: string | null;
  /** Posisi baris pada urutan Excel; `null` untuk dokumen lama. */
  sortOrder?: number | null;
}

export async function createWorkItemRecord(
  rabId: string,
  preset: WorkItemPreset = {},
): Promise<RabWorkItem> {
  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from("rab_items")
    .insert({
      ...(preset.id ? { id: preset.id } : {}),
      rab_id: rabId,
      description: clampDbText(
        preset.description ?? "",
        DB_LIMITS.itemDescription,
      ),
      volume: quantizeRabVolume(preset.volume ?? 1),
      unit: clampDbText(preset.unit ?? "m2", DB_LIMITS.itemUnit),
      unit_price: quantizeRabUnitPrice(preset.unitPrice ?? 0),
      group_name:
        clampDbText(preset.groupName?.trim(), DB_LIMITS.groupName) || null,
      subgroup_name:
        clampDbText(preset.subgroupName?.trim(), DB_LIMITS.subgroupName) || null,
      item_group_name:
        clampDbText(preset.itemGroupName?.trim(), DB_LIMITS.itemGroupName) || null,
      sort_order:
        typeof preset.sortOrder === "number" && Number.isFinite(preset.sortOrder)
          ? Math.trunc(preset.sortOrder)
          : null,
    })
    .select(RAB_ITEM_COLUMNS)
    .single();

  if (error) throw writeError("menambah item pekerjaan", error);
  if (!data) {
    throw new Error("Item tersimpan tetapi tidak dapat dibaca kembali.");
  }

  return mapWorkItemRow(data as RabItemRow);
}

/**
 * Ambil satu item berdasarkan ID (dipakai memastikan hasil operasi tambah
 * saat respons sebelumnya hilang).
 */
export async function fetchWorkItemRecord(
  id: string,
): Promise<{ item: RabWorkItem; documentId: string } | null> {
  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from("rab_items")
    .select(RAB_ITEM_COLUMNS)
    .eq("id", id)
    .maybeSingle();

  if (error) throw queryError("item pekerjaan", error);
  if (!data) return null;

  const row = data as RabItemRow;
  return { item: mapWorkItemRow(row), documentId: row.rab_id };
}

export type WorkItemStructurePatch = Partial<{
  groupName: string | null;
  subgroupName: string | null;
  itemGroupName: string | null;
  sortOrder: number | null;
}>;

export type WorkItemPatch = Partial<
  Omit<
    RabWorkItem,
    "groupName" | "subgroupName" | "itemGroupName" | "sortOrder"
  >
> &
  WorkItemStructurePatch;

function structureColumns(
  patch: WorkItemStructurePatch,
): Record<string, unknown> | null {
  const columns: Record<string, unknown> = {};

  if (patch.groupName !== undefined) {
    columns.group_name =
      clampDbText(patch.groupName?.trim(), DB_LIMITS.groupName) || null;
  }
  if (patch.subgroupName !== undefined) {
    columns.subgroup_name =
      clampDbText(patch.subgroupName?.trim(), DB_LIMITS.subgroupName) || null;
  }
  if (patch.itemGroupName !== undefined) {
    columns.item_group_name =
      clampDbText(patch.itemGroupName?.trim(), DB_LIMITS.itemGroupName) || null;
  }
  if (patch.sortOrder !== undefined) {
    columns.sort_order =
      typeof patch.sortOrder === "number" && Number.isFinite(patch.sortOrder)
        ? Math.trunc(patch.sortOrder)
        : null;
  }

  return Object.keys(columns).length > 0 ? columns : null;
}

export async function updateWorkItemRecord(
  id: string,
  patch: WorkItemPatch,
): Promise<RabWorkItem | null> {
  const columns: Record<string, unknown> = {};

  if (patch.description !== undefined) {
    columns.description = clampDbText(
      patch.description,
      DB_LIMITS.itemDescription,
    );
  }
  if (patch.volume !== undefined) columns.volume = quantizeRabVolume(patch.volume);
  if (patch.unit !== undefined) {
    columns.unit = clampDbText(patch.unit, DB_LIMITS.itemUnit);
  }
  if (patch.unitPrice !== undefined) {
    columns.unit_price = quantizeRabUnitPrice(patch.unitPrice);
  }
  if (patch.groupName !== undefined) {
    columns.group_name =
      clampDbText(patch.groupName?.trim(), DB_LIMITS.groupName) || null;
  }
  if (patch.subgroupName !== undefined) {
    columns.subgroup_name =
      clampDbText(patch.subgroupName?.trim(), DB_LIMITS.subgroupName) || null;
  }
  if (patch.itemGroupName !== undefined) {
    columns.item_group_name =
      clampDbText(patch.itemGroupName?.trim(), DB_LIMITS.itemGroupName) || null;
  }
  if (patch.sortOrder !== undefined) {
    columns.sort_order =
      typeof patch.sortOrder === "number" && Number.isFinite(patch.sortOrder)
        ? Math.trunc(patch.sortOrder)
        : null;
  }

  if (Object.keys(columns).length === 0) return null;

  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from("rab_items")
    .update(columns)
    .eq("id", id)
    .select(RAB_ITEM_COLUMNS)
    .maybeSingle();

  if (error) throw writeError("memperbarui item pekerjaan", error);
  if (!data) {
    throw new Error("Item pekerjaan tidak ditemukan atau sudah dihapus.");
  }
  return mapWorkItemRow(data as RabItemRow);
}

const STRUCTURE_UPDATE_CHUNK_SIZE = 25;

/**
 * Simpan pembaruan struktur (GROUP/SUBGROUP/ITEM GROUP/urutan) untuk banyak
 * item sekaligus. Tiap baris diperbarui berdasarkan `id` sehingga RLS tetap
 * berlaku; kegagalan dipetakan lewat `writeError` agar pesan konsisten.
 */
export async function updateWorkItemsStructureRecord(
  updates: Array<{ id: string; patch: WorkItemStructurePatch }>,
): Promise<void> {
  const prepared = updates
    .map((update) => ({
      id: update.id,
      columns: structureColumns(update.patch),
    }))
    .filter(
      (update): update is { id: string; columns: Record<string, unknown> } =>
        update.columns !== null && Boolean(update.id),
    );

  if (prepared.length === 0) return;

  const supabase = getSupabaseClient();
  for (let index = 0; index < prepared.length; index += STRUCTURE_UPDATE_CHUNK_SIZE) {
    const chunk = prepared.slice(index, index + STRUCTURE_UPDATE_CHUNK_SIZE);
    await Promise.all(
      chunk.map(async ({ id, columns }) => {
        const { data, error } = await supabase
          .from("rab_items")
          .update(columns)
          .eq("id", id)
          .select("id");
        if (error) throw writeError("memperbarui struktur item pekerjaan", error);
        if (!data || data.length === 0) {
          throw new Error(
            "Item pekerjaan tidak ditemukan atau sudah dihapus saat memperbarui struktur.",
          );
        }
      }),
    );
  }
}

export async function deleteWorkItemRecord(id: string): Promise<void> {
  const supabase = getSupabaseClient();
  const { error } = await supabase.from("rab_items").delete().eq("id", id);
  if (error) throw writeError("menghapus item pekerjaan", error);
}

/**
 * Jumlah item tersimpan untuk satu dokumen.
 *
 * Dipakai sebelum duplikasi untuk memastikan daftar item di memori tidak
 * terpotong (mis. batas baris PostgREST) — jangan menyalin daftar yang belum
 * lengkap.
 */
export async function countDocumentItems(rabId: string): Promise<number> {
  const supabase = getSupabaseClient();
  const { count, error } = await supabase
    .from("rab_items")
    .select("id", { count: "exact", head: true })
    .eq("rab_id", rabId);

  if (error) throw queryError("jumlah item dokumen", error);
  return count ?? 0;
}

/**
 * Insert a batch of items for a document.
 *
 * Ordering is derived from `created_at`, so timestamps are staggered by one
 * millisecond per row to preserve the source order in the editor.
 */
export async function insertWorkItemsRecord(
  rabId: string,
  items: (Pick<RabWorkItem, "description" | "volume" | "unit" | "unitPrice"> &
    Partial<Pick<RabWorkItem, "groupName" | "subgroupName" | "itemGroupName" | "sortOrder">>)[],
  baseTime = Date.now(),
): Promise<RabWorkItem[]> {
  if (items.length === 0) return [];

  const rows = items.map((item, index) => ({
    rab_id: rabId,
    description: item.description,
    volume: quantizeRabVolume(item.volume),
    unit: item.unit,
    unit_price: quantizeRabUnitPrice(item.unitPrice),
    created_at: new Date(baseTime + index).toISOString(),
    group_name: item.groupName?.trim() || null,
    subgroup_name: item.subgroupName?.trim() || null,
    item_group_name: item.itemGroupName?.trim() || null,
    sort_order:
      typeof item.sortOrder === "number" && Number.isFinite(item.sortOrder)
        ? Math.trunc(item.sortOrder)
        : null,
  }));

  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from("rab_items")
    .insert(rows)
    .select(RAB_ITEM_COLUMNS);

  if (error) throw writeError("menyalin item pekerjaan", error);

  return ((data ?? []) as RabItemRow[]).map(mapWorkItemRow);
}
