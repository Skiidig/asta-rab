"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { toErrorMessage } from "@/lib/errors";
import { useAuth } from "@/components/providers/auth-provider";
import {
  DEFAULT_PPN_RATE,
  calculateRabTotals,
  calculateRabTotalsFromSubtotal,
  itemAmountScaled,
  normalizePercent,
  quantizeRabUnitPrice,
  quantizeRabVolume,
  sumAmounts,
} from "@/lib/rab-calc";
import {
  planCreateGroupWithItem,
  planMoveItemToGroup,
  planRenameGroup,
  planReorderItem,
  sortWorkItems,
  type CreateGroupInput,
  type HierarchyContext,
  type RenameGroupTarget,
  type WorkItemStructurePatch,
} from "@/lib/rab-hierarchy";
import {
  getLegacyMigrationSummary,
  markLegacyMigrationComplete,
  readLegacySnapshot,
  type LegacyMigrationSummary,
} from "@/lib/legacy-migration";
import { migrateLegacySnapshot } from "@/lib/supabase/migrate";
import {
  DuplicateDocumentError,
  executeDuplicate,
  type DuplicateOperations,
} from "@/lib/duplicate-rab";
import { SaveQueue } from "@/lib/save-queue";
import type { DocumentSaveState } from "@/lib/save-status";
import {
  countDocumentItems,
  createDocumentRecord,
  createProjectRecord,
  createWorkItemRecord,
  deleteDocumentRecord,
  deleteProjectRecord,
  deleteWorkItemRecord,
  EMPTY_WORKSPACE,
  fetchDocumentItems,
  fetchWorkItemRecord,
  fetchWorkspace,
  insertWorkItemsRecord,
  recomputeWorkspace,
  updateDocumentRecord,
  updateProjectRecord,
  updateWorkItemRecord,
  updateWorkItemsStructureRecord,
  type WorkItemPreset,
  type WorkspaceData,
} from "@/lib/supabase/data";
import type {
  Project,
  ProjectStatus,
  RabDocument,
  RabDocumentDetail,
  RabUnit,
  RabWorkItem,
} from "@/types";

export interface ProjectInput {
  name: string;
  client: string;
  location: string;
  startDate: string;
  status: ProjectStatus;
}

export interface DocumentInput {
  projectId: string;
  title: string;
  date: string;
  ppnEnabled?: boolean;
  ppnRate?: number;
}

export type DocumentPatchInput = Partial<DocumentInput>;

/** Ukuran batch insert item saat import (batas praktis sekali kirim). */
const IMPORT_CHUNK_SIZE = 200;

/** Operasi I/O untuk duplikasi; dipisah agar orkestrasinya bisa diuji. */
const DUPLICATE_OPERATIONS: DuplicateOperations = {
  createDocument: (input) => createDocumentRecord(input),
  insertItems: (documentId, items, baseTime) =>
    insertWorkItemsRecord(documentId, items, baseTime),
  deleteDocument: (documentId) => deleteDocumentRecord(documentId),
};

/** Baris hasil import Excel yang akan disimpan sebagai item RAB. */
export interface ImportItemInput {
  description: string;
  volume: number;
  unit: RabUnit;
  unitPrice: number;
  /** Konteks struktur dari Excel (opsional). */
  groupName?: string;
  subgroupName?: string;
  itemGroupName?: string;
  sortOrder?: number;
}

export interface ImportDocumentInput {
  projectId: string;
  title: string;
  date: string;
  items: ImportItemInput[];
}

export type LoadStatus = "loading" | "ready" | "error";

export type DocumentItemsStatus = "idle" | "loading" | "ready" | "error";

interface DocumentItemsLoadEntry {
  status: DocumentItemsStatus;
  error: string | null;
}

export interface MigrationOutcome extends LegacyMigrationSummary {
  /** `false` when the local marker could not be written. */
  markerSaved: boolean;
}

const SAVED_STATE: DocumentSaveState = { phase: "saved" };
const getServerSaveState = () => SAVED_STATE;

/**
 * Store eksternal ringan untuk status penyimpanan per dokumen.
 *
 * Dipisahkan dari state React `DataProvider` agar transisi status autosave
 * (`saved → pending → saving → saved`) hanya merender ulang komponen indikator
 * (`useDocumentSaveState`), bukan seluruh pohon `DataContext`.
 */
class SaveStateStore {
  private readonly states = new Map<string, DocumentSaveState>();
  private readonly listeners = new Set<() => void>();

  get(documentId: string): DocumentSaveState {
    return this.states.get(documentId) ?? SAVED_STATE;
  }

  set(documentId: string, next: DocumentSaveState) {
    const current = this.states.get(documentId);
    if (
      current?.phase === next.phase &&
      current?.message === next.message
    ) {
      return;
    }

    if (next.phase === "saved" && !next.message) {
      if (!current) return;
      this.states.delete(documentId);
    } else {
      this.states.set(documentId, next);
    }

    this.emit();
  }

  delete(documentId: string) {
    if (!this.states.delete(documentId)) return;
    this.emit();
  }

  clear() {
    if (this.states.size === 0) return;
    this.states.clear();
    this.emit();
  }

