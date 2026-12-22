import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

// Run with `node --test scripts/autosave.test.mjs`. Transpile only the imported
// source files, using the project's compiler and no browser or network.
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
      importModule, record, record.exports,
    );
    return record.exports;
  }

  return load;
}

const { SaveQueue } = sourceLoader()("lib/save-queue.ts");
const documentId = "source";
const itemId = "item-1";
const source = {
  id: documentId, projectId: "project-1", title: "Before", date: "2026-10-01",
};
const item = {
  id: itemId, description: "Original", volume: 1, unit: "m2", unitPrice: 100,
};

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const settledTurn = () => new Promise((done) => setImmediate(done));

function itemQueue(t, handlers = {}) {
  const writes = [];
  const queue = new SaveQueue({
    writeItem(id, patch) {
      const request = deferred();
      writes.push({ id, patch, request });
      return request.promise;
    },
  }, handlers, { debounceMs: 60_000 });
  t.after(() => queue.clearAll());
  return { queue, writes };
}

test("page hide keeps edit B pending behind edit A and waits for B's acknowledgement", async (t) => {
  const phases = [];
  const { queue, writes } = itemQueue(t, {
    onChanged: (id) => phases.push(queue.snapshot(id).phase),
  });
  queue.updateItem(documentId, itemId, { description: "A" });
  const first = queue.flushItem(itemId);
  await settledTurn();
  queue.updateItem(documentId, itemId, { description: "B" });

  queue.flushAllBestEffort();
  assert.equal(writes.length, 1);
  const phaseAtHide = queue.snapshot(documentId).phase;

  writes[0].request.resolve();
  await settledTurn();
  assert.deepEqual({ phaseAtHide, writes: writes.length }, { phaseAtHide: "saving", writes: 2 });
  assert.deepEqual(writes[1].patch, { description: "B" });
  assert.equal(queue.snapshot(documentId).phase, "saving");
  assert.ok(!phases.includes("saved"));

  writes[1].request.resolve();
  await first;
  await settledTurn();
  assert.equal(queue.snapshot(documentId).phase, "saved");
});

test("overlapping lifecycle and document flushes share writes in order", async (t) => {
  const { queue, writes } = itemQueue(t);
  const completed = [];
  queue.updateItem(documentId, itemId, { description: "A", unit: "m3" });
  queue.flushAllBestEffort();
  const first = queue.flushDocument(documentId).then(() => completed.push("first"));
  await settledTurn();

  queue.updateItem(documentId, itemId, { description: "B" });
  queue.flushAllBestEffort();
  const second = queue.flushDocument(documentId).then(() => completed.push("second"));
  assert.deepEqual(writes.map(({ patch }) => patch), [{ description: "A", unit: "m3" }]);

  writes[0].request.resolve();
  await settledTurn();
  assert.deepEqual(writes.map(({ patch }) => patch), [
    { description: "A", unit: "m3" },
    { description: "B" },
  ]);
  assert.deepEqual(completed, []);

  writes[1].request.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(completed, ["first", "second"]);
  assert.equal(queue.snapshot(documentId).phase, "saved");
});

test("a failed save retains its fields and newer values for one explicit retry", async (t) => {
  const { queue, writes } = itemQueue(t);
  queue.updateItem(documentId, itemId, { description: "A", unitPrice: 50 });
  const flushing = queue.flushDocument(documentId);
  const alsoFlushing = queue.flushDocument(documentId);
  const failures = Promise.all([
    assert.rejects(flushing, /offline/),
    assert.rejects(alsoFlushing, /offline/),
  ]);
  await settledTurn();
  queue.updateItem(documentId, itemId, { description: "B", volume: 2 });
  queue.flushAllBestEffort();
  writes[0].request.reject(new Error("offline"));
  await failures;

  assert.deepEqual(queue.snapshot(documentId), { phase: "error", message: "offline" });
  queue.flushAllBestEffort();
  await settledTurn();
  assert.equal(writes.length, 1);

  const retry = queue.retry(documentId);
  assert.equal(queue.retry(documentId), retry);
  await settledTurn();
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1].patch, { description: "B", unitPrice: 50, volume: 2 });
  writes[1].request.resolve();
  await retry;
  assert.equal(queue.snapshot(documentId).phase, "saved");
});

test("rapid consecutive edits coalesce on both sides of an acknowledgement", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { queue, writes } = itemQueue(t);
  queue.updateItem(documentId, itemId, { description: "A" });
  t.mock.timers.tick(30_000);
  queue.updateItem(documentId, itemId, { description: "AB" });
  queue.updateItem(documentId, itemId, { volume: 2 });
  t.mock.timers.tick(59_999);
  await settledTurn();
  assert.equal(writes.length, 0);

  t.mock.timers.tick(1);
  await settledTurn();
  assert.deepEqual(writes[0].patch, { description: "AB", volume: 2 });

  queue.updateItem(documentId, itemId, { description: "ABC" });
  queue.updateItem(documentId, itemId, { description: "ABCD", unitPrice: 500 });
  queue.updateItem(documentId, itemId, { unitPrice: 600 });
  const flushing = queue.flushDocument(documentId);
  writes[0].request.resolve();
  await settledTurn();
  assert.deepEqual(writes[1].patch, { description: "ABCD", unitPrice: 600 });

  writes[1].request.resolve();
  await flushing;
  assert.equal(writes.length, 2);
  assert.equal(queue.snapshot(documentId).phase, "saved");
});

const comparisonId = "comparison";
const comparisonItemId = "item-comparison";
const comparisonDocument = { ...source, id: comparisonId, title: "Comparison" };

function workspaceFixture() {
  return {
    documents: [source, comparisonDocument],
    items: {
      [documentId]: [item],
      [comparisonId]: [{ ...item, id: comparisonItemId }],
    },
    projects: [{ id: source.projectId }],
  };
}

function providerFixture(updateDocumentRecord, overrides = {}) {
  // A minimal hook harness for invoking the actual provider's context actions.
  // Render twice around refresh and keep its state and refs across renders.
  const slots = [];
  const effects = [];
  let cursor = 0;
  let stateUpdates = 0;
  function depsEqual(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!Object.is(a[i], b[i])) return false;
    }
    return true;
  }
  function useState(initial) {
    const slot = cursor++;
    if (!(slot in slots)) {
      slots[slot] = typeof initial === "function" ? initial() : initial;
    }
    return [slots[slot], (next) => {
      const resolved = typeof next === "function" ? next(slots[slot]) : next;
      if (!Object.is(slots[slot], resolved)) {
        slots[slot] = resolved;
        stateUpdates += 1;
      }
    }];
  }
  function memoize(compute, deps) {
    const slot = cursor++;
    const prev = slots[slot];
    if (prev && depsEqual(prev.deps, deps)) return prev.value;
    const value = compute();
    slots[slot] = { deps, value };
    return value;
  }
  const copies = [];
  const inserted = [];
  const load = sourceLoader({
    react: {
      createContext: () => ({ Provider: "provider" }),
      useCallback: (callback, deps) => memoize(() => callback, deps),
      useContext: () => null,
      useEffect: (effect) => effects.push(effect),
      useMemo: memoize,
      useRef: (current) => useState({ current })[0],
      useState,
      useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
    },
    "@/components/providers/auth-provider": { useAuth: () => ({ status: "authenticated" }) },
    "@/lib/legacy-migration": { getLegacyMigrationSummary: () => null },
    "@/lib/supabase/migrate": {},
    "@/lib/supabase/data": {
      EMPTY_WORKSPACE: { documents: [], items: {}, projects: [] },
      fetchWorkspace: async () => workspaceFixture(),
      fetchDocumentItems: async () => undefined,
      recomputeWorkspace: (state) => state,
      updateDocumentRecord,
      updateWorkItemsStructureRecord: async () => {},
      countDocumentItems: async () => 1,
      createDocumentRecord: async (input) => {
        copies.push(input);
        return { ...input, id: "copy" };
      },
      insertWorkItemsRecord: async (id, items) => {
        inserted.push({ id, items });
        return items;
      },
      ...overrides,
    },
  });
  const { DataProvider } = load("components/providers/data-provider.tsx");
  let lastElement = null;
  function render() {
    cursor = 0;
    effects.length = 0;
    lastElement = DataProvider({ children: null });
    return lastElement.props.value;
  }
  return {
    render,
    copies,
    inserted,
    getStateUpdates: () => stateUpdates,
    getSaveStateStore: () => lastElement?.props?.children?.props?.value ?? null,
    startLifecycle: () => effects.at(-1)(),
  };
}

