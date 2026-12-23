#!/usr/bin/env node
/**
 * Wave 3 marathon suite — save-queue concurrency, fault injection, session
 * isolation, error mapping, and localStorage resilience.
 *
 * Run: node --test scripts/marathon-save-queue-resilience.test.mjs
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const rootRequire = createRequire(import.meta.url);
const ts = rootRequire(path.join(repoRoot, "node_modules/typescript"));

function createLoader(mocks = {}) {
  const cache = new Map();
  const srcRoot = path.join(repoRoot, "src");

  function resolveLocal(specifier, fromDir) {
    let base = null;
    if (specifier.startsWith("@/")) base = path.join(srcRoot, specifier.slice(2));
    else if (specifier.startsWith("./") || specifier.startsWith("../")) {
      base = path.resolve(fromDir, specifier);
    }
    if (!base) return null;
    for (const candidate of [
      base,
      `${base}.ts`,
      `${base}.tsx`,
      path.join(base, "index.ts"),
      path.join(base, "index.tsx"),
    ]) {
      try {
        if (readFileSync(candidate)) return candidate;
      } catch {
        // try next candidate
      }
    }
    return null;
  }

  function load(filePath) {
    const resolved = path.resolve(filePath);
    if (cache.has(resolved)) return cache.get(resolved).exports;
    const source = readFileSync(resolved, "utf8");
    const { outputText } = ts.transpileModule(source, {
      fileName: resolved,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
        jsx: ts.JsxEmit.ReactJSX,
      },
    });
    const record = { exports: {} };
    cache.set(resolved, record);
    const dir = path.dirname(resolved);
    const nodeRequire = createRequire(resolved);
    const localRequire = (specifier) => {
      if (Object.hasOwn(mocks, specifier)) return mocks[specifier];
      const local = resolveLocal(specifier, dir);
      if (local) return load(local);
      return nodeRequire(specifier);
    };
    new Function("require", "module", "exports", outputText)(
      localRequire,
      record,
      record.exports,
    );
    return record.exports;
  }

  return {
    loadSource: (relative) => load(path.join(srcRoot, relative)),
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flushTurn = () => new Promise((resolve) => setImmediate(resolve));

function workItem(id, overrides = {}) {
  return {
    id,
    description: `Item ${id}`,
    volume: 1,
    unit: "m2",
    unitPrice: 1000,
    ...overrides,
  };
}

function makeQueue(opsOverrides = {}) {
  const { SaveQueue } = createLoader().loadSource("lib/save-queue.ts");
  const calls = { item: [], doc: [], create: [], delete: [], fetch: [] };
  const queue = new SaveQueue(
    {
      writeItem: async (id, patch) => {
        calls.item.push({ id, patch });
        return { ...workItem(id), ...patch };
      },
      writeDocument: async (id, patch) => {
        calls.doc.push({ id, patch });
        return { id, title: patch.title ?? "Doc", date: patch.date ?? "2026-01-01" };
      },
      createItem: async (docId, preset) => {
        calls.create.push({ docId, preset });
        return workItem(preset.id, preset);
      },
      fetchItem: async (id) => {
        calls.fetch.push(id);
        return null;
      },
      deleteItem: async (id) => {
        calls.delete.push(id);
      },
      ...opsOverrides,
    },
    {},
    { debounceMs: 60_000 },
  );
  return { queue, calls, SaveQueue };
}

/* -------------------------------------------------------------------------- */
/*  1. SaveQueue: concurrent / out-of-order writes and error recovery         */
/* -------------------------------------------------------------------------- */

