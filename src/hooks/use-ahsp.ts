"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useAuth } from "@/components/providers/auth-provider";

import {
  createAhspAnalysisRecord,
  createAhspComponentRecord,
  deleteAhspAnalysisRecord,
  deleteAhspComponentRecord,
  fetchAhspAnalyses,
  fetchAhspAnalysisById,
  updateAhspAnalysisRecord,
  updateAhspComponentRecord,
} from "@/lib/supabase/ahsp";
import type { AhspAnalysisInput, AhspComponentInput } from "@/lib/ahsp";
import { applyCatalogPriceToAnalyses } from "@/lib/ahsp";
import { toErrorMessage } from "@/lib/errors";
import { registerSessionCacheReset } from "@/lib/session-caches";
import type { AhspAnalysisDetail, AhspComponent } from "@/types";

export type AhspStatus = "loading" | "ready" | "error";

function sortByName(items: AhspAnalysisDetail[]) {
  return [...items].sort((a, b) =>
    a.name.localeCompare(b.name, "id", { sensitivity: "base" }),
  );
}

/* -------------------------------------------------------------------------- */
/*  Cache memori per pengguna (daftar penuh + satuan) + deduplikasi           */
/* -------------------------------------------------------------------------- */

let activeOwnerId: string | null = null;
const ahspListCache = new Map<string, AhspAnalysisDetail[]>();
const ahspListInFlight = new Map<string, Promise<AhspAnalysisDetail[]>>();
const ahspItemCache = new Map<string, Map<string, AhspAnalysisDetail>>();
const ahspItemInFlight = new Map<
  string,
  Map<string, Promise<AhspAnalysisDetail | null>>
>();

const ahspListListeners = new Set<(items: AhspAnalysisDetail[]) => void>();
const ahspItemListeners = new Map<
  string,
  Set<(item: AhspAnalysisDetail | null) => void>
>();

function syncAhspOwner(userId: string | undefined) {
  const nextOwner = userId ?? null;
  if (activeOwnerId === nextOwner) return;

  activeOwnerId = nextOwner;
  for (const key of ahspListCache.keys()) {
    if (key !== nextOwner) ahspListCache.delete(key);
  }
  for (const key of ahspListInFlight.keys()) {
    if (key !== nextOwner) ahspListInFlight.delete(key);
  }
  for (const key of ahspItemCache.keys()) {
    if (key !== nextOwner) ahspItemCache.delete(key);
  }
  for (const key of ahspItemInFlight.keys()) {
    if (key !== nextOwner) ahspItemInFlight.delete(key);
  }
}

function getItemMap(userId: string): Map<string, AhspAnalysisDetail> {
  let map = ahspItemCache.get(userId);
  if (!map) {
    map = new Map<string, AhspAnalysisDetail>();
    ahspItemCache.set(userId, map);
  }
  return map;
}

function getCachedItem(
  userId: string | undefined,
  id: string,
): AhspAnalysisDetail | undefined {
  if (!userId) return undefined;
  const list = ahspListCache.get(userId);
  if (list) {
    const found = list.find((item) => item.id === id);
    if (found) return found;
  }
  return ahspItemCache.get(userId)?.get(id);
}

function notifyListListeners(items: AhspAnalysisDetail[]) {
  for (const listener of ahspListListeners) {
    listener(items);
  }
}

/** Sinkronkan cache AHSP setelah harga satu item katalog berubah. */
export function applyCatalogPriceCascadeToAhspCache(
  catalogItemId: string,
  unitPrice: number,
): void {
  for (const [userId, list] of ahspListCache) {
    const nextList = applyCatalogPriceToAnalyses(list, catalogItemId, unitPrice);
    if (nextList === list) continue;
    ahspListCache.set(userId, nextList);
    const byId = new Map(nextList.map((analysis) => [analysis.id, analysis]));
    ahspItemCache.set(userId, byId);
    if (activeOwnerId !== userId) continue;
    notifyListListeners(nextList);
    for (const analysis of nextList) {
      notifyItemListeners(analysis.id, analysis);
    }
  }

  // Analisis yang hanya tersimpan di cache satuan (deep-link dingin, tanpa
  // daftar penuh) juga harus mengikuti harga katalog terbaru.
  for (const [userId, map] of ahspItemCache) {
    for (const [id, analysis] of map) {
      const [next] = applyCatalogPriceToAnalyses([analysis], catalogItemId, unitPrice);
      if (next === analysis) continue;
      map.set(id, next);
      if (activeOwnerId === userId) notifyItemListeners(id, next);
    }
  }
}