function editorFixture(readData) {
  const slots = [];
  let cursor = 0;
  const errors = [];
  function useState(initial) {
    const index = cursor++;
    if (!(index in slots)) slots[index] = initial;
    return [slots[index], (next) => { slots[index] = next; }];
  }

  const components = {
    "rab/ahsp-picker-dialog": "AhspPickerDialog",
    "rab/catalog-picker-dialog": "CatalogPickerDialog",
    "rab/duplicate-document-dialog": "DuplicateDocumentDialog",
    "rab/compare-documents-dialog": "CompareDocumentsDialog",
    "rab/editor/document-header": "DocumentHeader",
    "rab/editor/rab-not-found": "RabNotFound",
    "rab/editor/rab-summary": "RabSummary",
    "rab/editor/work-items-table": "WorkItemsTable",
    "shared/confirm-dialog": "ConfirmDialog",
    "shared/data-error": "DataError",
    "shared/empty-state": "EmptyState",
    "ui/button": "Button",
    "ui/skeleton": "Skeleton",
  };
  const load = sourceLoader({
    ...Object.fromEntries(Object.entries(components).map(([path, name]) => [
      `@/components/${path}`, { [name]: name },
    ])),
    react: {
      useCallback: (callback) => callback,
      useEffect: (effect) => effect(),
      useMemo: (compute) => compute(),
      useRef: (current) => useState({ current })[0],
      useState,
    },
    "next/navigation": { useRouter: () => ({}) },
    sonner: { toast: { error: (...args) => errors.push(args), success: () => {} } },
    "@/components/layout/header-override": { useSetHeaderOverride: () => {} },
    "@/components/providers/data-provider": { useData: readData },
  });
  const { RabEditor } = load("components/rab/editor/rab-editor.tsx");
  function find(node, type) {
    if (Array.isArray(node)) {
      for (const child of node) {
        const match = find(child, type);
        if (match) return match;
      }
    } else if (node?.type === type) {
      return node;
    } else if (node?.props?.children) {
      return find(node.props.children, type);
    }
  }

  return {
    errors,
    props(type) {
      cursor = 0;
      return find(RabEditor({ documentId }), type)?.props;
    },
  };
}

test("rapid empty-state Add clicks send one request until it settles", async () => {
  const insert = deferred();
  const attempts = [];
  const { render } = providerFixture(undefined, {
    fetchWorkspace: async () => ({ ...workspaceFixture(), items: { [documentId]: [] } }),
    async createWorkItemRecord(id, preset) {
      attempts.push({ id, preset });
      await insert.promise;
      return { ...item, ...preset };
    },
  });
  await render().refresh();
  const editor = editorFixture(render);
  const add = editor.props("EmptyState").action.props.onClick;
  add();
  add();
  await settledTurn();
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].id, documentId);
  assert.deepEqual(render().getDocumentDetail(documentId).items, []);

  insert.resolve();
  await settledTurn();
  assert.deepEqual(editor.props("WorkItemsTable").items.map(({ id }) => id), [attempts[0].preset.id]);
});

test("Catalog and AHSP picks share the Add guard, and each picker closes after acknowledgment", async () => {
  const attempts = [];
  const { render } = providerFixture(undefined, {
    async createWorkItemRecord(_id, preset) {
      const response = deferred();
      attempts.push({ preset, response });
      await response.promise;
      return { ...item, ...preset };
    },
  });
  await render().refresh();
  const editor = editorFixture(render);

  editor.props("WorkItemsTable").onAddFromCatalog();
  const catalog = editor.props("CatalogPickerDialog");
  const entry = { name: "Catalog item", unit: "m2", unitPrice: 75 };
  catalog.onPick(entry);
  catalog.onPick(entry);
  editor.props("WorkItemsTable").onAddItem();
  await settledTurn();
  assert.deepEqual(attempts.map(({ preset }) => preset.description), ["Catalog item"]);
  assert.equal(editor.props("CatalogPickerDialog").open, true);
  attempts[0].response.resolve();
  await settledTurn();
  assert.equal(editor.props("CatalogPickerDialog"), undefined);

  editor.props("WorkItemsTable").onAddFromAhsp();
  const ahsp = editor.props("AhspPickerDialog");
  const analysis = { name: "AHSP item", unit: "m2", components: [] };
  ahsp.onPick(analysis);
  ahsp.onPick(analysis);
  await settledTurn();
  assert.deepEqual(attempts.map(({ preset }) => preset.description), ["Catalog item", "AHSP item"]);
  assert.equal(editor.props("AhspPickerDialog").open, true);
  attempts[1].response.resolve();
  await settledTurn();
  assert.equal(editor.props("AhspPickerDialog"), undefined);
});

test("an intentional Add after acknowledgment gets a new ID and the next group position", async () => {
  const first = deferred();
  const attempts = [];
  const { render } = providerFixture(undefined, {
    fetchWorkspace: async () => ({
      ...workspaceFixture(),
      items: { [documentId]: [{ ...item, groupName: "Group A", sortOrder: 10 }] },
    }),
    async createWorkItemRecord(_id, preset) {
      attempts.push(preset);
      if (attempts.length === 1) await first.promise;
      return { ...item, ...preset };
    },
  });
  await render().refresh();
  const editor = editorFixture(render);
  const table = editor.props("WorkItemsTable");
  table.onAddItem({ groupName: "Group A" });
  first.resolve();
  await settledTurn();
  editor.props("WorkItemsTable").onAddItem();
  await settledTurn();

  assert.equal(attempts.length, 2);
  assert.notEqual(attempts[0].id, attempts[1].id);
  assert.deepEqual(attempts.map(({ groupName, sortOrder }) => [groupName, sortOrder]), [
    ["Group A", 11], ["Group A", 12],
  ]);
  assert.deepEqual(editor.props("WorkItemsTable").items.map(({ id }) => id), [
    itemId, attempts[0].id, attempts[1].id,
  ]);
});

test("a failed Add releases the guard and Coba lagi recovers the original ID", async () => {
  const first = deferred();
  const attempts = [];
  const lookups = [];
  const { render } = providerFixture(undefined, {
    async createWorkItemRecord(_id, preset) {
      attempts.push(preset);
      if (attempts.length === 1) await first.promise;
      return { ...item, ...preset };
    },
    async fetchWorkItemRecord(id) {
      lookups.push(id);
      return { documentId, item: { ...item, id } };
    },
  });
  await render().refresh();
  const editor = editorFixture(render);
  editor.props("WorkItemsTable").onAddItem();
  await settledTurn();
  first.reject(new Error("insert response lost"));
  await settledTurn();
  const failed = render();
  assert.deepEqual(failed.getDocumentSaveState(documentId), { phase: "error", message: "insert response lost" });
  assert.equal(editor.errors.length, 1);

  editor.props("WorkItemsTable").onAddItem();
  await settledTurn();
  assert.equal(attempts.length, 2);
  assert.notEqual(attempts[0].id, attempts[1].id);
  await failed.retryDocumentSave(documentId);
  assert.deepEqual(lookups, [attempts[0].id]);
  assert.equal(attempts.length, 2);
  const saved = render();
  assert.equal(saved.getDocumentSaveState(documentId).phase, "saved");
  assert.deepEqual(saved.getDocumentDetail(documentId).items.map(({ id }) => id), [
    itemId, attempts[1].id, attempts[0].id,
  ]);
});

test("visibilitychange and pagehide keep newer metadata behind the active request", async (t) => {
  const requests = [];
  const { render, startLifecycle } = providerFixture((_id, patch) => {
    const request = deferred();
    requests.push({ patch, request });
    return request.promise;
  });
  await render().refresh();
  const data = render();
  globalThis.window = new EventTarget();
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: "hidden" });
  const stopLifecycle = startLifecycle();
  t.after(() => {
    stopLifecycle();
    delete globalThis.window;
    delete globalThis.document;
  });

  const first = data.updateDocument(documentId, { title: "A" });
  await settledTurn();
  const latest = { title: "B", date: "2026-11-22" };
  const second = data.updateDocument(documentId, latest);
  document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event("pagehide"));
  assert.deepEqual(requests.map(({ patch }) => patch), [{ title: "A" }]);
  assert.equal(render().getDocumentSaveState(documentId).phase, "saving");

  requests[0].request.resolve({ ...source, title: "A" });
  await settledTurn();
  assert.deepEqual(requests.map(({ patch }) => patch), [{ title: "A" }, latest]);
  assert.equal(render().getDocumentSaveState(documentId).phase, "saving");

  requests[1].request.resolve({ ...source, ...latest });
  await Promise.all([first, second]);
  assert.equal(render().getDocumentSaveState(documentId).phase, "saved");
  assert.equal(render().getDocumentDetail(documentId).title, "B");
});