test("SaveQueue: concurrent item writes resolve out of order without stale overwrite or early 'saved'", async () => {
  const DOC = "doc-1";
  const pending = { a: [], b: [] };
  const { queue } = makeQueue({
    writeItem(id, patch) {
      const entry = deferred();
      pending[id].push({ patch, ...entry });
      return entry.promise;
    },
  });

  const applied = [];
  let changes = 0;
  queue.setHandlers({
    onItemUpdated(_doc, item) {
      applied.push({ id: item.id, description: item.description });
    },
    onChanged() {
      changes += 1;
    },
  });

  queue.updateItem(DOC, "a", { description: "A1" });
  queue.updateItem(DOC, "b", { description: "B1" });
  assert.deepEqual(queue.snapshot(DOC), { phase: "pending" });

  const flushing = queue.flushDocument(DOC);
  await flushTurn();
  await flushTurn();
  assert.deepEqual(queue.snapshot(DOC), { phase: "saving" });
  assert.equal(pending.a.length, 1);
  assert.equal(pending.b.length, 1);
  assert.deepEqual(pending.a[0].patch, { description: "A1" });
  assert.deepEqual(pending.b[0].patch, { description: "B1" });

  // A newer edit for A arrives while both first writes are in flight.
  queue.updateItem(DOC, "a", { description: "A2" });
  assert.deepEqual(queue.snapshot(DOC), { phase: "saving" });

  // B resolves first (out of order relative to A's first write).
  pending.b[0].resolve({ ...workItem("b"), description: "B1" });
  await flushTurn();
  assert.deepEqual(applied, [{ id: "b", description: "B1" }]);
  assert.deepEqual(queue.snapshot(DOC), { phase: "saving" });
  assert.equal(pending.a.length, 1, "A second write must wait for first");

  // A's first write resolves; because A2 is pending it must NOT be reported
  // as the final value and a second write with A2 must be issued.
  pending.a[0].resolve({ ...workItem("a"), description: "A1" });
  await flushTurn();
  await flushTurn();
  assert.equal(pending.a.length, 2);
  assert.deepEqual(pending.a[1].patch, { description: "A2" });
  assert.deepEqual(queue.snapshot(DOC), { phase: "saving" });
  assert.ok(!applied.some((entry) => entry.id === "a"), "stale A1 must not be applied");

  pending.a[1].resolve({ ...workItem("a"), description: "A2" });
  await flushing;
  assert.deepEqual(queue.snapshot(DOC), { phase: "saved" });
  assert.deepEqual(
    applied.filter((entry) => entry.id === "a"),
    [{ id: "a", description: "A2" }],
  );
  assert.equal(queue.hasUnsavedChanges(), false);
  assert.ok(changes > 0);
});

test("SaveQueue: partial failure keeps the failed patch, preserves successful items, and retries only the failure", async () => {
  const DOC = "doc-1";
  let failA = true;
  const writes = [];
  const { queue } = makeQueue({
    writeItem: async (id, patch) => {
      writes.push({ id, patch });
      if (id === "a" && failA) {
        const error = new Error("Terlalu banyak permintaan — coba lagi.");
        error.status = 429;
        throw error;
      }
      return { ...workItem(id), ...patch };
    },
  });
  const applied = [];
  queue.setHandlers({ onItemUpdated: (_doc, item) => applied.push(item.id) });

  queue.updateItem(DOC, "a", { description: "A" });
  queue.updateItem(DOC, "b", { description: "B" });

  await assert.rejects(queue.flushDocument(DOC), /Terlalu banyak permintaan/);
  assert.equal(queue.snapshot(DOC).phase, "error");
  assert.deepEqual(applied, ["b"]);
  assert.equal(queue.hasUnsavedChanges(), true);
  assert.equal(writes.length, 2);
  assert.deepEqual(
    writes.map((entry) => entry.id).sort(),
    ["a", "b"],
  );

  // A newer edit while in error state replaces the retained patch content.
  queue.updateItem(DOC, "a", { description: "A-final" });
  failA = false;
  await queue.flushDocument(DOC);
  assert.deepEqual(queue.snapshot(DOC), { phase: "saved" });
  const retryA = writes.filter((entry) => entry.id === "a").at(-1);
  assert.deepEqual(retryA.patch, { description: "A-final" });
  assert.equal(writes.filter((entry) => entry.id === "b").length, 1, "B must not be re-sent");
});