/** Lepas tautan katalog pada cache AHSP setelah item katalog dihapus (SET NULL). */
export function detachCatalogItemFromAhspCache(catalogItemId: string): void {
  const detach = (analysis: AhspAnalysisDetail): AhspAnalysisDetail => {
    if (!analysis.components.some((component) => component.catalogItemId === catalogItemId)) {
      return analysis;
    }
    return {
      ...analysis,
      components: analysis.components.map((component) =>
        component.catalogItemId === catalogItemId
          ? { ...component, catalogItemId: null }
          : component,
      ),
    };
  };

  for (const [userId, list] of ahspListCache) {
    let changed = false;
    const nextList = list.map((analysis) => {
      const next = detach(analysis);
      if (next !== analysis) changed = true;
      return next;
    });
    if (!changed) continue;
    ahspListCache.set(userId, nextList);
    ahspItemCache.set(userId, new Map(nextList.map((analysis) => [analysis.id, analysis])));
    if (activeOwnerId !== userId) continue;
    notifyListListeners(nextList);
    for (const analysis of nextList) {
      notifyItemListeners(analysis.id, analysis);
    }
  }

  for (const [userId, map] of ahspItemCache) {
    for (const [id, analysis] of map) {
      const next = detach(analysis);
      if (next === analysis) continue;
      map.set(id, next);
      if (activeOwnerId === userId) notifyItemListeners(id, next);
    }
  }
}

/** Bersihkan seluruh cache AHSP secara langsung (sign-out / ganti akun). */
export function resetAhspCache(): void {
  activeOwnerId = null;
  ahspListCache.clear();
  ahspListInFlight.clear();
  ahspItemCache.clear();
  ahspItemInFlight.clear();
  notifyListListeners([]);
  for (const id of [...ahspItemListeners.keys()]) {
    notifyItemListeners(id, null);
  }
}

registerSessionCacheReset(resetAhspCache);

function notifyItemListeners(id: string, item: AhspAnalysisDetail | null) {
  const listeners = ahspItemListeners.get(id);
  if (!listeners) return;
  for (const listener of listeners) {
    listener(item);
  }
}

function subscribeItemListener(
  id: string,
  listener: (item: AhspAnalysisDetail | null) => void,
) {
  let set = ahspItemListeners.get(id);
  if (!set) {
    set = new Set();
    ahspItemListeners.set(id, set);
  }
  set.add(listener);

  return () => {
    const current = ahspItemListeners.get(id);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) ahspItemListeners.delete(id);
  };
}

function fetchAhspListDeduped(
  userId: string,
  force: boolean,
): Promise<AhspAnalysisDetail[]> {
  if (!force) {
    const cached = ahspListCache.get(userId);
    if (cached) return Promise.resolve(cached);

    const existing = ahspListInFlight.get(userId);
    if (existing) return existing;
  }

  const request = fetchAhspAnalyses().then(
    (data) => {
      if (ahspListInFlight.get(userId) === request) {
        ahspListInFlight.delete(userId);
      }
      if (activeOwnerId === userId) {
        ahspListCache.set(userId, data);
        const byId = new Map<string, AhspAnalysisDetail>();
        for (const item of data) byId.set(item.id, item);
        ahspItemCache.set(userId, byId);
        notifyListListeners(data);
        for (const [watchedId] of ahspItemListeners) {
          notifyItemListeners(watchedId, byId.get(watchedId) ?? null);
        }
      }
      return data;
    },
    (error) => {
      if (ahspListInFlight.get(userId) === request) {
        ahspListInFlight.delete(userId);
      }
      throw error;
    },
  );

  ahspListInFlight.set(userId, request);
  return request;
}

function fetchAhspByIdDeduped(
  userId: string,
  id: string,
  force: boolean,
): Promise<AhspAnalysisDetail | null> {
  if (!force) {
    const cached = getCachedItem(userId, id);
    if (cached) return Promise.resolve(cached);

    const existing = ahspItemInFlight.get(userId)?.get(id);
    if (existing) return existing;
  }

  let userInFlight = ahspItemInFlight.get(userId);
  if (!userInFlight) {
    userInFlight = new Map();
    ahspItemInFlight.set(userId, userInFlight);
  }

  const request = fetchAhspAnalysisById(id).then(
    (data) => {
      const currentMap = ahspItemInFlight.get(userId);
      if (currentMap?.get(id) === request) {
        currentMap.delete(id);
      }

      if (activeOwnerId === userId) {
        const byId = getItemMap(userId);
        if (data) {
          byId.set(id, data);
          const list = ahspListCache.get(userId);
          if (list) {
            const exists = list.some((entry) => entry.id === id);
            const nextList = sortByName(
              exists
                ? list.map((entry) => (entry.id === id ? data : entry))
                : [...list, data],
            );
            ahspListCache.set(userId, nextList);
            notifyListListeners(nextList);
          }
        } else {
          byId.delete(id);
          const list = ahspListCache.get(userId);
          if (list && list.some((entry) => entry.id === id)) {
            const nextList = list.filter((entry) => entry.id !== id);
            ahspListCache.set(userId, nextList);
            notifyListListeners(nextList);
          }
        }
        notifyItemListeners(id, data);
      }
      return data;
    },
    (error) => {
      const currentMap = ahspItemInFlight.get(userId);
      if (currentMap?.get(id) === request) {
        currentMap.delete(id);
      }
      throw error;
    },
  );

  userInFlight.set(id, request);
  return request;
}