test("page hide retries a retained metadata patch once and keeps it after another failure", async (t) => {
  const requests = [];
  const queue = new SaveQueue({
    writeDocument(_id, patch) {
      const request = deferred();
      requests.push({ patch, request });
      return request.promise;
    },
  });
  t.after(() => queue.clearAll());

  const first = queue.updateDocument(documentId, { title: "A", date: "2026-11-22" });
  await settledTurn();
  const second = queue.updateDocument(documentId, { title: "B" });
  queue.flushAllBestEffort();
  queue.flushAllBestEffort();
  assert.equal(requests.length, 1);

  requests[0].request.reject(new Error("offline"));
  const failedUpdates = await Promise.allSettled([first, second]);
  assert.deepEqual(
    failedUpdates.map((result) => result.status),
    ["rejected", "rejected"],
  );
  await settledTurn();
  assert.equal(requests.length, 2);
  const latest = { title: "B", date: "2026-11-22" };
  assert.deepEqual(requests[1].patch, latest);
  requests[1].request.reject(new Error("still offline"));
  await settledTurn();
  queue.flushAllBestEffort();
  await settledTurn();
  assert.equal(requests.length, 2);
  assert.equal(queue.snapshot(documentId).message, "still offline");

  const retry = queue.retry(documentId);
  await settledTurn();
  assert.deepEqual(requests[2].patch, latest);
  requests[2].request.resolve({ ...source, ...latest });
  await retry;
  assert.equal(queue.snapshot(documentId).phase, "saved");
});

test("duplicate waits for in-flight metadata and uses its acknowledged snapshot", async () => {
  const first = deferred();
  const last = deferred();
  const writes = [];
  const { render, copies } = providerFixture((_id, patch) => {
    writes.push(patch);
    return writes.length === 1 ? first.promise : last.promise;
  });
  await render().refresh();
  const data = render();

  const saving = data.updateDocument(documentId, { title: "Intermediate" });
  await settledTurn();
  const duplicating = data.duplicateDocument(documentId);
  // Attach a handler now so the known baseline rejection is observable below.
  void duplicating.catch(() => {});
  const finalPatch = { title: "After", date: "2026-11-22" };
  const savingLatest = data.updateDocument(documentId, finalPatch);
  await settledTurn();
  assert.deepEqual(copies, []);
  assert.deepEqual(writes, [{ title: "Intermediate" }]);

  first.resolve({ ...source, title: "Intermediate" });
  await settledTurn();
  assert.deepEqual(writes, [{ title: "Intermediate" }, finalPatch]);
  assert.deepEqual(copies, []);

  last.resolve({ ...source, ...finalPatch });
  await Promise.all([saving, savingLatest, duplicating]);
  assert.deepEqual(copies, [
    { projectId: source.projectId, title: "After — Salinan", date: "2026-11-22" },
  ]);
});

test("duplicate aborts after a metadata failure and succeeds after retry", async () => {
  const first = deferred();
  const writes = [];
  const { render, copies } = providerFixture((_id, patch) => {
    writes.push(patch);
    return writes.length === 1 ? first.promise : Promise.resolve({ ...source, ...patch });
  });
  await render().refresh();
  const data = render();

  const saving = data.updateDocument(documentId, { date: "2026-11-22" });
  const duplicateFailure = assert.rejects(data.duplicateDocument(documentId), /offline/);
  await settledTurn();
  const savingLatest = data.updateDocument(documentId, { title: "After" });
  const savingFailure = assert.rejects(saving, /offline/);
  const savingLatestFailure = assert.rejects(savingLatest, /offline/);
  first.reject(new Error("offline"));
  await Promise.all([savingFailure, savingLatestFailure, duplicateFailure]);
  assert.deepEqual(copies, []);
  assert.equal(writes.length, 1);

  await data.retryDocumentSave(documentId);
  await data.duplicateDocument(documentId);
  assert.deepEqual(writes[1], { date: "2026-11-22", title: "After" });
  assert.equal(copies[0].title, "After — Salinan");
  assert.equal(copies[0].date, "2026-11-22");
});

test("duplicate snapshots items after the edits it waited for", async () => {
  const firstWrite = deferred();
  const writes = [];
  const { render, inserted } = providerFixture(undefined, {
    updateWorkItemRecord: (_id, patch) => {
      writes.push(patch);
      return writes.length === 1 ? firstWrite.promise : Promise.resolve();
    },
  });
  await render().refresh();
  const data = render();

  data.updateWorkItem(documentId, itemId, { description: "A" });
  const duplicating = data.duplicateDocument(documentId);
  await settledTurn();
  data.updateWorkItem(documentId, itemId, { description: "B" });
  firstWrite.resolve();
  await duplicating;

  assert.deepEqual(writes, [{ description: "A" }, { description: "B" }]);
  assert.deepEqual(inserted.map(({ items }) => items[0].description), ["B"]);
});

test("duplicate waits for an item insert and captures the updated list", async () => {
  const itemInsert = deferred();
  let storedCount = 1;
  const { render, copies, inserted } = providerFixture(undefined, {
    createWorkItemRecord: async (_id, preset) => {
      await itemInsert.promise;
      storedCount += 1;
      return { ...item, ...preset };
    },
    countDocumentItems: async () => storedCount,
  });
  await render().refresh();
  const data = render();

  const adding = data.addWorkItem(documentId, { id: "item-2", description: "New item" });
  const duplicating = data.duplicateDocument(documentId);
  await settledTurn();
  assert.deepEqual(copies, []);

  itemInsert.resolve();
  await Promise.all([adding, duplicating]);
  assert.deepEqual(inserted[0].items.map(({ description }) => description), ["Original", "New item"]);
});

test("duplicate copies an empty document reloaded from Supabase only when its count is zero", async () => {
  const createdAt = "2026-10-01T00:00:00Z";
  const rows = {
    projects: [{ id: source.projectId, name: "Project", status: "active", created_at: createdAt }],
    rab_document_summaries: [{
      id: documentId,
      project_id: source.projectId,
      title: source.title,
      date: source.date,
      created_at: createdAt,
      item_count: 0,
      total: 0,
    }],
    rab_items: [],
  };
  const { fetchWorkspace, fetchDocumentItems } = sourceLoader({
    "./client": {
      getSupabaseClient: () => ({
        from(table) {
          let filtered = rows[table] ?? [];
          return {
            select() { return this; },
            eq(col, val) {
              filtered = filtered.filter((row) => row[col] === val);
              return this;
            },
            order() { return this; },
            async range(from, to) {
              return { data: filtered.slice(from, to + 1), error: null };
            },
          };
        },
      }),
    },
  })("lib/supabase/data.ts");
  let storedCount = 0;
  const countChecks = [];
  const { render, copies, inserted } = providerFixture(undefined, {
    fetchWorkspace,
    fetchDocumentItems,
    countDocumentItems: async (id) => {
      countChecks.push(id);
      return storedCount;
    },
  });

  await render().refresh();
  const copy = await render().duplicateDocument(documentId);
  assert.deepEqual(copies, [
    { projectId: source.projectId, title: "Before — Salinan", date: source.date },
  ]);
  assert.deepEqual(render().getDocumentDetail(copy.id).items, []);
  assert.deepEqual(inserted, []);

  storedCount = 1;
  await assert.rejects(render().duplicateDocument(documentId), /1 item, tetapi baru 0/);
  assert.deepEqual(countChecks, [documentId, documentId]);
  assert.equal(copies.length, 1);
});

test("duplicate still rejects a loading workspace and a missing item collection", async () => {
  const load = deferred();
  const { render, copies } = providerFixture(undefined, {
    fetchWorkspace: () => load.promise,
    countDocumentItems: async () => assert.fail("an incomplete workspace must not reach the count query"),
  });
  const reloading = render().refresh();
  await assert.rejects(render().duplicateDocument(documentId), /Data dokumen belum siap/);

  load.resolve({ ...workspaceFixture(), items: {} });
  await reloading;
  await assert.rejects(render().duplicateDocument(documentId), /Item dokumen sumber belum termuat/);
  assert.deepEqual(copies, []);
});

test("duplicate keeps its snapshot when a later edit arrives during the count check", async () => {
  const countStarted = deferred();
  const count = deferred();
  const { render, inserted } = providerFixture(undefined, {
    countDocumentItems: () => {
      countStarted.resolve();
      return count.promise;
    },
    updateWorkItemRecord: async () => {},
  });
  await render().refresh();
  const data = render();

  const duplicating = data.duplicateDocument(documentId);
  await countStarted.promise;
  data.updateWorkItem(documentId, itemId, { description: "Later edit" });
  count.resolve(1);
  await duplicating;
  await data.flushDocumentWrites(documentId);

  assert.deepEqual(inserted.map(({ items }) => items[0].description), ["Original"]);
});

