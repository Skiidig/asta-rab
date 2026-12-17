import type { RabWorkItem } from "@/types";
import { calculateItemAmount } from "@/lib/rab-calc";

/**
 * Model tampilan tabel RAB bergaya Excel.
 *
 * Satu dokumen dirender sebagai satu daftar baris: heading GROUP/SUBGROUP/
 * ITEM GROUP, baris ITEM, dan baris SUBTOTAL. Semua perhitungan diturunkan dari
 * item (tidak ada subtotal yang disimpan), sehingga tidak ada double counting.
 *
 * Fungsi di sini murni (tanpa React) agar mudah diuji.
 */

export type HierarchyLevel = "group" | "subgroup" | "item_group";

export interface HierarchyContext {
  groupName?: string | null;
  subgroupName?: string | null;
  itemGroupName?: string | null;
  /**
   * Identitas kemunculan GROUP untuk penempatan (mis. saat label GROUP
   * berulang). Tidak disimpan ke database; hanya dipakai helper penempatan.
   */
  anchorItemId?: string | null;
}

export interface HeadingRow {
  kind: "heading";
  key: string;
  level: HierarchyLevel;
  label: string;
  /** 0 = GROUP, 1 = SUBGROUP, 2 = ITEM GROUP. */
  depth: 0 | 1 | 2;
  /** Konteks untuk tombol "tambah item" pada heading ini. */
  context: HierarchyContext;
}

export interface ItemRow {
  kind: "item";
  key: string;
  item: RabWorkItem;
  /** Nomor urut pekerjaan (hanya item, mulai 1). */
  number: number;
}

export interface SubtotalRow {
  kind: "subtotal";
  key: string;
  level: HierarchyLevel;
  depth: 0 | 1 | 2;
  label: string;
  amount: number;
}

export type DisplayRow = HeadingRow | ItemRow | SubtotalRow;

const LEVELS: HierarchyLevel[] = ["group", "subgroup", "item_group"];

/**
 * Jalur hierarki efektif untuk tampilan.
 *
 * Data lama/import yang hanya memiliki `itemGroupName` tanpa `subgroupName`
 * dipromosikan menjadi subkelompok agar heading, subtotal, struktur pohon,
 * indentasi, dan penempatan item tetap konsisten.
 */
export function effectiveHierarchyPath(item: {
  groupName?: string | null;
  subgroupName?: string | null;
  itemGroupName?: string | null;
}): {
  groupName: string | null;
  subgroupName: string | null;
  itemGroupName: string | null;
} {
  const groupName = item.groupName ?? null;
  const subgroupName = item.subgroupName ?? null;
  const itemGroupName = item.itemGroupName ?? null;

  if (groupName && !subgroupName && itemGroupName) {
    return { groupName, subgroupName: itemGroupName, itemGroupName: null };
  }

  return { groupName, subgroupName, itemGroupName };
}

/** Kedalaman indentasi uraian item, konsisten dengan heading `buildDisplayRows`. */
export function hierarchyIndent(item: {
  groupName?: string | null;
  subgroupName?: string | null;
  itemGroupName?: string | null;
}): number {
  const path = effectiveHierarchyPath(item);
  if (!path.groupName) return 0;
  if (!path.subgroupName) return 1;
  if (!path.itemGroupName) return 2;
  return 3;
}

