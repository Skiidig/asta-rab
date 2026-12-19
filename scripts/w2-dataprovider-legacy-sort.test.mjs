/**
 * Wave 2 / W2-3 tests: mixed legacy (null/undefined/NaN) + numeric
 * sortOrder handling in `buildAddItemPlacement` (src/lib/rab-hierarchy.ts)
 * and `DataProvider.addWorkItem` (src/components/providers/data-provider.tsx),
 * plus dynamic-import Excel/PDF export handlers.
 *
 * Run:
 *   node --test scripts/w2-dataprovider-legacy-sort.test.mjs scripts/autosave.test.mjs
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

// Same transpile-only loader approach as scripts/autosave.test.mjs: mocks are
// returned for exact import specifiers, `@/...` resolves into src/, anything
// else falls through to the real Node require (react/jsx-runtime included).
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

const settledTurn = () => new Promise((done) => setImmediate(done));

function workItem(id, overrides = {}) {
  return {
    id,
    description: `Item ${id}`,
    volume: 1,
    unit: "m2",
    unitPrice: 100,
    ...overrides,
  };
}

/** Apply a 1-based insertion rank the way DataProvider reindexing does. */
function applyRankReindex(items, rank) {
  const updates = new Map();
  const ordered = hierarchy.sortWorkItems(items);
  ordered.forEach((entry, index) => {
    const position = index + 1;
    updates.set(entry.id, position < rank ? position : position + 1);
  });
  return items.map((entry) =>
    updates.has(entry.id) ? { ...entry, sortOrder: updates.get(entry.id) } : entry,
  );
}

const hierarchy = sourceLoader()("lib/rab-hierarchy.ts");

function orderIds(items) {
  return hierarchy.sortWorkItems(items).map((entry) => entry.id);
}

function itemIdsInDisplayRows(items) {
  return hierarchy
    .buildDisplayRows(items)
    .filter((row) => row.kind === "item")
    .map((row) => row.item.id);
}

/* -------------------------------------------------------------------------- */
/*  buildAddItemPlacement: mixed legacy + numeric documents                   */
/* -------------------------------------------------------------------------- */

test("buildAddItemPlacement: mixed anchored block without finite sorts returns insertion rank, not global max+1", () => {
  // Sorted display order is [c(5), a, b]: the legacy G block (a, b) is the
  // tail, so global max+1 (=6) would sort before a/b and land outside G.
  const mixed = [
    workItem("a", { groupName: "G" }),
    workItem("b", { groupName: "G" }),
    workItem("c", { groupName: "H", sortOrder: 5 }),
  ];
  const placement = hierarchy.buildAddItemPlacement(mixed, {
    groupName: "G",
    anchorItemId: "a",
  });

  assert.equal(placement.groupName, "G");
  // Rank: after b in display order (index 2) -> 1-based rank 4.
  assert.equal(placement.sortOrder, 4);
  assert.equal(placement.needsSortReindex, true);

  const reindexed = applyRankReindex(mixed, placement.sortOrder);
  const withNew = [...reindexed, workItem("new", placement)];
  assert.deepEqual(orderIds(withNew), ["c", "a", "b", "new"]);
  assert.deepEqual(itemIdsInDisplayRows(withNew), ["c", "a", "b", "new"]);
  // The new item renders inside the G block (after a and b, under heading G).
  const rows = hierarchy.buildDisplayRows(withNew);
  const newRowIndex = rows.findIndex(
    (row) => row.kind === "item" && row.item.id === "new",
  );
  const gHeadingIndex = rows.findIndex(
    (row) => row.kind === "heading" && row.label === "G",
  );
  assert.ok(gHeadingIndex > 0 && newRowIndex > gHeadingIndex);
});

test("buildAddItemPlacement: mixed non-anchored scope without finite sorts returns rank after the last scoped item", () => {
  const mixed = [
    workItem("x", { groupName: "H", sortOrder: 10 }),
    workItem("a", { groupName: "G" }),
    workItem("b", { groupName: "G" }),
    workItem("d", { groupName: "H" }),
  ];
  // Display order: [x(10), a, b, d]. G scope is [a, b]; insert after b.
  const placement = hierarchy.buildAddItemPlacement(mixed, { groupName: "G" });
  assert.equal(placement.sortOrder, 4);
  assert.equal(placement.needsSortReindex, true);

  const withNew = [
    ...applyRankReindex(mixed, placement.sortOrder),
    workItem("new", placement),
  ];
  assert.deepEqual(orderIds(withNew), ["x", "a", "b", "new", "d"]);
});

