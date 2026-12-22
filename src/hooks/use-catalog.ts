"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";

import { useAuth } from "@/components/providers/auth-provider";

import type { CatalogItemInput } from "@/lib/catalog";
import { toErrorMessage } from "@/lib/errors";
import { registerSessionCacheReset } from "@/lib/session-caches";
import {
  createCatalogItemRecord,
  deleteCatalogItemRecord,
  fetchCatalogItems,
  updateCatalogItemRecord,
} from "@/lib/supabase/catalog";
import { syncAhspComponentPricesForCatalogItem } from "@/lib/supabase/ahsp";
import type { CatalogItem } from "@/types";
import {
  applyCatalogPriceCascadeToAhspCache,
  detachCatalogItemFromAhspCache,
  resetAhspCache,
} from "@/hooks/use-ahsp";

export type CatalogStatus = "loading" | "ready" | "error";

function sortByName(items: CatalogItem[]) {
  return [...items].sort((a, b) =>
    a.name.localeCompare(b.name, "id", { sensitivity: "base" }),
  );
}

/* -------------------------------------------------------------------------- */
/*  Cache memori per pengguna + deduplikasi permintaan                        */
/* -------------------------------------------------------------------------- */

let activeOwnerId: string | null = null;
const catalogCache = new Map<string, CatalogItem[]>();
const catalogInFlight = new Map<string, Promise<CatalogItem[]>>();
const catalogListeners = new Set<(items: CatalogItem[]) => void>();

function syncCatalogOwner(userId: string | undefined) {
  const nextOwner = userId ?? null;
  if (activeOwnerId === nextOwner) return;

  activeOwnerId = nextOwner;
  for (const key of catalogCache.keys()) {
    if (key !== nextOwner) catalogCache.delete(key);
  }
  for (const key of catalogInFlight.keys()) {
    if (key !== nextOwner) catalogInFlight.delete(key);
  }
}

/** Bersihkan cache katalog secara langsung (sign-out / ganti akun). */
export function resetCatalogCache(): void {
  activeOwnerId = null;
  catalogCache.clear();
  catalogInFlight.clear();
  notifyCatalogListeners([]);
}

registerSessionCacheReset(resetCatalogCache);

function notifyCatalogListeners(items: CatalogItem[]) {
  for (const listener of catalogListeners) {
    listener(items);
  }
}

function fetchCatalogDeduped(
  userId: string,
  force: boolean,
): Promise<CatalogItem[]> {
  if (!force) {
    const cached = catalogCache.get(userId);
    if (cached) return Promise.resolve(cached);

    const existing = catalogInFlight.get(userId);
    if (existing) return existing;
  }

  const request = fetchCatalogItems().then(
    (data) => {
      if (catalogInFlight.get(userId) === request) {
        catalogInFlight.delete(userId);
      }
      if (activeOwnerId === userId) {
        catalogCache.set(userId, data);
        notifyCatalogListeners(data);
      }
      return data;
    },
    (error) => {
      if (catalogInFlight.get(userId) === request) {
        catalogInFlight.delete(userId);
      }
      throw error;
    },
  );

  catalogInFlight.set(userId, request);
  return request;
}

function commitCatalogMutation(
  userId: string | undefined,
  updater: (current: CatalogItem[]) => CatalogItem[],
  fallbackSetItems: Dispatch<SetStateAction<CatalogItem[]>>,
) {
  if (userId && activeOwnerId === userId) {
    const base = catalogCache.get(userId) ?? [];
    const next = updater(base);
    catalogCache.set(userId, next);
    notifyCatalogListeners(next);
    return;
  }
  fallbackSetItems(updater);
}

/**
 * State katalog harga untuk satu layar.
 *
 * Memakai cache memori berdasar `user.id` sehingga perpindahan antar-halaman
 * dan pembukaan dialog pemilih tidak memicu fetch ulang. Setiap mutasi menulis
 * ke Supabase lebih dulu, lalu memperbarui cache dan seluruh subscriber aktif.
 */