function normalizeLabel(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/** Apakah dokumen punya hierarki tersimpan? */
export function hasHierarchy(
  items: Pick<RabWorkItem, "groupName" | "subgroupName" | "itemGroupName">[],
): boolean {
  return items.some((item) =>
    Boolean(item.groupName || item.subgroupName || item.itemGroupName),
  );
}

/**
 * Urutkan item sesuai `sort_order`; item tanpa `sort_order` (dokumen lama atau
 * item manual) diletakkan paling akhir dengan urutan aslinya (sort stabil).
 */
export function sortWorkItems(items: RabWorkItem[]): RabWorkItem[] {
  return [...items].sort((a, b) => {
    const aSort = typeof a.sortOrder === "number" ? a.sortOrder : Number.MAX_SAFE_INTEGER;
    const bSort = typeof b.sortOrder === "number" ? b.sortOrder : Number.MAX_SAFE_INTEGER;
    return aSort - bSort;
  });
}

/**
 * Susun baris tabel: heading + item + subtotal.
 *
 * Dokumen tanpa hierarki dirender datar (tanpa heading/subtotal palsu), sesuai
 * perilaku dokumen lama.
 */
export function buildDisplayRows(items: RabWorkItem[]): DisplayRow[] {
  const ordered = sortWorkItems(items);
  const rows: DisplayRow[] = [];
  let itemNumber = 0;

  if (!hasHierarchy(ordered)) {
    for (const item of ordered) {
      itemNumber += 1;
      rows.push({ kind: "item", key: item.id, item, number: itemNumber });
    }
    return rows;
  }

  interface OpenNode {
    level: 0 | 1 | 2;
    label: string;
    key: string;
    amount: number;
  }

  const stack: OpenNode[] = [];
  let headingSeq = 0;

  const closeTo = (target: number) => {
    while (stack.length > target) {
      const node = stack.pop();
      if (!node) break;
      rows.push({
        kind: "subtotal",
        key: `subtotal-${node.key}`,
        level: LEVELS[node.level],
        depth: node.level,
        label:
          node.level === 0 ? `Total ${node.label}` : `Subtotal ${node.label}`,
        amount: node.amount,
      });
    }
  };

  for (const item of ordered) {
    const path = effectiveHierarchyPath(item);
    const labels = [path.groupName, path.subgroupName, path.itemGroupName];

    // Tutup heading yang tidak lagi cocok dengan jalur item ini.
    let common = 0;
    while (
      common < stack.length &&
      common < 3 &&
      labels[common] === stack[common].label
    ) {
      common += 1;
    }
    closeTo(common);

    // Buka heading baru sesuai kedalaman jalur item (induk wajib ada).
    for (let level = common; level < 3; level += 1) {
      const label = labels[level];
      if (!label) break;

      const key = `heading-${headingSeq}`;
      headingSeq += 1;
      stack.push({ level: level as 0 | 1 | 2, label, key, amount: 0 });

      rows.push({
        kind: "heading",
        key,
        level: LEVELS[level],
        label,
        depth: level as 0 | 1 | 2,
        context: {
          groupName: stack[0]?.label ?? null,
          subgroupName: stack[1]?.label ?? null,
          itemGroupName: stack[2]?.label ?? null,
          // Item pertama pada blok ini menjadi jangkar agar klik "+" pada
          // heading berlabel sama tetap masuk ke blok yang benar.
          anchorItemId: item.id,
        },
      });
    }

    itemNumber += 1;
    const amount = calculateItemAmount(item);
    for (const node of stack) node.amount += amount;
    rows.push({ kind: "item", key: item.id, item, number: itemNumber });
  }

  closeTo(0);
  return rows;
}

export interface NewItemPlacement {
  groupName?: string | null;
  subgroupName?: string | null;
  itemGroupName?: string | null;
  sortOrder?: number | null;
}

function matchesContext(item: RabWorkItem, context: HierarchyContext): boolean {
  const path = effectiveHierarchyPath(item);
  if (context.groupName && (path.groupName ?? null) !== context.groupName) return false;
  if (context.subgroupName && (path.subgroupName ?? null) !== context.subgroupName) {
    return false;
  }
  if (context.itemGroupName && (path.itemGroupName ?? null) !== context.itemGroupName) {
    return false;
  }
  return true;
}

/**
 * Satu pilihan penempatan untuk setiap kemunculan GROUP, termasuk label yang
 * berulang. `id` adalah id item pertama pada kemunculan tersebut; id item
 * dipakai sebagai anchor karena GROUP sendiri tidak punya id di database.
 */
export interface GroupPlacementOption {
  id: string;
  label: string;
  context: HierarchyContext;
}

export function buildGroupPlacementOptions(
  items: RabWorkItem[],
): GroupPlacementOption[] {
  const ordered = sortWorkItems(items);
  const runs: Array<{ groupName: string; anchorId: string }> = [];

  let index = 0;
  while (index < ordered.length) {
    const groupName = ordered[index].groupName?.trim();
    if (!groupName) {
      index += 1;
      continue;
    }

    const start = index;
    while (
      index < ordered.length &&
      (ordered[index].groupName?.trim() ?? "") === groupName
    ) {
      index += 1;
    }

    runs.push({ groupName, anchorId: ordered[start].id });
  }

  const totals = new Map<string, number>();
  for (const run of runs) {
    totals.set(run.groupName, (totals.get(run.groupName) ?? 0) + 1);
  }

  const occurrences = new Map<string, number>();
  return runs.map((run) => {
    const occurrence = (occurrences.get(run.groupName) ?? 0) + 1;
    occurrences.set(run.groupName, occurrence);
    const repeated = (totals.get(run.groupName) ?? 0) > 1;

    return {
      id: run.anchorId,
      label: repeated
        ? `${run.groupName} (kemunculan ${occurrence})`
        : run.groupName,
      context: { groupName: run.groupName, anchorItemId: run.anchorId },
    };
  });
}

/**
 * Konteks + `sort_order` untuk item baru.
 *
 * - Dengan `context` (tombol "+" pada heading): item mewarisi GROUP/SUBGROUP/
 *   ITEM GROUP heading tersebut dan disisipkan tepat setelah item terakhir
 *   dalam cakupannya, sehingga tidak melompat ke akhir dokumen.
 * - Dengan `context.anchorItemId` (pemilih kelompok AHSP): cakupan dikunci ke
 *   kemunculan GROUP yang berisi item anchor, sehingga label GROUP berulang
 *   tidak digabung.
 * - Tanpa `context`: item baru mengikuti item terakhir (dipakai tombol tambah
 *   global dan penambahan dari Katalog/AHSP bila tidak ada kelompok).
 *
 * `sort_order` memakai celah di antara baris Excel (baris judul tidak
 * tersimpan), dan bila tidak ada celah dipakai nilai yang sama dengan item
 * terakhir cakupan — item baru dibuat belakangan sehingga tetap tampil setelah
 * item itu dan sebelum kelompok berikutnya.
 */
export function buildAddItemPlacement(
  items: RabWorkItem[],
  context?: HierarchyContext,
): NewItemPlacement {
  const ordered = sortWorkItems(items);
  const allSorts = ordered
    .map((item) => (typeof item.sortOrder === "number" ? item.sortOrder : null))
    .filter((value): value is number => value !== null);

  const nextNumericSort = (scopeSorts: number[]): number => {
    const maxScope =
      scopeSorts.length > 0 ? Math.max(...scopeSorts) : Math.max(...allSorts);
    const nextSort = allSorts
      .filter((value) => value > maxScope)
      .sort((a, b) => a - b)[0];
    return nextSort === undefined || nextSort > maxScope + 1
      ? maxScope + 1
      : maxScope;
  };

  if (context?.anchorItemId) {
    const anchorIndex = ordered.findIndex(
      (item) => item.id === context.anchorItemId,
    );
    if (anchorIndex < 0) {
      throw new Error(
        "Kelompok tujuan tidak lagi tersedia. Pilih kelompok lain.",
      );
    }

    const anchor = ordered[anchorIndex];
    const anchorPath = effectiveHierarchyPath(anchor);
    const hasExplicitLabels =
      context.groupName !== undefined ||
      context.subgroupName !== undefined ||
      context.itemGroupName !== undefined;
    const anchorGroup = normalizeLabel(anchorPath.groupName);

    const target = hasExplicitLabels
      ? {
          groupName:
            normalizeLabel(context.groupName) ?? anchorGroup,
          subgroupName: normalizeLabel(context.subgroupName),
          itemGroupName: normalizeLabel(context.itemGroupName),
        }
      : {
          groupName: anchorGroup,
          subgroupName: normalizeLabel(anchorPath.subgroupName),
          itemGroupName: normalizeLabel(anchorPath.itemGroupName),
        };

    if (!target.groupName) {
      throw new Error(
        "Kelompok tujuan tidak lagi tersedia. Pilih kelompok lain.",
      );
    }

    const targetGroup = target.groupName;
    const targetSubgroup = target.subgroupName;
    const targetItemGroup = target.itemGroupName;

    const matchesTarget = (item: RabWorkItem) => {
      const path = effectiveHierarchyPath(item);
      if (normalizeLabel(path.groupName) !== targetGroup) return false;
      if (
        targetSubgroup &&
        normalizeLabel(path.subgroupName) !== targetSubgroup
      ) {
        return false;
      }
      if (
        targetItemGroup &&
        normalizeLabel(path.itemGroupName) !== targetItemGroup
      ) {
        return false;
      }
      return true;
    };

    // Cakupan dikunci ke blok kontigu di sekitar anchor agar label heading
    // yang berulang tidak digabung.
    let start = anchorIndex;
    while (start > 0 && matchesTarget(ordered[start - 1])) {
      start -= 1;
    }
    let end = anchorIndex;
    while (end + 1 < ordered.length && matchesTarget(ordered[end + 1])) {
      end += 1;
    }

    const blockSorts = ordered
      .slice(start, end + 1)
      .map((item) => (typeof item.sortOrder === "number" ? item.sortOrder : null))
      .filter((value): value is number => value !== null);

    // Dokumen legacy (semua sortOrder null): bila blok sudah di ujung
    // dokumen, item baru cukup mendapat null (tetap tampil paling akhir);
    // bila sisip di tengah, kembalikan rank 1-based agar DataProvider dapat
    // menginisialisasi nomor urut berurutan untuk item lama + baru.
    const sortOrder =
      allSorts.length === 0
        ? ordered.length === 0 || end === ordered.length - 1
          ? null
          : end + 2
        : nextNumericSort(blockSorts);

    return {
      groupName: targetGroup,
      subgroupName: targetSubgroup,
      itemGroupName: targetItemGroup,
      sortOrder,
    };
  }

  const inherited = context ?? lastContext(ordered);
  const scope = inherited
    ? ordered.filter((item) => matchesContext(item, inherited))
    : ordered;
  const scopeSorts = scope
    .map((item) => (typeof item.sortOrder === "number" ? item.sortOrder : null))
    .filter((value): value is number => value !== null);

  let sortOrder: number | null;
  if (allSorts.length === 0) {
    if (ordered.length === 0) {
      sortOrder = null;
    } else {
      // Dokumen legacy (semua sortOrder null): bila sisipan di ujung dokumen,
      // null sudah cukup; bila di tengah, kembalikan rank 1-based setelah item
      // terakhir cakupan agar DataProvider menginisialisasi nomor urut
      // berurutan untuk item lama + baru.
      const lastScopeItem = scope[scope.length - 1];
      const lastIndex = lastScopeItem
        ? ordered.lastIndexOf(lastScopeItem)
        : ordered.length - 1;
      sortOrder =
        lastIndex === ordered.length - 1 ? null : lastIndex + 2;
    }
  } else {
    sortOrder = nextNumericSort(scopeSorts);
  }

  return {
    groupName: inherited?.groupName ?? null,
    subgroupName: inherited?.subgroupName ?? null,
    itemGroupName: inherited?.itemGroupName ?? null,
    sortOrder,
  };
}

/** Konteks item terakhir dokumen (untuk penambahan di akhir). */
export function lastContext(items: RabWorkItem[]): HierarchyContext | undefined {
  const ordered = sortWorkItems(items);
  const last = ordered[ordered.length - 1];
  if (!last) return undefined;

  const path = effectiveHierarchyPath(last);
  if (!path.groupName && !path.subgroupName && !path.itemGroupName) return undefined;

  return {
    groupName: path.groupName,
    subgroupName: path.subgroupName,
    itemGroupName: path.itemGroupName,
  };
}

export interface GroupSummaryRow {
  /** Kunci stabil untuk React (per heading GROUP, termasuk yang berlabel sama). */
  key: string;
  label: string;
  itemCount: number;
  amount: number;
}

export interface GroupSummary {
  rows: GroupSummaryRow[];
  itemCount: number;
  total: number;
}

/**
 * Rekap per GROUP utama.
 *
 * Memakai `buildDisplayRows()` — sumber yang sama dengan editor, PDF, dan
 * Excel — sehingga pengelompokan serta nilainya tidak mungkin berbeda dari
 * tabel. Heading dan subtotal tidak pernah dihitung sebagai item; item tanpa
 * GROUP masuk ke baris "Tanpa kelompok" (dokumen lama menjadi satu baris).
 */
export function summarizeGroups(
  items: RabWorkItem[],
  ungroupedLabel = "Tanpa kelompok",
): GroupSummary {
  const rows: GroupSummaryRow[] = [];
  let currentGroup: GroupSummaryRow | null = null;
  let ungrouped: GroupSummaryRow | null = null;
  let itemCount = 0;
  let total = 0;

  const ungroupedBucket = (): GroupSummaryRow => {
    if (!ungrouped) {
      ungrouped = {
        key: "ungrouped",
        label: ungroupedLabel,
        itemCount: 0,
        amount: 0,
      };
    }
    return ungrouped;
  };

  for (const row of buildDisplayRows(items)) {
    if (row.kind === "heading") {
      if (row.depth === 0) {
        currentGroup = {
          key: `group-${rows.length}`,
          label: row.label,
          itemCount: 0,
          amount: 0,
        };
        rows.push(currentGroup);
      }
      continue;
    }

    if (row.kind !== "item") continue;

    const amount = calculateItemAmount(row.item);
    itemCount += 1;
    total += amount;

    if (row.item.groupName && currentGroup) {
      currentGroup.itemCount += 1;
      currentGroup.amount += amount;
    } else {
      const bucket = ungroupedBucket();
      bucket.itemCount += 1;
      bucket.amount += amount;
    }
  }

  if (ungrouped) rows.push(ungrouped);

  return { rows, itemCount, total };
}