test("buildAddItemPlacement: mixed no-context append inherits the legacy tail scope as a rank", () => {
  const mixed = [
    workItem("c", { groupName: "H", sortOrder: 5 }),
    workItem("a", { groupName: "G" }),
    workItem("b", { groupName: "G" }),
  ];
  const placement = hierarchy.buildAddItemPlacement(mixed);
  assert.equal(placement.groupName, "G");
  assert.equal(placement.sortOrder, 4);
  assert.equal(placement.needsSortReindex, true);
});

test("buildAddItemPlacement: all-NaN documents are legacy (rank mid-document, null at end, never NaN)", () => {
  const nanDoc = [
    workItem("a", { groupName: "G", sortOrder: Number.NaN }),
    workItem("b", { groupName: "G", sortOrder: Number.NaN }),
    workItem("c", { groupName: "H", sortOrder: Number.NaN }),
  ];
  const anchored = hierarchy.buildAddItemPlacement(nanDoc, {
    groupName: "G",
    anchorItemId: "a",
  });
  assert.equal(anchored.sortOrder, 3);
  assert.equal(anchored.needsSortReindex, true);
  assert.ok(Number.isFinite(anchored.sortOrder));

  const atEnd = hierarchy.buildAddItemPlacement(nanDoc, {
    groupName: "H",
    anchorItemId: "c",
  });
  assert.equal(atEnd.sortOrder, null);
  assert.equal("needsSortReindex" in atEnd, false);
  assert.equal(hierarchy.buildAddItemPlacement(nanDoc).sortOrder, null);
});

test("buildAddItemPlacement: fully legacy and fully numeric placements keep their existing contracts", () => {
  const legacy = [
    workItem("a", { groupName: "G", subgroupName: "S1" }),
    workItem("b", { groupName: "G", subgroupName: "S1" }),
    workItem("c", { groupName: "G", subgroupName: "S2" }),
  ];
  const legacyMid = hierarchy.buildAddItemPlacement(legacy, {
    groupName: "G",
    subgroupName: "S1",
  });
  assert.equal(legacyMid.sortOrder, 3);
  assert.equal(legacyMid.needsSortReindex, true);
  assert.equal(hierarchy.buildAddItemPlacement(legacy).sortOrder, null);

  const numeric = [
    workItem("a", { groupName: "G", sortOrder: 1 }),
    workItem("b", { groupName: "H", sortOrder: 2 }),
  ];
  const tight = hierarchy.buildAddItemPlacement(numeric, {
    groupName: "G",
    anchorItemId: "a",
  });
  assert.equal(tight.sortOrder, 1);
  assert.equal("needsSortReindex" in tight, false);
});

/* -------------------------------------------------------------------------- */
/*  DataProvider.addWorkItem reindexing                                       */
/* -------------------------------------------------------------------------- */

const documentId = "source";
const projectId = "project-1";