  hasUnsaved(): boolean {
    for (const entry of this.states.values()) {
      if (entry.phase !== "saved") return true;
    }
    return false;
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private emit() {
    for (const listener of this.listeners) {
      listener();
    }
  }
}

function clampNonNegativeTotal(value: number): number {
  if (!Number.isFinite(value) || value <= 0 || Math.abs(value) < 1e-12) {
    return 0;
  }
  return value;
}

/**
 * Pembaruan O(1) untuk satu baris item pekerjaan.
 *
 * Hanya memperbarui item target, total dokumen target, dan `totalRab` proyek
 * induknya memakai selisih (delta) tanpa memindai seluruh item atau membuat
 * salinan dokumen/proyek lain yang tidak tersentuh.
 */
function applySingleItemUpdate(
  state: WorkspaceData,
  documentId: string,
  itemId: string,
  nextItemFor: (current: RabWorkItem) => RabWorkItem,
): WorkspaceData {
  const items = state.items[documentId];
  if (!items) return state;

  const itemIndex = items.findIndex((entry) => entry.id === itemId);
  if (itemIndex === -1) return state;

  const previousItem = items[itemIndex];
  const updatedItem = nextItemFor(previousItem);
  if (updatedItem === previousItem) return state;

  const nextItemsList = items.slice();
  nextItemsList[itemIndex] = updatedItem;

  const nextItems: Record<string, RabWorkItem[]> = {
    ...state.items,
    [documentId]: nextItemsList,
  };

  // Edit non-nominal (mis. uraian/satuan) tidak mengubah total dokumen maupun
  // proyek — pertahankan referensi array lama seperti fast path sebelumnya.
  if (itemAmountScaled(updatedItem) === itemAmountScaled(previousItem)) {
    return {
      ...state,
      items: nextItems,
    };
  }

  const docIndex = state.documents.findIndex(
    (entry) => entry.id === documentId,
  );
  if (docIndex === -1) {
    return {
      ...state,
      items: nextItems,
    };
  }

  const previousDoc = state.documents[docIndex];
  const ppnEnabled = previousDoc.ppnEnabled === true;
  // Hitung ulang total dari daftar item yang sudah termuat memakai jalur exact
  // (BigInt 12 desimal), bukan menambah delta float ke total sebelumnya —
  // akumulasi delta pada ribuan ketukan tidak boleh menggeser subtotal/PPN.
  const nextTotals = calculateRabTotals(nextItemsList, {
    ppnEnabled,
    ppnRate: previousDoc.ppnRate,
  });
  const nextDoc: RabDocument = ppnEnabled
    ? {
        ...previousDoc,
        subtotal: nextTotals.subtotal,
        ppnAmount: nextTotals.ppnAmount,
        total: nextTotals.grandTotal,
      }
    : {
        ...previousDoc,
        total: nextTotals.grandTotal,
      };

  const nextDocuments = state.documents.slice();
  nextDocuments[docIndex] = nextDoc;

  // Total proyek dihitung ulang dari seluruh dokumen (urutan sama dengan
  // `recomputeWorkspace`) agar tidak mewarisi galat delta beruntun.
  let nextProjects = state.projects;
  const projectIndex = state.projects.findIndex(
    (entry) => entry.id === previousDoc.projectId,
  );
  if (projectIndex !== -1) {
    const projectId = previousDoc.projectId;
    const projectTotal = clampNonNegativeTotal(
      sumAmounts(
        nextDocuments
          .filter(
            (entry) => entry.projectId === projectId && Number.isFinite(entry.total),
          )
          .map((entry) => entry.total),
      ),
    );
    const previousProject = state.projects[projectIndex];
    if (previousProject.totalRab !== projectTotal) {
      nextProjects = state.projects.slice();
      nextProjects[projectIndex] = {
        ...previousProject,
        totalRab: projectTotal,
      };
    }
  }

  return {
    projects: nextProjects,
    documents: nextDocuments,
    items: nextItems,
  };
}

interface StructureUpdateEntry {
  id: string;
  patch: WorkItemStructurePatch;
}

function normalizeStructureText(
  value: string | null | undefined,
): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Terapkan patch struktural (label hierarki & `sortOrder`) ke daftar item lokal
 * tanpa mengubah referensi item yang tidak tersentuh.
 */
function applyStructureUpdates(
  items: RabWorkItem[],
  updates: StructureUpdateEntry[],
): RabWorkItem[] {
  if (updates.length === 0) return items;

  const patches = new Map<string, WorkItemStructurePatch>();
  for (const update of updates) {
    patches.set(update.id, update.patch);
  }

  let changedAny = false;
  const nextItems = items.map((item) => {
    const patch = patches.get(item.id);
    if (!patch) return item;

    const next: RabWorkItem = { ...item };
    let changed = false;

    if (patch.groupName !== undefined) {
      const value = normalizeStructureText(patch.groupName);
      if (item.groupName !== value) {
        if (value) next.groupName = value;
        else delete next.groupName;
        changed = true;
      }
    }
    if (patch.subgroupName !== undefined) {
      const value = normalizeStructureText(patch.subgroupName);
      if (item.subgroupName !== value) {
        if (value) next.subgroupName = value;
        else delete next.subgroupName;
        changed = true;
      }
    }
    if (patch.itemGroupName !== undefined) {
      const value = normalizeStructureText(patch.itemGroupName);
      if (item.itemGroupName !== value) {
        if (value) next.itemGroupName = value;
        else delete next.itemGroupName;
        changed = true;
      }
    }
    if (patch.sortOrder !== undefined) {
      const value =
        typeof patch.sortOrder === "number" && Number.isFinite(patch.sortOrder)
          ? Math.trunc(patch.sortOrder)
          : undefined;
      if (item.sortOrder !== value) {
        if (value !== undefined) next.sortOrder = value;
        else delete next.sortOrder;
        changed = true;
      }
    }

    if (!changed) return item;
    changedAny = true;
    return next;
  });

  return changedAny ? nextItems : items;
}

interface DataContextValue {
  status: LoadStatus;
  error: string | null;
  projects: Project[];
  documents: RabDocument[];
  /** Pending legacy localStorage migration, if any. */
  migration: LegacyMigrationSummary | null;
  refresh: () => Promise<void>;
  dismissMigration: () => void;
  runMigration: () => Promise<MigrationOutcome>;
  getProject: (id: string) => Project | undefined;
  getDocument: (id: string) => RabDocument | undefined;
  getDocumentsForProject: (projectId: string) => RabDocument[];
  getDocumentDetail: (id: string) => RabDocumentDetail | undefined;
  /** Muat item satu dokumen secara malas (dengan deduplikasi permintaan). */
  ensureDocumentItems: (documentId: string) => Promise<RabWorkItem[]>;
  /** Pastikan item sejumlah dokumen sudah termuat ke memori. */
  ensureDocumentsLoaded: (documentIds: string[]) => Promise<void>;
  getDocumentItemsStatus: (documentId: string) => DocumentItemsStatus;
  getDocumentItemsError: (documentId: string) => string | null;
  createProject: (input: ProjectInput) => Promise<Project>;
  updateProject: (id: string, input: ProjectInput) => Promise<Project>;
  deleteProject: (id: string) => Promise<{ deletedDocuments: number }>;
  createDocument: (input: DocumentInput) => Promise<RabDocument>;
  updateDocument: (
    id: string,
    input: DocumentPatchInput,
  ) => Promise<RabDocument>;
  deleteDocument: (id: string) => Promise<void>;
  duplicateDocument: (id: string, title?: string) => Promise<RabDocument>;
  /** Menambah baris item; `preset` mengisi nilai awal (mis. dari katalog). */
  addWorkItem: (
    documentId: string,
    preset?: WorkItemPreset,
  ) => Promise<RabWorkItem>;
  /** Buat kelompok baru (GROUP/SUBGROUP/ITEM GROUP) beserta item pertamanya. */
  createGroupWithItem: (
    documentId: string,
    input: CreateGroupInput,
  ) => Promise<RabWorkItem>;
  /** Ganti nama satu kemunculan heading kelompok. */
  renameGroup: (
    documentId: string,
    targetPath: RenameGroupTarget,
    nextName: string,
    anchorItemId?: string,
  ) => Promise<void>;
  /** Pindahkan item ke jalur hierarki lain (termasuk ungrouped). */
  moveItemToGroup: (
    documentId: string,
    itemId: string,
    targetPath: HierarchyContext,
  ) => Promise<void>;
  /** Geser item satu langkah ke atas/bawah di dalam blok hierarkinya. */
  reorderItem: (
    documentId: string,
    itemId: string,
    direction: "up" | "down",
  ) => Promise<void>;
  /** Optimistically updates the row and saves it after a short debounce. */
  updateWorkItem: (
    documentId: string,
    itemId: string,
    patch: Partial<RabWorkItem>,
  ) => void;
  removeWorkItem: (documentId: string, itemId: string) => Promise<void>;
  /**
   * Buat dokumen RAB baru dari hasil import Excel beserta itemnya.
   * Dokumen lama tidak pernah ditimpa.
   */
  importDocument: (input: ImportDocumentInput) => Promise<RabDocument>;
  /** Status penyimpanan per dokumen (dari antrean tulis sebenarnya). */
  getDocumentSaveState: (documentId: string) => DocumentSaveState;
  /** Kirim ulang perubahan yang gagal untuk dokumen tersebut. */
  retryDocumentSave: (documentId: string) => Promise<void>;
  /** Kirim perubahan tertunda untuk satu dokumen dan tunggu hasilnya. */
  flushDocumentWrites: (documentId: string) => Promise<void>;
  /** Flush seluruh antrean tulis sebelum keluar; melempar bila masih gagal. */
  flushAllPendingWrites: () => Promise<void>;
  /** Flush antrean tulis lalu baca snapshot dokumen siap ekspor. */
  getExportSnapshot: (documentId: string) => Promise<RabDocumentDetail | undefined>;
  getComparisonSnapshot: (
    baselineId: string,
    comparisonId: string,
  ) => Promise<readonly [RabDocumentDetail | undefined, RabDocumentDetail | undefined]>;
}

const DataContext = createContext<DataContextValue | null>(null);
const SaveStateStoreContext = createContext<SaveStateStore | null>(null);

function readDocumentDetail(
  workspace: WorkspaceData,
  id: string,
): RabDocumentDetail | undefined {
  const document = workspace.documents.find((entry) => entry.id === id);
  if (!document) return undefined;

  const project = workspace.projects.find((entry) => entry.id === document.projectId);
  return {
    ...document,
    client: project?.client || "—",
    location: project?.location || "—",
    // Store diperbarui secara immutabel. Pertahankan identitas item saat render.
    items: workspace.items[id] ?? [],
  };
}

/**
 * Supabase-backed data layer.
 *
 * Reads the whole workspace once per load, then keeps a local copy in sync
 * after every successful mutation. Nothing is seeded: while loading, or when
 * a query fails, the collections stay empty so demo data is never presented as
 * real data.
 */
export function DataProvider({ children }: { children: React.ReactNode }) {
  const { status: authStatus, user } = useAuth();
  const [workspace, setWorkspace] = useState<WorkspaceData>(EMPTY_WORKSPACE);
  const [status, setStatus] = useState<LoadStatus>("loading");
  const [error, setError] = useState<string | null>(null);
  const [migration, setMigration] = useState<LegacyMigrationSummary | null>(
    null,
  );

  const [itemLoadStates, setItemLoadStates] = useState<
    Record<string, DocumentItemsLoadEntry>
  >({});
  const [saveStateStore] = useState(() => new SaveStateStore());

  const workspaceRef = useRef(workspace);
  const migrationDismissedRef = useRef(false);
  const loadTokenRef = useRef(0);
  /** Epoch sesi: dinaikkan oleh `reset()` agar respons async sesi lama diabaikan. */
  const sessionEpochRef = useRef(0);
  const userIdRef = useRef<string | undefined>(user?.id);
  const inFlightItemLoadsRef = useRef<Map<string, Promise<RabWorkItem[]>>>(
    new Map(),
  );
  const queueRef = useRef<SaveQueue | null>(null);

  useEffect(() => {
    userIdRef.current = user?.id;
  }, [user?.id]);

  const commit = useCallback(
    (updater: (current: WorkspaceData) => WorkspaceData) => {
      const next = recomputeWorkspace(updater(workspaceRef.current));
      workspaceRef.current = next;
      setWorkspace(next);
    },
    [],
  );

  /**
   * Fetch the workspace summary and store the result.
   *
   * Deliberately performs no synchronous state update before the first `await`:
   * React forbids setting state synchronously from an effect body, and the
   * initial `status` is already `"loading"`. Callers that want an explicit
   * loading phase (a retry click) use `refresh` below.
   */
  const load = useCallback(async () => {
    const token = ++loadTokenRef.current;
    inFlightItemLoadsRef.current.clear();
    try {
      const data = await fetchWorkspace();
      if (loadTokenRef.current !== token) return;

      workspaceRef.current = data;
      setWorkspace(data);
      setItemLoadStates({});
      setStatus("ready");
      setError(null);

      if (!migrationDismissedRef.current) {
        setMigration(getLegacyMigrationSummary(userIdRef.current));
      }
    } catch (caught) {
      if (loadTokenRef.current !== token) return;

      const message = toErrorMessage(
        caught,
        "Gagal memuat data. Silakan coba lagi.",
      );
      workspaceRef.current = EMPTY_WORKSPACE;
      setWorkspace(EMPTY_WORKSPACE);
      setItemLoadStates({});
      setStatus("error");
      setError(message);
    }
  }, []);

  /** Re-fetch from an event handler, showing the loading state first. */
  const refresh = useCallback(async () => {
    setStatus("loading");
    setError(null);
    await load();
  }, [load]);

  /**
   * Buang data milik pengguna sebelumnya saat sesi berakhir atau berpindah akun,
   * supaya workspace orang lain tidak pernah tertinggal di layar atau ditimpa
   * oleh respons jaringan yang terlambat.
   */
  const reset = useCallback(() => {
    loadTokenRef.current += 1;
    sessionEpochRef.current += 1;
    migrationDismissedRef.current = false;
    queueRef.current?.clearAll();
    saveStateStore.clear();
    inFlightItemLoadsRef.current.clear();

    workspaceRef.current = EMPTY_WORKSPACE;
    setWorkspace(EMPTY_WORKSPACE);
    setItemLoadStates({});
    setStatus("loading");
    setError(null);
    setMigration(null);
  }, [saveStateStore]);

  useEffect(() => {
    if (authStatus === "authenticated") {
      // Scheduled outside the effect body: `reset` + `load` update state, and a
      // synchronous state update inside an effect triggers a cascading render
      // (react-hooks/set-state-in-effect).
      queueMicrotask(() => {
        reset();
        void load();
      });
      return;
    }

    if (authStatus === "unauthenticated") {
      queueMicrotask(() => {
        reset();
      });
    }
  }, [authStatus, user?.id, load, reset]);

  /**
   * Re-read the workspace without switching to the loading state. Used after a
   * failed background item write so the UI reflects what is actually stored.
   */
  const resync = useCallback(async () => {
    const token = ++loadTokenRef.current;
    inFlightItemLoadsRef.current.clear();
    try {
      const data = await fetchWorkspace();
      if (loadTokenRef.current !== token) return;

      workspaceRef.current = data;
      setWorkspace(data);
      setItemLoadStates({});
      setStatus("ready");
      setError(null);
    } catch {
      // Keep the current data; the next explicit refresh will report errors.
    }
  }, []);

  /**
   * Muat item pekerjaan satu dokumen secara malas (lazy) dengan deduplikasi
   * permintaan yang sedang berjalan. Respons basi setelah logout/refresh
   * diabaikan lewat `loadTokenRef`.
   */
  const ensureDocumentItems = useCallback(
    (documentId: string): Promise<RabWorkItem[]> => {
      if (!documentId) return Promise.resolve([]);

      const cached = workspaceRef.current.items[documentId];
      if (Array.isArray(cached)) {
        return Promise.resolve(cached);
      }

      const existingRequest = inFlightItemLoadsRef.current.get(documentId);
      if (existingRequest) {
        return existingRequest;
      }

      const token = loadTokenRef.current;
      setItemLoadStates((previous) => {
        const current = previous[documentId];
        if (current?.status === "loading" && current.error === null) {
          return previous;
        }
        return {
          ...previous,
          [documentId]: { status: "loading", error: null },
        };
      });

      const request = (async (): Promise<RabWorkItem[]> => {
        try {
          const fetched = await fetchDocumentItems(documentId);
          if (loadTokenRef.current !== token) {
            return workspaceRef.current.items[documentId] ?? [];
          }
          if (!Array.isArray(fetched)) {
            throw new Error(
              "Item dokumen sumber belum termuat. Muat ulang halaman lalu coba lagi.",
            );
          }

          if (
            workspaceRef.current.documents.some(
              (entry) => entry.id === documentId,
            )
          ) {
            commit((state) => {
              if (Array.isArray(state.items[documentId])) return state;
              return {
                ...state,
                items: {
                  ...state.items,
                  [documentId]: fetched,
                },
              };
            });
          }

          setItemLoadStates((previous) => {
            const current = previous[documentId];
            if (current?.status === "ready" && current.error === null) {
              return previous;
            }
            return {
              ...previous,
              [documentId]: { status: "ready", error: null },
            };
          });

          return workspaceRef.current.items[documentId] ?? fetched;
        } catch (caught) {
          if (loadTokenRef.current === token) {
            const message = toErrorMessage(
              caught,
              "Gagal memuat item pekerjaan. Silakan coba lagi.",
            );
            setItemLoadStates((previous) => ({
              ...previous,
              [documentId]: { status: "error", error: message },
            }));
          }
          throw caught;
        }
      })();

      inFlightItemLoadsRef.current.set(documentId, request);
      void request
        .finally(() => {
          if (inFlightItemLoadsRef.current.get(documentId) === request) {
            inFlightItemLoadsRef.current.delete(documentId);
          }
        })
        .catch(() => {
          // Kegagalan tetap diamati pemanggil `request`.
        });

      return request;
    },
    [commit],
  );

  const ensureDocumentsLoaded = useCallback(
    async (documentIds: string[]) => {
      const uniqueIds = Array.from(new Set(documentIds.filter(Boolean)));
      if (uniqueIds.length === 0) return;
      await Promise.all(uniqueIds.map((id) => ensureDocumentItems(id)));
    },
    [ensureDocumentItems],
  );

  const getDocumentItemsStatus = useCallback(
    (documentId: string): DocumentItemsStatus => {
      if (Array.isArray(workspace.items[documentId])) return "ready";
      return itemLoadStates[documentId]?.status ?? "idle";
    },
    [workspace.items, itemLoadStates],
  );

  const getDocumentItemsError = useCallback(
    (documentId: string): string | null => {
      if (Array.isArray(workspace.items[documentId])) return null;
      return itemLoadStates[documentId]?.error ?? null;
    },
    [workspace.items, itemLoadStates],
  );

  /**
   * Antrean penyimpanan per dokumen. Dibuat sekali; orkestrasi (debounce,
   * revisi, retry) berada di `SaveQueue` agar dapat diuji dengan I/O tiruan.
   */
  const getQueue = useCallback(() => {
    if (queueRef.current) return queueRef.current;

    const appendWorkItem = (documentId: string, item: RabWorkItem) => {
      commit((state) => {
        // Jangan pernah menempelkan item sesi lama ke workspace sesi baru.
        if (!state.documents.some((document) => document.id === documentId)) {
          return state;
        }
        const items = state.items[documentId] ?? [];
        if (items.some((entry) => entry.id === item.id)) return state;
        return {
          ...state,
          items: {
            ...state.items,
            [documentId]: [...items, item],
          },
        };
      });
    };

    queueRef.current = new SaveQueue(
      {
        writeItem: (itemId, patch) => updateWorkItemRecord(itemId, patch),
        writeDocument: (documentId, patch) =>
          updateDocumentRecord(documentId, patch),
        createItem: async (documentId, preset) => {
          const item = await createWorkItemRecord(documentId, preset);
          // Terbitkan item sebelum flush dapat mengambil snapshot dokumen.
          appendWorkItem(documentId, item);
          return item;
        },
        fetchItem: (itemId) => fetchWorkItemRecord(itemId),
        deleteItem: (itemId) => deleteWorkItemRecord(itemId),
      },
      {
        onChanged: (documentId) => {
          const queue = queueRef.current;
          if (!queue) return;
          saveStateStore.set(documentId, queue.snapshot(documentId));
        },
        onItemUpdated: (documentId, updated) => {
          const currentState = workspaceRef.current;
          const nextState = applySingleItemUpdate(
            currentState,
            documentId,
            updated.id,
            (current) => {
              if (
                current.description === updated.description &&
                current.volume === updated.volume &&
                current.unit === updated.unit &&
                current.unitPrice === updated.unitPrice &&
                current.groupName === updated.groupName &&
                current.subgroupName === updated.subgroupName &&
                current.itemGroupName === updated.itemGroupName &&
                current.sortOrder === updated.sortOrder
              ) {
                return current;
              }
              return updated;
            },
          );
          if (nextState !== currentState) {
            workspaceRef.current = nextState;
            setWorkspace(nextState);
          }
        },
        onItemRecovered: appendWorkItem,
        onItemDeleted: (documentId, itemId) => {
          commit((state) => {
            if (!state.documents.some((document) => document.id === documentId)) {
              return state;
            }
            const items = state.items[documentId];
            if (!items?.some((entry) => entry.id === itemId)) return state;
            return {
              ...state,
              items: {
                ...state.items,
                [documentId]: items.filter((entry) => entry.id !== itemId),
              },
            };
          });
        },
        onDocumentUpdated: (updated) => {
          commit((state) => {
            const docIndex = state.documents.findIndex(
              (document) => document.id === updated.id,
            );
            if (docIndex === -1) return state;

            const existing = state.documents[docIndex];
            const ppnEnabled = updated.ppnEnabled === true;
            const ppnRate = normalizePercent(
              updated.ppnRate ?? DEFAULT_PPN_RATE,
              DEFAULT_PPN_RATE,
            );
            const loadedItems = state.items[updated.id];
            const totals = Array.isArray(loadedItems)
              ? calculateRabTotals(loadedItems, { ppnEnabled, ppnRate })
              : calculateRabTotalsFromSubtotal(
                  existing.subtotal ?? existing.total,
                  { ppnEnabled, ppnRate },
                );

            const nextDocument: RabDocument = {
              ...existing,
              ...updated,
              projectName: existing.projectName,
              itemCount: existing.itemCount,
              total: totals.grandTotal,
            };

            if (ppnEnabled) {
              nextDocument.ppnEnabled = true;
              nextDocument.ppnRate = ppnRate;
              nextDocument.subtotal = totals.subtotal;
              nextDocument.ppnAmount = totals.ppnAmount;
            } else {
              delete nextDocument.ppnEnabled;
              delete nextDocument.subtotal;
              delete nextDocument.ppnAmount;
              if (ppnRate !== DEFAULT_PPN_RATE) {
                nextDocument.ppnRate = ppnRate;
              } else {
                delete nextDocument.ppnRate;
              }
            }

            const nextDocuments = state.documents.slice();
            nextDocuments[docIndex] = nextDocument;

            let nextProjects = state.projects;
            const projectIndex = state.projects.findIndex(
              (project) => project.id === existing.projectId,
            );
            if (projectIndex !== -1) {
              const projectId = existing.projectId;
              const projectTotal = clampNonNegativeTotal(
                sumAmounts(
                  nextDocuments
                    .filter(
                      (entry) =>
                        entry.projectId === projectId && Number.isFinite(entry.total),
                    )
                    .map((entry) => entry.total),
                ),
              );
              const previousProject = state.projects[projectIndex];
              if (previousProject.totalRab !== projectTotal) {
                nextProjects = state.projects.slice();
                nextProjects[projectIndex] = {
                  ...previousProject,
                  totalRab: projectTotal,
                };
              }
            }

            return {
              ...state,
              projects: nextProjects,
              documents: nextDocuments,
            };
          });
        },
      },
    );

    return queueRef.current;
  }, [commit, saveStateStore]);

  /** Best effort for item and metadata writes while the browser still runs. */
  const flushPendingWrites = useCallback(() => {
    queueRef.current?.flushAllBestEffort();
  }, []);

  const flushAndReadWorkspace = useCallback(
    async (documentIds: string[]) => {
      const queue = getQueue();
      function documentTitle(id: string) {
        return workspaceRef.current.documents.find((entry) => entry.id === id)?.title ?? id;
      }
      function saveError(id: string, message: string) {
        return new Error(
          `Perubahan dokumen "${documentTitle(id)}" belum tersimpan (${message}). Buka dokumen dan pilih Coba lagi jika status penyimpanan gagal.`,
        );
      }

      await Promise.all(documentIds.map(async (id) => {
        try {
          await queue.flushDocument(id);
        } catch (caught) {
          throw saveError(id, toErrorMessage(caught));
        }
      }));

      // Periksa lagi dan ambil snapshot dalam giliran yang sama. Saat menunggu
      // dokumen lain, perubahan baru bisa masuk ke antrean dokumen pertama.
      for (const id of documentIds) {
        const state = queue.snapshot(id);
        if (state.phase === "error") {
          throw saveError(id, state.message ?? "Gagal menyimpan");
        }
        if (state.phase !== "saved") {
          throw new Error(`Tunggu sampai perubahan dokumen "${documentTitle(id)}" tersimpan, lalu coba lagi.`);
        }
      }
      return workspaceRef.current;
    },
    [getQueue],
  );

  const flushDocumentWrites = useCallback(
    async (documentId: string) => {
      await flushAndReadWorkspace([documentId]);
    },
    [flushAndReadWorkspace],
  );

  const flushAllPendingWrites = useCallback(async () => {
    const queue = queueRef.current;
    if (!queue) return;

    for (let round = 0; round < 2; round += 1) {
      const documentIds = queue.pendingDocumentIds();
      if (documentIds.length === 0) break;
      for (const documentId of documentIds) {
        await queue.flushDocument(documentId);
      }
    }

    if (queue.hasUnsavedChanges()) {
      throw new Error("Masih ada perubahan yang belum tersimpan.");
    }
  }, []);

  const getExportSnapshot = useCallback(
    async (documentId: string) => {
      if (
        workspaceRef.current.documents.some((entry) => entry.id === documentId)
      ) {
        await ensureDocumentsLoaded([documentId]);
      }
      const snapshot = await flushAndReadWorkspace([documentId]);
      return readDocumentDetail(snapshot, documentId);
    },
    [ensureDocumentsLoaded, flushAndReadWorkspace],
  );

  const getComparisonSnapshot = useCallback(
    async (baselineId: string, comparisonId: string) => {
      const existingIds = [baselineId, comparisonId].filter((id) =>
        workspaceRef.current.documents.some((entry) => entry.id === id),
      );
      if (existingIds.length > 0) {
        await ensureDocumentsLoaded(existingIds);
      }
      const snapshot = await flushAndReadWorkspace([baselineId, comparisonId]);
      return [
        readDocumentDetail(snapshot, baselineId),
        readDocumentDetail(snapshot, comparisonId),
      ] as const;
    },
    [ensureDocumentsLoaded, flushAndReadWorkspace],
  );

  useEffect(() => {
    const handlePageHide = () => flushPendingWrites();
    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") flushPendingWrites();
    };
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      const hasUnsaved =
        Boolean(queueRef.current?.hasUnsavedChanges()) ||
        saveStateStore.hasUnsaved();
      if (!hasUnsaved) return;
      event.preventDefault();
      event.returnValue = "";
    };

    window.addEventListener("pagehide", handlePageHide);
    window.addEventListener("beforeunload", handleBeforeUnload);
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      window.removeEventListener("pagehide", handlePageHide);
      window.removeEventListener("beforeunload", handleBeforeUnload);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      flushPendingWrites();
    };
  }, [flushPendingWrites, saveStateStore]);

  const getProject = useCallback(
    (id: string) => workspace.projects.find((project) => project.id === id),
    [workspace.projects],
  );

  const getDocument = useCallback(
    (id: string) => workspace.documents.find((document) => document.id === id),
    [workspace.documents],
  );

  const getDocumentsForProject = useCallback(
    (projectId: string) =>
      workspace.documents.filter(
        (document) => document.projectId === projectId,
      ),
    [workspace.documents],
  );

  const getDocumentDetail = useCallback(
    (id: string) => readDocumentDetail(workspace, id),
    [workspace],
  );

  /* ---------------------------------------------------------------------- */
  /*  Project CRUD                                                          */
  /* ---------------------------------------------------------------------- */

  const createProject = useCallback(
    async (input: ProjectInput) => {
      const epoch = sessionEpochRef.current;
      const created = await createProjectRecord(input);
      if (sessionEpochRef.current !== epoch) return created;
      commit((current) => ({
        ...current,
        projects: [created, ...current.projects],
      }));

      return (
        workspaceRef.current.projects.find(
          (project) => project.id === created.id,
        ) ?? created
      );
    },
    [commit],
  );

  const updateProject = useCallback(
    async (id: string, input: ProjectInput) => {
      const epoch = sessionEpochRef.current;
      const updated = await updateProjectRecord(id, input);
      if (sessionEpochRef.current !== epoch) return updated;
      commit((current) => ({
        ...current,
        projects: current.projects.map((project) =>
          project.id === id
            ? {
                ...project,
                ...updated,
                documentCount: project.documentCount,
                totalRab: project.totalRab,
              }
            : project,
        ),
      }));

      return (
        workspaceRef.current.projects.find((project) => project.id === id) ??
        updated
      );
    },
    [commit],
  );

  const deleteProject = useCallback(
    async (id: string) => {
      const current = workspaceRef.current;
      if (!current.projects.some((project) => project.id === id)) {
        throw new Error("Proyek tidak ditemukan.");
      }

      const documentIds = new Set(
        current.documents
          .filter((document) => document.projectId === id)
          .map((document) => document.id),
      );

      const epoch = sessionEpochRef.current;
      await deleteProjectRecord(id);
      if (sessionEpochRef.current !== epoch) {
        return { deletedDocuments: 0 };
      }

      // Batalkan antrean untuk dokumen yang ikut terhapus.
      for (const documentId of documentIds) {
        queueRef.current?.clearDocument(documentId);
        saveStateStore.delete(documentId);
        inFlightItemLoadsRef.current.delete(documentId);
      }
      setItemLoadStates((previous) => {
        let changed = false;
        const next = { ...previous };
        for (const documentId of documentIds) {
          if (documentId in next) {
            delete next[documentId];
            changed = true;
          }
        }
        return changed ? next : previous;
      });

      commit((state) => {
        const items = { ...state.items };
        for (const documentId of documentIds) delete items[documentId];

        return {
          ...state,
          projects: state.projects.filter((project) => project.id !== id),
          documents: state.documents.filter(
            (document) => document.projectId !== id,
          ),
          items,
        };
      });

      return { deletedDocuments: documentIds.size };
    },
    [commit, saveStateStore],
  );

  /* ---------------------------------------------------------------------- */
  /*  RAB document CRUD                                                     */
  /* ---------------------------------------------------------------------- */

  const createDocument = useCallback(
    async (input: DocumentInput) => {
      if (
        !workspaceRef.current.projects.some(
          (project) => project.id === input.projectId,
        )
      ) {
        throw new Error("Proyek yang dipilih tidak ditemukan.");
      }

      const epoch = sessionEpochRef.current;
      const created = await createDocumentRecord(input);
      if (sessionEpochRef.current !== epoch) return created;
      commit((current) => ({
        ...current,
        documents: [...current.documents, created],
        items: { ...current.items, [created.id]: [] },
      }));

      return (
        workspaceRef.current.documents.find(
          (document) => document.id === created.id,
        ) ?? created
      );
    },
    [commit],
  );

  const updateDocument = useCallback(
    async (id: string, input: DocumentPatchInput) => {
      const current = workspaceRef.current;
      const existing = current.documents.find((document) => document.id === id);
      if (!existing) throw new Error("Dokumen RAB tidak ditemukan.");

      const projectId = input.projectId ?? existing.projectId;
      if (!current.projects.some((project) => project.id === projectId)) {
        throw new Error("Proyek yang dipilih tidak ditemukan.");
      }

      const epoch = sessionEpochRef.current;
      const updated = await getQueue().updateDocument(id, input);
      if (sessionEpochRef.current !== epoch) return updated ?? existing;
      return (
        workspaceRef.current.documents.find((document) => document.id === id) ??
        updated ??
        existing
      );
    },
    [getQueue],
  );

  const deleteDocument = useCallback(
    async (id: string) => {
      if (
        !workspaceRef.current.documents.some(
          (document) => document.id === id,
        )
      ) {
        throw new Error("Dokumen RAB tidak ditemukan.");
      }

      const epoch = sessionEpochRef.current;
      await deleteDocumentRecord(id);
      if (sessionEpochRef.current !== epoch) return;

      // Bersihkan antrean setelah delete dipastikan berhasil agar kegagalan
      // penghapusan tidak membuang edit yang belum tersimpan.
      queueRef.current?.clearDocument(id);
      saveStateStore.delete(id);
      inFlightItemLoadsRef.current.delete(id);
      setItemLoadStates((previous) => {
        if (!(id in previous)) return previous;
        const next = { ...previous };
        delete next[id];
        return next;
      });

      commit((state) => {
        const items = { ...state.items };
        delete items[id];

        return {
          ...state,
          documents: state.documents.filter((document) => document.id !== id),
          items,
        };
      });
    },
    [commit, saveStateStore],
  );

  const duplicateDocument = useCallback(
    async (id: string, title?: string) => {
      if (status !== "ready") {
        throw new Error(
          "Data dokumen belum siap. Tunggu sampai halaman selesai dimuat lalu coba lagi.",
        );
      }

      const epoch = sessionEpochRef.current;
      if (workspaceRef.current.documents.some((document) => document.id === id)) {
        await ensureDocumentsLoaded([id]);
      }

      const workspace = await flushAndReadWorkspace([id]);
      const source = workspace.documents.find((document) => document.id === id);
      if (!source) throw new Error("Dokumen sumber tidak ditemukan.");

      const items = workspace.items[id];
      if (!Array.isArray(items)) {
        throw new Error(
          "Item dokumen sumber belum termuat. Muat ulang halaman lalu coba lagi.",
        );
      }

      const storedCount = await countDocumentItems(id);
      if (storedCount !== items.length) {
        throw new Error(
          `Dokumen sumber memiliki ${storedCount} item, tetapi baru ${items.length} yang termuat. Muat ulang halaman lalu coba lagi.`,
        );
      }

      try {
        const result = await executeDuplicate(
          source,
          title ?? "",
          items,
          DUPLICATE_OPERATIONS,
          IMPORT_CHUNK_SIZE,
        );

        // Sesi berganti selama duplikasi: salinan tetap milik akun lama,
        // jangan tempelkan ke workspace akun baru.
        if (sessionEpochRef.current !== epoch) return result.document;

        commit((state) => ({
          ...state,
          documents: [...state.documents, result.document],
          items: { ...state.items, [result.document.id]: result.items },
        }));

        return (
          workspaceRef.current.documents.find(
            (document) => document.id === result.document.id,
          ) ?? result.document
        );
      } catch (caught) {
        if (caught instanceof DuplicateDocumentError) {
          // Pembersihan gagal → muat ulang agar salinan sisa terlihat dan bisa
          // ditangani; pesannya menyebut identitas salinan tersebut.
          if (caught.cleanupFailed && sessionEpochRef.current === epoch) {
            void resync();
          }
          throw new Error(caught.userMessage);
        }
        throw caught;
      }
    },
    [commit, ensureDocumentsLoaded, flushAndReadWorkspace, resync, status],
  );

  /* ---------------------------------------------------------------------- */
  /*  Work item CRUD                                                        */
  /* ---------------------------------------------------------------------- */

  const addWorkItem = useCallback(
    async (documentId: string, preset?: WorkItemPreset) => {
      if (
        !workspaceRef.current.documents.some(
          (document) => document.id === documentId,
        )
      ) {
        throw new Error("Dokumen RAB tidak ditemukan.");
      }

      const queue = getQueue();
      const existing = workspaceRef.current.items[documentId] ?? [];
      // Placement dari editor dapat membawa penanda rank (blok tujuan
      // tanpa sortOrder finite pada dokumen campuran); penanda itu hanya
      // untuk provider dan tidak boleh ikut tersimpan sebagai field item.
      const { needsSortReindex, ...presetFields } = (preset ?? {}) as WorkItemPreset & {
        needsSortReindex?: boolean;
      };
      const legacyDocument =
        existing.length > 0 &&
        existing.every(
          (item) =>
            !(
              typeof item.sortOrder === "number" &&
              Number.isFinite(item.sortOrder)
            ),
        );
      const requestedSort =
        typeof preset?.sortOrder === "number" && Number.isFinite(preset.sortOrder)
          ? Math.trunc(preset.sortOrder)
          : null;

      let nextPreset: WorkItemPreset = presetFields;

      // Dokumen legacy tidak memiliki sort_order finite (null/undefined/
      // NaN semua). Saat menyisipkan item baru, inisialisasi nomor urut
      // secara berurutan untuk item lama + baru agar posisi sisip
      // (termasuk di tengah blok heading) tersimpan konsisten. Hal yang
      // sama berlaku untuk sisipan rank pada dokumen campuran: blok
      // tujuan tidak punya sortOrder finite sehingga tidak ada nilai
      // numerik yang bisa menempatkan item baru di dalam blok itu
      // sebelum penomoran ulang 1..n menurut urutan tampil saat ini.
      if (
        requestedSort !== null &&
        existing.length > 0 &&
        (legacyDocument || needsSortReindex === true)
      ) {
        const targetRank = Math.min(Math.max(requestedSort, 1), existing.length + 1);
        const updates = new Map<string, number>();
        sortWorkItems(existing).forEach((item, index) => {
          const position = index + 1;
          const sortOrder = position < targetRank ? position : position + 1;
          updates.set(item.id, sortOrder);
        });

        commit((state) => {
          const items = state.items[documentId];
          if (!items) return state;
          return {
            ...state,
            items: {
              ...state.items,
              [documentId]: items.map((item) =>
                updates.has(item.id)
                  ? { ...item, sortOrder: updates.get(item.id) }
                  : item,
              ),
            },
          };
        });

        for (const [itemId, sortOrder] of updates) {
          queue.updateItem(documentId, itemId, { sortOrder });
        }

        nextPreset = { ...nextPreset, sortOrder: targetRank };
      }

      // ID item dibuat sekali di antrean dan dipakai ulang saat retry.
      return queue.addItem(documentId, nextPreset);
    },
    [commit, getQueue],
  );

  const requireDocument = useCallback((documentId: string) => {
    if (
      !workspaceRef.current.documents.some(
        (document) => document.id === documentId,
      )
    ) {
      throw new Error("Dokumen RAB tidak ditemukan.");
    }
  }, []);

  const commitStructureUpdates = useCallback(
    (documentId: string, updates: StructureUpdateEntry[]) => {
      commit((state) => {
        const items = state.items[documentId];
        if (!Array.isArray(items)) return state;
        const nextItems = applyStructureUpdates(items, updates);
        if (nextItems === items) return state;
        return {
          ...state,
          items: {
            ...state.items,
            [documentId]: nextItems,
          },
        };
      });
    },
    [commit],
  );

  const createGroupWithItem = useCallback(
    async (
      documentId: string,
      input: CreateGroupInput,
    ): Promise<RabWorkItem> => {
      const epoch = sessionEpochRef.current;
      requireDocument(documentId);
      await ensureDocumentItems(documentId);
      await flushDocumentWrites(documentId);

      if (sessionEpochRef.current !== epoch) {
        throw new Error("Sesi pengguna berubah. Muat ulang halaman lalu coba lagi.");
      }
      const items = workspaceRef.current.items[documentId] ?? [];
      const plan = planCreateGroupWithItem(items, input);

      if (plan.sortOrderUpdates.length > 0) {
        const updates: StructureUpdateEntry[] = plan.sortOrderUpdates.map(
          (update) => ({
            id: update.id,
            patch: { sortOrder: update.sortOrder },
          }),
        );
        await updateWorkItemsStructureRecord(updates);
        if (sessionEpochRef.current !== epoch) {
          throw new Error("Sesi pengguna berubah. Muat ulang halaman lalu coba lagi.");
        }
        commitStructureUpdates(documentId, updates);
      }

      return getQueue().addItem(documentId, {
        groupName: plan.groupName,
        subgroupName: plan.subgroupName,
        itemGroupName: plan.itemGroupName,
        sortOrder: plan.sortOrder,
      });
    },
    [
      commitStructureUpdates,
      ensureDocumentItems,
      flushDocumentWrites,
      getQueue,
      requireDocument,
    ],
  );

  const renameGroup = useCallback(
    async (
      documentId: string,
      targetPath: RenameGroupTarget,
      nextName: string,
      anchorItemId?: string,
    ) => {
      const epoch = sessionEpochRef.current;
      requireDocument(documentId);
      await ensureDocumentItems(documentId);
      await flushDocumentWrites(documentId);
      if (sessionEpochRef.current !== epoch) return;

      const items = workspaceRef.current.items[documentId] ?? [];
      const updates = planRenameGroup(items, targetPath, nextName, anchorItemId);
      if (updates.length === 0) return;

      await updateWorkItemsStructureRecord(updates);
      if (sessionEpochRef.current !== epoch) return;
      commitStructureUpdates(documentId, updates);
    },
    [
      commitStructureUpdates,
      ensureDocumentItems,
      flushDocumentWrites,
      requireDocument,
    ],
  );

  const moveItemToGroup = useCallback(
    async (
      documentId: string,
      itemId: string,
      targetPath: HierarchyContext,
    ) => {
      const epoch = sessionEpochRef.current;
      requireDocument(documentId);
      await ensureDocumentItems(documentId);
      await flushDocumentWrites(documentId);
      if (sessionEpochRef.current !== epoch) return;

      const items = workspaceRef.current.items[documentId] ?? [];
      const updates = planMoveItemToGroup(items, itemId, targetPath);
      if (updates.length === 0) return;

      await updateWorkItemsStructureRecord(updates);
      if (sessionEpochRef.current !== epoch) return;
      commitStructureUpdates(documentId, updates);
    },
    [
      commitStructureUpdates,
      ensureDocumentItems,
      flushDocumentWrites,
      requireDocument,
    ],
  );

  const reorderItem = useCallback(
    async (
      documentId: string,
      itemId: string,
      direction: "up" | "down",
    ) => {
      const epoch = sessionEpochRef.current;
      requireDocument(documentId);
      await ensureDocumentItems(documentId);
      await flushDocumentWrites(documentId);
      if (sessionEpochRef.current !== epoch) return;

      const items = workspaceRef.current.items[documentId] ?? [];
      const reorderUpdates = planReorderItem(items, itemId, direction);
      if (reorderUpdates.length === 0) return;

      const updates: StructureUpdateEntry[] = reorderUpdates.map((update) => ({
        id: update.id,
        patch: { sortOrder: update.sortOrder },
      }));

      await updateWorkItemsStructureRecord(updates);
      if (sessionEpochRef.current !== epoch) return;
      commitStructureUpdates(documentId, updates);
    },
    [
      commitStructureUpdates,
      ensureDocumentItems,
      flushDocumentWrites,
      requireDocument,
    ],
  );

  /**
   * Import Excel: buat dokumen RAB baru lalu isi itemnya.
   *
   * Dokumen lama tidak pernah disentuh. Bila penyimpanan item gagal di tengah
   * jalan, dokumen yang baru dibuat dihapus kembali agar tidak ada data parsial.
   */
  const importDocument = useCallback(
    async (input: ImportDocumentInput) => {
      if (
        !workspaceRef.current.projects.some(
          (project) => project.id === input.projectId,
        )
      ) {
        throw new Error("Proyek yang dipilih tidak ditemukan.");
      }
      if (input.items.length === 0) {
        throw new Error("Tidak ada baris valid untuk diimpor.");
      }

      const epoch = sessionEpochRef.current;
      const created = await createDocumentRecord({
        projectId: input.projectId,
        title: input.title.trim() || "RAB Import",
        date: input.date,
      });

      try {
        const inserted: RabWorkItem[] = [];
        const baseTime = Date.now();

        for (let index = 0; index < input.items.length; index += IMPORT_CHUNK_SIZE) {
          const chunk = input.items.slice(index, index + IMPORT_CHUNK_SIZE);
          const rows = await insertWorkItemsRecord(
            created.id,
            chunk,
            baseTime + index,
          );
          inserted.push(...rows);
        }

        if (sessionEpochRef.current !== epoch) return created;

        commit((current) => ({
          ...current,
          documents: [...current.documents, created],
          items: { ...current.items, [created.id]: inserted },
        }));

        return (
          workspaceRef.current.documents.find(
            (document) => document.id === created.id,
          ) ?? created
        );
      } catch (caught) {
        // Jangan tinggalkan dokumen setengah jadi; laporkan bila rollback
        // otomatis juga gagal agar pengguna dapat menghapusnya manual.
        try {
          await deleteDocumentRecord(created.id);
        } catch (rollbackError) {
          throw new Error(
            `${toErrorMessage(caught)} Dokumen parsial "${created.title}" (${created.number}) gagal dihapus otomatis (${toErrorMessage(rollbackError)}); hapus manual sebelum mencoba lagi.`,
          );
        }
        throw caught;
      }
    },
    [commit],
  );

  const updateWorkItem = useCallback(
    (
      documentId: string,
      itemId: string,
      patch: Partial<RabWorkItem>,
    ) => {
      // Kuantisasi ke presisi kolom DB (volume 6 desimal, harga 2 desimal)
      // sebelum masuk state optimistis maupun antrean simpan: nominal baris,
      // total dokumen, dan pratinjau ekspor identik dengan nilai yang benar-
      // benar disimpan Postgres sejak ketikan pertama (tanpa menunggu ack).
      const normalizedPatch: Partial<RabWorkItem> = { ...patch };
      if (normalizedPatch.volume !== undefined) {
        normalizedPatch.volume = quantizeRabVolume(normalizedPatch.volume);
      }
      if (normalizedPatch.unitPrice !== undefined) {
        normalizedPatch.unitPrice = quantizeRabUnitPrice(normalizedPatch.unitPrice);
      }

      const currentState = workspaceRef.current;
      const nextState = applySingleItemUpdate(
        currentState,
        documentId,
        itemId,
        (current) => ({ ...current, ...normalizedPatch }),
      );
      if (nextState !== currentState) {
        workspaceRef.current = nextState;
        setWorkspace(nextState);
      }

      getQueue().updateItem(documentId, itemId, normalizedPatch);
    },
    [getQueue],
  );

  const removeWorkItem = useCallback(
    (documentId: string, itemId: string) => getQueue().deleteItem(documentId, itemId),
    [getQueue],
  );

  const getDocumentSaveState = useCallback(
    (documentId: string): DocumentSaveState => saveStateStore.get(documentId),
    [saveStateStore],
  );

  /**
   * Kirim ulang perubahan yang gagal untuk satu dokumen melalui antrean.
   *
   * - Edit item: patch terbaru pada antrean dikirim ulang (bukan versi lama).
   * - Patch dokumen: seluruh field terbaru dikirim, bukan snapshot lama.
   * - Tambah: ID dari klien diperiksa dulu ke server; insert hanya dilakukan
   *   bila item dengan ID itu benar-benar belum ada.
   * - Hapus: idempoten.
   */
  const retryDocumentSave = useCallback(
    async (documentId: string) => {
      await getQueue().retry(documentId);
    },
    [getQueue],
  );

  /* ---------------------------------------------------------------------- */
  /*  Legacy localStorage migration                                         */
  /* ---------------------------------------------------------------------- */

  const dismissMigration = useCallback(() => {
    migrationDismissedRef.current = true;
    setMigration(null);
  }, []);

  const runMigration = useCallback(async (): Promise<MigrationOutcome> => {
    const snapshot = readLegacySnapshot();
    if (!snapshot) {
      throw new Error(
        "Data lokal tidak ditemukan atau sudah tidak dapat dibaca.",
      );
    }

    const epoch = sessionEpochRef.current;
    const result = await migrateLegacySnapshot(snapshot);
    if (sessionEpochRef.current !== epoch) {
      return { ...result, markerSaved: false };
    }
    const markerSaved = markLegacyMigrationComplete(result, userIdRef.current);

    migrationDismissedRef.current = true;
    setMigration(null);
    await refresh();

    return { ...result, markerSaved };
  }, [refresh]);

  const value = useMemo<DataContextValue>(
    () => ({
      status,
      error,
      projects: workspace.projects,
      documents: workspace.documents,
      migration,
      refresh,
      dismissMigration,
      runMigration,
      getProject,
      getDocument,
      getDocumentsForProject,
      getDocumentDetail,
      ensureDocumentItems,
      ensureDocumentsLoaded,
      getDocumentItemsStatus,
      getDocumentItemsError,
      createProject,
      updateProject,
      deleteProject,
      createDocument,
      updateDocument,
      deleteDocument,
      duplicateDocument,
      addWorkItem,
      createGroupWithItem,
      renameGroup,
      moveItemToGroup,
      reorderItem,
      updateWorkItem,
      removeWorkItem,
      importDocument,
      getDocumentSaveState,
      retryDocumentSave,
      flushDocumentWrites,
      flushAllPendingWrites,
      getExportSnapshot,
      getComparisonSnapshot,
    }),
    [
      status,
      error,
      workspace.projects,
      workspace.documents,
      migration,
      refresh,
      dismissMigration,
      runMigration,
      getProject,
      getDocument,
      getDocumentsForProject,
      getDocumentDetail,
      ensureDocumentItems,
      ensureDocumentsLoaded,
      getDocumentItemsStatus,
      getDocumentItemsError,
      createProject,
      updateProject,
      deleteProject,
      createDocument,
      updateDocument,
      deleteDocument,
      duplicateDocument,
      addWorkItem,
      createGroupWithItem,
      renameGroup,
      moveItemToGroup,
      reorderItem,
      updateWorkItem,
      removeWorkItem,
      importDocument,
      getDocumentSaveState,
      retryDocumentSave,
      flushDocumentWrites,
      flushAllPendingWrites,
      getExportSnapshot,
      getComparisonSnapshot,
    ],
  );

  return (
    <DataContext.Provider value={value}>
      <SaveStateStoreContext.Provider value={saveStateStore}>
        {children}
      </SaveStateStoreContext.Provider>
    </DataContext.Provider>
  );
}

export function useData() {
  const context = useContext(DataContext);
  if (!context) {
    throw new Error("useData must be used inside <DataProvider>.");
  }
  return context;
}

export function useDocumentSaveState(documentId: string): DocumentSaveState {
  const store = useContext(SaveStateStoreContext);
  if (!store) {
    throw new Error("useDocumentSaveState must be used inside <DataProvider>.");
  }
  return useSyncExternalStore(
    store.subscribe,
    () => store.get(documentId),
    getServerSaveState,
  );
}
