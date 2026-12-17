"use client";

import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  BookOpen,
  Calculator,
  ChevronDown,
  ChevronRight,
  Loader2,
  Plus,
  Trash2,
} from "lucide-react";

import { NumberInput } from "@/components/rab/editor/number-input";
import { SearchInput } from "@/components/shared/search-input";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { formatIDRMoney } from "@/lib/format";
import { calculateItemAmount, RAB_UNITS } from "@/lib/rab-calc";
import { formatVolumeForDisplay } from "@/lib/volume-format";
import {
  buildDisplayRows,
  type DisplayRow,
  type HeadingRow,
  type HierarchyContext,
  type ItemRow,
  type SubtotalRow,
} from "@/lib/rab-hierarchy";
import { filterDisplayRows } from "@/lib/rab-search";
import {
  buildCollapseView,
  collectGroupMeta,
  toggleCollapseState,
  type CollapseState,
  type GroupMeta,
} from "@/lib/rab-collapse";
import { cn } from "@/lib/utils";
import type { RabUnit, RabWorkItem } from "@/types";

const unitOptions = RAB_UNITS.map((unit) => ({ value: unit, label: unit }));

/** Jumlah baris minimum sebelum virtualisasi aktif; di bawah ini render langsung. */
const VIRTUALIZE_THRESHOLD = 60;

/** Estimasi tinggi baris (px) per jenis untuk `@tanstack/react-virtual`. */
const ROW_ESTIMATE_PX: Record<DisplayRow["kind"], number> = {
  heading: 40,
  subtotal: 38,
  item: 49,
};

function findItemRowElement(
  container: HTMLElement,
  itemId: string,
): HTMLTableRowElement | null {
  return (
    Array.from(
      container.querySelectorAll<HTMLTableRowElement>("tr[data-item-id]"),
    ).find((entry) => entry.dataset.itemId === itemId) ?? null
  );
}

/**
 * Unit picker dengan pola lazy-mount.
 *
 * Secara bawaan hanya merender `<button>` ringan yang identik dengan
 * `SelectTrigger` agar ratusan/ribuan baris tidak me-mount pohon Base UI
 * `<Select>` sekaligus. `<Select defaultOpen>` baru di-mount saat pengguna
 * mengklik atau menekan `Space`/`Enter`, lalu di-unmount kembali ketika popup
 * ditutup (mencegah animasi keluar tertahan pada tab latar belakang).
 */