function upsertCachedAnalysis(
  userId: string | undefined,
  id: string,
  updater: (current: AhspAnalysisDetail | undefined) => AhspAnalysisDetail,
): AhspAnalysisDetail {
  const existing = getCachedItem(userId, id);
  const next = updater(existing);

  if (userId && activeOwnerId === userId) {
    getItemMap(userId).set(id, next);
    const list = ahspListCache.get(userId);
    if (list) {
      const exists = list.some((entry) => entry.id === id);
      const nextList = sortByName(
        exists
          ? list.map((entry) => (entry.id === id ? next : entry))
          : [...list, next],
      );
      ahspListCache.set(userId, nextList);
      notifyListListeners(nextList);
    }
    notifyItemListeners(id, next);
  }

  return next;
}

function removeCachedAnalysis(userId: string | undefined, id: string) {
  if (userId && activeOwnerId === userId) {
    ahspItemCache.get(userId)?.delete(id);
    const list = ahspListCache.get(userId);
    if (list) {
      const nextList = list.filter((entry) => entry.id !== id);
      ahspListCache.set(userId, nextList);
      notifyListListeners(nextList);
    }
    notifyItemListeners(id, null);
  }
}

/* -------------------------------------------------------------------------- */
/*  Hooks                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * State seluruh daftar AHSP untuk satu layar (daftar atau dialog pemilih).
 *
 * Analisis dan komponennya di-cache di memori per `user.id` sehingga navigasi
 * ulang atau pembukaan dialog pemilih tidak memicu query tambahan.
 */