test("SaveQueue: document patch sends latest coalesced value and suppresses stale intermediate callbacks", async () => {
  const DOC = "doc-1";
  const writes = [];
  const pending = [];
  const { queue } = makeQueue({
    writeDocument(id, patch) {
      writes.push({ id, patch });
      const entry = deferred();
      pending.push({ patch, ...entry });
      return entry.promise;
    },
  });
  const updates = [];
  queue.setHandlers({ onDocumentUpdated: (doc) => updates.push(doc) });

  const p1 = queue.updateDocument(DOC, { title: "A" });
  await flushTurn();
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].patch, { title: "A" });
  const p2 = queue.updateDocument(DOC, { title: "B" });
  const p3 = queue.updateDocument(DOC, { date: "2026-12-31" });

  // First response resolves with server data for A; B + date are still pending.
  pending[0].resolve({ id: DOC, title: "A", date: "2026-01-01" });
  await flushTurn();
  await flushTurn();
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1].patch, { title: "B", date: "2026-12-31" });
  assert.deepEqual(updates, [], "stale A response must not be published while newer patch pending");
  assert.deepEqual(queue.snapshot(DOC), { phase: "saving" });

  // Final response resolves with the latest merged document.
  pending[1].resolve({ id: DOC, title: "B", date: "2026-12-31" });
  await Promise.all([p1, p2, p3]);
  assert.deepEqual(queue.snapshot(DOC), { phase: "saved" });
  assert.equal(updates.length, 1);
  assert.equal(updates[0].title, "B");
  assert.equal(updates[0].date, "2026-12-31");
});

test("SaveQueue: null zero-row response is an error; failed add recovers original client ID via retry", async () => {
  const DOC = "doc-1";
  let writeAttempts = 0;
  let createAttempts = 0;
  let createdId = null;
  let failCreate = true;
  const fetchCalls = [];
  const recovered = [];
  const { queue } = makeQueue({
    writeItem: async (id, patch) => {
      writeAttempts += 1;
      if (writeAttempts === 1) return null;
      return { ...workItem(id), ...patch };
    },
    createItem: async (_doc, preset) => {
      createAttempts += 1;
      createdId = preset.id;
      if (failCreate) throw new Error("timeout");
      return workItem(preset.id, preset);
    },
    fetchItem: async (id) => {
      fetchCalls.push(id);
      return { item: workItem(id, { description: "Dari server" }), documentId: DOC };
    },
  });
  queue.setHandlers({ onItemRecovered: (_doc, item) => recovered.push(item) });

  queue.updateItem(DOC, "a", { description: "baru" });
  await assert.rejects(queue.flushDocument(DOC), /tidak ditemukan atau tidak dapat diperbarui/i);
  assert.equal(writeAttempts, 1);
  assert.equal(queue.snapshot(DOC).phase, "error");

  // A failed add keeps a retryable record; the original client ID is generated
  // once and reused when the user retries.
  await assert.rejects(
    queue.addItem(DOC, { description: "Baru", sortOrder: 3 }),
    /timeout/,
  );
  assert.equal(createAttempts, 1);
  assert.ok(createdId);
  assert.equal(queue.hasUnsavedChanges(), true);

  // Retry checks the server by that ID first: if the insert actually landed,
  // the row is recovered without a duplicate insert.
  failCreate = false;
  await queue.retry(DOC);
  assert.equal(createAttempts, 1, "existing server row must not be re-inserted");
  assert.deepEqual(fetchCalls, [createdId]);
  assert.deepEqual(
    recovered.map((item) => item.id),
    [createdId],
  );
  assert.equal(queue.hasUnsavedChanges(), false);
});

/* -------------------------------------------------------------------------- */
/*  2. Error mapping (no raw Postgres details leak)                           */
/* -------------------------------------------------------------------------- */