function comparisonFixture(data) {
  const downloads = [];
  const errors = [];
  const load = sourceLoader({
    react: {
      useEffect: (effect) => { effect(); },
      useState: (initial) => [typeof initial === "function" ? initial() : initial, () => {}],
      useMemo: (compute) => compute(),
    },
    sonner: { toast: { error: (...args) => errors.push(args), success: () => {} } },
    "@/components/providers/data-provider": { useData: () => data },
    "@/components/ui/button": { Button: "button" },
    "@/components/ui/dialog": {
      Dialog: "dialog",
      DialogContent: "dialog-content",
      DialogDescription: "dialog-description",
      DialogFooter: "dialog-footer",
      DialogHeader: "dialog-header",
      DialogTitle: "dialog-title",
    },
    "@/components/ui/label": { Label: "label" },
    "@/components/ui/select": {
      Select: "select",
      SelectContent: "select-content",
      SelectItem: "select-item",
      SelectTrigger: "select-trigger",
      SelectValue: "select-value",
    },
    "@/lib/rab-compare-excel": {
      downloadComparisonExcel: async (input) => {
        downloads.push(input);
        return "comparison.xlsx";
      },
    },
  });
  const { CompareDocumentsDialog } = load("components/rab/compare-documents-dialog.tsx");
  const tree = CompareDocumentsDialog({
    document: data.getDocumentDetail(documentId),
    onOpenChange: () => {},
  });
  const footer = tree.props.children.props.children.find(({ type }) => type === "dialog-footer");
  const exportButton = footer.props.children[0];
  assert.equal(exportButton.props.disabled, false);
  return { clickExport: exportButton.props.onClick, downloads, errors };
}

test("compare export waits for both documents and reads the acknowledged titles and totals", async () => {
  const metadata = deferred();
  const itemWrite = deferred();
  const { render } = providerFixture(() => metadata.promise, {
    updateWorkItemRecord: () => itemWrite.promise,
  });
  await render().refresh();
  const data = render();
  const comparison = comparisonFixture(data);

  const saving = data.updateDocument(documentId, { title: "Acknowledged title" });
  data.updateWorkItem(comparisonId, comparisonItemId, { unitPrice: 225 });
  comparison.clickExport();
  await settledTurn();
  assert.deepEqual(comparison.downloads, []);

  metadata.resolve({ ...source, title: "Acknowledged title" });
  await saving;
  await settledTurn();
  assert.deepEqual(comparison.downloads, []);

  itemWrite.resolve();
  await settledTurn();
  assert.deepEqual(comparison.errors, []);
  assert.equal(comparison.downloads.length, 1);
  const [download] = comparison.downloads;
  assert.equal(download.baseline.title, "Acknowledged title");
  assert.equal(download.result.baselineTotal, 100);
  assert.equal(download.result.comparisonTotal, 225);
});

test("compare export checks both queues again before reading a snapshot", async () => {
  const otherDocumentWrite = deferred();
  const writes = [];
  const { render } = providerFixture(undefined, {
    updateWorkItemRecord: (id, patch) => {
      writes.push({ id, patch });
      return id === comparisonItemId ? otherDocumentWrite.promise : Promise.resolve();
    },
  });
  await render().refresh();
  const data = render();
  const comparison = comparisonFixture(data);

  data.updateWorkItem(comparisonId, comparisonItemId, { unitPrice: 225 });
  comparison.clickExport();
  await settledTurn();
  assert.equal(writes.length, 1);
  data.updateWorkItem(documentId, itemId, { unitPrice: 350 });
  otherDocumentWrite.resolve();
  await settledTurn();
  assert.deepEqual(comparison.downloads, []);
  assert.match(comparison.errors[0][1].description, /Before.*tersimpan/);

  comparison.clickExport();
  await settledTurn();
  assert.equal(comparison.downloads.length, 1);
  assert.equal(comparison.downloads[0].result.baselineTotal, 350);
});

test("failed add and delete both survive, and comparison and duplication recover after retry", async () => {
  const lostItem = { ...item, id: "lost-add", description: "Already committed" };
  const stored = new Map([[itemId, item]]);
  let insertCount = 0;
  let deleteCount = 0;
  let loadCount = 0;
  let lookupFails = true;
  const deleting = deferred();
  const { render, copies, inserted } = providerFixture(undefined, {
    fetchWorkspace: async () => {
      loadCount += 1;
      return workspaceFixture();
    },
    createWorkItemRecord: async (_id, preset) => {
      assert.equal(preset.id, lostItem.id);
      insertCount += 1;
      stored.set(preset.id, lostItem);
      throw new Error("insert response lost");
    },
    fetchWorkItemRecord: async (id) => {
      if (lookupFails) throw new Error("lookup offline");
      return { documentId, item: stored.get(id) };
    },
    deleteWorkItemRecord: async (id) => {
      deleteCount += 1;
      if (deleteCount === 1) await deleting.promise;
      stored.delete(id);
    },
    updateWorkItemRecord: async () => {},
    countDocumentItems: async () => stored.size,
  });
  await render().refresh();
  const data = render();
  const comparison = comparisonFixture(data);

  const addFailure = assert.rejects(data.addWorkItem(documentId, { id: lostItem.id }), /insert response lost/);
  const deleteFailure = assert.rejects(data.removeWorkItem(documentId, itemId), /delete offline/);
  data.updateWorkItem(comparisonId, comparisonItemId, { unitPrice: 275 });
  deleting.reject(new Error("delete offline"));
  await Promise.all([addFailure, deleteFailure]);
  assert.equal(loadCount, 1);
  assert.equal(render().getDocumentDetail(comparisonId).items[0].unitPrice, 275);
  assert.deepEqual(render().getDocumentDetail(documentId).items.map(({ id }) => id), [itemId]);

  await assert.rejects(data.duplicateDocument(documentId), /Before.*insert response lost.*Coba lagi/);
  comparison.clickExport();
  await settledTurn();
  assert.deepEqual(comparison.downloads, []);
  assert.match(comparison.errors[0][1].description, /Before.*Coba lagi/);
  assert.deepEqual(copies, []);

  await assert.rejects(data.retryDocumentSave(documentId), /lookup offline/);
  assert.equal(deleteCount, 2);
  assert.equal(insertCount, 1);
  assert.deepEqual(render().getDocumentDetail(documentId).items, []);

  lookupFails = false;
  const retry = data.retryDocumentSave(documentId);
  const copy = data.duplicateDocument(documentId);
  comparison.clickExport();
  await Promise.all([retry, copy]);
  await settledTurn();

  assert.equal(render().getDocumentSaveState(documentId).phase, "saved");
  assert.equal(insertCount, 1);
  assert.equal(deleteCount, 2);
  assert.deepEqual(inserted[0].items.map(({ description }) => description), [lostItem.description]);
  assert.equal(comparison.downloads.length, 1);
  assert.equal(comparison.downloads[0].result.comparisonTotal, 275);
});

test("repeated delete and retry share one request and preserve the row until acknowledged", async () => {
  const retryDelete = deferred();
  let deletes = 0;
  const { render } = providerFixture(undefined, {
    deleteWorkItemRecord: () => {
      deletes += 1;
      return deletes === 1 ? Promise.reject(new Error("offline")) : retryDelete.promise;
    },
    updateWorkItemRecord: async () => {},
  });
  await render().refresh();
  const data = render();
  data.updateWorkItem(documentId, itemId, { unitPrice: 310 });
  await assert.rejects(data.removeWorkItem(documentId, itemId), /offline/);
  assert.equal(render().getDocumentDetail(documentId).items[0].unitPrice, 310);

  const retry = data.retryDocumentSave(documentId);
  const secondRetry = data.retryDocumentSave(documentId);
  const manualDelete = data.removeWorkItem(documentId, itemId);
  await settledTurn();
  assert.equal(deletes, 2);
  assert.equal(render().getDocumentDetail(documentId).items.length, 1);
  retryDelete.resolve();
  await Promise.all([retry, secondRetry, manualDelete]);
  assert.equal(deletes, 2);
  assert.deepEqual(render().getDocumentDetail(documentId).items, []);
});

test("updateWorkItem syncs DB-rounded values once acknowledged without clobbering newer edits", async () => {
  const first = deferred();
  const second = deferred();
  let call = 0;
  const { render } = providerFixture(undefined, {
    updateWorkItemRecord: () => {
      call += 1;
      return call === 1 ? first.promise : second.promise;
    },
  });
  await render().refresh();
  const data = render();

  data.updateWorkItem(documentId, itemId, { volume: 0.1234567 });
  // Nilai langsung dikuantisasi ke presisi numeric(18,6) DB sejak optimistic
  // update, jadi nominal sementara tidak pernah berbeda dari hasil Postgres.
  assert.equal(render().getDocumentDetail(documentId).items[0].volume, 0.123457);
  const flushing = data.flushDocumentWrites(documentId);
  await settledTurn();
  assert.equal(call, 1);

  // Newer edit arrives while the first write is still in flight.
  data.updateWorkItem(documentId, itemId, { volume: 2.3456789 });
  assert.equal(render().getDocumentDetail(documentId).items[0].volume, 2.345679);
  first.resolve({ ...item, volume: 0.123457 });
  await settledTurn();

  // Stale DB result must NOT overwrite the newer local edit.
  assert.equal(render().getDocumentDetail(documentId).items[0].volume, 2.345679);
  assert.equal(call, 2);

  // Final acknowledged DB-rounded row syncs cleanly into client state.
  second.resolve({ ...item, volume: 2.345679 });
  await flushing;
  assert.equal(render().getDocumentDetail(documentId).items[0].volume, 2.345679);
});