function UnitSelect({
  rowId,
  value,
  index,
  onChange,
}: {
  rowId: string;
  value: RabUnit;
  index: number;
  onChange: (unit: RabUnit) => void;
}) {
  const [active, setActive] = useState(false);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const restoreFocusRef = useRef(false);

  useEffect(() => {
    if (!active && restoreFocusRef.current) {
      restoreFocusRef.current = false;
      buttonRef.current?.focus();
    }
  }, [active]);

  if (!active) {
    return (
      <button
        ref={buttonRef}
        type="button"
        data-col="unit"
        data-row-id={rowId}
        data-unit-trigger="true"
        data-unit-open="false"
        aria-label={`Satuan baris ${index}`}
        aria-haspopup="listbox"
        aria-expanded="false"
        onClick={() => setActive(true)}
        onKeyDown={(event) => {
          if (event.key === " " || event.key === "Enter") {
            event.preventDefault();
            setActive(true);
          }
        }}
        className={cn(
          "flex h-9 w-full items-center justify-between gap-2 rounded-lg border border-transparent bg-transparent px-2 text-[13px] text-foreground shadow-none transition-[color,box-shadow,border-color] outline-none",
          "hover:border-border",
          "focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/20",
          "disabled:cursor-not-allowed disabled:opacity-50 [&_svg]:shrink-0",
        )}
      >
        <span className="truncate">{value}</span>
        <ChevronDown className="size-4 text-muted-foreground" aria-hidden />
      </button>
    );
  }

  // Satuan kustom hasil import (mis. "Point", "m'") harus tetap tampil dan
  // terpilih; jangan sampai hilang hanya karena tidak ada di daftar umum.
  const options = RAB_UNITS.includes(value)
    ? unitOptions
    : [{ value, label: value }, ...unitOptions];

  return (
    <Select
      items={options}
      value={value}
      defaultOpen
      onOpenChange={(nextOpen, eventDetails) => {
        if (!nextOpen) {
          if (
            eventDetails.reason === "escape-key" ||
            eventDetails.reason === "item-press" ||
            eventDetails.reason === "trigger-press"
          ) {
            restoreFocusRef.current = true;
          }
          setActive(false);
        }
      }}
      onValueChange={(next) => onChange((next as RabUnit) ?? "unit")}
    >
      <SelectTrigger
        aria-label={`Satuan baris ${index}`}
        data-col="unit"
        data-row-id={rowId}
        data-unit-trigger="true"
        data-unit-open="true"
        className="h-9 border-transparent bg-transparent px-2 text-[13px] shadow-none hover:border-border"
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map((unit) => (
          <SelectItem key={unit.value} value={unit.value}>
            {unit.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/**
 * Satu baris item yang bisa diedit.
 *
 * Di-memo agar mengetik pada satu baris tidak me-render ulang ratusan baris
 * lain (Villa: 490 item). Callback dari induk harus stabil.
 *
 * Pembandingnya menilai `row.item`, bukan objek `row`: `buildDisplayRows`
 * membuat pembungkus baris baru setiap kali dijalankan, sehingga perbandingan
 * dangkal selalu berbeda dan memo tidak pernah bekerja. Item yang tidak diubah
 * mempertahankan identitasnya di store, jadi hanya baris yang diedit yang
 * di-render ulang.
 */
const ItemRowView = memo(function ItemRowView({
  row,
  onChangeItem,
  onRemoveItem,
  onFocusItem,
  onBlurItem,
}: {
  row: ItemRow;
  onChangeItem: (id: string, patch: Partial<RabWorkItem>) => void;
  onRemoveItem: (id: string) => void;
  /** Dipakai agar baris yang sedang diedit tetap tampil saat pencarian aktif. */
  onFocusItem: (id: string) => void;
  onBlurItem: (id: string) => void;
}) {
  const { item, number } = row;
  const amount = calculateItemAmount(item);
  const missingDescription = item.description.trim().length === 0;

  return (
    <tr
      data-item-id={item.id}
      className="group border-b border-border transition-colors hover:bg-background/50 focus-within:bg-background/50"
    >
      <td className="px-3 py-1.5 text-[13px] text-muted-foreground tabular-nums">
        {number}
      </td>

      <td className="px-3 py-1.5">
        <input
          type="text"
          data-description-input="true"
          data-col="description"
          data-row-id={item.id}
          value={item.description}
          onChange={(event) =>
            onChangeItem(item.id, { description: event.target.value })
          }
          onFocus={() => onFocusItem(item.id)}
          onBlur={() => onBlurItem(item.id)}
          placeholder="Contoh: Pekerjaan pondasi batu kali"
          aria-label={`Uraian pekerjaan baris ${number}`}
          aria-invalid={missingDescription || undefined}
          className={cn(
            "h-9 w-full rounded-md border border-transparent bg-transparent px-2 text-[13px] text-foreground outline-none transition-colors",
            "hover:border-border focus-visible:border-primary focus-visible:bg-surface focus-visible:ring-2 focus-visible:ring-primary/20",
            "placeholder:text-muted-foreground/80",
            missingDescription &&
              "border-warning-border bg-warning-soft focus-visible:border-warning focus-visible:ring-warning/30",
          )}
        />
      </td>

      <td className="px-3 py-1.5" data-col="volume" data-row-id={item.id}>
        <NumberInput
          value={item.volume}
          onChange={(value) => onChangeItem(item.id, { volume: value ?? 0 })}
          ariaLabel={`Volume baris ${number}`}
          dotAsDecimal
          formatDisplay={(volume) =>
            formatVolumeForDisplay(volume, item.unitPrice, amount)
          }
        />
      </td>

      <td className="px-3 py-1.5">
        <UnitSelect
          rowId={item.id}
          value={item.unit}
          index={number}
          onChange={(unit) => onChangeItem(item.id, { unit })}
        />
      </td>

      <td className="px-3 py-1.5" data-col="price" data-row-id={item.id}>
        <NumberInput
          value={item.unitPrice}
          onChange={(value) => onChangeItem(item.id, { unitPrice: value ?? 0 })}
          ariaLabel={`Harga satuan baris ${number}`}
        />
      </td>

      <td className="px-3 py-1.5 text-right text-[13px] font-medium whitespace-nowrap text-foreground tabular-nums">
        {formatIDRMoney(amount)}
      </td>

      <td className="px-3 py-1.5 text-right">
        <Button
          variant="ghost"
          size="icon-sm"
          tabIndex={-1}
          onClick={() => onRemoveItem(item.id)}
          aria-label={`Hapus baris ${number}: ${item.description || "tanpa uraian"}`}
          className="text-muted-foreground hover:bg-danger-soft hover:text-danger"
        >
          <Trash2 className="size-4" />
        </Button>
      </td>
    </tr>
  );
},
  (prev, next) =>
    prev.row.item === next.row.item &&
    prev.row.number === next.row.number &&
    prev.onChangeItem === next.onChangeItem &&
    prev.onRemoveItem === next.onRemoveItem &&
    prev.onFocusItem === next.onFocusItem &&
    prev.onBlurItem === next.onBlurItem,
);

const HEADING_STYLES: Record<0 | 1 | 2, string> = {
  0: "bg-background/70 font-semibold tracking-wide text-foreground uppercase",
  1: "bg-background/40 font-semibold text-foreground",
  2: "bg-background/20 font-medium text-foreground",
};

const HEADING_INDENT: Record<0 | 1 | 2, string> = {
  0: "pl-3",
  1: "pl-7",
  2: "pl-11",
};

const HeadingRowView = memo(
  function HeadingRowView({
    row,
    meta,
    collapsed,
    canToggle,
    onToggle,
    onAdd,
    adding,
    addDisabled,
  }: {
    row: HeadingRow;
    /** Ringkasan hanya untuk heading GROUP (depth 0). */
    meta?: GroupMeta;
    collapsed?: boolean;
    /** Lipat dinonaktifkan selama pencarian. */
    canToggle: boolean;
    onToggle?: (key: string) => void;
    onAdd: (context: HierarchyContext, headingKey: string) => void | Promise<void>;
    /** Tombol "+" heading ini sedang menambah item. */
    adding?: boolean;
    /** Tahan klik tambah ganda selama proses tambah lain berjalan. */
    addDisabled?: boolean;
  }) {
    const isGroup = row.depth === 0;

    return (
      <tr className={cn("border-b border-border/70", HEADING_STYLES[row.depth])}>
        <td colSpan={6} className={cn("px-3 py-2 text-[13px]", HEADING_INDENT[row.depth])}>
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className="min-w-0 break-words">{row.label}</span>
            {isGroup && meta ? (
              <span className="text-[11px] font-normal whitespace-nowrap text-muted-foreground tabular-nums">
                {meta.itemCount} item · {formatIDRMoney(meta.total)}
              </span>
            ) : null}
          </div>
        </td>
        <td className="px-1.5 py-1 text-right whitespace-nowrap">
          <div className="flex items-center justify-end gap-0.5">
            {isGroup && onToggle ? (
              <Button
                variant="ghost"
                size="icon-sm"
                onClick={() => onToggle(row.key)}
                disabled={!canToggle}
                aria-expanded={!collapsed}
                aria-label={`${collapsed ? "Buka" : "Lipat"} kelompok ${row.label}`}
                title={
                  canToggle
                    ? `${collapsed ? "Buka" : "Lipat"} kelompok ${row.label}`
                    : "Tidak tersedia selama pencarian"
                }
                className="text-muted-foreground hover:bg-primary-soft hover:text-primary"
              >
                {collapsed ? (
                  <ChevronRight className="size-4" />
                ) : (
                  <ChevronDown className="size-4" />
                )}
              </Button>
            ) : null}
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={() => void onAdd(row.context, row.key)}
              disabled={addDisabled}
              aria-busy={adding || undefined}
              aria-label={`Tambah item di ${row.label}`}
              title={`Tambah item di ${row.label}`}
              className="text-muted-foreground hover:bg-primary-soft hover:text-primary"
            >
              {adding ? (
                <Loader2 className="size-4 animate-spin" aria-hidden />
              ) : (
                <Plus className="size-4" />
              )}
            </Button>
          </div>
        </td>
      </tr>
    );
  },
  (prev, next) =>
    prev.row.key === next.row.key &&
    prev.row.depth === next.row.depth &&
    prev.row.label === next.row.label &&
    prev.row.context.groupName === next.row.context.groupName &&
    prev.row.context.subgroupName === next.row.context.subgroupName &&
    prev.row.context.itemGroupName === next.row.context.itemGroupName &&
    prev.row.context.anchorItemId === next.row.context.anchorItemId &&
    prev.meta?.itemCount === next.meta?.itemCount &&
    prev.meta?.total === next.meta?.total &&
    prev.collapsed === next.collapsed &&
    prev.canToggle === next.canToggle &&
    prev.onToggle === next.onToggle &&
    prev.onAdd === next.onAdd &&
    prev.adding === next.adding &&
    prev.addDisabled === next.addDisabled,
);

const SUBTOTAL_STYLES: Record<0 | 1 | 2, string> = {
  0: "bg-primary-soft/50 font-semibold text-foreground",
  1: "bg-background/40 font-medium text-foreground",
  2: "text-muted-foreground",
};

const SUBTOTAL_INDENT: Record<0 | 1 | 2, string> = {
  0: "pr-3",
  1: "pr-3",
  2: "pr-3",
};

const SubtotalRowView = memo(
  function SubtotalRowView({ row }: { row: SubtotalRow }) {
    return (
      <tr
        className={cn("border-b border-border/70", SUBTOTAL_STYLES[row.depth])}
      >
        <td
          colSpan={5}
          className={cn(
            "px-3 py-1.5 text-right text-[13px]",
            SUBTOTAL_INDENT[row.depth],
          )}
        >
          {row.label}
        </td>
        <td className="px-3 py-1.5 text-right text-[13px] font-medium whitespace-nowrap tabular-nums">
          {formatIDRMoney(row.amount)}
        </td>
        <td />
      </tr>
    );
  },
  (prev, next) =>
    prev.row.key === next.row.key &&
    prev.row.depth === next.row.depth &&
    prev.row.label === next.row.label &&
    prev.row.amount === next.row.amount,
);

/**
 * Wilayah tabel digulir terbatas sehingga kepala kolom dan grand total tetap
 * menempel saat berpindah di antara ratusan baris. `border-collapse` membuat
 * garis ikut tergulir, jadi garisnya diganti inset shadow pada sel.
 */
const STICKY_HEAD_CELL =
  "sticky top-0 z-10 bg-background shadow-[inset_0_-1px_0_var(--color-border)]";
const STICKY_FOOT_CELL =
  "sticky bottom-0 z-10 bg-primary-soft shadow-[inset_0_2px_0_var(--color-border)]";

/**
 * Tabel RAB bergaya Excel: satu tabel panjang berisi heading GROUP/SUBGROUP/
 * ITEM GROUP, baris item yang bisa diedit, dan subtotal per cakupan.
 *
 * Subtotal dihitung dari item pada render (`buildDisplayRows`), bukan disimpan,
 * sehingga edit volume/harga langsung memperbarui subtotal dan grand total.
 */
export function WorkItemsTable({
  items,
  displayRows: providedDisplayRows,
  total,
  onChangeItem,
  onRemoveItem,
  onAddItem,
  onAddFromCatalog,
  onAddFromAhsp,
  autoFocusItemId,
  onAutoFocusHandled,
}: {
  items: RabWorkItem[];
  /** Baris tampilan terkomputasi bersama agar tidak membangun hierarki ganda. */
  displayRows?: DisplayRow[];
  total: number;
  onChangeItem: (id: string, patch: Partial<RabWorkItem>) => void;
  onRemoveItem: (id: string) => void;
  /** `context` diisi saat tombol "+" pada heading diklik. */
  onAddItem: (context?: HierarchyContext) => void | Promise<void>;
  /** Bila diisi, tampilkan tombol untuk menambah item dari Katalog Harga. */
  onAddFromCatalog?: () => void;
  /** Bila diisi, tampilkan tombol untuk menambah item dari AHSP. */
  onAddFromAhsp?: () => void;
  /** Item yang baru dibuat saat tabel pertama kali tampil (mis. dari empty state). */
  autoFocusItemId?: string | null;
  onAutoFocusHandled?: () => void;
}) {
  const [query, setQuery] = useState("");
  const [focusedItemId, setFocusedItemId] = useState<string | null>(null);
  const [addingTarget, setAddingTarget] = useState<string | null>(null);
  const [collapseState, setCollapseState] = useState<CollapseState>({
    signature: "",
    collapsed: new Set<string>(),
  });
  /** Scroll container tabel (`max-h-[70dvh] overflow-auto`). */
  const tableRef = useRef<HTMLDivElement | null>(null);
  const addingRef = useRef(false);
  const previousItemIdsRef = useRef<Set<string> | null>(null);
  const focusRafRef = useRef<number | null>(null);
  const itemIds = useMemo(() => items.map((item) => item.id), [items]);

  const cancelPendingFocus = useCallback(() => {
    if (focusRafRef.current !== null) {
      cancelAnimationFrame(focusRafRef.current);
      focusRafRef.current = null;
    }
  }, []);

  useEffect(() => cancelPendingFocus, [cancelPendingFocus]);

  /**
   * Selesaikan edit yang sedang berjalan sebelum melipat, agar draft input
   * tidak hilang saat barisnya di-unmount. Nilai sudah dikirim per ketikan;
   * blur hanya memfinalkan tampilan.
   */
  const commitActiveInput = useCallback(() => {
    const active = document.activeElement;
    if (
      active instanceof HTMLElement &&
      active.tagName === "INPUT" &&
      tableRef.current?.contains(active)
    ) {
      active.blur();
    }
  }, []);

  const displayRows = useMemo(
    () => providedDisplayRows ?? buildDisplayRows(items),
    [providedDisplayRows, items],
  );
  const filtered = useMemo(
    () => filterDisplayRows(displayRows, query, { forceItemId: focusedItemId }),
    [displayRows, query, focusedItemId],
  );
  const groupMeta = useMemo(() => collectGroupMeta(displayRows), [displayRows]);
  const isSearching = query.trim().length > 0;
  const collapseView = useMemo(
    () =>
      buildCollapseView({
        rows: displayRows,
        searchRows: filtered.rows,
        isSearching,
        state: collapseState,
      }),
    [displayRows, filtered.rows, isSearching, collapseState],
  );
  const groupIds = collapseView.identities;
  const structureSignature = collapseView.signature;
  const identityByKey = useMemo(
    () => new Map(groupIds.map((entry) => [entry.key, entry.id])),
    [groupIds],
  );
  // Satu kondisi efektif: dipakai ikon/aria-expanded DAN penyaringan isi.
  const collapsedKeys = collapseView.collapsedKeys;
  const rows = collapseView.rows;

  const virtualized = rows.length > VIRTUALIZE_THRESHOLD;
  // eslint-disable-next-line react-hooks/incompatible-library -- TanStack Virtual manages its own mutable virtualizer instance
  const virtualizer = useVirtualizer({
    count: virtualized ? rows.length : 0,
    getScrollElement: () => tableRef.current,
    estimateSize: (index) => {
      const row = rows[index];
      return row ? ROW_ESTIMATE_PX[row.kind] : 49;
    },
    getItemKey: (index) => rows[index]?.key ?? index,
    overscan: 10,
    scrollPaddingStart: 42,
    scrollPaddingEnd: 48,
    initialRect: { width: 960, height: 600 },
    enabled: virtualized,
  });

  // Ref disinkronkan dalam efek sebelum efek auto-focus agar callback stabil
  // (`HeadingRowView` memo) dan navigasi/auto-focus virtual selalu membaca state terbaru.
  const displayRowsRef = useRef(displayRows);
  const identityByKeyRef = useRef(identityByKey);
  const structureSignatureRef = useRef(structureSignature);
  const queryRef = useRef(query);
  const rowsRef = useRef(rows);
  const virtualizedRef = useRef(virtualized);
  const virtualizerRef = useRef(virtualizer);

  useEffect(() => {
    displayRowsRef.current = displayRows;
    identityByKeyRef.current = identityByKey;
    structureSignatureRef.current = structureSignature;
    queryRef.current = query;
    rowsRef.current = rows;
    virtualizedRef.current = virtualized;
    virtualizerRef.current = virtualizer;
  }, [
    displayRows,
    identityByKey,
    structureSignature,
    query,
    rows,
    virtualized,
    virtualizer,
  ]);

  /**
   * Fokuskan kontrol di dalam baris item tertentu. Bila virtualisasi sedang
   * aktif dan baris target belum ter-mount pada frame saat ini, ulangi lewat
   * `requestAnimationFrame` beberapa frame hingga virtualizer me-mount baris.
   */
  const focusRowControlWithRetry = useCallback(
    (
      itemId: string,
      resolveControl: (rowEl: HTMLTableRowElement) => HTMLElement | null,
      options?: {
        scrollIntoView?: boolean;
        preventScroll?: boolean;
        maxFrames?: number;
      },
    ) => {
      cancelPendingFocus();
      let remaining = options?.maxFrames ?? 8;

      const attempt = () => {
        focusRafRef.current = null;
        const container = tableRef.current;
        if (!container) return;

        const rowEl = findItemRowElement(container, itemId);
        if (rowEl) {
          if (options?.scrollIntoView) {
            rowEl.scrollIntoView?.({ block: "nearest" });
          }
          const control = resolveControl(rowEl);
          if (control) {
            if (options?.preventScroll) {
              control.focus({ preventScroll: true });
            } else {
              control.focus();
            }
            return;
          }
        }

        if (remaining > 0) {
          remaining -= 1;
          focusRafRef.current = requestAnimationFrame(attempt);
        }
      };

      attempt();
    },
    [cancelPendingFocus],
  );

  /**
   * Setelah item baru masuk, gulir barisnya ke viewport dan fokuskan input
   * uraian. Hanya ID yang benar-benar baru yang memicu ini, sehingga edit
   * biasa (item lama berubah nilai) tidak merebut fokus pengguna.
   */
  useEffect(() => {
    const previous = previousItemIdsRef.current;
    previousItemIdsRef.current = new Set(itemIds);

    let targetId: string | undefined;
    if (previous) {
      const added = itemIds.filter((id) => !previous.has(id));
      if (added.length > 0) targetId = added[added.length - 1];
    }

    const hasAutoFocus = Boolean(
      autoFocusItemId && itemIds.includes(autoFocusItemId),
    );
    if (!targetId && hasAutoFocus) targetId = autoFocusItemId ?? undefined;
    if (hasAutoFocus) onAutoFocusHandled?.();
    if (!targetId) return;

    if (virtualizedRef.current) {
      const rowIndex = rowsRef.current.findIndex(
        (entry) => entry.kind === "item" && entry.item.id === targetId,
      );
      if (rowIndex < 0) return;

      virtualizerRef.current.scrollToIndex(rowIndex, { align: "center" });
      focusRowControlWithRetry(
        targetId,
        (rowEl) =>
          rowEl.querySelector<HTMLInputElement>(
            'input[data-description-input="true"]',
          ),
        { preventScroll: true, maxFrames: 10 },
      );
      return;
    }

    const container = tableRef.current;
    if (!container) return;
    const row = findItemRowElement(container, targetId);
    if (!row) return;

    row.scrollIntoView?.({ block: "nearest" });
    row
      .querySelector<HTMLInputElement>('input[data-description-input="true"]')
      ?.focus();
  }, [itemIds, autoFocusItemId, onAutoFocusHandled, focusRowControlWithRetry]);

  const clearSearch = useCallback(() => setQuery(""), []);
  const handleFocusItem = useCallback((id: string) => setFocusedItemId(id), []);
  const handleBlurItem = useCallback((id: string) => {
    // Baris yang uraiannya diubah hingga tidak cocok tetap tampil selama
    // kolom masih fokus; hasil pencarian diperbarui setelah blur.
    setFocusedItemId((current) => (current === id ? null : current));
  }, []);

  const toggleGroup = useCallback(
    (headingKey: string) => {
      const id = identityByKeyRef.current.get(headingKey);
      if (!id) return;

      commitActiveInput();
      const signature = structureSignatureRef.current;
      setCollapseState((current) =>
        toggleCollapseState(current, signature, id),
      );
    },
    [commitActiveInput],
  );

  const collapseAllGroups = useCallback(() => {
    commitActiveInput();
    setCollapseState({
      signature: structureSignature,
      collapsed: new Set(groupIds.map((entry) => entry.id)),
    });
  }, [commitActiveInput, groupIds, structureSignature]);

  const expandAllGroups = useCallback(() => {
    commitActiveInput();
    setCollapseState({ signature: structureSignature, collapsed: new Set() });
  }, [commitActiveInput, structureSignature]);

  const runAdd = useCallback(
    async (target: string, context?: HierarchyContext) => {
      if (addingRef.current) return;
      if (queryRef.current) setQuery("");
      addingRef.current = true;
      setAddingTarget(target);
      try {
        await onAddItem(context);
      } catch {
        // Induk menampilkan toast kegagalan.
      } finally {
        addingRef.current = false;
        setAddingTarget(null);
      }
    },
    [onAddItem],
  );

  const handleAddFromHeading = useCallback(
    async (context: HierarchyContext, headingKey: string) => {
      if (addingRef.current) return;

      const currentDisplayRows = displayRowsRef.current;
      const currentIdentityByKey = identityByKeyRef.current;
      const currentSignature = structureSignatureRef.current;

      // Cari identitas GROUP utama yang menaungi heading ini agar grup yang
      // sedang terlipat otomatis terbuka sebelum item baru ditambahkan.
      let groupId = currentIdentityByKey.get(headingKey);
      if (!groupId) {
        const index = currentDisplayRows.findIndex(
          (row) => row.kind === "heading" && row.key === headingKey,
        );
        for (let cursor = index; cursor >= 0; cursor -= 1) {
          const row = currentDisplayRows[cursor];
          if (row.kind === "heading" && row.depth === 0) {
            groupId = currentIdentityByKey.get(row.key);
            break;
          }
          if (row.kind === "subtotal" && row.depth === 0) break;
        }
      }

      const rootGroupId = groupId;
      if (rootGroupId) {
        commitActiveInput();
        setCollapseState((current) => {
          if (current.signature !== currentSignature) return current;
          if (!current.collapsed.has(rootGroupId)) return current;
          const next = new Set(current.collapsed);
          next.delete(rootGroupId);
          return { signature: currentSignature, collapsed: next };
        });
      }
      await runAdd(`heading:${headingKey}`, context);
    },
    [commitActiveInput, runAdd],
  );

  /**
   * Navigasi gaya spreadsheet:
   * - panah atas/bawah memindahkan fokus ke kolom yang sama pada baris item
   *   sebelumnya/berikutnya, termasuk pemicu satuan saat Select tertutup;
   * - Enter/Shift+Enter pada input teks pindah ke baris bawah/atas.
   * Saat popup Select terbuka, panah dibiarkan ditangani Select itu sendiri.
   * Pada mode tervirtualisasi, baris target di luar jendela DOM digulir dulu
   * lewat `virtualizer.scrollToIndex` lalu difokuskan begitu ter-mount.
   */
  const handleTableKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.altKey || event.ctrlKey || event.metaKey) return;

      const target = event.target;
      if (!(target instanceof HTMLElement)) return;

      const unitTrigger = target.closest<HTMLElement>("[data-unit-trigger='true']");
      if (unitTrigger?.dataset.unitOpen === "true") return;

      const isInput = target instanceof HTMLInputElement;
      const isUnitTrigger = unitTrigger !== null;
      if (!isInput && !isUnitTrigger) return;

      const row = target.closest("tr");
      const cell = target.closest("td");
      if (!row || !cell) return;
      if (row.closest("[role='dialog']")) return;

      const body = row.parentElement;
      if (!(body instanceof HTMLTableSectionElement)) return;

      let step: number;
      if (event.key === "ArrowDown") {
        step = 1;
      } else if (event.key === "ArrowUp") {
        step = -1;
      } else if (event.key === "Enter") {
        if (!isInput || event.nativeEvent.isComposing) return;
        step = event.shiftKey ? -1 : 1;
      } else {
        return;
      }

      const cellIndex = Array.from(row.cells).indexOf(cell);
      if (cellIndex < 0) return;

      if (virtualizedRef.current) {
        const currentItemId = row.dataset.itemId;
        if (!currentItemId) return;

        const currentRows = rowsRef.current;
        const currentRowIndex = currentRows.findIndex(
          (entry) => entry.kind === "item" && entry.item.id === currentItemId,
        );
        if (currentRowIndex < 0) return;

        let targetRowIndex = -1;
        let targetItemId: string | null = null;
        for (
          let index = currentRowIndex + step;
          index >= 0 && index < currentRows.length;
          index += step
        ) {
          const candidate = currentRows[index];
          if (candidate.kind === "item") {
            targetRowIndex = index;
            targetItemId = candidate.item.id;
            break;
          }
        }

        if (targetRowIndex < 0 || !targetItemId) return;

        event.preventDefault();
        if (isUnitTrigger) event.stopPropagation();

        virtualizerRef.current.scrollToIndex(targetRowIndex, { align: "auto" });
        focusRowControlWithRetry(
          targetItemId,
          (rowEl) =>
            rowEl.cells[cellIndex]?.querySelector<HTMLElement>(
              "input, [data-unit-trigger='true']",
            ) ?? null,
          { preventScroll: true, maxFrames: 10 },
        );
        return;
      }

      const domRows = Array.from(body.rows);
      const startIndex = domRows.indexOf(row);
      if (startIndex < 0) return;

      for (
        let index = startIndex + step;
        index >= 0 && index < domRows.length;
        index += step
      ) {
        const nextControl = domRows[index].cells[cellIndex]?.querySelector<HTMLElement>(
          "input, [data-unit-trigger='true']",
        );
        if (nextControl) {
          event.preventDefault();
          if (isUnitTrigger) event.stopPropagation();
          nextControl.focus();
          return;
        }
      }
    },
    [focusRowControlWithRetry],
  );

  const renderDisplayRow = (row: DisplayRow) => {
    if (row.kind === "heading") {
      return (
        <HeadingRowView
          key={row.key}
          row={row}
          meta={row.depth === 0 ? groupMeta.get(row.key) : undefined}
          collapsed={collapsedKeys.has(row.key)}
          canToggle={!isSearching}
          onToggle={row.depth === 0 ? toggleGroup : undefined}
          onAdd={handleAddFromHeading}
          adding={addingTarget === `heading:${row.key}`}
          addDisabled={addingTarget !== null}
        />
      );
    }

    if (row.kind === "subtotal") {
      return <SubtotalRowView key={row.key} row={row} />;
    }

    return (
      <ItemRowView
        key={row.key}
        row={row}
        onChangeItem={onChangeItem}
        onRemoveItem={onRemoveItem}
        onFocusItem={handleFocusItem}
        onBlurItem={handleBlurItem}
      />
    );
  };

  const virtualItems = virtualized ? virtualizer.getVirtualItems() : [];
  const topSpacerHeight =
    virtualized && virtualItems.length > 0 ? virtualItems[0].start : 0;
  const bottomSpacerHeight =
    virtualized && virtualItems.length > 0
      ? Math.max(
          0,
          virtualizer.getTotalSize() -
            virtualItems[virtualItems.length - 1].end,
        )
      : 0;

  return (
    <div
      onKeyDownCapture={handleTableKeyDown}
      className="overflow-hidden rounded-xl border border-border bg-surface shadow-card"
    >
      <div className="border-b border-border bg-background/40 px-3 py-2.5">
        <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-3 sm:gap-y-1.5">
          <SearchInput
            value={query}
            onChange={setQuery}
            placeholder="Cari pekerjaan…"
            aria-label="Cari pekerjaan"
            className="w-full min-w-0 sm:max-w-sm sm:flex-1"
          />

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <p className="text-xs text-muted-foreground tabular-nums" aria-live="polite">
              {isSearching
                ? `${filtered.matchCount} dari ${filtered.totalItems} pekerjaan`
                : `${filtered.totalItems} pekerjaan`}
            </p>

            {groupMeta.size > 0 ? (
              <div className="flex items-center gap-1">
                <Button
                  variant="outline"
                  size="sm"
                  className="h-8"
                  onClick={collapseAllGroups}
                  disabled={isSearching}
                  title={
                    isSearching
                      ? "Tidak tersedia selama pencarian"
                      : "Lipat seluruh kelompok"
                  }
                >
                  Lipat semua
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-8"
                  onClick={expandAllGroups}
                  disabled={isSearching}
                  title={
                    isSearching
                      ? "Tidak tersedia selama pencarian"
                      : "Buka seluruh kelompok"
                  }
                >
                  Buka semua
                </Button>
              </div>
            ) : null}
          </div>

          {isSearching ? (
            <p className="w-full text-[11px] text-muted-foreground">
              Subtotal dan rekap mencakup seluruh pekerjaan, bukan hanya hasil
              pencarian. Kontrol lipat dinonaktifkan selama pencarian.
            </p>
          ) : null}
        </div>
      </div>

      <div ref={tableRef} className="relative max-h-[70dvh] overflow-auto">
        <table className="w-full min-w-[880px] border-collapse text-sm">
          <caption className="sr-only">
            Daftar pekerjaan RAB beserta kelompok dan subtotal
          </caption>
          <thead>
            <tr className="border-b border-border bg-background/60">
              <th scope="col" className={cn("w-12 px-3 py-2.5 text-left text-xs font-medium text-muted-foreground", STICKY_HEAD_CELL)}>
                No.
              </th>
              <th scope="col" className={cn("px-3 py-2.5 text-left text-xs font-medium text-muted-foreground", STICKY_HEAD_CELL)}>
                Uraian Pekerjaan
              </th>
              <th scope="col" className={cn("w-28 px-3 py-2.5 text-right text-xs font-medium text-muted-foreground", STICKY_HEAD_CELL)}>
                Volume
              </th>
              <th scope="col" className={cn("w-28 px-3 py-2.5 text-left text-xs font-medium text-muted-foreground", STICKY_HEAD_CELL)}>
                Satuan
              </th>
              <th scope="col" className={cn("w-40 px-3 py-2.5 text-right text-xs font-medium text-muted-foreground", STICKY_HEAD_CELL)}>
                Harga Satuan
              </th>
              <th scope="col" className={cn("w-40 px-3 py-2.5 text-right text-xs font-medium text-muted-foreground", STICKY_HEAD_CELL)}>
                Jumlah Harga
              </th>
              <th scope="col" className={cn("w-14 px-3 py-2.5 text-right text-xs font-medium text-muted-foreground", STICKY_HEAD_CELL)}>
                <span className="sr-only">Aksi</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td
                  colSpan={7}
                  className="px-3 py-6 text-center text-[13px] text-muted-foreground"
                >
                  Tidak ada pekerjaan yang cocok dengan pencarian.
                  <button
                    type="button"
                    onClick={clearSearch}
                    className="ml-1 font-medium text-primary underline-offset-2 hover:underline"
                  >
                    Hapus pencarian
                  </button>
                </td>
              </tr>
            ) : virtualized ? (
              <>
                {topSpacerHeight > 0 ? (
                  <tr aria-hidden="true" data-virtual-spacer="top">
                    <td
                      colSpan={7}
                      className="p-0"
                      style={{ height: topSpacerHeight }}
                    />
                  </tr>
                ) : null}
                {virtualItems.map((virtualRow) => {
                  const row = rows[virtualRow.index];
                  return row ? renderDisplayRow(row) : null;
                })}
                {bottomSpacerHeight > 0 ? (
                  <tr aria-hidden="true" data-virtual-spacer="bottom">
                    <td
                      colSpan={7}
                      className="p-0"
                      style={{ height: bottomSpacerHeight }}
                    />
                  </tr>
                ) : null}
              </>
            ) : (
              rows.map(renderDisplayRow)
            )}
          </tbody>
          <tfoot>
            <tr className="border-t-2 border-border bg-primary-soft/60">
              <td colSpan={5} className={cn("px-3 py-3 text-right text-sm font-semibold text-foreground", STICKY_FOOT_CELL)}>
                Grand Total
              </td>
              <td className={cn("px-3 py-3 text-right text-sm font-semibold tracking-tight whitespace-nowrap text-primary tabular-nums", STICKY_FOOT_CELL)}>
                {formatIDRMoney(total)}
              </td>
              <td className={STICKY_FOOT_CELL} />
            </tr>
          </tfoot>
        </table>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border bg-background/40 px-3 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void runAdd("footer")}
            disabled={addingTarget !== null}
            aria-busy={addingTarget === "footer" || undefined}
          >
            {addingTarget === "footer" ? (
              <Loader2 className="animate-spin" aria-hidden />
            ) : (
              <Plus />
            )}
            {addingTarget === "footer" ? "Menambahkan…" : "Tambah Pekerjaan"}
          </Button>
          {onAddFromCatalog ? (
            <Button variant="outline" size="sm" onClick={onAddFromCatalog}>
              <BookOpen />
              Pilih dari Katalog
            </Button>
          ) : null}
          {onAddFromAhsp ? (
            <Button variant="outline" size="sm" onClick={onAddFromAhsp}>
              <Calculator />
              Pilih dari AHSP
            </Button>
          ) : null}
        </div>
        <p className="text-xs text-muted-foreground tabular-nums">
          {items.length} baris pekerjaan
        </p>
      </div>
    </div>
  );
}