test("mapSupabaseError: maps HTTP 429/5xx/timeout, common codes, network, and hides raw internals", () => {
  const { mapSupabaseError } = createLoader().loadSource("lib/supabase/errors.ts");
  const prefix = "Gagal menyimpan";

  assert.match(
    mapSupabaseError(prefix, { status: 429, message: "Too Many Requests" }).message,
    /Terlalu banyak permintaan/,
  );
  assert.match(
    mapSupabaseError(prefix, { status: 503, message: "Service Unavailable" }).message,
    /Server sedang bermasalah/,
  );
  assert.match(
    mapSupabaseError(prefix, { status: 504, message: "upstream" }).message,
    /batas waktu/,
  );
  assert.match(
    mapSupabaseError(prefix, { status: 408 }).message,
    /batas waktu/,
  );
  for (const [code, pattern] of [
    ["PGRST116", /tidak ditemukan/i],
    ["23505", /sudah terdaftar/i],
    ["42501", /tidak memiliki izin/i],
    ["23502", /wajib/i],
    ["57014", /waktu habis/i],
    ["40001", /bersamaan/i],
  ]) {
    assert.match(mapSupabaseError(prefix, { code, message: "raw" }).message, pattern);
  }
  // Overrides win over built-in maps.
  assert.equal(
    mapSupabaseError(prefix, { code: "PGRST116" }, { PGRST116: "Item sudah dihapus." }).message,
    "Item sudah dihapus.",
  );
  // Network/timeout raw errors get a friendly message.
  assert.match(
    mapSupabaseError(prefix, { message: "TypeError: Failed to fetch" }).message,
    /Tidak dapat menghubungi server/,
  );
  assert.match(
    mapSupabaseError(prefix, { message: "timeout exceeded" }).message,
    /Tidak dapat menghubungi server/,
  );
  // Expired session.
  assert.match(
    mapSupabaseError(prefix, { message: "JWT expired" }).message,
    /Sesi Anda telah berakhir/,
  );
  // Unknown raw Postgres errors must never leak table/constraint internals.
  const leaked = mapSupabaseError(prefix, {
    code: "XX999",
    message:
      'duplicate key value violates unique constraint "rab_items_pkey" on table public.rab_items',
    details: "Key (id)=(...) already exists.",
  }).message;
  assert.equal(leaked, `${prefix}. Silakan coba lagi.`);
  assert.ok(!/rab_items|constraint|public\./i.test(leaked));
});

/* -------------------------------------------------------------------------- */
/*  3. localStorage corruption / schema drift / quota errors                  */
/* -------------------------------------------------------------------------- */

function createStorage(initial = {}, behavior = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    behavior,
    getItem(key) {
      if (behavior.throwGet) {
        const error = new Error("SecurityError");
        error.name = "SecurityError";
        throw error;
      }
      return data.has(key) ? data.get(key) : null;
    },
    setItem(key, value) {
      if (behavior.throwSet) {
        const error = new Error("QuotaExceededError");
        error.name = "QuotaExceededError";
        throw error;
      }
      data.set(key, String(value));
    },
    removeItem(key) {
      if (behavior.throwRemove) {
        const error = new Error("Storage blocked");
        error.name = "SecurityError";
        throw error;
      }
      data.delete(key);
    },
  };
}

async function withWindowStorage(storage, run) {
  const previous = globalThis.window;
  globalThis.window = { localStorage: storage };
  try {
    return await run();
  } finally {
    globalThis.window = previous;
  }
}