test("beforeunload warns when edits are pending or failed and clears once saved", async (t) => {
  const write = deferred();
  const { render, startLifecycle } = providerFixture(undefined, {
    updateWorkItemRecord: () => write.promise,
  });
  await render().refresh();
  const data = render();

  globalThis.window = new EventTarget();
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const stopLifecycle = startLifecycle();
  t.after(() => {
    stopLifecycle();
    delete globalThis.window;
    delete globalThis.document;
  });

  // Clean state: unload is not prevented.
  const cleanEvent = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(cleanEvent);
  assert.equal(cleanEvent.defaultPrevented, false);

  // Pending edit: unload is prevented.
  data.updateWorkItem(documentId, itemId, { unitPrice: 450 });
  const dirtyEvent = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(dirtyEvent);
  assert.equal(dirtyEvent.defaultPrevented, true);

  // Flush and resolve: unload is allowed again.
  const flushing = data.flushDocumentWrites(documentId);
  await settledTurn();
  write.resolve({ ...item, unitPrice: 450 });
  await flushing;

  const savedEvent = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(savedEvent);
  assert.equal(savedEvent.defaultPrevented, false);
});

test("H2 regression: getExportSnapshot flushes pending writes before returning export data", async () => {
  const write = deferred();
  const writes = [];
  const { render } = providerFixture(undefined, {
    updateWorkItemRecord: (id, patch) => {
      writes.push({ id, patch });
      return write.promise;
    },
  });
  await render().refresh();
  const data = render();

  data.updateWorkItem(documentId, itemId, { unitPrice: 250 });
  const exporting = data.getExportSnapshot(documentId);
  await settledTurn();
  assert.deepEqual(writes, [{ id: itemId, patch: { unitPrice: 250 } }]);

  write.resolve({ ...item, unitPrice: 250 });
  const detail = await exporting;
  assert.equal(detail?.items[0].unitPrice, 250);
  assert.equal(detail?.items.length, 1);
});

test("H2 regression: getExportSnapshot rejects with a clean error when a pending save fails", async () => {
  const write = deferred();
  const { render } = providerFixture(undefined, {
    updateWorkItemRecord: () => write.promise,
  });
  await render().refresh();
  const data = render();

  data.updateWorkItem(documentId, itemId, { unitPrice: 250 });
  const exporting = data.getExportSnapshot(documentId);
  await settledTurn();
  write.reject(new Error("offline"));
  await assert.rejects(exporting, /belum tersimpan.*offline/);
});

function detailFixture(overrides = {}) {
  return {
    ...source,
    number: "RAB-2026-001",
    projectName: "Project",
    client: "Klien",
    location: "Jakarta",
    total: 100,
    itemCount: 0,
    items: [],
    ...overrides,
  };
}

function pdfExportFixture(getExportSnapshot) {
  const downloads = [];
  const toasts = [];
  const load = sourceLoader({
    react: {
      useCallback: (callback) => callback,
      useState: (initial) => [
        typeof initial === "function" ? initial() : initial,
        () => {},
      ],
    },
    sonner: {
      toast: {
        error: (...args) => toasts.push(["error", ...args]),
        info: (...args) => toasts.push(["info", ...args]),
        success: (...args) => toasts.push(["success", ...args]),
      },
    },
    "@/components/providers/data-provider": {
      useData: () => ({ getExportSnapshot }),
    },
    "@/components/providers/auth-provider": {
      useAuth: () => ({
        user: { email: "user@example.com" },
        companyProfile: { name: "", address: "", phone: "", email: "", currency: "IDR" },
      }),
    },
    "@/lib/rab-pdf": {
      rabPdfFileName: () => "rab.pdf",
      downloadRabPdf: async (detail, options) => {
        downloads.push({ detail, options });
        return "rab.pdf";
      },
    },
  });
  const { useRabPdfExport } = load("hooks/use-rab-pdf-export.ts");
  // Test harness invokes the hook once outside a React render tree.
  // eslint-disable-next-line react-hooks/rules-of-hooks
  return { ...useRabPdfExport(), downloads, toasts };
}

test("H2 regression: PDF export cancels with error toast on flush failure and guards empty documents", async () => {
  const failed = pdfExportFixture(async () => {
    throw new Error("offline");
  });
  await failed.exportPdf(documentId);
  assert.equal(failed.downloads.length, 0);
  assert.equal(failed.toasts[0][0], "error");
  assert.equal(failed.toasts[0][1], "Perubahan belum tersimpan");
  assert.match(failed.toasts[0][2].description, /Ekspor dibatalkan\. offline/);

  const empty = pdfExportFixture(async () => detailFixture());
  await empty.exportPdf(documentId);
  assert.equal(empty.downloads.length, 0);
  assert.equal(empty.toasts[0][0], "info");
  assert.equal(empty.toasts[0][1], "Belum ada item pekerjaan");

  const validDetail = detailFixture({
    items: [item],
    itemCount: 1,
    total: 100,
  });
  const valid = pdfExportFixture(async () => validDetail);
  await valid.exportPdf(documentId);
  assert.equal(valid.downloads.length, 1);
  assert.equal(valid.downloads[0].detail, validDetail);
  assert.equal(valid.toasts[0][0], "success");
});

function excelExportFixture(getExportSnapshot) {
  const downloads = [];
  const toasts = [];
  const load = sourceLoader({
    react: {
      useState: (initial) => [
        typeof initial === "function" ? initial() : initial,
        () => {},
      ],
    },
    sonner: {
      toast: {
        error: (...args) => toasts.push(["error", ...args]),
        info: (...args) => toasts.push(["info", ...args]),
        success: (...args) => toasts.push(["success", ...args]),
      },
    },
    "@/components/providers/data-provider": {
      useData: () => ({ getExportSnapshot }),
    },
    "@/components/providers/auth-provider": {
      useAuth: () => ({
        companyProfile: { name: "", address: "", phone: "", email: "", currency: "IDR" },
      }),
    },
    "@/components/ui/button": { Button: "button" },
    "@/lib/rab-excel": {
      rabExcelFileName: () => "rab.xlsx",
      downloadRabExcel: async (detail, profile) => {
        downloads.push({ detail, profile });
        return "rab.xlsx";
      },
    },
  });
  const { ExportExcelButton } = load("components/rab/export-excel-button.tsx");
  const element = ExportExcelButton({ documentId });
  return { click: element.props.onClick, downloads, toasts };
}

test("H2 regression: Excel export uses flushed snapshot, error toast on flush failure, and empty-item guard", async () => {
  const failed = excelExportFixture(async () => {
    throw new Error("offline");
  });
  failed.click();
  await settledTurn();
  assert.equal(failed.downloads.length, 0);
  assert.equal(failed.toasts[0][0], "error");
  assert.equal(failed.toasts[0][1], "Perubahan belum tersimpan");
  assert.match(failed.toasts[0][2].description, /Ekspor dibatalkan\. offline/);

  const empty = excelExportFixture(async () => detailFixture());
  empty.click();
  await settledTurn();
  assert.equal(empty.downloads.length, 0);
  assert.equal(empty.toasts[0][0], "info");
  assert.equal(empty.toasts[0][1], "Belum ada item pekerjaan");

  const validDetail = detailFixture({ items: [item], itemCount: 1, total: 100 });
  const valid = excelExportFixture(async () => validDetail);
  valid.click();
  await settledTurn();
  assert.equal(valid.downloads.length, 1);
  assert.equal(valid.downloads[0].detail, validDetail);
  assert.equal(valid.toasts[0][0], "success");
});

test("L7 regression: importDocument reports rollback failure with partial document identity", async () => {
  const { render } = providerFixture(undefined, {
    createDocumentRecord: async (input) => ({
      id: "new-doc",
      number: "RAB-2026-PARTIAL",
      title: input.title,
      projectId: input.projectId,
      date: input.date,
      createdAt: "2026-11-22T00:00:00Z",
      total: 0,
      itemCount: 0,
      projectName: "Project",
    }),
    insertWorkItemsRecord: async () => {
      throw new Error("insert gagal");
    },
    deleteDocumentRecord: async () => {
      throw new Error("rollback offline");
    },
  });
  await render().refresh();
  const data = render();

  await assert.rejects(
    data.importDocument({
      projectId: source.projectId,
      title: "RAB Parsial",
      date: "2026-11-22",
      items: [{ description: "A", volume: 1, unit: "m2", unitPrice: 1000 }],
    }),
    (error) => {
      assert.match(error.message, /insert gagal/);
      assert.match(error.message, /gagal dihapus otomatis/);
      assert.match(error.message, /rollback offline/);
      assert.match(error.message, /RAB-2026-PARTIAL/);
      assert.match(error.message, /RAB Parsial/);
      return true;
    },
  );
});