export function useAhsp() {
  const { user } = useAuth();
  const userId = user?.id;

  const initialCached = userId ? ahspListCache.get(userId) : undefined;
  const [analyses, setAnalyses] = useState<AhspAnalysisDetail[]>(
    () => initialCached ?? [],
  );
  const [status, setStatus] = useState<AhspStatus>(() =>
    initialCached ? "ready" : "loading",
  );
  const [error, setError] = useState<string | null>(null);
  const loadTokenRef = useRef(0);

  const load = useCallback(async (targetUserId: string, force: boolean) => {
    const token = ++loadTokenRef.current;
    try {
      const data = await fetchAhspListDeduped(targetUserId, force);
      if (loadTokenRef.current !== token) return;
      setAnalyses(data);
      setStatus("ready");
      setError(null);
    } catch (caught) {
      if (loadTokenRef.current !== token) return;
      setStatus("error");
      setError(toErrorMessage(caught, "Gagal memuat analisis AHSP."));
    }
  }, []);

  const refresh = useCallback(async () => {
    if (!userId) return;
    setStatus("loading");
    setError(null);
    await load(userId, true);
  }, [load, userId]);

  useEffect(() => {
    syncAhspOwner(userId);

    if (!userId) {
      queueMicrotask(() => {
        setAnalyses([]);
        setStatus("loading");
        setError(null);
      });
      return () => {
        loadTokenRef.current += 1;
      };
    }

    const listener = (next: AhspAnalysisDetail[]) => {
      setAnalyses(next);
      setStatus("ready");
      setError(null);
    };
    ahspListListeners.add(listener);

    const cached = ahspListCache.get(userId);
    // Dijadwalkan di luar body effect (aturan react-hooks/set-state-in-effect).
    queueMicrotask(() => {
      if (cached) {
        setAnalyses(cached);
        setStatus("ready");
        setError(null);
      } else {
        setAnalyses([]);
        setStatus("loading");
        setError(null);
        void load(userId, false);
      }
    });

    return () => {
      loadTokenRef.current += 1;
      ahspListListeners.delete(listener);
    };
  }, [load, userId]);

  const createAnalysis = useCallback(
    async (input: AhspAnalysisInput) => {
      const created = await createAhspAnalysisRecord(input);
      const detail: AhspAnalysisDetail = { ...created, components: [] };
      if (userId && activeOwnerId === userId) {
        upsertCachedAnalysis(userId, detail.id, () => detail);
      } else {
        setAnalyses((current) => sortByName([...current, detail]));
      }
      return detail;
    },
    [userId],
  );

  const updateAnalysis = useCallback(
    async (id: string, input: AhspAnalysisInput) => {
      const updated = await updateAhspAnalysisRecord(id, input);
      if (userId && activeOwnerId === userId) {
        upsertCachedAnalysis(userId, id, (existing) => ({
          ...updated,
          components: existing?.components ?? [],
        }));
      } else {
        setAnalyses((current) =>
          sortByName(
            current.map((analysis) =>
              analysis.id === id
                ? { ...analysis, ...updated, components: analysis.components }
                : analysis,
            ),
          ),
        );
      }
      return updated;
    },
    [userId],
  );

  const deleteAnalysis = useCallback(
    async (id: string) => {
      await deleteAhspAnalysisRecord(id);
      if (userId && activeOwnerId === userId) {
        removeCachedAnalysis(userId, id);
      } else {
        setAnalyses((current) =>
          current.filter((analysis) => analysis.id !== id),
        );
      }
    },
    [userId],
  );

  const addComponent = useCallback(
    async (analysisId: string, input: AhspComponentInput) => {
      const created = await createAhspComponentRecord(analysisId, input);
      if (userId && activeOwnerId === userId) {
        const existing = getCachedItem(userId, analysisId);
        if (existing) {
          upsertCachedAnalysis(userId, analysisId, () => ({
            ...existing,
            components: [...existing.components, created],
          }));
        }
      } else {
        setAnalyses((current) =>
          current.map((analysis) =>
            analysis.id === analysisId
              ? { ...analysis, components: [...analysis.components, created] }
              : analysis,
          ),
        );
      }
      return created;
    },
    [userId],
  );

  const updateComponent = useCallback(
    async (
      analysisId: string,
      componentId: string,
      input: AhspComponentInput,
    ) => {
      const updated = await updateAhspComponentRecord(componentId, input);
      if (userId && activeOwnerId === userId) {
        const existing = getCachedItem(userId, analysisId);
        if (existing) {
          upsertCachedAnalysis(userId, analysisId, () => ({
            ...existing,
            components: existing.components.map((component) =>
              component.id === componentId ? updated : component,
            ),
          }));
        }
      } else {
        setAnalyses((current) =>
          current.map((analysis) =>
            analysis.id === analysisId
              ? {
                  ...analysis,
                  components: analysis.components.map((component) =>
                    component.id === componentId ? updated : component,
                  ),
                }
              : analysis,
          ),
        );
      }
      return updated;
    },
    [userId],
  );

  const removeComponent = useCallback(
    async (analysisId: string, componentId: string) => {
      await deleteAhspComponentRecord(componentId);
      if (userId && activeOwnerId === userId) {
        const existing = getCachedItem(userId, analysisId);
        if (existing) {
          upsertCachedAnalysis(userId, analysisId, () => ({
            ...existing,
            components: existing.components.filter(
              (component: AhspComponent) => component.id !== componentId,
            ),
          }));
        }
      } else {
        setAnalyses((current) =>
          current.map((analysis) =>
            analysis.id === analysisId
              ? {
                  ...analysis,
                  components: analysis.components.filter(
                    (component: AhspComponent) => component.id !== componentId,
                  ),
                }
              : analysis,
          ),
        );
      }
    },
    [userId],
  );

  const byId = useMemo(
    () => new Map(analyses.map((analysis) => [analysis.id, analysis])),
    [analyses],
  );

  const getAnalysis = useCallback((id: string) => byId.get(id), [byId]);

  return {
    analyses,
    status,
    error,
    refresh,
    getAnalysis,
    createAnalysis,
    updateAnalysis,
    deleteAnalysis,
    addComponent,
    updateComponent,
    removeComponent,
  };
}

/**
 * State satu analisis AHSP untuk halaman editor `/ahsp/[id]`.
 *
 * Jika daftar AHSP sudah ada di cache memori, analisis dibaca langsung tanpa
 * query jaringan. Jika dibuka langsung (cold), hanya analisis dan komponennya
 * yang dimuat lewat `fetchAhspAnalysisById(id)`.
 */