export function useCatalog() {
  const { user } = useAuth();
  const userId = user?.id;

  const initialCached = userId ? catalogCache.get(userId) : undefined;
  const [items, setItems] = useState<CatalogItem[]>(() => initialCached ?? []);
  const [status, setStatus] = useState<CatalogStatus>(() =>
    initialCached ? "ready" : "loading",
  );
  const [error, setError] = useState<string | null>(null);
  const loadTokenRef = useRef(0);

  const load = useCallback(async (targetUserId: string, force: boolean) => {
    const token = ++loadTokenRef.current;
    try {
      const data = await fetchCatalogDeduped(targetUserId, force);
      if (loadTokenRef.current !== token) return;
      setItems(data);
      setStatus("ready");
      setError(null);
    } catch (caught) {
      if (loadTokenRef.current !== token) return;
      setStatus("error");
      setError(toErrorMessage(caught, "Gagal memuat katalog harga."));
    }
  }, []);

  const refresh = useCallback(async () => {
    if (!userId) return;
    setStatus("loading");
    setError(null);
    await load(userId, true);
  }, [load, userId]);

  useEffect(() => {
    syncCatalogOwner(userId);

    if (!userId) {
      queueMicrotask(() => {
        setItems([]);
        setStatus("loading");
        setError(null);
      });
      return () => {
        loadTokenRef.current += 1;
      };
    }

    const listener = (next: CatalogItem[]) => {
      setItems(next);
      setStatus("ready");
      setError(null);
    };
    catalogListeners.add(listener);

    const cached = catalogCache.get(userId);
    // Dijadwalkan di luar body effect agar tidak memicu cascading render
    // (react-hooks/set-state-in-effect).
    queueMicrotask(() => {
      if (cached) {
        setItems(cached);
        setStatus("ready");
        setError(null);
      } else {
        setItems([]);
        setStatus("loading");
        setError(null);
        void load(userId, false);
      }
    });

    return () => {
      loadTokenRef.current += 1;
      catalogListeners.delete(listener);
    };
  }, [load, userId]);

  const createItem = useCallback(
    async (input: CatalogItemInput) => {
      const created = await createCatalogItemRecord(input);
      commitCatalogMutation(
        userId,
        (current) => sortByName([...current, created]),
        setItems,
      );
      return created;
    },
    [userId],
  );

  const updateItem = useCallback(
    async (id: string, input: CatalogItemInput) => {
      const updated = await updateCatalogItemRecord(id, input);
      commitCatalogMutation(
        userId,
        (current) =>
          sortByName(current.map((item) => (item.id === id ? updated : item))),
        setItems,
      );
      // Cascade harga master → seluruh komponen AHSP yang tertaut. Trigger DB
      // (migrasi 0010) juga melakukan hal yang sama; update klien menjaga
      // perilaku tetap benar sebelum migrasi diterapkan dan menyegarkan cache.
      try {
        await syncAhspComponentPricesForCatalogItem(id, updated.unitPrice);
        applyCatalogPriceCascadeToAhspCache(id, updated.unitPrice);
      } catch (caught) {
        resetAhspCache();
        throw new Error(
          `Harga katalog tersimpan, tetapi gagal menyelaraskan komponen AHSP: ${toErrorMessage(caught)}`,
        );
      }
      return updated;
    },
    [userId],
  );

  const deleteItem = useCallback(
    async (id: string) => {
      await deleteCatalogItemRecord(id);
      commitCatalogMutation(
        userId,
        (current) => current.filter((item) => item.id !== id),
        setItems,
      );
      // DB memakai ON DELETE SET NULL pada ahsp_components.catalog_item_id;
      // samakan cache memori agar navigasi SPA tidak menampilkan badge basi
      // atau mengirim UUID katalog yang sudah terhapus.
      detachCatalogItemFromAhspCache(id);
    },
    [userId],
  );

  return { items, status, error, refresh, createItem, updateItem, deleteItem };
}
