"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import {
  BookOpen,
  Calculator,
  ClipboardList,
  FolderPlus,
  Loader2,
  Plus,
} from "lucide-react";
import { toast } from "sonner";

import { useSetHeaderOverride } from "@/components/layout/header-override";
import { useData } from "@/components/providers/data-provider";
import { AhspPickerDialog } from "@/components/rab/ahsp-picker-dialog";
import { CatalogPickerDialog } from "@/components/rab/catalog-picker-dialog";
import { DocumentHeader } from "@/components/rab/editor/document-header";
import { RabNotFound } from "@/components/rab/editor/rab-not-found";
import { RabSummary } from "@/components/rab/editor/rab-summary";
import { WorkItemsTable } from "@/components/rab/editor/work-items-table";
import { ConfirmDialog } from "@/components/shared/confirm-dialog";
import { DataError } from "@/components/shared/data-error";
import { EmptyState } from "@/components/shared/empty-state";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { catalogItemToWorkItemPreset } from "@/lib/catalog";
import { ahspAnalysisToWorkItemPreset } from "@/lib/ahsp";
import { toErrorMessage } from "@/lib/errors";
import { formatPercentLabel } from "@/lib/format";
import { calculateRabTotals, countFilledItems } from "@/lib/rab-calc";
import {
  buildAddItemPlacement,
  buildDisplayRows,
  buildGroupPlacementOptions,
  type CreateGroupInput,
  type HierarchyContext,
  type RenameGroupTarget,
} from "@/lib/rab-hierarchy";
import type { WorkItemPreset } from "@/lib/supabase/data";
import type { AhspAnalysisDetail, CatalogItem, RabWorkItem } from "@/types";

// Dialog dingin dimuat hanya saat pertama dibuka (render bersyarat di bawah
// memastikan chunk tidak diambil pada pemuatan awal rute editor).
// CatalogPickerDialog/AhspPickerDialog sengaja tetap statis: harness
// scripts/autosave.test.mjs me-resolve keduanya berdasarkan identitas
// komponen hasil mock dan tidak menyediakan mock `next/dynamic`, sehingga
// pemuatan dinamis di sini akan memutus harness tersebut.
const CompareDocumentsDialog = dynamic(
  () =>
    import("@/components/rab/compare-documents-dialog").then(
      (mod) => mod.CompareDocumentsDialog,
    ),
  { ssr: false },
);
const DuplicateDocumentDialog = dynamic(
  () =>
    import("@/components/rab/duplicate-document-dialog").then(
      (mod) => mod.DuplicateDocumentDialog,
    ),
  { ssr: false },
);

/**
 * RAB editor container.
 *
 * Reads the document from the shared data store and writes every change back
 * through it, so edits survive navigation and refresh. Item amounts and the
 * document total are derived from raw numbers on render.
 */
