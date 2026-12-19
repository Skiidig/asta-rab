import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

// W3 — save reliability: 0-row item/structure updates and SaveQueue null/failed
// document writes must reject instead of silently reporting success.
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

function fakeClient(responseForCall) {
  let call = 0;
  function from(table) {
    const state = { table, op: "select", payload: undefined, filters: {} };
    const builder = {
      select() {
        return builder;
      },
      update(payload) {
        state.op = "update";
        state.payload = payload;
        return builder;
      },
      eq(column, value) {
        state.filters[column] = value;
        return builder;
      },
      maybeSingle() {
        call += 1;
        return Promise.resolve(responseForCall(state, call));
      },
      then(onFulfilled, onRejected) {
        call += 1;
        return Promise.resolve(responseForCall(state, call)).then(
          onFulfilled,
          onRejected,
        );
      },
    };
    return builder;
  }
  return { from };
}

test("updateWorkItemRecord rejects when the UPDATE matched 0 rows", async () => {
  const client = fakeClient(() => ({ data: null, error: null }));
  const { updateWorkItemRecord } = sourceLoader({
    "./client": { getSupabaseClient: () => client },
  })("lib/supabase/data.ts");

  await assert.rejects(
    updateWorkItemRecord("i-missing", { description: "Edit" }),
    /tidak ditemukan atau sudah dihapus/i,
  );
});

test("updateWorkItemsStructureRecord rejects when an UPDATE matched 0 rows", async () => {
  const client = fakeClient(() => ({ data: [], error: null }));
  const { updateWorkItemsStructureRecord } = sourceLoader({
    "./client": { getSupabaseClient: () => client },
  })("lib/supabase/data.ts");

  await assert.rejects(
    updateWorkItemsStructureRecord([
      { id: "i-missing", patch: { groupName: "Grup Baru" } },
    ]),
    /tidak ditemukan atau sudah dihapus/i,
  );
});

test("SaveQueue treats a null item write as an error, retains the patch, and retries it", async () => {
  const { SaveQueue } = sourceLoader()("lib/save-queue.ts");
  const DOC = "doc-1";
  const item = {
    id: "item-1",
    description: "Lama",
    volume: 1,
    unit: "m2",
    unitPrice: 100,
  };
  const writes = [];
  const queue = new SaveQueue(
    {
      writeItem(_id, patch) {
        writes.push(patch);
        if (writes.length === 1) return Promise.resolve(null);
        return Promise.resolve({ ...item, ...patch });
      },
      writeDocument: async () => {
        throw new Error("unused");
      },
      createItem: async () => {
        throw new Error("unused");
      },
      fetchItem: async () => null,
      deleteItem: async () => {},
    },
    {},
    { debounceMs: 60_000 },
  );

  let applied = null;
  queue.setHandlers({
    onItemUpdated(_docId, updated) {
      applied = updated;
    },
  });

  queue.updateItem(DOC, "item-1", { description: "Baru" });
  await assert.rejects(queue.flushDocument(DOC), /tidak ditemukan atau tidak dapat diperbarui/i);
  assert.equal(queue.snapshot(DOC).phase, "error");
  assert.match(queue.snapshot(DOC).message, /tidak ditemukan/i);
  assert.equal(queue.hasUnsavedChanges(), true);
  assert.equal(writes.length, 1);
  assert.equal(applied, null);

  await queue.retry(DOC);
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1], { description: "Baru" });
  assert.equal(queue.snapshot(DOC).phase, "saved");
  assert.equal(applied?.description, "Baru");
});

test("SaveQueue.updateDocument rejects on write failure and preserves the patch for retry", async () => {
  const { SaveQueue } = sourceLoader()("lib/save-queue.ts");
  const DOC = "doc-1";
  let attempt = 0;
  const writes = [];
  const queue = new SaveQueue(
    {
      writeItem: async () => {},
      writeDocument(_id, patch) {
        attempt += 1;
        writes.push(patch);
        if (attempt === 1) return Promise.reject(new Error("offline"));
        return Promise.resolve({ id: DOC, title: patch.title, date: patch.date });
      },
      createItem: async () => {
        throw new Error("unused");
      },
      fetchItem: async () => null,
      deleteItem: async () => {},
    },
    {},
    { debounceMs: 60_000 },
  );

  await assert.rejects(
    queue.updateDocument(DOC, { title: "Judul Baru" }),
    /offline/,
  );
  assert.deepEqual(queue.snapshot(DOC), { phase: "error", message: "offline" });
  assert.equal(queue.getDocumentWriteError(DOC), "offline");

  await queue.retry(DOC);
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1], { title: "Judul Baru" });
  assert.equal(queue.snapshot(DOC).phase, "saved");
});