test("L7 regression: signedMoney renders sub-half-cent differences as zero without a plus sign", () => {
  const load = sourceLoader({
    react: {
      useState: (initial) => [initial, () => {}],
      useMemo: (compute) => compute(),
    },
    sonner: { toast: { error: () => {}, success: () => {} } },
    "@/components/providers/data-provider": { useData: () => ({}) },
    "@/components/ui/button": { Button: "button" },
    "@/components/ui/dialog": {
      Dialog: "dialog",
      DialogContent: "dialog-content",
      DialogDescription: "dialog-description",
      DialogFooter: "dialog-footer",
      DialogHeader: "dialog-header",
      DialogTitle: "dialog-title",
    },
    "@/components/ui/label": { Label: "label" },
    "@/components/ui/select": {
      Select: "select",
      SelectContent: "select-content",
      SelectItem: "select-item",
      SelectTrigger: "select-trigger",
      SelectValue: "select-value",
    },
    "@/lib/rab-compare-excel": { downloadComparisonExcel: async () => "x" },
  });
  const { signedMoney } = load("components/rab/compare-documents-dialog.tsx");

  assert.equal(signedMoney(0.004), "Rp 0");
  assert.equal(signedMoney(-0.004), "Rp 0");
  assert.equal(signedMoney(0), "Rp 0");
  assert.equal(signedMoney(0.01), "+Rp 0,01");
  assert.equal(signedMoney(-1000), "-Rp 1.000");
});

test("M8 regression: adding into a legacy document initializes sequential sortOrder around the insertion rank", async () => {
  const legacyItems = [
    { ...item, id: "leg-a", groupName: "Group A" },
    { ...item, id: "leg-b", groupName: "Group A" },
    { ...item, id: "leg-c", groupName: "Group B" },
  ];
  const patches = [];
  const { render } = providerFixture(undefined, {
    fetchWorkspace: async () => ({
      ...workspaceFixture(),
      items: { [documentId]: legacyItems, [comparisonId]: [] },
    }),
    updateWorkItemRecord: async (id, patch) => {
      patches.push({ id, patch });
      const existing = legacyItems.find((entry) => entry.id === id) ?? { ...item, id };
      return { ...existing, ...patch };
    },
    createWorkItemRecord: async (id, preset) => ({ ...item, ...preset, id: preset.id ?? "new" }),
  });
  await render().refresh();
  const data = render();

  const created = await data.addWorkItem(documentId, {
    description: "New",
    groupName: "Group A",
    sortOrder: 2,
  });
  assert.equal(created.sortOrder, 2);

  await data.flushDocumentWrites(documentId);
  assert.deepEqual(
    patches.map(({ id, patch }) => [id, patch.sortOrder]),
    [
      ["leg-a", 1],
      ["leg-b", 3],
      ["leg-c", 4],
    ],
  );

  const sortedIds = [...render().getDocumentDetail(documentId).items]
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map((entry) => entry.id);
  assert.deepEqual(sortedIds, ["leg-a", created.id, "leg-b", "leg-c"]);
});

test("C3 lazy load: ensureDocumentItems deduplicates concurrent fetches, caches items, and auto-loads on export/duplicate/compare", async () => {
  const pendingFetch = new Map();
  const fetchCalls = [];
  const { recomputeWorkspace } = sourceLoader({
    "./client": { getSupabaseClient: () => ({}) },
  })("lib/supabase/data.ts");

  const summaryWorkspace = recomputeWorkspace({
    projects: [{
      id: source.projectId,
      name: "Project",
      client: "",
      location: "",
      startDate: "",
      status: "active",
      createdAt: "2026-10-01T00:00:00Z",
      documentCount: 0,
      totalRab: 0,
    }],
    documents: [
      {
        ...source,
        number: "RAB-2026-AAA",
        projectName: "",
        total: 300,
        itemCount: 1,
        createdAt: "2026-10-02T00:00:00Z",
      },
      {
        ...comparisonDocument,
        number: "RAB-2026-BBB",
        projectName: "",
        total: 500,
        itemCount: 1,
        createdAt: "2026-10-01T00:00:00Z",
      },
    ],
    items: {},
  });

  // Summary totals and counts are preserved before any rab_items are loaded.
  assert.equal(summaryWorkspace.projects[0].totalRab, 800);
  assert.equal(summaryWorkspace.documents[0].total, 300);
  assert.equal(summaryWorkspace.documents[0].itemCount, 1);

  const { render, inserted } = providerFixture(undefined, {
    fetchWorkspace: async () => summaryWorkspace,
    recomputeWorkspace,
    countDocumentItems: async () => 1,
    createDocumentRecord: async (input) => ({
      ...input,
      id: "copy",
      number: "RAB-2026-COPY",
      projectName: "",
      total: 0,
      itemCount: 0,
      createdAt: "2026-10-03T00:00:00Z",
    }),
    fetchDocumentItems: (rabId) => {
      fetchCalls.push(rabId);
      const req = deferred();
      pendingFetch.set(rabId, req);
      return req.promise;
    },
  });

  await render().refresh();
  assert.equal(render().getDocumentItemsStatus(documentId), "idle");
  assert.equal(render().getDocumentItemsStatus(comparisonId), "idle");

  // Two concurrent calls coalesce into one fetchDocumentItems call.
  const firstCall = render().ensureDocumentItems(documentId);
  const secondCall = render().ensureDocumentItems(documentId);
  assert.equal(firstCall, secondCall);
  assert.deepEqual(fetchCalls, [documentId]);
  assert.equal(render().getDocumentItemsStatus(documentId), "loading");

  const doc1Items = [{ ...item, volume: 3, unitPrice: 100 }];
  pendingFetch.get(documentId).resolve(doc1Items);
  const [res1, res2] = await Promise.all([firstCall, secondCall]);
  assert.deepEqual(res1, doc1Items);
  assert.deepEqual(res2, doc1Items);
  assert.equal(render().getDocumentItemsStatus(documentId), "ready");

  // Subsequent ensureDocumentItems hits cache without another fetch.
  const cached = await render().ensureDocumentItems(documentId);
  assert.deepEqual(cached, doc1Items);
  assert.deepEqual(fetchCalls, [documentId]);

  // getExportSnapshot auto-loads an unloaded document (comparisonId).
  const exporting = render().getExportSnapshot(comparisonId);
  await settledTurn();
  assert.deepEqual(fetchCalls, [documentId, comparisonId]);
  const doc2Items = [{ ...item, id: comparisonItemId, volume: 5, unitPrice: 100 }];
  pendingFetch.get(comparisonId).resolve(doc2Items);
  const exportDetail = await exporting;
  assert.deepEqual(exportDetail.items, doc2Items);
  assert.equal(render().getDocumentItemsStatus(comparisonId), "ready");

  // Refresh resets cache so duplicateDocument and getComparisonSnapshot must
  // auto-load unloaded documents before reading/copying.
  await render().refresh();
  fetchCalls.length = 0;
  pendingFetch.clear();
  assert.equal(render().getDocumentItemsStatus(documentId), "idle");
  assert.equal(render().getDocumentItemsStatus(comparisonId), "idle");

  const duplicating = render().duplicateDocument(documentId);
  await settledTurn();
  assert.deepEqual(fetchCalls, [documentId]);
  pendingFetch.get(documentId).resolve(doc1Items);
  await duplicating;
  assert.deepEqual(inserted[0].items, [
    { description: item.description, volume: 3, unit: item.unit, unitPrice: 100 },
  ]);

  const comparing = render().getComparisonSnapshot(documentId, comparisonId);
  await settledTurn();
  // documentId is now cached; only comparisonId is fetched.
  assert.deepEqual(fetchCalls, [documentId, comparisonId]);
  pendingFetch.get(comparisonId).resolve(doc2Items);
  const [baseDetail, compDetail] = await comparing;
  assert.deepEqual(baseDetail.items, doc1Items);
  assert.deepEqual(compDetail.items, doc2Items);
});

