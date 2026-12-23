#!/usr/bin/env node
/**
 * Extension Phase D — Red-Team Round 2 (Concurrency, auth/RLS, state corruption).
 *
 * PoC-first regression tests written BEFORE the fixes.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const ts = createRequire(import.meta.url)(path.join(repoRoot, "node_modules/typescript"));

function createLoader() {
  const cache = new Map();
  function resolveLocal(specifier, fromDir) {
    let base = null;
    if (specifier.startsWith("@/")) base = path.join(repoRoot, "src", specifier.slice(2));
    else if (specifier.startsWith("./") || specifier.startsWith("../")) base = path.resolve(fromDir, specifier);
    if (!base) return null;
    for (const candidate of [
      base,
      `${base}.ts`,
      `${base}.tsx`,
      path.join(base, "index.ts"),
      path.join(base, "index.tsx"),
    ]) {
      if (existsSync(candidate)) return candidate;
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
      },
    });
    const record = { exports: {} };
    cache.set(resolved, record);
    const dir = path.dirname(resolved);
    const nodeRequire = createRequire(resolved);
    const localRequire = (specifier) => {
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
  return (relative) => load(path.join(repoRoot, "src", relative));
}

const load = createLoader();
const errors = load("lib/supabase/errors.ts");
const legacy = load("lib/legacy-migration.ts");
const { SaveQueue } = load("lib/save-queue.ts");

function makeQueueItem(id, patch = {}) {
  return {
    id,
    description: "Pekerjaan",
    volume: 1,
    unit: "m2",
    unitPrice: 1000,
    createdAt: "",
    ...patch,
  };
}

function makeQueueDocument(id, patch = {}) {
  return {
    id,
    projectId: "project-1",
    title: "Dokumen",
    date: "2026-01-01",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...patch,
  };
}

function baseOps(overrides = {}) {
  return {
    writeItem: async (id, patch) => makeQueueItem(id, patch),
    writeDocument: async (id, patch) => makeQueueDocument(id, patch),
    createItem: async (_docId, preset) => makeQueueItem(preset.id, preset),
    fetchItem: async () => null,
    deleteItem: async () => undefined,
    ...overrides,
  };
}

test("Round 2 PoC: prototype-chain error codes cannot leak Object helpers as messages", () => {
  for (const code of ["constructor", "toString", "valueOf", "__proto__"]) {
    const mapped = errors.mapSupabaseError(
      "Gagal",
      { code, message: "raw secret SQL detail" },
    );
    assert.equal(mapped.message, "Gagal. Silakan coba lagi.", `code ${code}`);
    assert.doesNotMatch(mapped.message, /native code|raw secret|function/i);
  }

  const override = errors.mapSupabaseError(
    "Gagal",
    { code: "toString" },
    { "23505": "Khusus" },
  );
  assert.equal(override.message, "Gagal. Silakan coba lagi.");
  const custom = errors.mapSupabaseError(
    "Gagal",
    { code: "23505" },
    { "23505": "Khusus" },
  );
  assert.equal(custom.message, "Khusus");
});

test("Round 2 PoC: legacy snapshot stays bound to first account when owner marker cannot be saved", () => {
  const previousWindow = globalThis.window;
  const storage = new Map();
  let failOwnerWrites = true;
  globalThis.window = {
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => {
        if (failOwnerWrites && key === legacy.LEGACY_OWNER_KEY) {
          throw new Error("QuotaExceededError");
        }
        storage.set(key, String(value));
      },
      removeItem: (key) => storage.delete(key),
    },
  };
  const snapshot = JSON.stringify({
    projects: [
      {
        id: "legacy-p1",
        name: "Proyek Lama",
        client: "",
        location: "",
        startDate: "2026-01-01",
        status: "active",
      },
    ],
    documents: [],
    workItems: {},
  });

  try {
    storage.set(legacy.LEGACY_STORAGE_KEY, snapshot);
    const summaryForA = legacy.getLegacyMigrationSummary("user-A");
    assert.ok(summaryForA, "first account should see the legacy snapshot");
    assert.equal(storage.has(legacy.LEGACY_OWNER_KEY), false);
    const summaryForB = legacy.getLegacyMigrationSummary("user-B");
    assert.equal(
      summaryForB,
      null,
      "second account must not inherit an unpersisted legacy snapshot",
    );

    // Clearing the snapshot resets the in-memory binding too.
    assert.equal(legacy.clearLegacySnapshot(), true);
    failOwnerWrites = false;
    storage.set(legacy.LEGACY_STORAGE_KEY, snapshot);
    assert.ok(legacy.getLegacyMigrationSummary("user-C"));
    assert.equal(storage.get(legacy.LEGACY_OWNER_KEY), "user-C");
    assert.equal(legacy.getLegacyMigrationSummary("user-D"), null);
  } finally {
    globalThis.window = previousWindow;
  }
});

test("Round 2 PoC: a throwing onItemUpdated handler must not poison the save queue", async () => {
  const queue = new SaveQueue(
    baseOps(),
    {
      onItemUpdated: () => {
        throw new Error("listener boom");
      },
    },
    { debounceMs: 10_000 },
  );
  queue.updateItem("doc", "item", { volume: 2 });
  await assert.doesNotReject(
    () => queue.flushItem("item"),
    "flushItem must settle even if UI listener throws",
  );
  assert.equal(queue.hasUnsavedChanges(), false);
  assert.equal(queue.snapshot("doc").phase, "saved");
  queue.clearAll();
});

test("Round 2 PoC: a throwing onDocumentUpdated handler must not poison document metadata saves", async () => {
  const queue = new SaveQueue(
    baseOps(),
    {
      onDocumentUpdated: () => {
        throw new Error("listener boom");
      },
    },
    { debounceMs: 10_000 },
  );
  await assert.doesNotReject(
    () => queue.updateDocument("doc", { title: "Baru" }),
    "updateDocument must settle even if UI listener throws",
  );
  assert.equal(queue.hasUnsavedChanges(), false);
  assert.equal(queue.snapshot("doc").phase, "saved");
  queue.clearAll();
});

test("Round 2 PoC: throwing onChanged/onItemDeleted/onItemRecovered handlers stay isolated", async () => {
  const queue = new SaveQueue(
    baseOps(),
    {
      onChanged: () => {
        throw new Error("change boom");
      },
      onItemDeleted: () => {
        throw new Error("delete boom");
      },
      onItemRecovered: () => {
        throw new Error("recover boom");
      },
    },
    { debounceMs: 10_000 },
  );
  assert.doesNotThrow(() => queue.updateItem("doc", "item", { volume: 2 }));
  await assert.doesNotReject(() => queue.flushItem("item"));
  await assert.doesNotReject(() => queue.deleteItem("doc", "item-2"));
  await assert.doesNotReject(() => queue.addItem("doc", { id: "add-1" }));
  assert.equal(queue.hasUnsavedChanges(), false);
  queue.clearAll();
});