test("legacy snapshot: corrupted JSON, non-object, schema drift, duplicates and invalid numbers degrade safely", async () => {
  const migration = createLoader().loadSource("lib/legacy-migration.ts");
  const KEY = migration.LEGACY_STORAGE_KEY;

  await withWindowStorage(createStorage({ [KEY]: "{not valid json" }), () => {
    assert.equal(migration.readLegacySnapshot(), null);
    assert.equal(migration.getLegacyMigrationSummary("u1"), null);
  });

  await withWindowStorage(createStorage({ [KEY]: JSON.stringify(["not", "an", "object"]) }), () => {
    assert.equal(migration.readLegacySnapshot(), null);
  });

  const drifted = {
    projects: "oops",
    documents: { broken: true },
    workItems: ["bad"],
  };
  await withWindowStorage(createStorage({ [KEY]: JSON.stringify(drifted) }), () => {
    assert.deepEqual(migration.readLegacySnapshot(), {
      projects: [],
      documents: [],
      workItems: {},
    });
    assert.equal(migration.getLegacyMigrationSummary("u1"), null);
  });

  const noisy = {
    projects: [
      { id: " p1 ", name: " Proyek Satu ", status: "unknown", client: 7 },
      { id: "p1", name: "Duplikat" },
      { id: "", name: "Tanpa ID" },
      null,
    ],
    documents: [
      { id: "d1", projectId: "p1", title: "", createdAt: "not-a-date" },
      { id: "d1", projectId: "p1", title: "Duplikat" },
      { id: "d2", projectId: "missing", title: "Yatim" },
    ],
    workItems: {
      d1: [
        { id: "w1", description: "A", volume: "12,5", unit: "m2", unitPrice: Number.NaN },
        { id: "w1", description: "Duplikat", volume: 1, unit: "m2", unitPrice: 1 },
        { description: "Tanpa ID", volume: -3, unit: "nope", unitPrice: "5" },
        "invalid",
      ],
      d2: [{ id: "orphan", description: "x", volume: 1, unit: "m2", unitPrice: 1 }],
    },
  };
  await withWindowStorage(createStorage({ [KEY]: JSON.stringify(noisy) }), () => {
    const snapshot = migration.readLegacySnapshot();
    assert.equal(snapshot.projects.length, 1);
    assert.equal(snapshot.projects[0].name, "Proyek Satu");
    assert.equal(snapshot.documents.length, 1);
    assert.equal(snapshot.documents[0].title, "");
    assert.equal(
      Number.isFinite(new Date(snapshot.documents[0].createdAt).getTime()),
      true,
    );
    const items = snapshot.workItems.d1;
    assert.equal(items.length, 2);
    assert.equal(items[0].description, "A");
    assert.equal(items[0].volume, 0, "comma decimal string is not blindly parsed as NaN");
    assert.equal(items[0].unitPrice, 0);
    assert.equal(items[1].id, "legacy-item-d1-3");
    assert.equal(items[1].volume, 0);
    assert.equal(items[1].unit, "unit");
    assert.deepEqual(snapshot.workItems.d2, undefined);
    assert.deepEqual(migration.countLegacySnapshot(snapshot), {
      projectCount: 1,
      documentCount: 1,
      itemCount: 2,
    });
  });
});

test("localStorage quota/blocked failures never throw and migration still clears snapshot", async () => {
  const migration = createLoader().loadSource("lib/legacy-migration.ts");
  const KEY = migration.LEGACY_STORAGE_KEY;
  const valid = JSON.stringify({
    projects: [{ id: "p1", name: "Proyek" }],
    documents: [],
    workItems: {},
  });

  // getItem throws entirely -> treated as absent.
  await withWindowStorage(createStorage({ [KEY]: valid }, { throwGet: true }), () => {
    assert.equal(migration.readLegacySnapshot(), null);
    assert.equal(migration.getLegacyMigrationSummary("u1"), null);
  });

  // Owner marker write fails with quota, but summary still loads for this user.
  const quotaStorage = createStorage({ [KEY]: valid }, { throwSet: true });
  await withWindowStorage(quotaStorage, () => {
    const summary = migration.getLegacyMigrationSummary("u1");
    assert.deepEqual(summary, { projectCount: 1, documentCount: 0, itemCount: 0 });
  });

  // Marker write fails; snapshot must still be cleared so migration can't re-run.
  const markerQuota = createStorage({ [KEY]: valid }, { throwSet: true });
  await withWindowStorage(markerQuota, () => {
    const saved = migration.markLegacyMigrationComplete(
      { projectCount: 1, documentCount: 0, itemCount: 0 },
      "u1",
    );
    assert.equal(saved, false);
    assert.equal(markerQuota.data.has(KEY), false);
  });

  // removeItem blocked -> fallback writes JSON null and reports cleared.
  const removeBlocked = createStorage({ [KEY]: valid }, { throwRemove: true });
  await withWindowStorage(removeBlocked, () => {
    assert.equal(migration.clearLegacySnapshot(), true);
    assert.equal(removeBlocked.data.get(KEY), "null");
    assert.equal(migration.readLegacySnapshot(), null);
  });

  // Both remove and fallback write fail -> false, never throws.
  const fullyBlocked = createStorage({ [KEY]: valid }, { throwRemove: true, throwSet: true });
  await withWindowStorage(fullyBlocked, () => {
    assert.equal(migration.clearLegacySnapshot(), false);
  });
});