test("C3 fallback: fetchWorkspace falls back safely when rab_document_summaries view is missing", async () => {
  const createdAt = "2026-10-01T00:00:00Z";
  const tablesQueried = [];
  const rows = {
    projects: [{ id: source.projectId, name: "Project", status: "active", created_at: createdAt }],
    rab_documents: [{
      id: documentId,
      project_id: source.projectId,
      title: source.title,
      date: source.date,
      created_at: createdAt,
    }],
    rab_items: [
      { rab_id: documentId, volume: 2, unit_price: 150 },
      { rab_id: documentId, volume: 3, unit_price: 200 },
    ],
  };

  const { fetchWorkspace } = sourceLoader({
    "./client": {
      getSupabaseClient: () => ({
        from(table) {
          tablesQueried.push(table);
          return {
            select() { return this; },
            order() { return this; },
            async range(from, to) {
              if (table === "rab_document_summaries") {
                return {
                  data: null,
                  error: { code: "PGRST205", message: "Could not find the table 'public.rab_document_summaries'" },
                };
              }
              return { data: rows[table].slice(from, to + 1), error: null };
            },
          };
        },
      }),
    },
  })("lib/supabase/data.ts");

  const workspace = await fetchWorkspace();
  assert.ok(tablesQueried.includes("rab_document_summaries"));
  assert.ok(tablesQueried.includes("rab_documents"));
  assert.equal(workspace.documents.length, 1);
  assert.equal(workspace.documents[0].itemCount, 2);
  assert.equal(workspace.documents[0].total, 900);
  assert.equal(workspace.projects[0].totalRab, 900);
  // Still lazy: full RabWorkItem collections are not populated.
  assert.deepEqual(workspace.items, {});
});

test("H9 O(1) delta update: updateWorkItem updates target totals accurately while preserving untouched document and project references", async () => {
  const { recomputeWorkspace } = sourceLoader({
    "./client": { getSupabaseClient: () => ({}) },
  })("lib/supabase/data.ts");

  const initial = recomputeWorkspace({
    projects: [
      {
        id: "p1",
        name: "Project 1",
        client: "",
        location: "",
        startDate: "",
        status: "active",
        createdAt: "2026-10-02T00:00:00Z",
        documentCount: 0,
        totalRab: 0,
      },
      {
        id: "p2",
        name: "Project 2",
        client: "",
        location: "",
        startDate: "",
        status: "active",
        createdAt: "2026-10-01T00:00:00Z",
        documentCount: 0,
        totalRab: 0,
      },
    ],
    documents: [
      {
        id: "doc-1",
        number: "RAB-2026-1",
        projectId: "p1",
        projectName: "",
        title: "Doc 1",
        date: "2026-10-01",
        total: 0,
        itemCount: 0,
        createdAt: "2026-10-03T00:00:00Z",
      },
      {
        id: "doc-2",
        number: "RAB-2026-2",
        projectId: "p1",
        projectName: "",
        title: "Doc 2",
        date: "2026-10-01",
        total: 400,
        itemCount: 2,
        createdAt: "2026-10-02T00:00:00Z",
      },
      {
        id: "doc-3",
        number: "RAB-2026-3",
        projectId: "p2",
        projectName: "",
        title: "Doc 3",
        date: "2026-10-01",
        total: 900,
        itemCount: 3,
        createdAt: "2026-10-01T00:00:00Z",
      },
    ],
    items: {
      "doc-1": [
        { id: "i1", description: "Item 1", volume: 2, unit: "m2", unitPrice: 100 },
        { id: "i2", description: "Item 2", volume: 1, unit: "m2", unitPrice: 50 },
      ],
    },
  });

  let recomputeCalls = 0;
  const { render } = providerFixture(undefined, {
    fetchWorkspace: async () => initial,
    recomputeWorkspace: (state) => {
      recomputeCalls += 1;
      return recomputeWorkspace(state);
    },
    updateWorkItemRecord: async () => null,
  });

  await render().refresh();
  const before = render();
  const doc1Before = before.getDocument("doc-1");
  const doc2Before = before.getDocument("doc-2");
  const doc3Before = before.getDocument("doc-3");
  const p1Before = before.getProject("p1");
  const p2Before = before.getProject("p2");

  assert.equal(doc1Before.total, 250);
  assert.equal(p1Before.totalRab, 650);
  assert.equal(p2Before.totalRab, 900);

  // Price/volume edit: updates ONLY doc-1 total & p1 totalRab without calling recomputeWorkspace.
  recomputeCalls = 0;
  before.updateWorkItem("doc-1", "i1", { volume: 3, unitPrice: 250 }); // 200 -> 750 (+550)
  const afterPrice = render();
  assert.equal(recomputeCalls, 0);
  assert.equal(afterPrice.getDocument("doc-1").total, 800);
  assert.equal(afterPrice.getProject("p1").totalRab, 1200);
  assert.equal(afterPrice.getProject("p2").totalRab, 900);

  // Untouched documents and projects keep exact object references!
  assert.strictEqual(afterPrice.getDocument("doc-2"), doc2Before);
  assert.strictEqual(afterPrice.getDocument("doc-3"), doc3Before);
  assert.strictEqual(afterPrice.getProject("p2"), p2Before);

  // Non-numeric edit (delta === 0): keeps documents and projects arrays completely untouched!
  const docsRefBefore = afterPrice.documents;
  const projectsRefBefore = afterPrice.projects;
  afterPrice.updateWorkItem("doc-1", "i1", { description: "Updated desc" });
  const afterDesc = render();
  assert.equal(recomputeCalls, 0);
  assert.strictEqual(afterDesc.documents, docsRefBefore);
  assert.strictEqual(afterDesc.projects, projectsRefBefore);
  assert.equal(afterDesc.getDocumentDetail("doc-1").items[0].description, "Updated desc");
});

test("H9 split SaveState: save phase transitions do not recreate DataProvider context value", async () => {
  const firstWrite = deferred();
  const retryWrite = deferred();
  let writeAttempt = 0;
  const { render, getStateUpdates, getSaveStateStore } = providerFixture(undefined, {
    updateWorkItemRecord: () => {
      writeAttempt += 1;
      return writeAttempt === 1 ? firstWrite.promise : retryWrite.promise;
    },
  });

  await render().refresh();
  const data = render();

  const observedPhases = [];
  const store = getSaveStateStore();
  assert.ok(store, "SaveStateStore should be provided inside DataProvider");
  const unsubscribe = store.subscribe(() => {
    observedPhases.push(store.get(documentId).phase);
  });

  // Trigger an edit -> queue enters "pending".
  data.updateWorkItem(documentId, itemId, { description: "Edited" });
  const ctxPending = render();
  assert.equal(ctxPending.getDocumentSaveState(documentId).phase, "pending");

  const updatesBeforeFlush = getStateUpdates();

  // Transition pending -> saving -> error without changing workspace state.
  const flushing = ctxPending.flushDocumentWrites(documentId);
  await settledTurn();
  assert.equal(ctxPending.getDocumentSaveState(documentId).phase, "saving");
  assert.strictEqual(render(), ctxPending);
  assert.equal(getStateUpdates(), updatesBeforeFlush);

  firstWrite.reject(new Error("offline"));
  await assert.rejects(flushing, /offline/);
  assert.equal(ctxPending.getDocumentSaveState(documentId).phase, "error");
  assert.strictEqual(render(), ctxPending);
  assert.equal(getStateUpdates(), updatesBeforeFlush);

  // Transition error -> saving -> saved (server returns matching item so no state change).
  const retrying = ctxPending.retryDocumentSave(documentId);
  await settledTurn();
  assert.equal(ctxPending.getDocumentSaveState(documentId).phase, "saving");
  assert.strictEqual(render(), ctxPending);

  retryWrite.resolve({ ...item, description: "Edited" });
  await retrying;
  assert.equal(ctxPending.getDocumentSaveState(documentId).phase, "saved");
  assert.strictEqual(render(), ctxPending);
  assert.equal(getStateUpdates(), updatesBeforeFlush);

  unsubscribe();
  assert.deepEqual(observedPhases, ["pending", "saving", "error", "saving", "saved"]);
});