function providerFixture(initialItems) {
  // Minimal hook harness (same approach as scripts/autosave.test.mjs) that
  // invokes the real DataProvider's context actions without React/DOM.
  const slots = [];
  const effects = [];
  let cursor = 0;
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
      slots[slot] = typeof next === "function" ? next(slots[slot]) : next;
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

  const patches = [];
  const creates = [];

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
    "@/components/providers/auth-provider": {
      useAuth: () => ({ status: "authenticated", user: { id: "user-1" } }),
    },
    "@/lib/legacy-migration": { getLegacyMigrationSummary: () => null },
    "@/lib/supabase/migrate": {},
    "@/lib/supabase/data": {
      EMPTY_WORKSPACE: { documents: [], items: {}, projects: [] },
      fetchWorkspace: async () => ({
        documents: [
          { id: documentId, projectId, title: "Doc", date: "2026-10-01" },
        ],
        projects: [{ id: projectId }],
        items: { [documentId]: initialItems },
      }),
      fetchDocumentItems: async () => initialItems,
      recomputeWorkspace: (state) => state,
      updateDocumentRecord: async () => {},
      updateWorkItemsStructureRecord: async () => {},
      countDocumentItems: async () => initialItems.length,
      createDocumentRecord: async (input) => ({ ...input, id: "copy" }),
      createProjectRecord: async (input) => ({ ...input, id: "project-new" }),
      updateProjectRecord: async () => {},
      deleteProjectRecord: async () => {},
      deleteDocumentRecord: async () => {},
      insertWorkItemsRecord: async (_id, items) => items,
      fetchWorkItemRecord: async () => null,
      deleteWorkItemRecord: async () => {},
      updateWorkItemRecord: async (id, patch) => {
        patches.push({ id, patch });
        const existing = initialItems.find((entry) => entry.id === id);
        return { ...workItem(id), ...existing, ...patch, id };
      },
      createWorkItemRecord: async (_id, preset) => {
        creates.push(preset);
        return {
          ...workItem(preset.id ?? "created"),
          ...preset,
          id: preset.id ?? "created",
        };
      },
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

  return { render, patches, creates };
}

test("DataProvider.addWorkItem: mixed document reindexes 1..n around the insertion rank inside the legacy block", async () => {
  const initialItems = [
    workItem("a", { groupName: "G" }),
    workItem("b", { groupName: "G" }),
    workItem("c", { groupName: "H", sortOrder: 5 }),
  ];
  const { render, patches, creates } = providerFixture(initialItems);
  await render().refresh();

  const placement = hierarchy.buildAddItemPlacement(initialItems, {
    groupName: "G",
    anchorItemId: "a",
  });
  const created = await render().addWorkItem(documentId, {
    ...placement,
    description: "New",
  });
  await render().flushDocumentWrites(documentId);

  assert.equal(created.sortOrder, 4);
  assert.equal(created.groupName, "G");
  // The rank flag is provider-internal signaling only.
  assert.equal("needsSortReindex" in created, false);
  assert.equal("needsSortReindex" in creates[0], false);

  // Every prior item is renumbered 1..n in display order ([c, a, b] -> 1,2,3),
  // leaving the new item at rank 4 inside the G block.
  const bySort = [...patches].sort((x, y) => x.patch.sortOrder - y.patch.sortOrder);
  assert.deepEqual(
    bySort.map(({ id, patch }) => [id, patch.sortOrder]),
    [["c", 1], ["a", 2], ["b", 3]],
  );

  const finalItems = render().getDocumentDetail(documentId).items;
  assert.deepEqual(orderIds(finalItems), ["c", "a", "b", created.id]);
  assert.deepEqual(itemIdsInDisplayRows(finalItems), ["c", "a", "b", created.id]);
  assert.ok(finalItems.every((entry) => Number.isFinite(entry.sortOrder)));
});

test("DataProvider.addWorkItem: all-NaN sortOrder is legacy and reindexes around the requested rank", async () => {
  const initialItems = [
    workItem("leg-a", { groupName: "G", sortOrder: Number.NaN }),
    workItem("leg-b", { groupName: "G", sortOrder: Number.NaN }),
    workItem("leg-c", { groupName: "G", sortOrder: Number.NaN }),
  ];
  const { render, patches } = providerFixture(initialItems);
  await render().refresh();

  const created = await render().addWorkItem(documentId, {
    description: "New",
    groupName: "Group A",
    sortOrder: 2,
  });
  await render().flushDocumentWrites(documentId);

  assert.equal(created.sortOrder, 2);
  const bySort = [...patches].sort((x, y) => x.patch.sortOrder - y.patch.sortOrder);
  assert.deepEqual(
    bySort.map(({ id, patch }) => [id, patch.sortOrder]),
    [["leg-a", 1], ["leg-b", 3], ["leg-c", 4]],
  );
  const finalItems = render().getDocumentDetail(documentId).items;
  assert.deepEqual(orderIds(finalItems), ["leg-a", created.id, "leg-b", "leg-c"]);
});

test("DataProvider.addWorkItem: fully numeric documents are not reindexed", async () => {
  const initialItems = [workItem("a", { groupName: "G", sortOrder: 10 })];
  const { render, patches } = providerFixture(initialItems);
  await render().refresh();

  const placement = hierarchy.buildAddItemPlacement(initialItems, {
    groupName: "G",
    anchorItemId: "a",
  });
  assert.equal(placement.sortOrder, 11);
  assert.equal("needsSortReindex" in placement, false);

  const created = await render().addWorkItem(documentId, {
    ...placement,
    description: "New",
  });
  await render().flushDocumentWrites(documentId);

  assert.equal(created.sortOrder, 11);
  assert.deepEqual(patches, []);
});

/* -------------------------------------------------------------------------- */
/*  Dynamic export handlers (Excel button + PDF hook)                         */
/* -------------------------------------------------------------------------- */

const exportSource = {
  id: documentId,
  projectId,
  title: "Doc",
  date: "2026-10-01",
  number: "RAB-2026-001",
  projectName: "Project",
  client: "Klien",
  location: "Jakarta",
  total: 100,
  itemCount: 1,
};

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
  // eslint-disable-next-line react-hooks/rules-of-hooks
  return { ...useRabPdfExport(), downloads, toasts };
}