/* -------------------------------------------------------------------------- */
/*  4. DataProvider session-switch isolation                                  */
/* -------------------------------------------------------------------------- */

function createProviderFixture() {
  const hooksState = {
    slots: [],
    cursor: 0,
    effectRecords: [],
    renderCount: 0,
  };
  const auth = { status: "authenticated", user: { id: "user-A" } };
  const fetchCalls = [];
  let pendingCreate = null;
  let nextProject = { id: "proj-new-A", name: "Proyek Lama", client: "", location: "", startDate: "2026-12-23", status: "active" };

  const ReactMock = (() => {
    function depsEqual(a, b) {
      if (!a || !b || a.length !== b.length) return false;
      return a.every((value, index) => Object.is(value, b[index]));
    }
    function useState(initial) {
      const slotIndex = hooksState.cursor++;
      if (!(slotIndex in hooksState.slots)) {
        hooksState.slots[slotIndex] = {
          value: typeof initial === "function" ? initial() : initial,
        };
      }
      return [
        hooksState.slots[slotIndex].value,
        (next) => {
          hooksState.slots[slotIndex].value =
            typeof next === "function" ? next(hooksState.slots[slotIndex].value) : next;
        },
      ];
    }
    function memoizeValue(compute, deps) {
      const slotIndex = hooksState.cursor++;
      const prev = hooksState.slots[slotIndex];
      if (prev && depsEqual(prev.deps, deps)) return prev.value;
      const value = compute();
      hooksState.slots[slotIndex] = { deps, value };
      return value;
    }
    function callbackMemo(callback, deps) {
      return memoizeValue(() => callback, deps);
    }
    function useRef(initial) {
      return useState({ current: initial })[0];
    }
    function useEffect(effect, deps) {
      const slotIndex = hooksState.cursor++;
      hooksState.effectRecords.push({ slotIndex, effect, deps });
    }
    return {
      createContext: () => ({ Provider: "provider" }),
      useCallback: callbackMemo,
      useContext: () => null,
      useEffect,
      useMemo: memoizeValue,
      useRef,
      useState,
      useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
    };
  })();

  const dataMock = {
    EMPTY_WORKSPACE: { documents: [], items: {}, projects: [] },
    fetchWorkspace: async () => {
      const userId = auth.user?.id ?? "anonymous";
      fetchCalls.push(userId);
      return {
        projects: [
          {
            id: `proj-${userId}`,
            name: `Proyek ${userId}`,
            client: "",
            location: "",
            startDate: "2026-12-23",
            status: "active",
            documentCount: 0,
            totalRab: 0,
            createdAt: "2026-12-23T00:00:00.000Z",
          },
        ],
        documents: [],
        items: {},
      };
    },
    fetchDocumentItems: async () => [],
    recomputeWorkspace: (state) => state,
    countDocumentItems: async () => 0,
    createProjectRecord: (input) => {
      pendingCreate = input;
      return new Promise((resolve) => {
        resolveProject = () => resolve(nextProject);
      });
    },
    updateProjectRecord: async (id, input) => ({ ...nextProject, id, ...input }),
    deleteProjectRecord: async () => undefined,
    createDocumentRecord: async (input) => ({
      ...input,
      id: "doc-created",
      number: "RAB-2026-CREATED",
      createdAt: "2026-12-23T00:00:00.000Z",
    }),
    updateDocumentRecord: async () => ({}),
    deleteDocumentRecord: async () => undefined,
    updateWorkItemsStructureRecord: async () => undefined,
    insertWorkItemsRecord: async (_id, items) => items,
    updateWorkItemRecord: async (id, patch) => ({ ...workItem(id), ...patch }),
    createWorkItemRecord: async (_id, preset) => workItem(preset.id, preset),
    fetchWorkItemRecord: async () => null,
    deleteWorkItemRecord: async () => undefined,
  };
  let resolveProject = () => {};

  const load = createLoader({
    react: ReactMock,
    "@/components/providers/auth-provider": { useAuth: () => auth },
    "@/lib/supabase/data": dataMock,
    "@/lib/legacy-migration": {
      getLegacyMigrationSummary: () => null,
      markLegacyMigrationComplete: () => true,
      readLegacySnapshot: () => null,
    },
    "@/lib/supabase/migrate": { migrateLegacySnapshot: async () => ({}) },
  });
  const { DataProvider } = load.loadSource("components/providers/data-provider.tsx");

  let lastValue = null;
  function render() {
    hooksState.cursor = 0;
    hooksState.effectRecords = [];
    const element = DataProvider({ children: null });
    lastValue = element.props.value;
    for (const record of hooksState.effectRecords) {
      const slot = hooksState.slots[record.slotIndex];
      const prev = slot && slot.effectDeps;
      if (!prev || !slot.effectDeps || record.deps.some((dep, index) => !Object.is(dep, slot.effectDeps[index]))) {
        if (slot) slot.effectDeps = record.deps;
        else hooksState.slots[record.slotIndex] = { effectDeps: record.deps };
        record.effect();
      }
    }
    return lastValue;
  }

  return {
    auth,
    render,
    fetchCalls,
    get pendingCreate() {
      return pendingCreate;
    },
    resolveCreate: (project) => {
      if (project) nextProject = project;
      resolveProject();
    },
    get view() {
      return lastValue;
    },
  };
}