export function RabEditor({ documentId }: { documentId: string }) {
  const {
    status,
    error,
    refresh,
    getDocumentDetail,
    getDocumentItemsStatus,
    getDocumentItemsError,
    ensureDocumentItems,
    updateDocument,
    addWorkItem,
    updateWorkItem,
    removeWorkItem,
    createGroupWithItem,
    renameGroup,
    moveItemToGroup,
    reorderItem,
  } = useData();
  const [pendingDelete, setPendingDelete] = useState<RabWorkItem | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [ahspPickerOpen, setAhspPickerOpen] = useState(false);
  const [duplicateOpen, setDuplicateOpen] = useState(false);
  const [compareOpen, setCompareOpen] = useState(false);
  const [addingManual, setAddingManual] = useState(false);
  const [creatingGroupFromEmpty, setCreatingGroupFromEmpty] = useState(false);
  const [pendingFocusItemId, setPendingFocusItemId] = useState<string | null>(null);
  const addingRef = useRef(false);
  const handleAutoFocusHandled = useCallback(() => setPendingFocusItemId(null), []);
  const handleCreateGroupDialogClosed = useCallback(
    () => setCreatingGroupFromEmpty(false),
    [],
  );
  const handleOpenCreateGroupFromEmpty = useCallback(
    () => setCreatingGroupFromEmpty(true),
    [],
  );
  const router = useRouter();
  // Perubahan judul terakhir; ditunggu sebelum dialog duplikasi dibuka agar
  // judul salinan berasal dari judul sumber yang sudah tersimpan.
  const titleWriteRef = useRef<Promise<unknown> | null>(null);

  const document = getDocumentDetail(documentId);
  const itemsStatus = getDocumentItemsStatus(documentId);
  const itemsError = getDocumentItemsError(documentId);
  const hasDocument = Boolean(document);

  useEffect(() => {
    if (status !== "ready" || !hasDocument || itemsStatus !== "idle") return;
    queueMicrotask(() => {
      void ensureDocumentItems(documentId).catch(() => {});
    });
  }, [status, hasDocument, itemsStatus, documentId, ensureDocumentItems]);

  // Reflect the (possibly edited) title in the app header and breadcrumb.
  useSetHeaderOverride({
    title: document?.title,
    crumbLabel: document?.number,
  });

  const items = useMemo(() => document?.items ?? [], [document]);
  const displayRows = useMemo(() => buildDisplayRows(items), [items]);
  const ppnEnabled = document?.ppnEnabled === true;
  const ppnRate = document?.ppnRate;
  const totals = useMemo(
    () => calculateRabTotals(items, { ppnEnabled, ppnRate }),
    [items, ppnEnabled, ppnRate],
  );

  // Hitung opsi penempatan hanya saat salah satu dialog pemilih terbuka agar
  // tidak memindai seluruh item di setiap ketukan tombol.
  const placementGroups = useMemo(
    () =>
      pickerOpen || ahspPickerOpen ? buildGroupPlacementOptions(items) : [],
    [items, pickerOpen, ahspPickerOpen],
  );

  const handleOpenCatalogPicker = useCallback(() => setPickerOpen(true), []);
  const handleOpenAhspPicker = useCallback(() => setAhspPickerOpen(true), []);

  // Ref agar callback stabil (memo baris tabel) tetap membaca item terbaru.
  const itemsRef = useRef(items);
  useEffect(() => {
    itemsRef.current = items;
  }, [items]);

  const handleChangeItem = useCallback(
    (id: string, patch: Partial<RabWorkItem>) => {
      updateWorkItem(documentId, id, patch);
    },
    [updateWorkItem, documentId],
  );

  const handleRemoveItem = useCallback((id: string) => {
    const target = itemsRef.current.find((entry) => entry.id === id);
    if (target) setPendingDelete(target);
  }, []);

  const addWhileIdle = useCallback(
    async (buildPreset: () => WorkItemPreset) => {
      // Tahan klik berikutnya tanpa menunggu render ulang.
      if (addingRef.current) return null;
      addingRef.current = true;
      try {
        return await addWorkItem(documentId, buildPreset());
      } finally {
        addingRef.current = false;
      }
    },
    [addWorkItem, documentId],
  );

  /**
   * Tambah item. Bila dipanggil dari tombol "+" pada heading, item mewarisi
   * GROUP/SUBGROUP/ITEM GROUP heading tersebut dan disisipkan di dalamnya;
   * tanpa konteks, item mengikuti kelompok item terakhir dokumen.
   */
  const handleAddItem = useCallback(
    async (context?: HierarchyContext) => {
      const wasEmpty = itemsRef.current.length === 0;
      try {
        const created = await addWhileIdle(() =>
          buildAddItemPlacement(itemsRef.current, context),
        );
        if (created && wasEmpty) setPendingFocusItemId(created.id);
      } catch (caught) {
        toast.error("Gagal menambah pekerjaan", {
          description: toErrorMessage(caught),
        });
      }
    },
    [addWhileIdle],
  );

  /**
   * Tambah kelompok/subkelompok/kelompok item baru beserta item pertamanya.
   * Item baru langsung di-scroll dan difokuskan agar uraiannya bisa diisi.
   */
  const handleCreateGroup = useCallback(
    async (input: CreateGroupInput) => {
      const created = await createGroupWithItem(documentId, input);
      if (created) setPendingFocusItemId(created.id);
      const label =
        [input.groupName, input.subgroupName, input.itemGroupName]
          .map((part) => part?.trim())
          .filter((part): part is string => Boolean(part))
          .join(" / ") || input.groupName.trim();
      toast.success("Kelompok ditambahkan", { description: label });
      return created;
    },
    [createGroupWithItem, documentId],
  );

  const handleRenameGroup = useCallback(
    async (
      target: RenameGroupTarget,
      nextName: string,
      anchorItemId?: string,
    ) => {
      await renameGroup(documentId, target, nextName, anchorItemId);
      toast.success("Nama kelompok diperbarui", { description: nextName });
    },
    [renameGroup, documentId],
  );

  const handleMoveItemToGroup = useCallback(
    async (itemId: string, targetPath: HierarchyContext) => {
      const item = itemsRef.current.find((entry) => entry.id === itemId);
      await moveItemToGroup(documentId, itemId, targetPath);
      const targetLabel =
        [
          targetPath.groupName,
          targetPath.subgroupName,
          targetPath.itemGroupName,
        ]
          .map((part) => part?.trim())
          .filter((part): part is string => Boolean(part))
          .join(" / ") || "Tanpa kelompok";
      toast.success("Pekerjaan dipindahkan", {
        description: `${item?.description.trim() || "Baris tanpa uraian"} → ${targetLabel}`,
      });
    },
    [moveItemToGroup, documentId],
  );

  const handleReorderItem = useCallback(
    async (itemId: string, direction: "up" | "down") => {
      try {
        await reorderItem(documentId, itemId, direction);
      } catch (caught) {
        toast.error("Gagal mengubah urutan pekerjaan", {
          description: toErrorMessage(caught),
        });
      }
    },
    [reorderItem, documentId],
  );

  async function handleAddFromEmpty() {
    if (addingManual) return;
    setAddingManual(true);
    try {
      await handleAddItem();
    } finally {
      setAddingManual(false);
    }
  }

  async function handlePpnChange(config: {
    ppnEnabled: boolean;
    ppnRate: number;
  }) {
    await updateDocument(documentId, {
      ppnEnabled: config.ppnEnabled,
      ppnRate: config.ppnRate,
    });
    toast.success("Pengaturan PPN diperbarui", {
      description: config.ppnEnabled
        ? `PPN aktif (${formatPercentLabel(config.ppnRate)})`
        : "PPN dinonaktifkan",
    });
  }

  if (!document) {
    // The document may simply not be loaded yet; avoid flashing a "not found"
    // state while the workspace is still being fetched.
    if (status === "loading") return <EditorLoading />;

    if (status === "error") {
      return (
        <DataError
          message={error ?? "Gagal memuat dokumen RAB dari Supabase."}
          onRetry={() => void refresh()}
        />
      );
    }

    return <RabNotFound id={documentId} />;
  }

  const itemsReady = itemsStatus === "ready";
  const filledCount = itemsReady ? countFilledItems(items) : 0;

  async function removeItem(item: RabWorkItem) {
    try {
      await removeWorkItem(documentId, item.id);
      toast.success("Pekerjaan dihapus", {
        description: item.description || "Baris tanpa uraian",
      });
    } catch (caught) {
      toast.error("Gagal menghapus pekerjaan", {
        description: toErrorMessage(caught),
      });
    }
  }

  /**
   * Tambahkan item RAB dari katalog.
   *
   * Nama, satuan, dan harga disalin ke baris RAB (snapshot); volume dimulai dari
   * 1 dan bisa langsung diubah pengguna.
   */
  async function handlePickFromCatalog(
    item: CatalogItem,
    context?: HierarchyContext,
  ) {
    const wasEmpty = itemsRef.current.length === 0;
    try {
      // Item dari katalog mengikuti kelompok yang dipilih (atau konteks
      // kelompok terakhir) agar tidak jatuh di luar hierarki dokumen.
      const added = await addWhileIdle(() => ({
        ...catalogItemToWorkItemPreset(item),
        ...buildAddItemPlacement(itemsRef.current, context),
      }));
      if (!added) return;
      if (wasEmpty) setPendingFocusItemId(added.id);
      setPickerOpen(false);
      toast.success("Item ditambahkan dari katalog", {
        description: `${item.name} · ${item.unit}`,
      });
    } catch (caught) {
      toast.error("Gagal menambah item dari katalog", {
        description: toErrorMessage(caught),
      });
    }
  }

  /**
   * Tambahkan item RAB dari analisis AHSP.
   *
   * Harga satuan = total analisis saat ini, disalin (snapshot) ke baris RAB.
   * Perubahan analisis di kemudian hari tidak mengubah item ini.
   */
  async function handlePickFromAhsp(
    analysis: AhspAnalysisDetail,
    context?: HierarchyContext,
  ) {
    const wasEmpty = itemsRef.current.length === 0;
    try {
      const added = await addWhileIdle(() => ({
        ...ahspAnalysisToWorkItemPreset(analysis),
        ...buildAddItemPlacement(itemsRef.current, context),
      }));
      if (!added) return;
      if (wasEmpty) setPendingFocusItemId(added.id);
      setAhspPickerOpen(false);
      toast.success("Pekerjaan ditambahkan dari AHSP", {
        description: `${analysis.name} · per ${analysis.unit}`,
      });
    } catch (caught) {
      toast.error("Gagal menambah pekerjaan dari AHSP", {
        description: toErrorMessage(caught),
      });
    }
  }

  return (
    <div className="space-y-6">
      <DocumentHeader
        document={document}
        title={document.title}
        onTitleChange={(title) => {
          const write = updateDocument(documentId, { title });
          // Kegagalan tetap tercatat di SaveQueue/indikator; hindari
          // unhandled rejection saat judul diedit langsung di header.
          void write.catch(() => {});
          titleWriteRef.current = write;
        }}
        onDuplicate={() => {
          void (async () => {
            await titleWriteRef.current?.catch(() => {});
            setDuplicateOpen(true);
          })();
        }}
        onCompare={() => setCompareOpen(true)}
      />

      <section aria-labelledby="work-items-heading" className="space-y-3">
        <div className="flex flex-wrap items-end justify-between gap-2">
          <div>
            <h2
              id="work-items-heading"
              className="text-[15px] font-semibold tracking-tight text-foreground"
            >
              Rincian Pekerjaan
            </h2>
            <p className="mt-0.5 text-[13px] text-muted-foreground">
              Isi volume dan harga satuan — jumlah harga dan total dihitung otomatis.
            </p>
          </div>
          <p className="text-xs text-muted-foreground tabular-nums">
            {itemsReady
              ? `${filledCount} dari ${items.length} pekerjaan terisi uraian`
              : `${document.itemCount} pekerjaan`}
          </p>
        </div>

        {itemsStatus === "error" ? (
          <DataError
            message={itemsError ?? "Gagal memuat item pekerjaan."}
            onRetry={() => {
              void ensureDocumentItems(documentId).catch(() => {});
            }}
          />
        ) : !itemsReady ? (
          <ItemsLoading />
        ) : items.length === 0 && !creatingGroupFromEmpty ? (
          <div className="rounded-xl border border-border bg-surface shadow-card">
            <EmptyState
              icon={ClipboardList}
              title="Belum ada pekerjaan"
              description="Tambahkan pekerjaan pertama untuk mulai menyusun RAB."
              action={
                <Button
                  onClick={() => void handleAddFromEmpty()}
                  disabled={addingManual}
                  aria-busy={addingManual || undefined}
                >
                  {addingManual ? (
                    <Loader2 className="animate-spin" aria-hidden />
                  ) : (
                    <Plus />
                  )}
                  {addingManual ? "Menambahkan…" : "Tambah Pekerjaan"}
                </Button>
              }
              secondaryAction={
                <>
                  <Button variant="secondary" onClick={handleOpenCatalogPicker}>
                    <BookOpen />
                    Pilih dari Katalog
                  </Button>
                  <Button variant="secondary" onClick={handleOpenAhspPicker}>
                    <Calculator />
                    Pilih dari AHSP
                  </Button>
                  <Button
                    variant="secondary"
                    onClick={handleOpenCreateGroupFromEmpty}
                  >
                    <FolderPlus />
                    Tambah Kelompok
                  </Button>
                </>
              }
            />
          </div>
        ) : (
          <WorkItemsTable
            items={items}
            displayRows={displayRows}
            total={totals.subtotal}
            totals={totals}
            ppnEnabled={ppnEnabled}
            ppnRate={ppnRate}
            onChangeItem={handleChangeItem}
            onRemoveItem={handleRemoveItem}
            onAddItem={handleAddItem}
            onAddFromCatalog={handleOpenCatalogPicker}
            onAddFromAhsp={handleOpenAhspPicker}
            onCreateGroup={handleCreateGroup}
            onRenameGroup={handleRenameGroup}
            onMoveItemToGroup={handleMoveItemToGroup}
            onReorderItem={handleReorderItem}
            autoFocusItemId={pendingFocusItemId}
            onAutoFocusHandled={handleAutoFocusHandled}
            openCreateGroupOnMount={creatingGroupFromEmpty}
            onCreateGroupDialogClosed={handleCreateGroupDialogClosed}
          />
        )}
      </section>

      {itemsReady ? (
        <RabSummary
          items={items}
          displayRows={displayRows}
          total={totals.subtotal}
          totals={totals}
          ppnEnabled={ppnEnabled}
          ppnRate={ppnRate}
          onPpnChange={handlePpnChange}
        />
      ) : itemsStatus !== "error" ? (
        <Skeleton className="h-36 w-full rounded-xl" />
      ) : null}

      {/* Di-mount hanya saat terbuka agar katalog baru diambil ketika dipakai. */}
      {pickerOpen ? (
        <CatalogPickerDialog
          open={pickerOpen}
          onOpenChange={setPickerOpen}
          groups={placementGroups}
          onPick={(item, context) => void handlePickFromCatalog(item, context)}
        />
      ) : null}

      {ahspPickerOpen ? (
        <AhspPickerDialog
          open={ahspPickerOpen}
          onOpenChange={setAhspPickerOpen}
          groups={placementGroups}
          onPick={(analysis, context) =>
            void handlePickFromAhsp(analysis, context)
          }
        />
      ) : null}

      <p className="text-xs leading-relaxed text-muted-foreground">
        Perubahan judul, volume, satuan, dan harga tersimpan otomatis ke database
        Supabase. Total dihitung ulang setiap kali data berubah.
      </p>

      {compareOpen ? (
        <CompareDocumentsDialog
          document={document}
          onOpenChange={setCompareOpen}
        />
      ) : null}

      {duplicateOpen ? (
        <DuplicateDocumentDialog
          document={document}
          onOpenChange={setDuplicateOpen}
          onDuplicated={(copy) => {
            toast.success("Dokumen diduplikasi", { description: copy.title });
            router.push(`/rab/${copy.id}`);
          }}
        />
      ) : null}

      <ConfirmDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null);
        }}
        title="Hapus pekerjaan ini?"
        description={
          <>
            <span className="font-medium text-foreground">
              {pendingDelete?.description || "Baris tanpa uraian"}
            </span>{" "}
            akan dihapus dari RAB. Tindakan ini tidak dapat dibatalkan.
          </>
        }
        confirmLabel="Hapus pekerjaan"
        onConfirm={async () => {
          if (pendingDelete) await removeItem(pendingDelete);
        }}
      />
    </div>
  );
}

function EditorLoading() {
  return (
    <div className="space-y-6" aria-busy="true" aria-label="Memuat dokumen RAB">
      <Skeleton className="h-8 w-44" />
      <Skeleton className="h-36 w-full rounded-xl" />
      <Skeleton className="h-64 w-full rounded-xl" />
    </div>
  );
}

function ItemsLoading() {
  return (
    <div
      className="space-y-2 rounded-xl border border-border bg-surface p-4 shadow-card"
      aria-busy="true"
      aria-label="Memuat item pekerjaan"
    >
      <Skeleton className="h-9 w-full" />
      <Skeleton className="h-9 w-full" />
      <Skeleton className="h-9 w-full" />
      <Skeleton className="h-9 w-5/6" />
    </div>
  );
}
