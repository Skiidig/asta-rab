import type { RabWorkItem } from "@/types";
import {
  itemAmountScaled,
  scaledAmountToNumber,
} from "@/lib/rab-calc";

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
  const groupName = normalizeLabel(item.groupName);
  const subgroupName = normalizeLabel(item.subgroupName);
  const itemGroupName = normalizeLabel(item.itemGroupName);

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
  return items.some((item) => {
    const path = effectiveHierarchyPath(item);
    return Boolean(path.groupName || path.subgroupName || path.itemGroupName);
  });
}

/**
 * Urutkan item sesuai `sort_order`; item tanpa `sort_order` (dokumen lama atau
 * item manual) diletakkan paling akhir dengan urutan aslinya (sort stabil).
 */
export function sortWorkItems(items: RabWorkItem[]): RabWorkItem[] {
  return [...items].sort((a, b) => {
    const aSort = finiteSortOrder(a) ?? Number.MAX_SAFE_INTEGER;
    const bSort = finiteSortOrder(b) ?? Number.MAX_SAFE_INTEGER;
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
    /** Akumulasi exact berskala 12 desimal agar subtotal tanpa galat float. */
    amountScaled: bigint;
  }

  const stack: OpenNode[] = [];
  const ZERO_SCALED = BigInt(0);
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
        amount: scaledAmountToNumber(node.amountScaled),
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
      stack.push({
        level: level as 0 | 1 | 2,
        label,
        key,
        amountScaled: ZERO_SCALED,
      });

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
    const amountScaled = itemAmountScaled(item);
    for (const node of stack) node.amountScaled += amountScaled;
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
  /**
   * `true` saat `sortOrder` adalah rank sisip 1-based (bukan nilai urut
   * dokumen): blok tujuan tidak memiliki `sortOrder` finite, sehingga
   * DataProvider harus menomori ulang dokumen 1..n di sekitar rank itu.
   * Hanya diset saat benar; tidak disimpan ke database.
   */
  needsSortReindex?: boolean;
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
    .map(finiteSortOrder)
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
      .map(finiteSortOrder)
      .filter((value): value is number => value !== null);

    // Blok tanpa sortOrder finite: kembalikan rank 1-based setelah blok
    // agar DataProvider menomori ulang 1..n di sekitar rank itu. Pada
    // dokumen legacy penuh (allSorts kosong) rank hanya diperlukan di
    // tengah dokumen; di ujung dokumen `null` sudah menempatkan item baru
    // paling akhir. Pada dokumen campuran (blok legacy, item lain
    // numerik) rank selalu diperlukan — termasuk di ujung — karena nilai
    // numerik global max+1 akan terurut sebelum item legacy (MAX) dan
    // jatuh di luar blok tujuan.
    let sortOrder: number | null;
    let needsSortReindex = false;
    if (blockSorts.length === 0) {
      if (allSorts.length === 0) {
        sortOrder = end === ordered.length - 1 ? null : end + 2;
        needsSortReindex = sortOrder !== null;
      } else {
        sortOrder = end + 2;
        needsSortReindex = true;
      }
    } else {
      sortOrder = nextNumericSort(blockSorts);
    }

    return {
      groupName: targetGroup,
      subgroupName: targetSubgroup,
      itemGroupName: targetItemGroup,
      sortOrder,
      ...(needsSortReindex ? { needsSortReindex: true as const } : {}),
    };
  }

  const rawInherited = context ?? lastContext(ordered);
  const inherited = rawInherited
    ? {
        groupName: normalizeLabel(rawInherited.groupName),
        subgroupName: normalizeLabel(rawInherited.subgroupName),
        itemGroupName: normalizeLabel(rawInherited.itemGroupName),
      }
    : undefined;
  const scope = inherited
    ? ordered.filter((item) => matchesContext(item, inherited))
    : ordered;
  const scopeSorts = scope
    .map(finiteSortOrder)
    .filter((value): value is number => value !== null);

  let sortOrder: number | null;
  let needsSortReindex = false;
  if (scopeSorts.length === 0 && scope.length > 0) {
    // Cakupan tanpa sortOrder finite: sama seperti blok anchored di atas,
    // kembalikan rank 1-based setelah item terakhir cakupan. Dokumen
    // legacy penuh memakai null di ujung dokumen; dokumen campuran selalu
    // memakai rank agar DataProvider menomori ulang 1..n dan item baru
    // tidak melompat ke luar cakupan.
    const lastScopeItem = scope[scope.length - 1];
    const lastIndex = lastScopeItem
      ? ordered.lastIndexOf(lastScopeItem)
      : ordered.length - 1;
    if (allSorts.length === 0) {
      sortOrder = lastIndex === ordered.length - 1 ? null : lastIndex + 2;
      needsSortReindex = sortOrder !== null;
    } else {
      sortOrder = lastIndex + 2;
      needsSortReindex = true;
    }
  } else if (allSorts.length === 0) {
    // Dokumen kosong, atau cakupan kosong pada dokumen legacy: tidak ada
    // item yang perlu dinomori ulang.
    sortOrder = null;
  } else {
    sortOrder = nextNumericSort(scopeSorts);
  }

  return {
    groupName: inherited?.groupName ?? null,
    subgroupName: inherited?.subgroupName ?? null,
    itemGroupName: inherited?.itemGroupName ?? null,
    sortOrder,
    ...(needsSortReindex ? { needsSortReindex: true as const } : {}),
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

/* -------------------------------------------------------------------------- */
/*  Batch 6A: perencanaan aksi kelompok & urutan (murni, tanpa I/O)            */
/* -------------------------------------------------------------------------- */

export type WorkItemStructurePatch = Partial<{
  groupName: string | null;
  subgroupName: string | null;
  itemGroupName: string | null;
  sortOrder: number | null;
}>;

export interface WorkItemStructureUpdate {
  id: string;
  patch: WorkItemStructurePatch;
}

function normalizePathLabels(input: {
  groupName?: string | null;
  subgroupName?: string | null;
  itemGroupName?: string | null;
}): {
  groupName: string | null;
  subgroupName: string | null;
  itemGroupName: string | null;
} {
  const groupName = normalizeLabel(input.groupName);
  let subgroupName = normalizeLabel(input.subgroupName);
  let itemGroupName = normalizeLabel(input.itemGroupName);

  if (!groupName) {
    return { groupName: null, subgroupName: null, itemGroupName: null };
  }

  if (!subgroupName && itemGroupName) {
    subgroupName = itemGroupName;
    itemGroupName = null;
  }

  return { groupName, subgroupName, itemGroupName };
}

function normalizedEffectivePath(item: {
  groupName?: string | null;
  subgroupName?: string | null;
  itemGroupName?: string | null;
}): {
  groupName: string | null;
  subgroupName: string | null;
  itemGroupName: string | null;
} {
  const path = effectiveHierarchyPath(item);
  return {
    groupName: normalizeLabel(path.groupName),
    subgroupName: normalizeLabel(path.subgroupName),
    itemGroupName: normalizeLabel(path.itemGroupName),
  };
}

function hierarchyPathKey(path: {
  groupName: string | null;
  subgroupName: string | null;
  itemGroupName: string | null;
}): string {
  return `${path.groupName ?? ""}\u0000${path.subgroupName ?? ""}\u0000${path.itemGroupName ?? ""}`;
}

function finiteSortOrder(item: RabWorkItem): number | null {
  return typeof item.sortOrder === "number" && Number.isFinite(item.sortOrder)
    ? item.sortOrder
    : null;
}

export interface CreateGroupInput {
  groupName: string;
  subgroupName?: string | null;
  itemGroupName?: string | null;
  anchorItemId?: string;
}

export interface CreateGroupSortOrderUpdate {
  id: string;
  sortOrder: number;
}

export interface CreateGroupPlan {
  groupName: string;
  subgroupName: string | null;
  itemGroupName: string | null;
  sortOrder: number | null;
  sortOrderUpdates: CreateGroupSortOrderUpdate[];
}

/**
 * Rencanakan pembuatan kelompok baru beserta satu item pertamanya.
 *
 * - GROUP baru (tanpa SUBGROUP) selalu ditempatkan di akhir dokumen.
 * - SUBGROUP/ITEM GROUP baru di dalam induk yang sudah ada disisipkan setelah
 *   blok kontigu induk tersebut; `anchorItemId` mengunci kemunculan induk saat
 *   label GROUP berulang.
 * - Pada dokumen legacy (`sortOrder` null semua), sisipan di tengah dokumen
 *   menginisialisasi nomor urut 1..n lewat `sortOrderUpdates`.
 */
export function planCreateGroupWithItem(
  items: RabWorkItem[],
  input: CreateGroupInput,
): CreateGroupPlan {
  const groupName = normalizeLabel(input.groupName);
  if (!groupName) {
    throw new Error("Nama kelompok wajib diisi.");
  }

  const target = normalizePathLabels({
    groupName,
    subgroupName: input.subgroupName,
    itemGroupName: input.itemGroupName,
  });
  const targetGroupName = target.groupName as string;
  const ordered = sortWorkItems(items);
  const numericSorts = ordered
    .map(finiteSortOrder)
    .filter((value): value is number => value !== null);
  const hasNumericSort = numericSorts.length > 0;

  const planAtDocumentEnd = (): CreateGroupPlan => {
    let sortOrder: number | null;
    if (ordered.length === 0) {
      sortOrder = 1;
    } else if (!hasNumericSort) {
      sortOrder = null;
    } else {
      sortOrder = Math.max(...numericSorts) + 1;
    }
    return {
      groupName: targetGroupName,
      subgroupName: target.subgroupName,
      itemGroupName: target.itemGroupName,
      sortOrder,
      sortOrderUpdates: [],
    };
  };

  // GROUP baru di tingkat paling atas: selalu di akhir dokumen.
  if (!target.subgroupName) {
    return planAtDocumentEnd();
  }

  // Menambah ITEM GROUP berarti induknya SUBGROUP; menambah SUBGROUP berarti
  // induknya GROUP. Induk dicari sebagai blok kontigu di dokumen.
  const parentSubgroup = target.itemGroupName ? target.subgroupName : null;
  const matchesParent = (item: RabWorkItem): boolean => {
    const path = normalizedEffectivePath(item);
    if (path.groupName !== targetGroupName) return false;
    if (parentSubgroup && path.subgroupName !== parentSubgroup) return false;
    return true;
  };

  let blockStart = -1;
  let blockEnd = -1;

  if (input.anchorItemId) {
    const anchorIndex = ordered.findIndex(
      (item) => item.id === input.anchorItemId,
    );
    if (anchorIndex < 0 || !matchesParent(ordered[anchorIndex])) {
      throw new Error(
        "Kelompok tujuan tidak lagi tersedia. Pilih kelompok lain.",
      );
    }
    blockStart = anchorIndex;
    while (blockStart > 0 && matchesParent(ordered[blockStart - 1])) {
      blockStart -= 1;
    }
    blockEnd = anchorIndex;
    while (
      blockEnd + 1 < ordered.length &&
      matchesParent(ordered[blockEnd + 1])
    ) {
      blockEnd += 1;
    }
  } else {
    let lastMatch = -1;
    for (let index = ordered.length - 1; index >= 0; index -= 1) {
      if (matchesParent(ordered[index])) {
        lastMatch = index;
        break;
      }
    }
    if (lastMatch >= 0) {
      blockStart = lastMatch;
      while (blockStart > 0 && matchesParent(ordered[blockStart - 1])) {
        blockStart -= 1;
      }
      blockEnd = lastMatch;
      while (
        blockEnd + 1 < ordered.length &&
        matchesParent(ordered[blockEnd + 1])
      ) {
        blockEnd += 1;
      }
    }
  }

  if (blockEnd < 0) {
    // Induk belum ada (mis. membuat GROUP + SUBGROUP sekaligus): buat blok baru
    // di akhir dokumen.
    return planAtDocumentEnd();
  }

  if (!hasNumericSort) {
    if (blockEnd === ordered.length - 1) {
      // Sudah di ujung dokumen: null tetap menempatkan item baru paling akhir.
      return {
        groupName: targetGroupName,
        subgroupName: target.subgroupName,
        itemGroupName: target.itemGroupName,
        sortOrder: null,
        sortOrderUpdates: [],
      };
    }

    const targetRank = blockEnd + 2;
    const sortOrderUpdates: CreateGroupSortOrderUpdate[] = ordered.map(
      (item, index) => {
        const position = index + 1;
        return {
          id: item.id,
          sortOrder: position < targetRank ? position : position + 1,
        };
      },
    );

    return {
      groupName: targetGroupName,
      subgroupName: target.subgroupName,
      itemGroupName: target.itemGroupName,
      sortOrder: targetRank,
      sortOrderUpdates,
    };
  }

  const blockSorts = ordered
    .slice(blockStart, blockEnd + 1)
    .map(finiteSortOrder)
    .filter((value): value is number => value !== null);
  const maxScope =
    blockSorts.length > 0
      ? Math.max(...blockSorts)
      : Math.max(...numericSorts);
  const nextSort = numericSorts
    .filter((value) => value > maxScope)
    .sort((a, b) => a - b)[0];
  const sortOrder =
    nextSort === undefined || nextSort > maxScope + 1
      ? maxScope + 1
      : maxScope;

  return {
    groupName: targetGroupName,
    subgroupName: target.subgroupName,
    itemGroupName: target.itemGroupName,
    sortOrder,
    sortOrderUpdates: [],
  };
}

export interface RenameGroupTarget {
  level: HierarchyLevel;
  groupName: string | null;
  subgroupName?: string | null;
  itemGroupName?: string | null;
}

export type RenameGroupUpdate = {
  id: string;
  patch: Partial<{
    groupName: string | null;
    subgroupName: string | null;
    itemGroupName: string | null;
  }>;
};

/**
 * Rencanakan penggantian nama satu kemunculan heading (GROUP/SUBGROUP/ITEM
 * GROUP). `anchorItemId` mengunci blok kontigu yang dituju sehingga label
 * berulang di blok lain tidak ikut berubah.
 */
export function planRenameGroup(
  items: RabWorkItem[],
  target: RenameGroupTarget,
  nextName: string,
  anchorItemId?: string,
): RenameGroupUpdate[] {
  const trimmedNext = normalizeLabel(nextName);
  if (!trimmedNext) {
    throw new Error("Nama kelompok baru wajib diisi.");
  }

  const targetGroup = normalizeLabel(target.groupName);
  const targetSubgroup = normalizeLabel(target.subgroupName);
  const targetItemGroup = normalizeLabel(target.itemGroupName);
  const currentName =
    target.level === "group"
      ? targetGroup
      : target.level === "subgroup"
        ? targetSubgroup
        : targetItemGroup;

  if (!currentName) {
    throw new Error("Kelompok yang akan diubah tidak ditemukan.");
  }
  if (trimmedNext === currentName) return [];

  const ordered = sortWorkItems(items);
  const matches = (item: RabWorkItem): boolean => {
    const path = normalizedEffectivePath(item);
    if (path.groupName !== targetGroup) return false;
    if (target.level === "group") return true;
    if (path.subgroupName !== targetSubgroup) return false;
    if (target.level === "subgroup") return true;
    return path.itemGroupName === targetItemGroup;
  };

  let start = -1;
  let end = -1;

  if (anchorItemId) {
    const anchorIndex = ordered.findIndex((item) => item.id === anchorItemId);
    if (anchorIndex < 0 || !matches(ordered[anchorIndex])) {
      throw new Error("Kelompok yang akan diubah tidak ditemukan.");
    }
    start = anchorIndex;
    while (start > 0 && matches(ordered[start - 1])) start -= 1;
    end = anchorIndex;
    while (end + 1 < ordered.length && matches(ordered[end + 1])) end += 1;
  } else {
    let firstMatch = -1;
    for (let index = 0; index < ordered.length; index += 1) {
      if (matches(ordered[index])) {
        firstMatch = index;
        break;
      }
    }
    if (firstMatch < 0) return [];
    start = firstMatch;
    while (start > 0 && matches(ordered[start - 1])) start -= 1;
    end = firstMatch;
    while (end + 1 < ordered.length && matches(ordered[end + 1])) end += 1;
  }

  const updates: RenameGroupUpdate[] = [];
  for (let index = start; index <= end; index += 1) {
    const item = ordered[index];
    if (target.level === "group") {
      updates.push({ id: item.id, patch: { groupName: trimmedNext } });
      continue;
    }

    const rawSubgroup = normalizeLabel(item.subgroupName);

    if (target.level === "subgroup") {
      if (rawSubgroup) {
        updates.push({ id: item.id, patch: { subgroupName: trimmedNext } });
      } else {
        // Item promosi: SUBGROUP efektif berasal dari kolom item_group_name.
        updates.push({ id: item.id, patch: { itemGroupName: trimmedNext } });
      }
      continue;
    }

    updates.push({ id: item.id, patch: { itemGroupName: trimmedNext } });
  }

  return updates;
}

/**
 * Rencanakan pemindahan satu item ke jalur hierarki lain (termasuk ungrouped).
 * Item ditempatkan di akhir blok kontigu tujuan, lalu seluruh item diberi
 * `sortOrder` berurutan 1..n agar urutan deterministik dan tidak pernah
 * bertabrakan — termasuk pada dokumen legacy tanpa `sortOrder`.
 */
export function planMoveItemToGroup(
  items: RabWorkItem[],
  itemId: string,
  targetPath: HierarchyContext,
): WorkItemStructureUpdate[] {
  const ordered = sortWorkItems(items);
  const sourceItem = ordered.find((item) => item.id === itemId);
  if (!sourceItem) return [];

  const target = normalizePathLabels({
    groupName: targetPath.groupName,
    subgroupName: targetPath.subgroupName,
    itemGroupName: targetPath.itemGroupName,
  });
  const sourcePath = normalizedEffectivePath(sourceItem);
  const remaining = ordered.filter((item) => item.id !== itemId);

  const isUngrouped = (path: {
    groupName: string | null;
    subgroupName: string | null;
    itemGroupName: string | null;
  }) => !path.groupName && !path.subgroupName && !path.itemGroupName;

  const matchesScope = (item: RabWorkItem): boolean => {
    const path = normalizedEffectivePath(item);
    if (!target.groupName) return isUngrouped(path);
    if (path.groupName !== target.groupName) return false;
    if (target.subgroupName && path.subgroupName !== target.subgroupName) {
      return false;
    }
    if (target.itemGroupName && path.itemGroupName !== target.itemGroupName) {
      return false;
    }
    return true;
  };

  let insertIndex = remaining.length;

  if (targetPath.anchorItemId) {
    const anchorIndex = remaining.findIndex(
      (item) => item.id === targetPath.anchorItemId,
    );
    if (anchorIndex < 0 || !matchesScope(remaining[anchorIndex])) {
      throw new Error(
        "Kelompok tujuan tidak lagi tersedia. Pilih kelompok lain.",
      );
    }
    let blockEnd = anchorIndex;
    while (
      blockEnd + 1 < remaining.length &&
      matchesScope(remaining[blockEnd + 1])
    ) {
      blockEnd += 1;
    }
    insertIndex = blockEnd + 1;
  } else {
    let lastMatch = -1;
    for (let index = remaining.length - 1; index >= 0; index -= 1) {
      if (matchesScope(remaining[index])) {
        lastMatch = index;
        break;
      }
    }
    if (lastMatch >= 0) {
      insertIndex = lastMatch + 1;
    }
  }

  const desired = [
    ...remaining.slice(0, insertIndex),
    sourceItem,
    ...remaining.slice(insertIndex),
  ];

  const sameLabels =
    sourcePath.groupName === target.groupName &&
    sourcePath.subgroupName === target.subgroupName &&
    sourcePath.itemGroupName === target.itemGroupName;
  const sameOrder = desired.every(
    (item, index) => item.id === ordered[index]?.id,
  );

  if (sameLabels && sameOrder) return [];

  const updates: WorkItemStructureUpdate[] = [];
  desired.forEach((item, index) => {
    const sortOrder = index + 1;
    const currentSort = finiteSortOrder(item);
    if (item.id === sourceItem.id) {
      const patch: WorkItemStructurePatch = {
        groupName: target.groupName,
        subgroupName: target.subgroupName,
        itemGroupName: target.itemGroupName,
      };
      if (currentSort !== sortOrder) patch.sortOrder = sortOrder;
      updates.push({ id: item.id, patch });
    } else if (currentSort !== sortOrder) {
      updates.push({ id: item.id, patch: { sortOrder } });
    }
  });

  return updates;
}

export interface ReorderItemUpdate {
  id: string;
  sortOrder: number;
}

/**
 * Rencanakan pemindahan satu item satu langkah ke atas/bawah di dalam blok
 * hierarki kontigu yang sama. Untuk dokumen non-legacy hanya dua item bertukar
 * `sortOrder`; dokumen legacy/duplikat diinisialisasi berurutan 1..n.
 */
export function planReorderItem(
  items: RabWorkItem[],
  itemId: string,
  direction: "up" | "down",
): ReorderItemUpdate[] {
  const ordered = sortWorkItems(items);
  const index = ordered.findIndex((item) => item.id === itemId);
  if (index < 0) return [];

  const current = ordered[index];
  const currentKey = hierarchyPathKey(normalizedEffectivePath(current));

  let blockStart = index;
  while (
    blockStart > 0 &&
    hierarchyPathKey(normalizedEffectivePath(ordered[blockStart - 1])) ===
      currentKey
  ) {
    blockStart -= 1;
  }
  let blockEnd = index;
  while (
    blockEnd + 1 < ordered.length &&
    hierarchyPathKey(normalizedEffectivePath(ordered[blockEnd + 1])) ===
      currentKey
  ) {
    blockEnd += 1;
  }

  const neighborIndex = direction === "up" ? index - 1 : index + 1;
  if (neighborIndex < blockStart || neighborIndex > blockEnd) return [];

  const neighbor = ordered[neighborIndex];
  const isLegacyDocument = ordered.some(
    (item) => finiteSortOrder(item) === null,
  );
  const duplicateNeighborSort =
    finiteSortOrder(current) !== null &&
    finiteSortOrder(current) === finiteSortOrder(neighbor);

  if (isLegacyDocument || duplicateNeighborSort) {
    const nextOrder = ordered.slice();
    nextOrder[index] = neighbor;
    nextOrder[neighborIndex] = current;
    const updates: ReorderItemUpdate[] = [];
    nextOrder.forEach((item, position) => {
      const sortOrder = position + 1;
      if (finiteSortOrder(item) !== sortOrder) {
        updates.push({ id: item.id, sortOrder });
      }
    });
    return updates;
  }

  const currentSort = finiteSortOrder(current) as number;
  const neighborSort = finiteSortOrder(neighbor) as number;
  return [
    { id: current.id, sortOrder: neighborSort },
    { id: neighbor.id, sortOrder: currentSort },
  ].sort((a, b) => a.sortOrder - b.sortOrder);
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
  return summarizeDisplayRows(buildDisplayRows(items), ungroupedLabel);
}

/**
 * Rekap per GROUP utama langsung dari baris tampilan yang sudah dihitung.
 *
 * Satu sumber untuk editor (`RabSummary`), PDF, dan Excel — termasuk aturan
 * pengelompokan label kosong/whitespace — sehingga rekap layar tidak mungkin
 * berbeda dari ekspor. Nominal diakumulasi dalam bilangan bulat berskala 12
 * desimal lalu dikonversi sekali di akhir.
 */
export function summarizeDisplayRows(
  displayRows: DisplayRow[],
  ungroupedLabel = "Tanpa kelompok",
): GroupSummary {
  interface Bucket {
    row: GroupSummaryRow;
    amountScaled: bigint;
  }

  const buckets: Bucket[] = [];
  let currentGroup: Bucket | null = null;
  let ungrouped: Bucket | null = null;
  let itemCount = 0;
  let totalScaled = BigInt(0);

  const ungroupedBucket = (): Bucket => {
    if (!ungrouped) {
      ungrouped = {
        row: {
          key: "ungrouped",
          label: ungroupedLabel,
          itemCount: 0,
          amount: 0,
        },
        amountScaled: BigInt(0),
      };
    }
    return ungrouped;
  };

  for (const row of displayRows) {
    if (row.kind === "heading") {
      if (row.depth === 0) {
        currentGroup = {
          row: {
            key: `group-${buckets.length}`,
            label: row.label,
            itemCount: 0,
            amount: 0,
          },
          amountScaled: BigInt(0),
        };
        buckets.push(currentGroup);
      }
      continue;
    }

    if (row.kind !== "item") continue;

    const amountScaled = itemAmountScaled(row.item);
    itemCount += 1;
    totalScaled += amountScaled;

    if (effectiveHierarchyPath(row.item).groupName && currentGroup) {
      currentGroup.row.itemCount += 1;
      currentGroup.amountScaled += amountScaled;
    } else {
      const bucket = ungroupedBucket();
      bucket.row.itemCount += 1;
      bucket.amountScaled += amountScaled;
    }
  }

  // Bucket "Tanpa kelompok" selalu di akhir daftar (perilaku lama).
  if (ungrouped) buckets.push(ungrouped);
  const rows = buckets.map((bucket) => {
    bucket.row.amount = scaledAmountToNumber(bucket.amountScaled);
    return bucket.row;
  });

  return {
    rows,
    itemCount,
    total: scaledAmountToNumber(totalScaled),
  };
}