test("DataProvider: async mutation from previous account is not merged into new account's workspace", async (t) => {
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  const listeners = { window: new Map(), document: new Map() };
  globalThis.window = {
    addEventListener: (name, fn) => listeners.window.set(name, fn),
    removeEventListener: (name) => listeners.window.delete(name),
  };
  globalThis.document = {
    visibilityState: "visible",
    addEventListener: (name, fn) => listeners.document.set(name, fn),
    removeEventListener: (name) => listeners.document.delete(name),
  };
  t.after(() => {
    globalThis.window = previousWindow;
    globalThis.document = previousDocument;
  });

  const fixture = createProviderFixture();
  fixture.render();
  await flushTurn();
  await flushTurn();
  let view = fixture.render();
  assert.deepEqual(view.projects.map((project) => project.id), ["proj-user-A"]);
  assert.ok(fixture.fetchCalls.includes("user-A"));

  // Start creating a project as user A; the server call stays pending.
  const pending = view.createProject({
    name: "Proyek Lama",
    client: "",
    location: "",
    startDate: "2026-12-23",
    status: "active",
  });
  await flushTurn();
  assert.ok(fixture.pendingCreate, "createProjectRecord should be in flight");

  // Account switches to user B while A's create is still in flight.
  fixture.auth.user = { id: "user-B" };
  fixture.render();
  await flushTurn();
  await flushTurn();
  view = fixture.render();
  assert.deepEqual(view.projects.map((project) => project.id), ["proj-user-B"]);
  assert.ok(fixture.fetchCalls.includes("user-B"));

  // Old request resolves after the switch: must not leak into B's workspace.
  fixture.resolveCreate({
    id: "proj-new-A",
    name: "Proyek Lama",
    client: "",
    location: "",
    startDate: "2026-12-23",
    status: "active",
  });
  const created = await pending;
  assert.equal(created.id, "proj-new-A");
  view = fixture.render();
  assert.deepEqual(view.projects.map((project) => project.id), ["proj-user-B"]);
});
