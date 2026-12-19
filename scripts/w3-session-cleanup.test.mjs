import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

// W3 — legacy snapshot ownership/cleanup + session cache registry.
const require = createRequire(import.meta.url);
const src = fileURLToPath(new URL("../src/", import.meta.url));

function sourceLoader(mocks = {}) {
  const modules = new Map();
  function load(path) {
    const filename = resolve(src, path);
    if (modules.has(filename)) return modules.get(filename).exports;
    const record = { exports: {} };
    modules.set(filename, record);
    const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
      fileName: filename,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
      },
    });
    const importModule = (name) => {
      if (Object.hasOwn(mocks, name)) return mocks[name];
      if (name.startsWith("@/")) return load(`${name.slice(2)}.ts`);
      if (name.startsWith(".")) return load(resolve(dirname(filename), `${name}.ts`));
      return require(name);
    };
    new Function("require", "module", "exports", outputText)(
      importModule,
      record,
      record.exports,
    );
    return record.exports;
  }
  return load;
}

function createStorage(initial = {}, behavior = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem(key) {
      return data.has(key) ? data.get(key) : null;
    },
    setItem(key, value) {
      if (behavior.failSet?.(key, value)) throw new Error("QuotaExceededError");
      data.set(key, String(value));
    },
    removeItem(key) {
      if (behavior.failRemove?.(key)) throw new Error("removeItem blocked");
      data.delete(key);
    },
    dump() {
      return Object.fromEntries(data);
    },
  };
}

const SNAPSHOT = JSON.stringify({
  projects: [{ id: "p-old", name: "Proyek Lama" }],
  documents: [],
  workItems: {},
});
const DATA_KEY = "rab-mini:data:v1";
const OWNER_KEY = "rab-mini:data:v1:owner";

function withWindow(t, storage) {
  const previous = globalThis.window;
  globalThis.window = { localStorage: storage };
  t.after(() => {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  });
}

test("legacy snapshot binds to the first account that sees it and is hidden from other accounts", (t) => {
  const storage = createStorage({ [DATA_KEY]: SNAPSHOT });
  withWindow(t, storage);
  const legacy = sourceLoader()("lib/legacy-migration.ts");

  const summary = legacy.getLegacyMigrationSummary("user-a");
  assert.equal(summary?.projectCount, 1);
  assert.equal(storage.getItem(OWNER_KEY), "user-a");

  // Akun berbeda di browser yang sama tidak boleh melihat snapshot akun A.
  assert.equal(legacy.getLegacyMigrationSummary("user-b"), null);
  assert.equal(storage.getItem(OWNER_KEY), "user-a");
  // Akun pemilik tetap dapat melihatnya sampai migrasi selesai.
  assert.equal(legacy.getLegacyMigrationSummary("user-a")?.projectCount, 1);
});

test("markLegacyMigrationComplete removes the snapshot even when saving the marker fails", (t) => {
  const storage = createStorage(
    { [DATA_KEY]: SNAPSHOT },
    { failSet: (key) => key.startsWith("rab-mini:supabase-migration:v1") },
  );
  withWindow(t, storage);
  const legacy = sourceLoader()("lib/legacy-migration.ts");

  assert.equal(legacy.getLegacyMigrationSummary("user-a")?.projectCount, 1);
  const markerSaved = legacy.markLegacyMigrationComplete(
    { projectCount: 1, documentCount: 0, itemCount: 0 },
    "user-a",
  );

  assert.equal(markerSaved, false);
  assert.equal(storage.getItem(DATA_KEY), null);
  assert.equal(storage.getItem(OWNER_KEY), null);
  assert.equal(legacy.getLegacyMigrationSummary("user-a"), null);
  assert.equal(legacy.getLegacyMigrationSummary("user-b"), null);
});

test("markLegacyMigrationComplete saves the marker and clears snapshot/owner on the normal path", (t) => {
  const storage = createStorage({ [DATA_KEY]: SNAPSHOT });
  withWindow(t, storage);
  const legacy = sourceLoader()("lib/legacy-migration.ts");

  legacy.getLegacyMigrationSummary("user-a");
  const markerSaved = legacy.markLegacyMigrationComplete(
    { projectCount: 1, documentCount: 2, itemCount: 3 },
    "user-a",
  );

  assert.equal(markerSaved, true);
  assert.equal(storage.getItem(DATA_KEY), null);
  assert.equal(storage.getItem(OWNER_KEY), null);
  const marker = JSON.parse(
    storage.getItem("rab-mini:supabase-migration:v1:user-a"),
  );
  assert.equal(marker.userId, "user-a");
  assert.equal(marker.itemCount, 3);
});

test("clearLegacySnapshot falls back to a null tombstone when removeItem throws", (t) => {
  const storage = createStorage(
    { [DATA_KEY]: SNAPSHOT, [OWNER_KEY]: "user-a" },
    { failRemove: (key) => key === DATA_KEY },
  );
  withWindow(t, storage);
  const legacy = sourceLoader()("lib/legacy-migration.ts");

  assert.equal(legacy.clearLegacySnapshot(), true);
  assert.equal(storage.getItem(DATA_KEY), "null");
  assert.equal(storage.getItem(OWNER_KEY), null);
  assert.equal(legacy.readLegacySnapshot(), null);
});

test("clearSessionCaches runs every registered resetter and isolates failures", () => {
  const { registerSessionCacheReset, clearSessionCaches } = sourceLoader()(
    "lib/session-caches.ts",
  );
  const calls = [];
  const unregisterA = registerSessionCacheReset(() => calls.push("a"));
  const unregisterBad = registerSessionCacheReset(() => {
    throw new Error("boom");
  });
  const unregisterB = registerSessionCacheReset(() => calls.push("b"));

  clearSessionCaches();
  assert.deepEqual(calls, ["a", "b"]);

  unregisterA();
  unregisterBad();
  unregisterB();
  calls.length = 0;
  clearSessionCaches();
  assert.deepEqual(calls, []);
});