export function useAhspAnalysis(id: string) {
  const { user } = useAuth();
  const userId = user?.id;

  const initialCached = getCachedItem(userId, id);
  const [analysis, setAnalysis] = useState<AhspAnalysisDetail | null>(
    () => initialCached ?? null,
  );
  const [status, setStatus] = useState<AhspStatus>(() =>
    initialCached ? "ready" : "loading",
  );
  const [error, setError] = useState<string | null>(null);
  const loadTokenRef = useRef(0);

  const load = useCallback(
    async (targetUserId: string, targetId: string, force: boolean) => {
      const token = ++loadTokenRef.current;
      try {
        const data = await fetchAhspByIdDeduped(targetUserId, targetId, force);
        if (loadTokenRef.current !== token) return;
        setAnalysis(data);
        setStatus("ready");
        setError(null);
      } catch (caught) {
        if (loadTokenRef.current !== token) return;
        setStatus("error");
        setError(toErrorMessage(caught, "Gagal memuat analisis AHSP."));
      }
    },
    [],
  );

  const refresh = useCallback(async () => {
    if (!userId) return;
    setStatus("loading");
    setError(null);
    await load(userId, id, true);
  }, [id, load, userId]);

  useEffect(() => {
    syncAhspOwner(userId);

    if (!userId) {
      queueMicrotask(() => {
        setAnalysis(null);
        setStatus("loading");
        setError(null);
      });
      return () => {
        loadTokenRef.current += 1;
      };
    }

    const unsubscribe = subscribeItemListener(id, (next) => {
      setAnalysis(next);
      setStatus("ready");
      setError(null);
    });

    const cached = getCachedItem(userId, id);
    queueMicrotask(() => {
      if (cached) {
        setAnalysis(cached);
        setStatus("ready");
        setError(null);
      } else {
        setAnalysis(null);
        setStatus("loading");
        setError(null);
        void load(userId, id, false);
      }
    });

    return () => {
      loadTokenRef.current += 1;
      unsubscribe();
    };
  }, [id, load, userId]);

  const updateAnalysis = useCallback(
    async (input: AhspAnalysisInput) => {
      const updated = await updateAhspAnalysisRecord(id, input);
      if (userId && activeOwnerId === userId) {
        upsertCachedAnalysis(userId, id, (existing) => ({
          ...updated,
          components: existing?.components ?? [],
        }));
      } else {
        setAnalysis((current) =>
          current
            ? { ...current, ...updated, components: current.components }
            : { ...updated, components: [] },
        );
      }
      return updated;
    },
    [id, userId],
  );

  const deleteAnalysis = useCallback(async () => {
    await deleteAhspAnalysisRecord(id);
    if (userId && activeOwnerId === userId) {
      removeCachedAnalysis(userId, id);
    } else {
      setAnalysis(null);
    }
  }, [id, userId]);

  const addComponent = useCallback(
    async (input: AhspComponentInput) => {
      const created = await createAhspComponentRecord(id, input);
      if (userId && activeOwnerId === userId) {
        const existing = getCachedItem(userId, id);
        if (existing) {
          upsertCachedAnalysis(userId, id, () => ({
            ...existing,
            components: [...existing.components, created],
          }));
        }
      } else {
        setAnalysis((current) =>
          current
            ? { ...current, components: [...current.components, created] }
            : current,
        );
      }
      return created;
    },
    [id, userId],
  );

  const updateComponent = useCallback(
    async (componentId: string, input: AhspComponentInput) => {
      const updated = await updateAhspComponentRecord(componentId, input);
      if (userId && activeOwnerId === userId) {
        const existing = getCachedItem(userId, id);
        if (existing) {
          upsertCachedAnalysis(userId, id, () => ({
            ...existing,
            components: existing.components.map((component) =>
              component.id === componentId ? updated : component,
            ),
          }));
        }
      } else {
        setAnalysis((current) =>
          current
            ? {
                ...current,
                components: current.components.map((component) =>
                  component.id === componentId ? updated : component,
                ),
              }
            : current,
        );
      }
      return updated;
    },
    [id, userId],
  );

  const removeComponent = useCallback(
    async (componentId: string) => {
      await deleteAhspComponentRecord(componentId);
      if (userId && activeOwnerId === userId) {
        const existing = getCachedItem(userId, id);
        if (existing) {
          upsertCachedAnalysis(userId, id, () => ({
            ...existing,
            components: existing.components.filter(
              (component: AhspComponent) => component.id !== componentId,
            ),
          }));
        }
      } else {
        setAnalysis((current) =>
          current
            ? {
                ...current,
                components: current.components.filter(
                  (component: AhspComponent) => component.id !== componentId,
                ),
              }
            : current,
        );
      }
    },
    [id, userId],
  );

  return {
    analysis,
    status,
    error,
    refresh,
    updateAnalysis,
    deleteAnalysis,
    addComponent,
    updateComponent,
    removeComponent,
  };
}