test("dynamic Excel export: valid snapshot downloads once, flush failure and empty docs never reach the adapter", async () => {
  const validDetail = { ...exportSource, items: [workItem("i1")] };
  const valid = excelExportFixture(async () => validDetail);
  valid.click();
  await settledTurn();
  await settledTurn();
  assert.equal(valid.downloads.length, 1);
  assert.equal(valid.downloads[0].detail, validDetail);
  assert.equal(valid.toasts[0][0], "success");

  const failed = excelExportFixture(async () => {
    throw new Error("offline");
  });
  failed.click();
  await settledTurn();
  assert.equal(failed.downloads.length, 0);
  assert.equal(failed.toasts[0][1], "Perubahan belum tersimpan");

  const empty = excelExportFixture(async () => ({ ...exportSource, items: [] }));
  empty.click();
  await settledTurn();
  assert.equal(empty.downloads.length, 0);
  assert.equal(empty.toasts[0][0], "info");
});

test("dynamic PDF export: valid snapshot downloads once, flush failure never reaches the adapter", async () => {
  const validDetail = { ...exportSource, items: [workItem("i1")] };
  const valid = pdfExportFixture(async () => validDetail);
  await valid.exportPdf(documentId);
  assert.equal(valid.downloads.length, 1);
  assert.equal(valid.downloads[0].detail, validDetail);
  assert.equal(valid.toasts[0][0], "success");

  const failed = pdfExportFixture(async () => {
    throw new Error("offline");
  });
  await failed.exportPdf(documentId);
  assert.equal(failed.downloads.length, 0);
  assert.equal(failed.toasts[0][1], "Perubahan belum tersimpan");
});

/* -------------------------------------------------------------------------- */
/*  Bundle-boundary source contracts                                          */
/* -------------------------------------------------------------------------- */

test("bundle boundaries: DataProvider only in (app) layout, cold dialogs dynamic+gated, adapters imported inside handlers", () => {
  const read = (relative) =>
    readFileSync(new URL(`../${relative}`, import.meta.url), "utf8");

  const rootLayout = read("src/app/layout.tsx");
  assert.ok(!rootLayout.includes("DataProvider"));
  assert.ok(rootLayout.includes("AuthProvider"));
  assert.ok(rootLayout.includes("ThemeProvider"));

  const appLayout = read("src/app/(app)/layout.tsx");
  assert.ok(appLayout.includes("<DataProvider>"));
  assert.ok(appLayout.includes("<HeaderOverrideProvider>"));
  assert.ok(appLayout.includes("<ProtectedShell>"));

  const rabView = read("src/components/rab/rab-view.tsx");
  assert.match(rabView, /import dynamic from "next\/dynamic"/);
  assert.match(rabView, /import\("@\/components\/rab\/import-excel-dialog"\)/);
  assert.match(rabView, /\{importOpen \? \(/);

  const rabEditor = read("src/components/rab/editor/rab-editor.tsx");
  assert.match(rabEditor, /import\("@\/components\/rab\/compare-documents-dialog"\)/);
  assert.match(rabEditor, /import\("@\/components\/rab\/duplicate-document-dialog"\)/);
  assert.match(rabEditor, /\{compareOpen \? \(/);
  assert.match(rabEditor, /\{duplicateOpen \? \(/);
  assert.match(rabEditor, /\{pickerOpen \? \(/);
  assert.match(rabEditor, /\{ahspPickerOpen \? \(/);

  const excelButton = read("src/components/rab/export-excel-button.tsx");
  assert.ok(!/from "@\/lib\/rab-excel"/.test(excelButton));
  assert.match(excelButton, /await import\(\s*"@\/lib\/rab-excel"/);

  const pdfHook = read("src/hooks/use-rab-pdf-export.ts");
  assert.ok(!/from "@\/lib\/rab-pdf"/.test(pdfHook));
  assert.match(pdfHook, /await import\("@\/lib\/rab-pdf"\)/);
});
