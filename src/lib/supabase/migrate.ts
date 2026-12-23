import { toErrorMessage } from "@/lib/errors";
import { clampDbText, DB_LIMITS } from "@/lib/db-limits";
import type {
  LegacyMigrationSummary,
  LegacySnapshot,
} from "@/lib/legacy-migration";
import {
  quantizeRabUnitPrice,
  quantizeRabVolume,
  sanitizeNumber,
} from "@/lib/rab-calc";

import { getSupabaseClient } from "./client";
import { normalizeDate } from "./data";
import { mapSupabaseError, type SupabaseErrorLike } from "./errors";

function migrationError(action: string, error: SupabaseErrorLike | null) {
  return mapSupabaseError(`Migrasi gagal saat ${action}`, error);
}

function createUuid(): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === "function") {
    return cryptoApi.randomUUID();
  }
  if (cryptoApi && typeof cryptoApi.getRandomValues === "function") {
    const bytes = cryptoApi.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = [...bytes]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  throw new Error("Browser ini tidak mendukung pembuatan ID migrasi.");
}

function chunks<T>(items: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size));
  }
  return result;
}

function timestampOrNow(value: string, fallback: number) {
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * Copy a legacy localStorage snapshot into Supabase.
 *
 * New UUIDs are generated for every record, so non-UUID legacy ids cannot
 * collide with existing rows. Documents and items are linked through those
 * generated ids. On any failure the inserted projects are deleted again; the
 * database's cascade rules remove their documents and items.
 */
export async function migrateLegacySnapshot(
  snapshot: LegacySnapshot,
): Promise<LegacyMigrationSummary> {
  const supabase = getSupabaseClient();
  const now = Date.now();

  const projectIdMap = new Map<string, string>();
  const documentIdMap = new Map<string, string>();

  const projectRows = snapshot.projects.map((project, index) => {
    const id = createUuid();
    projectIdMap.set(project.id, id);

    return {
      id,
      name: clampDbText(project.name, DB_LIMITS.projectName),
      client:
        clampDbText(project.client.trim(), DB_LIMITS.projectClient) || null,
      location:
        clampDbText(project.location.trim(), DB_LIMITS.projectLocation) || null,
      date: normalizeDate(project.startDate),
      status: project.status,
      // Keep the legacy array order in the project list.
      created_at: new Date(now - index * 1000).toISOString(),
    };
  });

  const documentTimestamps = new Map<string, number>();

  const documentRows = snapshot.documents.map((document, index) => {
    const id = createUuid();
    documentIdMap.set(document.id, id);

    const createdAt =
      timestampOrNow(document.createdAt, now) + index;
    documentTimestamps.set(document.id, createdAt);

    return {
      id,
      project_id: projectIdMap.get(document.projectId) ?? "",
      title: clampDbText(
        document.title.trim() || "Dokumen RAB",
        DB_LIMITS.documentTitle,
      ),
      date: null,
      created_at: new Date(createdAt).toISOString(),
    };
  });

  const itemRows: {
    id: string;
    rab_id: string;
    description: string;
    volume: number;
    unit: string;
    unit_price: number;
    created_at: string;
  }[] = [];

  for (const document of snapshot.documents) {
    const rabId = documentIdMap.get(document.id);
    if (!rabId) continue;

    const base = documentTimestamps.get(document.id) ?? now;
    const items = snapshot.workItems[document.id] ?? [];

    items.forEach((item, index) => {
      itemRows.push({
        id: createUuid(),
        rab_id: rabId,
        description: clampDbText(
          item.description,
          DB_LIMITS.itemDescription,
        ),
        volume: quantizeRabVolume(sanitizeNumber(item.volume)),
        unit: clampDbText(item.unit, DB_LIMITS.itemUnit),
        unit_price: quantizeRabUnitPrice(sanitizeNumber(item.unitPrice)),
        created_at: new Date(base + index + 1).toISOString(),
      });
    });
  }

  const projectIds = projectRows.map((row) => row.id);

  try {
    if (projectRows.length > 0) {
      const { error } = await supabase.from("projects").insert(projectRows);
      if (error) throw migrationError("menyimpan proyek", error);
    }

    if (documentRows.length > 0) {
      const { error } = await supabase
        .from("rab_documents")
        .insert(documentRows);
      if (error) throw migrationError("menyimpan dokumen RAB", error);
    }

    for (const batch of chunks(itemRows, 200)) {
      const { error } = await supabase.from("rab_items").insert(batch);
      if (error) throw migrationError("menyimpan item pekerjaan", error);
    }
  } catch (error) {
    let rollbackNote = "";

    if (projectIds.length > 0) {
      const { error: rollbackError } = await supabase
        .from("projects")
        .delete()
        .in("id", projectIds);

      if (rollbackError) {
        const mapped = mapSupabaseError("Rollback otomatis juga gagal", rollbackError);
        rollbackNote =
          ` ${mapped.message} ` +
          "Hapus proyek hasil migrasi secara manual sebelum mencoba lagi.";
      }
    }

    throw new Error(`${toErrorMessage(error)}${rollbackNote}`);
  }

  return {
    projectCount: projectRows.length,
    documentCount: documentRows.length,
    itemCount: itemRows.length,
  };
}