test("Batch 6A: createGroupWithItem lazily loads, reindexes legacy sortOrder batch, and creates the first item", async () => {
  const legacyItems = [
    { ...item, id: "leg-a", groupName: "G" },
    { ...item, id: "leg-b", groupName: "G" },
    { ...item, id: "leg-c", groupName: "H" },
  ];
  const order = [];
  const structureWrites = [];
  const presets = [];
  const fetchCalls = [];
  const { render } = providerFixture(undefined, {
    fetchWorkspace: async () => ({ ...workspaceFixture(), items: {} }),
    fetchDocumentItems: async (rabId) => {
      fetchCalls.push(rabId);
      return legacyItems;
    },
    updateWorkItemsStructureRecord: async (updates) => {
      order.push("structure");
      structureWrites.push(updates);
    },
    createWorkItemRecord: async (rabId, preset) => {
      order.push("create");
      presets.push({ rabId, preset });
      return { ...item, ...preset };
    },
  });
  await render().refresh();
  assert.equal(render().getDocumentItemsStatus(documentId), "idle");

  const created = await render().createGroupWithItem(documentId, {
    groupName: "G",
    subgroupName: "S2",
    anchorItemId: "leg-a",
  });

  assert.deepEqual(fetchCalls, [documentId]);
  assert.deepEqual(order, ["structure", "create"]);
  assert.deepEqual(structureWrites, [[
    { id: "leg-a", patch: { sortOrder: 1 } },
    { id: "leg-b", patch: { sortOrder: 2 } },
    { id: "leg-c", patch: { sortOrder: 4 } },
  ]]);
  assert.equal(presets.length, 1);
  assert.equal(presets[0].rabId, documentId);
  assert.deepEqual(
    {
      groupName: presets[0].preset.groupName,
      subgroupName: presets[0].preset.subgroupName,
      itemGroupName: presets[0].preset.itemGroupName,
      sortOrder: presets[0].preset.sortOrder,
    },
    { groupName: "G", subgroupName: "S2", itemGroupName: null, sortOrder: 3 },
  );
  assert.ok(presets[0].preset.id);
  assert.equal(created.id, presets[0].preset.id);
  assert.equal(render().getDocumentItemsStatus(documentId), "ready");
  const latest = render();
  assert.deepEqual(
    [...latest.getDocumentDetail(documentId).items]
      .sort((a, b) => a.sortOrder - b.sortOrder)
      .map((entry) => entry.id),
    ["leg-a", "leg-b", created.id, "leg-c"],
  );
  assert.equal(latest.getDocumentSaveState(documentId).phase, "saved");
});

test("Batch 6A: renameGroup lazily loads, flushes pending item edits before structural writes, and keeps cache/save state", async () => {
  const grouped = [
    { ...item, id: "a", groupName: "G", sortOrder: 1 },
    { ...item, id: "h", groupName: "H", sortOrder: 2 },
    { ...item, id: "c", groupName: "G", sortOrder: 3 },
    { ...item, id: "d", groupName: "G", sortOrder: 4 },
  ];
  const fetchCalls = [];
  const structureWrites = [];
  const itemWrites = [];
  const itemWrite = deferred();
  const { render } = providerFixture(undefined, {
    fetchWorkspace: async () => ({ ...workspaceFixture(), items: {} }),
    fetchDocumentItems: async (rabId) => {
      fetchCalls.push(rabId);
      return grouped;
    },
    updateWorkItemRecord: (id, patch) => {
      itemWrites.push({ id, patch });
      return itemWrite.promise;
    },
    updateWorkItemsStructureRecord: async (updates) => {
      structureWrites.push(updates);
    },
  });
  await render().refresh();

  // Aksi pertama memuat item secara malas lalu mengganti nama blok GROUP kedua (c,d).
  await render().renameGroup(
    documentId,
    { level: "group", groupName: "G" },
    "G2",
    "c",
  );
  assert.deepEqual(fetchCalls, [documentId]);
  assert.deepEqual(structureWrites, [[
    { id: "c", patch: { groupName: "G2" } },
    { id: "d", patch: { groupName: "G2" } },
  ]]);
  assert.equal(render().getDocumentItemsStatus(documentId), "ready");

  // Ada edit tertunda: rename baru menunggu flush tulis item dulu.
  render().updateWorkItem(documentId, "a", { description: "Edited" });
  assert.equal(render().getDocumentSaveState(documentId).phase, "pending");
  const renaming = render().renameGroup(
    documentId,
    { level: "group", groupName: "G" },
    "G Baru",
    "a",
  );
  await settledTurn();
  assert.deepEqual(itemWrites, [
    { id: "a", patch: { description: "Edited" } },
  ]);
  assert.equal(structureWrites.length, 1);
  assert.equal(render().getDocumentSaveState(documentId).phase, "saving");

  itemWrite.resolve({ ...grouped[0], description: "Edited" });
  await renaming;
  assert.deepEqual(structureWrites[1], [
    { id: "a", patch: { groupName: "G Baru" } },
  ]);
  assert.deepEqual(fetchCalls, [documentId]);
  const latest = render();
  assert.equal(latest.getDocumentSaveState(documentId).phase, "saved");
  const renamed = latest
    .getDocumentDetail(documentId)
    .items.find((entry) => entry.id === "a");
  assert.equal(renamed.groupName, "G Baru");
  assert.equal(renamed.description, "Edited");
});

test("Batch 6A: moveItemToGroup moves item across groups and clears labels when moved to ungrouped", async () => {
  const initialItems = [
    { ...item, id: "a", groupName: "G", sortOrder: 1 },
    { ...item, id: "b", groupName: "G", sortOrder: 2 },
    { ...item, id: "c", groupName: "H", sortOrder: 3 },
    { ...item, id: "d", groupName: "H", sortOrder: 4 },
  ];
  const structureWrites = [];
  const { render } = providerFixture(undefined, {
    fetchWorkspace: async () => ({
      ...workspaceFixture(),
      items: { [documentId]: initialItems },
    }),
    updateWorkItemsStructureRecord: async (updates) => {
      structureWrites.push(updates);
    },
  });
  await render().refresh();
  const data = render();

  await data.moveItemToGroup(documentId, "c", { groupName: "G" });
  assert.deepEqual(structureWrites[0], [
    {
      id: "c",
      patch: { groupName: "G", subgroupName: null, itemGroupName: null },
    },
  ]);
  let latest = render();
  let items = latest.getDocumentDetail(documentId).items;
  const movedToG = items.find((entry) => entry.id === "c");
  assert.equal(movedToG.groupName, "G");
  assert.equal("subgroupName" in movedToG, false);
  assert.deepEqual(
    [...items].sort((a, b) => a.sortOrder - b.sortOrder).map((entry) => entry.id),
    ["a", "b", "c", "d"],
  );

  await latest.moveItemToGroup(documentId, "a", {
    groupName: null,
    subgroupName: null,
    itemGroupName: null,
  });
  assert.deepEqual(structureWrites[1], [
    { id: "b", patch: { sortOrder: 1 } },
    { id: "c", patch: { sortOrder: 2 } },
    { id: "d", patch: { sortOrder: 3 } },
    {
      id: "a",
      patch: {
        groupName: null,
        subgroupName: null,
        itemGroupName: null,
        sortOrder: 4,
      },
    },
  ]);
  latest = render();
  items = latest.getDocumentDetail(documentId).items;
  const ungrouped = items.find((entry) => entry.id === "a");
  assert.equal("groupName" in ungrouped, false);
  assert.equal("subgroupName" in ungrouped, false);
  assert.equal("itemGroupName" in ungrouped, false);
  assert.deepEqual(
    [...items].sort((a, b) => a.sortOrder - b.sortOrder).map((entry) => entry.id),
    ["b", "c", "d", "a"],
  );
});

test("Batch 6A: reorderItem initializes legacy sortOrder batch, swaps numeric neighbors, and preserves lazy cache/save state", async () => {
  const legacyItems = [
    { ...item, id: "a", groupName: "G" },
    { ...item, id: "b", groupName: "G" },
    { ...item, id: "c", groupName: "G" },
  ];
  const fetchCalls = [];
  const structureWrites = [];
  const { render } = providerFixture(undefined, {
    fetchWorkspace: async () => ({ ...workspaceFixture(), items: {} }),
    fetchDocumentItems: async (rabId) => {
      fetchCalls.push(rabId);
      return legacyItems;
    },
    updateWorkItemsStructureRecord: async (updates) => {
      structureWrites.push(updates);
    },
  });
  await render().refresh();

  await render().reorderItem(documentId, "b", "up");
  assert.deepEqual(fetchCalls, [documentId]);
  assert.deepEqual(structureWrites[0], [
    { id: "b", patch: { sortOrder: 1 } },
    { id: "a", patch: { sortOrder: 2 } },
    { id: "c", patch: { sortOrder: 3 } },
  ]);
  let latest = render();
  assert.equal(latest.getDocumentItemsStatus(documentId), "ready");
  assert.deepEqual(
    [...latest.getDocumentDetail(documentId).items]
      .sort((a, b) => a.sortOrder - b.sortOrder)
      .map((entry) => entry.id),
    ["b", "a", "c"],
  );
  assert.equal(latest.getDocumentSaveState(documentId).phase, "saved");

  // Dokumen kini bernomor urut; swap berikut hanya mengirim dua item.
  await latest.reorderItem(documentId, "a", "up");
  assert.deepEqual(structureWrites[1], [
    { id: "a", patch: { sortOrder: 1 } },
    { id: "b", patch: { sortOrder: 2 } },
  ]);
  latest = render();
  assert.deepEqual(fetchCalls, [documentId]);
  assert.deepEqual(
    [...latest.getDocumentDetail(documentId).items]
      .sort((a, b) => a.sortOrder - b.sortOrder)
      .map((entry) => entry.id),
    ["a", "b", "c"],
  );
  assert.equal(latest.getDocumentSaveState(documentId).phase, "saved");
});
