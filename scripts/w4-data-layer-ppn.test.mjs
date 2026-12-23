import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

// W4-2 — Batch 6B data layer: backward-compatible PPN + AHSP overhead.
// 100% isolated: Supabase client and provider I/O are fakes; no network calls.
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

const calc = sourceLoader()("lib/rab-calc.ts");

/** Fake Supabase client: fluent, thenable builder recording every call. */
function createFakeSupabase(handler) {
  const calls = [];
  function from(table) {
    const call = {
      table,
      op: "select",
      payload: undefined,
      selectCols: undefined,
      filters: {},
      range: null,
      single: null,
    };
    const builder = {
      select(cols) {
        call.selectCols = cols;
        return builder;
      },
      insert(payload) {
        call.op = "insert";
        call.payload = payload;
        return builder;
      },
      update(payload) {
        call.op = "update";
        call.payload = payload;
        return builder;
      },
      delete() {
        call.op = "delete";
        return builder;
      },
      eq(col, val) {
        call.filters[col] = val;
        return builder;
      },
      order() {
        return builder;
      },
      range(fromArg, toArg) {
        call.range = [fromArg, toArg];
        return builder;
      },
      single() {
        call.single = "single";
        return builder;
      },
      maybeSingle() {
        call.single = "maybeSingle";
        return builder;
      },
      then(onFulfilled, onRejected) {
        calls.push(call);
        return Promise.resolve()
          .then(() => handler(call))
          .then(onFulfilled, onRejected);
      },
    };
    return builder;
  }
  return { client: { from }, calls };
}

const unusedClient = {
  from() {
    throw new Error("unused client must not be called");
  },
};

function loadData(client) {
  return sourceLoader({
    "./client": { getSupabaseClient: () => client },
  })("lib/supabase/data.ts");
}

function loadAhsp(client = unusedClient) {
  return sourceLoader({
    "./client": { getSupabaseClient: () => client },
  })("lib/supabase/ahsp.ts");
}

const pureData = () => loadData(unusedClient);

const DOC_ID = "abcdef12-3456-7890-abcd-ef1234567890";
const LEGACY_DOCUMENT_KEYS = [
  "createdAt",
  "date",
  "id",
  "itemCount",
  "number",
  "projectId",
  "projectName",
  "title",
  "total",
].sort();

function documentRow(overrides = {}) {
  return {
    id: DOC_ID,
    project_id: "p1",
    title: "Dokumen A",
    date: "2026-02-01",
    created_at: "2026-01-02T00:00:00Z",
    ...overrides,
  };
}

function projectRow(overrides = {}) {
  return {
    id: "p1",
    name: "Proyek Satu",
    client: "Klien A",
    location: "Jakarta",
    date: "2026-01-15",
    status: "active",
    created_at: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function itemRow(overrides = {}) {
  return {
    id: "i1",
    rab_id: DOC_ID,
    description: "Item",
    volume: 1,
    unit: "m2",
    unit_price: 100,
    created_at: "2026-01-03T00:00:00Z",
    group_name: null,
    subgroup_name: null,
    item_group_name: null,
    sort_order: null,
    ...overrides,
  };
}

function ahspRow(overrides = {}) {
  return {
    id: "a1",
    user_id: "u1",
    name: "Galian",
    category: "Tanah",
    unit: "m3",
    description: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-02T00:00:00Z",
    ...overrides,
  };
}

/* -------------------------------------------------------------------------- */
/* 1. Domain row mapping: backward-compatible shapes                          */
/* -------------------------------------------------------------------------- */

test("mapDocumentRow: legacy shape unchanged; enabled and custom disabled PPN mapped", () => {
  const { mapDocumentRow } = pureData();
  const legacy = mapDocumentRow(documentRow());
  assert.deepEqual(Object.keys(legacy).sort(), LEGACY_DOCUMENT_KEYS);
  assert.equal("ppnEnabled" in legacy, false);
  assert.equal("ppnRate" in legacy, false);
  assert.equal(legacy.total, 0);

  for (const row of [
    documentRow({ ppn_enabled: false, ppn_rate: 11 }),
    documentRow({ ppn_enabled: null, ppn_rate: null }),
    documentRow({ ppn_enabled: false, ppn_rate: "11.00" }),
  ]) {
    const mapped = mapDocumentRow(row);
    assert.deepEqual(mapped, legacy);
    assert.deepEqual(Object.keys(mapped).sort(), LEGACY_DOCUMENT_KEYS);
  }

  const disabledCustom = mapDocumentRow(
    documentRow({ ppn_enabled: false, ppn_rate: "15.555" }),
  );
  assert.equal("ppnEnabled" in disabledCustom, false);
  assert.equal(disabledCustom.ppnRate, 15.56);
  assert.equal("subtotal" in disabledCustom, false);
  assert.equal("ppnAmount" in disabledCustom, false);
  assert.equal(disabledCustom.total, 0);

  const disabledZero = mapDocumentRow(
    documentRow({ ppn_enabled: false, ppn_rate: 0 }),
  );
  assert.equal(disabledZero.ppnRate, 0); // falsy custom rate preserved
  assert.equal("ppnEnabled" in disabledZero, false);

  const enabled = mapDocumentRow(documentRow({ ppn_enabled: true }));
  assert.equal(enabled.ppnEnabled, true);
  assert.equal(enabled.ppnRate, 11);
  assert.equal(enabled.total, 0);

  const enabledCustom = mapDocumentRow(
    documentRow({ ppn_enabled: true, ppn_rate: "12.345" }),
  );
  assert.equal(enabledCustom.ppnEnabled, true);
  assert.equal(enabledCustom.ppnRate, 12.35);
  assert.equal(enabledCustom.total, 0);
});

test("mapDocumentSummaryRow: legacy shape unchanged; enabled adds subtotal/ppnAmount, custom disabled keeps rate only", () => {
  const { mapDocumentSummaryRow } = pureData();
  const legacy = mapDocumentSummaryRow(
    documentRow({
      item_count: "3",
      total: "1500.5",
      subtotal: "1000",
      ppn_amount: "0",
      ppn_enabled: false,
      ppn_rate: 11,
    }),
  );
  assert.equal(legacy.itemCount, 3);
  assert.equal(legacy.total, 1500.5);
  assert.deepEqual(Object.keys(legacy).sort(), LEGACY_DOCUMENT_KEYS);
  for (const key of ["ppnEnabled", "ppnRate", "subtotal", "ppnAmount"]) {
    assert.equal(key in legacy, false, key);
  }

  const customDisabled = mapDocumentSummaryRow(
    documentRow({
      item_count: 2,
      total: 200,
      subtotal: 200,
      ppn_amount: 0,
      ppn_enabled: false,
      ppn_rate: 15,
    }),
  );
  assert.equal(customDisabled.total, 200);
  assert.equal(customDisabled.ppnRate, 15);
  assert.equal("ppnEnabled" in customDisabled, false);
  assert.equal("subtotal" in customDisabled, false);
  assert.equal("ppnAmount" in customDisabled, false);

  const enabled = mapDocumentSummaryRow(
    documentRow({
      item_count: "2",
      subtotal: "1000",
      ppn_amount: "110",
      total: "1110",
      ppn_enabled: true,
      ppn_rate: "11.00",
    }),
  );
  assert.equal(enabled.ppnEnabled, true);
  assert.equal(enabled.ppnRate, 11);
  assert.equal(enabled.itemCount, 2);
  assert.equal(enabled.subtotal, 1000);
  assert.equal(enabled.ppnAmount, 110);
  assert.equal(enabled.total, 1110);

  const enabledCustom = mapDocumentSummaryRow(
    documentRow({
      item_count: 1,
      subtotal: "-5",
      ppn_amount: 12.345,
      total: 106.23,
      ppn_enabled: true,
      ppn_rate: 12.345,
    }),
  );
  assert.equal(enabledCustom.subtotal, 0);
  assert.equal(enabledCustom.ppnAmount, 12.345);
  assert.equal(enabledCustom.ppnRate, 12.35);
});

test("mapAhspAnalysisRow: default/zero overhead omits field; positive normalized value included", () => {
  const { mapAhspAnalysisRow } = loadAhsp();
  const legacy = mapAhspAnalysisRow(
    ahspRow({ overhead_profit_percent: 0 }),
  );
  assert.deepEqual(legacy, {
    id: "a1",
    name: "Galian",
    category: "Tanah",
    unit: "m3",
    description: "",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-02T00:00:00Z",
  });
  assert.equal("overheadProfitPercent" in legacy, false);

  for (const value of [undefined, null, 0, "0.00", -5, Number.NaN]) {
    const mapped = mapAhspAnalysisRow(
      ahspRow({ overhead_profit_percent: value }),
    );
    assert.equal(
      "overheadProfitPercent" in mapped,
      false,
      JSON.stringify(value),
    );
  }

  assert.equal(
    mapAhspAnalysisRow(ahspRow({ overhead_profit_percent: "12.345" }))
      .overheadProfitPercent,
    12.35,
  );
  assert.equal(
    mapAhspAnalysisRow(ahspRow({ overhead_profit_percent: 100 }))
      .overheadProfitPercent,
    100,
  );
  assert.equal(
    mapAhspAnalysisRow(ahspRow({ overhead_profit_percent: 150 }))
      .overheadProfitPercent,
    100,
  );
});

/* -------------------------------------------------------------------------- */
/* 2. Document writes: conditional PPN payload                                */
/* -------------------------------------------------------------------------- */

test("createDocumentRecord/updateDocumentRecord: PPN keys conditional, rate normalized, empty guard intact", async () => {
  const fake = createFakeSupabase((call) => {
    if (call.op === "insert" || call.op === "update") {
      const payload = call.payload;
      const row = {
        id: "d-new",
        project_id: payload.project_id ?? "p1",
        title: payload.title ?? "Dokumen",
        date: payload.date ?? null,
        created_at: "2026-01-02T00:00:00Z",
      };
      if ("ppn_enabled" in payload) row.ppn_enabled = payload.ppn_enabled;
      if ("ppn_rate" in payload) row.ppn_rate = payload.ppn_rate;
      return { data: row, error: null };
    }
    return { data: null, error: null };
  });
  const data = loadData(fake.client);

  const legacy = await data.createDocumentRecord({
    projectId: "p1",
    title: "  Dokumen  ",
    date: "2026-02-01",
  });
  assert.deepEqual(fake.calls[0].payload, {
    project_id: "p1",
    title: "Dokumen",
    date: "2026-02-01",
  });
  assert.equal("ppnEnabled" in legacy, false);
  assert.equal("ppnRate" in legacy, false);

  const created = await data.createDocumentRecord({
    projectId: "p1",
    title: "Dokumen",
    date: "2026-02-01",
    ppnEnabled: true,
    ppnRate: 12.345,
  });
  assert.deepEqual(fake.calls[1].payload, {
    project_id: "p1",
    title: "Dokumen",
    date: "2026-02-01",
    ppn_enabled: true,
    ppn_rate: 12.35,
  });
  assert.equal(created.ppnEnabled, true);
  assert.equal(created.ppnRate, 12.35);

  await data.createDocumentRecord({
    projectId: "p1",
    title: "Dokumen",
    date: "2026-02-01",
    ppnEnabled: false,
  });
  assert.deepEqual(fake.calls[2].payload, {
    project_id: "p1",
    title: "Dokumen",
    date: "2026-02-01",
    ppn_enabled: false,
  });

  await data.updateDocumentRecord("d-new", { title: "Baru" });
  assert.deepEqual(fake.calls[3].payload, { title: "Baru" });

  const updated = await data.updateDocumentRecord("d-new", {
    ppnEnabled: false,
    ppnRate: 150,
  });
  assert.deepEqual(fake.calls[4].payload, {
    ppn_enabled: false,
    ppn_rate: 100,
  });
  assert.equal("ppnEnabled" in updated, false);
  assert.equal(updated.ppnRate, 100);

  const before = fake.calls.length;
  await assert.rejects(
    data.updateDocumentRecord("d-new", {}),
    /Tidak ada perubahan dokumen/,
  );
  assert.equal(fake.calls.length, before);
});

/* -------------------------------------------------------------------------- */
/* 3. fetchWorkspace: summary view + legacy fallback with PPN                 */
/* -------------------------------------------------------------------------- */

function pageOf(rows, call) {
  const [from, to] = call.range ?? [0, rows.length - 1];
  return { data: rows.slice(from, to + 1), error: null };
}

function workspaceHandler({
  projects = [],
  summaries = [],
  documents = [],
  items = [],
  summaryError = null,
}) {
  return (call) => {
    if (call.table === "projects") return pageOf(projects, call);
    if (call.table === "rab_document_summaries") {
      if (summaryError) return { data: null, error: summaryError };
      return pageOf(summaries, call);
    }
    if (call.table === "rab_documents") return pageOf(documents, call);
    if (call.table === "rab_items") {
      return pageOf(
        call.filters.rab_id
          ? items.filter((row) => row.rab_id === call.filters.rab_id)
          : items,
        call,
      );
    }
    return { data: [], error: null };
  };
}

test("fetchWorkspace: summary select includes PPN columns; mapped totals and legacy shape", async () => {
  const summaries = [
    {
      ...documentRow({ id: "d1", created_at: "2026-01-03T00:00:00Z" }),
      ppn_enabled: true,
      ppn_rate: 11,
      item_count: 2,
      subtotal: 1000,
      ppn_amount: 110,
      total: 1110,
    },
    {
      ...documentRow({ id: "d2", created_at: "2026-01-02T00:00:00Z" }),
      ppn_enabled: false,
      ppn_rate: 11,
      item_count: 1,
      subtotal: 500,
      ppn_amount: 0,
      total: 500,
    },
    {
      ...documentRow({ id: "d3", created_at: "2026-01-01T00:00:00Z" }),
      ppn_enabled: false,
      ppn_rate: 15,
      item_count: 1,
      subtotal: 200,
      ppn_amount: 0,
      total: 200,
    },
  ];
  const fake = createFakeSupabase(
    workspaceHandler({ projects: [projectRow()], summaries }),
  );
  const { fetchWorkspace } = loadData(fake.client);
  const ws = await fetchWorkspace();

  const summaryCall = fake.calls.find(
    (call) => call.table === "rab_document_summaries",
  );
  assert.ok(summaryCall);
  assert.equal(
    summaryCall.selectCols,
    "id, project_id, title, date, created_at, ppn_enabled, ppn_rate, item_count, subtotal, ppn_amount, total",
  );

  const d1 = ws.documents.find((doc) => doc.id === "d1");
  assert.equal(d1.ppnEnabled, true);
  assert.equal(d1.ppnRate, 11);
  assert.equal(d1.subtotal, 1000);
  assert.equal(d1.ppnAmount, 110);
  assert.equal(d1.total, 1110);

  const d2 = ws.documents.find((doc) => doc.id === "d2");
  assert.equal(d2.total, 500);
  for (const key of ["ppnEnabled", "ppnRate", "subtotal", "ppnAmount"]) {
    assert.equal(key in d2, false, key);
  }

  const d3 = ws.documents.find((doc) => doc.id === "d3");
  assert.equal(d3.ppnRate, 15);
  assert.equal("ppnEnabled" in d3, false);
  assert.equal("subtotal" in d3, false);

  assert.equal(ws.projects[0].totalRab, 1110 + 500 + 200);
  assert.equal(fake.calls.some((call) => call.table === "rab_items"), false);
});

test("fetchWorkspace: missing view or PPN columns falls back to rab_documents + rab_items with PPN computation", async () => {
  const errors = [
    {
      code: "PGRST205",
      message:
        "Could not find the table 'public.rab_document_summaries' in the schema cache",
    },
    {
      code: "42703",
      message: "column rab_document_summaries.ppn_enabled does not exist",
    },
    { message: 'column "ppn_rate" does not exist' },
  ];
  const documents = [
    {
      ...documentRow({ id: "d1", created_at: "2026-01-03T00:00:00Z" }),
      ppn_enabled: true,
      ppn_rate: 11,
    },
    documentRow({ id: "d2", created_at: "2026-01-02T00:00:00Z" }),
    {
      ...documentRow({ id: "d3", created_at: "2026-01-01T00:00:00Z" }),
      ppn_enabled: false,
      ppn_rate: 15,
    },
  ];
  const items = [
    itemRow({ id: "a", rab_id: "d1", volume: 2, unit_price: 500 }), // 1000
    itemRow({ id: "b", rab_id: "d1", volume: 1, unit_price: 50 }), // +50 => 1050
    itemRow({ id: "c", rab_id: "d2", volume: 2, unit_price: 250 }), // 500
    itemRow({ id: "d", rab_id: "d3", volume: 1, unit_price: 200 }), // 200
  ];

  for (const summaryError of errors) {
    const fake = createFakeSupabase(
      workspaceHandler({
        projects: [projectRow()],
        documents,
        items,
        summaryError,
      }),
    );
    const { fetchWorkspace } = loadData(fake.client);
    const ws = await fetchWorkspace();

    const documentsCall = fake.calls.find(
      (call) => call.table === "rab_documents",
    );
    assert.equal(
      documentsCall?.selectCols,
      "id, project_id, title, date, created_at, ppn_enabled, ppn_rate",
    );
    assert.ok(fake.calls.some((call) => call.table === "rab_items"));

    const d1 = ws.documents.find((doc) => doc.id === "d1");
    // subtotal 1050, PPN 11% = 115.5, grand 1165.5
    assert.equal(d1.ppnEnabled, true);
    assert.equal(d1.ppnRate, 11);
    assert.equal(d1.subtotal, 1050);
    assert.equal(d1.ppnAmount, 115.5);
    assert.equal(d1.total, 1165.5);
    assert.equal(d1.itemCount, 2);

    const d2 = ws.documents.find((doc) => doc.id === "d2");
    assert.equal(d2.total, 500);
    assert.equal(d2.itemCount, 1);
    for (const key of ["ppnEnabled", "ppnRate", "subtotal", "ppnAmount"]) {
      assert.equal(key in d2, false, key);
    }

    const d3 = ws.documents.find((doc) => doc.id === "d3");
    assert.equal(d3.ppnRate, 15);
    assert.equal(d3.total, 200);
    assert.equal("ppnEnabled" in d3, false);
    assert.equal("subtotal" in d3, false);

    assert.equal(ws.projects[0].totalRab, 1165.5 + 500 + 200);
    assert.deepEqual(ws.items, {});
  }
});

/* -------------------------------------------------------------------------- */
/* 4. recomputeWorkspace                                                      */
/* -------------------------------------------------------------------------- */

function domainProject(id, overrides = {}) {
  return {
    id,
    name: `Proyek ${id}`,
    client: "",
    location: "",
    startDate: "",
    status: "active",
    createdAt: "2026-01-01T00:00:00Z",
    documentCount: 99,
    totalRab: 99999,
    ...overrides,
  };
}

function domainDocument(id, projectId, overrides = {}) {
  return {
    id,
    number: `RAB-2026-${id}`,
    title: `Dokumen ${id}`,
    projectId,
    projectName: "",
    date: "",
    total: 0,
    itemCount: 0,
    createdAt: "2026-01-02T00:00:00Z",
    ...overrides,
  };
}

const domainItem = (id, volume, unitPrice) => ({
  id,
  description: id,
  volume,
  unit: "m2",
  unitPrice,
});

test("recomputeWorkspace: PPN enabled loaded summaries compute grand totals; disabled keeps legacy shape; project sum uses grand totals", () => {
  const { recomputeWorkspace } = pureData();
  const input = {
    projects: [domainProject("p1")],
    documents: [
      domainDocument("d-enabled", "p1", {
        ppnEnabled: true,
        ppnRate: 11,
        subtotal: 1,
        ppnAmount: 1,
        total: 1,
        itemCount: 9,
        createdAt: "2026-01-05T00:00:00Z",
      }),
      domainDocument("d-enabled-custom", "p1", {
        ppnEnabled: true,
        ppnRate: 12.5,
        total: 1,
        itemCount: 9,
        createdAt: "2026-01-04T00:00:00Z",
      }),
      domainDocument("d-disabled", "p1", {
        total: 999,
        itemCount: 99,
        createdAt: "2026-01-03T00:00:00Z",
      }),
      domainDocument("d-disabled-custom", "p1", {
        ppnRate: 15,
        total: 999,
        itemCount: 99,
        createdAt: "2026-01-02T00:00:00Z",
      }),
      domainDocument("d-lazy-enabled", "p1", {
        ppnEnabled: true,
        ppnRate: 11,
        subtotal: 2000,
        ppnAmount: 220,
        total: 2220,
        itemCount: 4,
        createdAt: "2026-01-01T00:00:00Z",
      }),
      domainDocument("d-lazy-legacy", "p1", {
        total: 750,
        itemCount: 2,
        createdAt: "2025-12-31T00:00:00Z",
      }),
    ],
    items: {
      "d-enabled": [domainItem("a", 2, 1000)], // 2000 + 220 = 2220
      "d-enabled-custom": [domainItem("b", 1, 800)], // 800 + 100 = 900
      "d-disabled": [domainItem("c", 3, 100)], // 300
      "d-disabled-custom": [domainItem("d", 1, 400)], // 400
    },
  };
  const out = recomputeWorkspace(input);
  const byId = Object.fromEntries(out.documents.map((doc) => [doc.id, doc]));

  const enabled = byId["d-enabled"];
  assert.equal(enabled.total, 2220);
  assert.equal(enabled.subtotal, 2000);
  assert.equal(enabled.ppnAmount, 220);
  assert.equal(enabled.ppnEnabled, true);
  assert.equal(enabled.ppnRate, 11);
  assert.equal(enabled.itemCount, 1);

  const custom = byId["d-enabled-custom"];
  assert.equal(custom.subtotal, 800);
  assert.equal(custom.ppnAmount, 100);
  assert.equal(custom.total, 900);
  assert.equal(custom.ppnRate, 12.5);
  assert.equal(custom.ppnEnabled, true);

  const disabled = byId["d-disabled"];
  assert.equal(disabled.total, 300);
  assert.equal(disabled.itemCount, 1);
  assert.deepEqual(Object.keys(disabled).sort(), LEGACY_DOCUMENT_KEYS);
  for (const key of ["ppnEnabled", "ppnRate", "subtotal", "ppnAmount"]) {
    assert.equal(key in disabled, false, key);
  }

  const disabledCustom = byId["d-disabled-custom"];
  assert.equal(disabledCustom.total, 400);
  assert.equal(disabledCustom.ppnRate, 15);
  assert.equal("ppnEnabled" in disabledCustom, false);
  assert.equal("subtotal" in disabledCustom, false);
  assert.equal("ppnAmount" in disabledCustom, false);

  const lazyEnabled = byId["d-lazy-enabled"];
  assert.equal(lazyEnabled.total, 2220);
  assert.equal(lazyEnabled.subtotal, 2000);
  assert.equal(lazyEnabled.ppnAmount, 220);
  assert.equal(lazyEnabled.itemCount, 4);

  const lazyLegacy = byId["d-lazy-legacy"];
  assert.equal(lazyLegacy.total, 750);
  assert.equal(lazyLegacy.itemCount, 2);
  for (const key of ["ppnEnabled", "ppnRate", "subtotal", "ppnAmount"]) {
    assert.equal(key in lazyLegacy, false, key);
  }

  assert.equal(out.projects[0].documentCount, 6);
  assert.equal(
    out.projects[0].totalRab,
    2220 + 900 + 300 + 400 + 2220 + 750,
  );
  assert.equal(input.documents[0].total, 1); // input untouched
});

/* -------------------------------------------------------------------------- */
/* 5. DataProvider: optimistic item update + metadata PPN updates             */
/* -------------------------------------------------------------------------- */

function providerWorkspace({ documents, items, projectOverrides = {} }) {
  const totalRab = documents.reduce((sum, doc) => sum + (doc.total ?? 0), 0);
  return {
    projects: [
      {
        id: "p1",
        name: "Proyek Satu",
        client: "Klien",
        location: "Jakarta",
        startDate: "2026-01-01",
        status: "active",
        createdAt: "2026-01-01T00:00:00Z",
        documentCount: documents.length,
        totalRab,
        ...projectOverrides,
      },
    ],
    documents,
    items,
  };
}

function providerDocument(id, overrides = {}) {
  return {
    id,
    number: `RAB-2026-${id.toUpperCase()}`,
    title: `Dokumen ${id}`,
    projectId: "p1",
    projectName: "Proyek Satu",
    date: "2026-01-10",
    total: 0,
    itemCount: 0,
    createdAt: "2026-01-02T00:00:00Z",
    ...overrides,
  };
}

const providerItem = (id, volume, unitPrice) => ({
  id,
  description: `Item ${id}`,
  volume,
  unit: "m2",
  unitPrice,
});

function providerFixture(initialWorkspace, overrides = {}) {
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
    return [
      slots[slot],
      (next) => {
        slots[slot] = typeof next === "function" ? next(slots[slot]) : next;
      },
    ];
  }
  function memoize(compute, deps) {
    const slot = cursor++;
    const prev = slots[slot];
    if (prev && depsEqual(prev.deps, deps)) return prev.value;
    const value = compute();
    slots[slot] = { deps, value };
    return value;
  }

  const dataModule = pureData();
  const documentPatches = [];
  const itemPatches = [];
  const rows = new Map();
  for (const doc of initialWorkspace.documents) {
    rows.set(doc.id, {
      id: doc.id,
      project_id: doc.projectId,
      title: doc.title,
      date: doc.date,
      created_at: doc.createdAt,
      ppn_enabled: doc.ppnEnabled === true,
      ppn_rate: doc.ppnRate ?? 11,
    });
  }
  const findItem = (docId, itemId) =>
    (initialWorkspace.items[docId] ?? []).find((item) => item.id === itemId);

  const dataMock = {
    EMPTY_WORKSPACE: { projects: [], documents: [], items: {} },
    fetchWorkspace: async () => initialWorkspace,
    fetchDocumentItems: async (docId) => initialWorkspace.items[docId] ?? [],
    recomputeWorkspace: dataModule.recomputeWorkspace,
    countDocumentItems: async (docId) =>
      (initialWorkspace.items[docId] ?? []).length,
    createProjectRecord: async (input) => ({
      ...input,
      id: "p-new",
      createdAt: "2026-01-01T00:00:00Z",
      documentCount: 0,
      totalRab: 0,
    }),
    updateProjectRecord: async (id, input) => ({
      ...input,
      id,
      createdAt: "2026-01-01T00:00:00Z",
      documentCount: 0,
      totalRab: 0,
    }),
    deleteProjectRecord: async () => {},
    createDocumentRecord: async (input) => ({
      id: "d-new",
      number: "RAB-2026-NEW",
      title: input.title,
      projectId: input.projectId,
      projectName: "",
      date: input.date,
      total: 0,
      itemCount: 0,
      createdAt: "2026-01-01T00:00:00Z",
      ...(input.ppnEnabled !== undefined
        ? { ppnEnabled: input.ppnEnabled }
        : {}),
      ...(input.ppnRate !== undefined ? { ppnRate: input.ppnRate } : {}),
    }),
    updateDocumentRecord: async (id, patch) => {
      documentPatches.push({ id, patch });
      const row = rows.get(id);
      if (!row) throw new Error("missing row");
      if (patch.projectId !== undefined) row.project_id = patch.projectId;
      if (patch.title !== undefined) row.title = patch.title;
      if (patch.date !== undefined) row.date = patch.date;
      if (patch.ppnEnabled !== undefined) row.ppn_enabled = patch.ppnEnabled;
      if (patch.ppnRate !== undefined) {
        row.ppn_rate = calc.normalizePercent(
          patch.ppnRate,
          calc.DEFAULT_PPN_RATE,
        );
      }
      return dataModule.mapDocumentRow(row);
    },
    deleteDocumentRecord: async () => {},
    createWorkItemRecord: async (_docId, preset) => ({
      ...preset,
      id: preset.id ?? "new-item",
      description: preset.description ?? "",
      volume: preset.volume ?? 1,
      unit: preset.unit ?? "m2",
      unitPrice: preset.unitPrice ?? 0,
    }),
    fetchWorkItemRecord: async () => null,
    deleteWorkItemRecord: async () => {},
    updateWorkItemRecord: async (itemId, patch) => {
      itemPatches.push({ id: itemId, patch });
      let found = null;
      for (const doc of initialWorkspace.documents) {
        const item = findItem(doc.id, itemId);
        if (item) {
          found = item;
          break;
        }
      }
      const base = found ?? {
        id: itemId,
        description: "",
        volume: 1,
        unit: "m2",
        unitPrice: 0,
      };
      return { ...base, ...patch };
    },
    updateWorkItemsStructureRecord: async () => {},
    insertWorkItemsRecord: async (_docId, items) => items,
    ...overrides,
  };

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
    "@/lib/supabase/data": dataMock,
  });
  const { DataProvider } = load("components/providers/data-provider.tsx");
  function render() {
    cursor = 0;
    effects.length = 0;
    return DataProvider({ children: null }).props.value;
  }
  return { render, documentPatches, itemPatches };
}

test("DataProvider optimistic item update: PPN enabled scales grand total & project totalRab; disabled keeps legacy behavior", async () => {
  const enabledWorkspace = providerWorkspace({
    documents: [
      providerDocument("d-ppn", {
        ppnEnabled: true,
        ppnRate: 11,
        subtotal: 1000,
        ppnAmount: 110,
        total: 1110,
        itemCount: 1,
        createdAt: "2026-01-03T00:00:00Z",
      }),
      providerDocument("d-legacy", {
        total: 500,
        itemCount: 1,
        createdAt: "2026-01-01T00:00:00Z",
      }),
    ],
    items: {
      "d-ppn": [providerItem("i1", 1, 1000)],
      "d-legacy": [providerItem("i2", 1, 500)],
    },
  });
  const enabled = providerFixture(enabledWorkspace);
  await enabled.render().refresh();
  const enabledData = enabled.render();
  const legacyDocBefore = enabledData.getDocument("d-legacy");

  enabledData.updateWorkItem("d-ppn", "i1", { volume: 2 }); // 1000 -> 2000 => grand 2220 (+1110)
  const afterEnabled = enabled.render();
  const ppnDoc = afterEnabled.getDocument("d-ppn");
  assert.equal(ppnDoc.subtotal, 2000);
  assert.equal(ppnDoc.ppnAmount, 220);
  assert.equal(ppnDoc.total, 2220);
  assert.equal(ppnDoc.ppnEnabled, true);
  assert.equal(ppnDoc.ppnRate, 11);
  assert.equal(afterEnabled.getProject("p1").totalRab, 2220 + 500);
  assert.strictEqual(afterEnabled.getDocument("d-legacy"), legacyDocBefore);
  await enabledData.flushDocumentWrites("d-ppn");

  const customWorkspace = providerWorkspace({
    documents: [
      providerDocument("d-custom", {
        ppnEnabled: true,
        ppnRate: 12.5,
        subtotal: 800,
        ppnAmount: 100,
        total: 900,
        itemCount: 1,
      }),
    ],
    items: { "d-custom": [providerItem("c1", 1, 800)] },
  });
  const custom = providerFixture(customWorkspace);
  await custom.render().refresh();
  custom.render().updateWorkItem("d-custom", "c1", { unitPrice: 1600 }); // 800 -> 1600 => ppn 200, grand 1800
  const afterCustom = custom.render();
  assert.equal(afterCustom.getDocument("d-custom").subtotal, 1600);
  assert.equal(afterCustom.getDocument("d-custom").ppnAmount, 200);
  assert.equal(afterCustom.getDocument("d-custom").total, 1800);
  assert.equal(afterCustom.getDocument("d-custom").ppnRate, 12.5);
  assert.equal(afterCustom.getProject("p1").totalRab, 1800);
  await custom.render().flushDocumentWrites("d-custom");

  const disabledWorkspace = providerWorkspace({
    documents: [
      providerDocument("d-legacy", { total: 250, itemCount: 2 }),
      providerDocument("d-other", {
        total: 100,
        itemCount: 1,
        createdAt: "2026-01-01T00:00:00Z",
      }),
    ],
    items: {
      "d-legacy": [providerItem("a", 2, 100), providerItem("b", 1, 50)],
    },
  });
  const disabled = providerFixture(disabledWorkspace);
  await disabled.render().refresh();
  const disabledData = disabled.render();
  const otherDocBefore = disabledData.getDocument("d-other");
  // 200 -> 450 => delta +250 => total 500.
  disabledData.updateWorkItem("d-legacy", "a", { volume: 3, unitPrice: 150 });
  const afterDisabled = disabled.render();
  const legacyDoc = afterDisabled.getDocument("d-legacy");
  assert.equal(legacyDoc.total, 500);
  assert.deepEqual(Object.keys(legacyDoc).sort(), LEGACY_DOCUMENT_KEYS);
  assert.equal("ppnEnabled" in legacyDoc, false);
  assert.equal("subtotal" in legacyDoc, false);
  assert.equal("ppnAmount" in legacyDoc, false);
  assert.equal(afterDisabled.getProject("p1").totalRab, 600);
  assert.strictEqual(afterDisabled.getDocument("d-other"), otherDocBefore);

  // delta === 0 keeps documents/projects arrays untouched (legacy fast path).
  const docsRef = afterDisabled.documents;
  const projectsRef = afterDisabled.projects;
  afterDisabled.updateWorkItem("d-legacy", "a", { description: "Renamed" });
  const afterDesc = disabled.render();
  assert.strictEqual(afterDesc.documents, docsRef);
  assert.strictEqual(afterDesc.projects, projectsRef);
  assert.equal(
    afterDesc.getDocumentDetail("d-legacy").items[0].description,
    "Renamed",
  );
  await disabledData.flushDocumentWrites("d-legacy");
});

test("DataProvider document metadata PPN updates: recalculates totals/project, preserves itemCount, clears legacy keys when disabled", async () => {
  const workspace = providerWorkspace({
    documents: [
      providerDocument("d-loaded", {
        total: 1000,
        itemCount: 2,
        createdAt: "2026-01-04T00:00:00Z",
      }),
      providerDocument("d-lazy", {
        ppnEnabled: true,
        ppnRate: 11,
        subtotal: 1000,
        ppnAmount: 110,
        total: 1110,
        itemCount: 5,
        createdAt: "2026-01-03T00:00:00Z",
      }),
    ],
    items: {
      // subtotal 1000
      "d-loaded": [providerItem("l1", 2, 250), providerItem("l2", 1, 500)],
    },
  });
  const { render, documentPatches } = providerFixture(workspace);
  await render().refresh();
  const data = render();
  assert.equal(data.getProject("p1").totalRab, 1000 + 1110);

  // Enable PPN on loaded doc with custom rate: 1000 + 125 = 1125.
  const updatedLoaded = await data.updateDocument("d-loaded", {
    ppnEnabled: true,
    ppnRate: 12.5,
  });
  assert.deepEqual(documentPatches[0], {
    id: "d-loaded",
    patch: { ppnEnabled: true, ppnRate: 12.5 },
  });
  assert.equal(updatedLoaded?.total, 1125);
  let latest = render();
  let loadedDoc = latest.getDocument("d-loaded");
  assert.equal(loadedDoc.ppnEnabled, true);
  assert.equal(loadedDoc.ppnRate, 12.5);
  assert.equal(loadedDoc.subtotal, 1000);
  assert.equal(loadedDoc.ppnAmount, 125);
  assert.equal(loadedDoc.total, 1125);
  assert.equal(loadedDoc.itemCount, 2);
  assert.equal(loadedDoc.projectName, "Proyek Satu");
  assert.equal(latest.getProject("p1").totalRab, 1125 + 1110);

  // Change enabled rate only: 1000 + 100 = 1100.
  await latest.updateDocument("d-loaded", { ppnEnabled: true, ppnRate: 10 });
  loadedDoc = render().getDocument("d-loaded");
  assert.equal(loadedDoc.ppnRate, 10);
  assert.equal(loadedDoc.subtotal, 1000);
  assert.equal(loadedDoc.ppnAmount, 100);
  assert.equal(loadedDoc.total, 1100);
  assert.equal(render().getProject("p1").totalRab, 1100 + 1110);

  // Disable with default rate -> back to legacy shape (no PPN keys).
  await render().updateDocument("d-loaded", {
    ppnEnabled: false,
    ppnRate: 11,
  });
  latest = render();
  loadedDoc = latest.getDocument("d-loaded");
  assert.equal(loadedDoc.total, 1000);
  assert.equal(loadedDoc.itemCount, 2);
  for (const key of ["ppnEnabled", "ppnRate", "subtotal", "ppnAmount"]) {
    assert.equal(key in loadedDoc, false, key);
  }
  assert.equal(latest.getProject("p1").totalRab, 1000 + 1110);

  // Disabled custom rate kept as ppnRate only.
  await latest.updateDocument("d-loaded", {
    ppnEnabled: false,
    ppnRate: 15,
  });
  loadedDoc = render().getDocument("d-loaded");
  assert.equal(loadedDoc.ppnRate, 15);
  assert.equal(loadedDoc.total, 1000);
  for (const key of ["ppnEnabled", "subtotal", "ppnAmount"]) {
    assert.equal(key in loadedDoc, false, key);
  }

  // Custom disabled -> default 11 clears stale ppnRate too.
  await render().updateDocument("d-loaded", {
    ppnEnabled: false,
    ppnRate: 11,
  });
  loadedDoc = render().getDocument("d-loaded");
  assert.equal("ppnRate" in loadedDoc, false);

  // Lazy/unloaded document derives subtotal from existing.subtotal (not grand total).
  const lazyUpdated = await render().updateDocument("d-lazy", {
    ppnEnabled: true,
    ppnRate: 12.5,
  });
  assert.equal(lazyUpdated?.total, 1125);
  const lazyDoc = render().getDocument("d-lazy");
  assert.equal(lazyDoc.subtotal, 1000);
  assert.equal(lazyDoc.ppnAmount, 125);
  assert.equal(lazyDoc.total, 1125);
  assert.equal(lazyDoc.ppnRate, 12.5);
  assert.equal(lazyDoc.itemCount, 5);
  assert.equal(render().getProject("p1").totalRab, 1000 + 1125);

  // Toggle lazy doc off -> subtotal preserved (from existing.subtotal), legacy shape.
  await render().updateDocument("d-lazy", {
    ppnEnabled: false,
    ppnRate: 11,
  });
  const lazyDisabled = render().getDocument("d-lazy");
  assert.equal(lazyDisabled.total, 1000);
  assert.equal(lazyDisabled.itemCount, 5);
  for (const key of ["ppnEnabled", "ppnRate", "subtotal", "ppnAmount"]) {
    assert.equal(key in lazyDisabled, false, key);
  }
  assert.equal(render().getProject("p1").totalRab, 1000 + 1000);
});

/* -------------------------------------------------------------------------- */
/* 6. duplicate-rab: conditional PPN passthrough                              */
/* -------------------------------------------------------------------------- */

test("executeDuplicate: preserves PPN fields when source has them; legacy payload stays exact", async () => {
  const { executeDuplicate } = sourceLoader()("lib/duplicate-rab.ts");
  const item = {
    id: "i1",
    description: "A",
    volume: 1,
    unit: "m2",
    unitPrice: 100,
  };

  async function run(source, title = "") {
    const captured = [];
    const inserted = [];
    const result = await executeDuplicate(
      source,
      title,
      [item],
      {
        createDocument: async (input) => {
          captured.push(input);
          return {
            id: "copy",
            number: "RAB-2026-COPY",
            title: input.title,
            projectId: input.projectId,
            projectName: "",
            date: input.date,
            total: 0,
            itemCount: 0,
            createdAt: "2026-01-03T00:00:00Z",
          };
        },
        insertItems: async (_documentId, items) => {
          inserted.push(items);
          return items.map((entry, index) => ({
            id: `copy-item-${index}`,
            ...entry,
          }));
        },
        deleteDocument: async () => {},
      },
    );
    return { captured, inserted, result };
  }

  const legacy = await run({
    projectId: "p1",
    title: "Dokumen",
    date: "2026-02-01",
  });
  assert.deepEqual(legacy.captured[0], {
    projectId: "p1",
    title: "Dokumen — Salinan",
    date: "2026-02-01",
  });
  assert.equal("ppnEnabled" in legacy.captured[0], false);
  assert.equal("ppnRate" in legacy.captured[0], false);
  assert.deepEqual(legacy.inserted[0], [
    { description: "A", volume: 1, unit: "m2", unitPrice: 100 },
  ]);

  const enabled = await run(
    {
      projectId: "p1",
      title: "Dokumen",
      date: "2026-02-01",
      ppnEnabled: true,
      ppnRate: 12.5,
    },
    "Salinan Baru",
  );
  assert.deepEqual(enabled.captured[0], {
    projectId: "p1",
    title: "Salinan Baru",
    date: "2026-02-01",
    ppnEnabled: true,
    ppnRate: 12.5,
  });

  const customDisabled = await run({
    projectId: "p1",
    title: "Dokumen",
    date: "2026-02-01",
    ppnRate: 15,
  });
  assert.deepEqual(customDisabled.captured[0], {
    projectId: "p1",
    title: "Dokumen — Salinan",
    date: "2026-02-01",
    ppnRate: 15,
  });
  assert.equal("ppnEnabled" in customDisabled.captured[0], false);

  const disabledOnly = await run({
    projectId: "p1",
    title: "Dokumen",
    date: "2026-02-01",
    ppnEnabled: false,
  });
  assert.deepEqual(disabledOnly.captured[0], {
    projectId: "p1",
    title: "Dokumen — Salinan",
    date: "2026-02-01",
    ppnEnabled: false,
  });
  assert.equal("ppnRate" in disabledOnly.captured[0], false);
});

/* -------------------------------------------------------------------------- */
/* 7. AHSP data layer: overhead write payloads + response mapping             */
/* -------------------------------------------------------------------------- */

test("AHSP data layer: overhead included only when provided and normalized; zero clears", async () => {
  const fake = createFakeSupabase((call) => {
    if (call.op === "insert" || call.op === "update") {
      const payload = call.payload ?? {};
      return {
        data: {
          id: "a1",
          user_id: "u1",
          name: payload.name ?? "Galian",
          category: payload.category ?? "Tanah",
          unit: payload.unit ?? "m3",
          description: payload.description ?? null,
          overhead_profit_percent:
            "overhead_profit_percent" in payload
              ? payload.overhead_profit_percent
              : 0,
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-02T00:00:00Z",
        },
        error: null,
      };
    }
    return { data: null, error: null };
  });
  const ahspData = loadAhsp(fake.client);

  const legacy = await ahspData.createAhspAnalysisRecord({
    name: "  Galian  ",
    category: "Tanah",
    unit: "m3",
    description: "",
  });
  assert.deepEqual(fake.calls[0].payload, {
    name: "Galian",
    category: "Tanah",
    unit: "m3",
    description: null,
  });
  assert.equal("overhead_profit_percent" in fake.calls[0].payload, false);
  assert.equal("overheadProfitPercent" in legacy, false);

  const created = await ahspData.createAhspAnalysisRecord({
    name: "Galian",
    category: "Tanah",
    unit: "m3",
    description: "Desc",
    overheadProfitPercent: 12.345,
  });
  assert.deepEqual(fake.calls[1].payload, {
    name: "Galian",
    category: "Tanah",
    unit: "m3",
    description: "Desc",
    overhead_profit_percent: 12.35,
  });
  assert.equal(created.overheadProfitPercent, 12.35);

  const cleared = await ahspData.createAhspAnalysisRecord({
    name: "Galian",
    category: "Tanah",
    unit: "m3",
    description: "",
    overheadProfitPercent: 0,
  });
  assert.equal(fake.calls[2].payload.overhead_profit_percent, 0);
  assert.equal("overheadProfitPercent" in cleared, false);

  const updatedLegacy = await ahspData.updateAhspAnalysisRecord("a1", {
    name: "Galian",
    category: "Tanah",
    unit: "m3",
    description: "",
  });
  assert.equal(fake.calls[3].filters.id, "a1");
  assert.equal("overhead_profit_percent" in fake.calls[3].payload, false);
  assert.equal("overheadProfitPercent" in updatedLegacy, false);

  const updated = await ahspData.updateAhspAnalysisRecord("a1", {
    name: "Galian",
    category: "Tanah",
    unit: "m3",
    description: "",
    overheadProfitPercent: 7.5,
  });
  assert.equal(fake.calls[4].payload.overhead_profit_percent, 7.5);
  assert.equal(updated.overheadProfitPercent, 7.5);

  const updatedZero = await ahspData.updateAhspAnalysisRecord("a1", {
    name: "Galian",
    category: "Tanah",
    unit: "m3",
    description: "",
    overheadProfitPercent: 0,
  });
  assert.equal(fake.calls[5].payload.overhead_profit_percent, 0);
  assert.equal("overheadProfitPercent" in updatedZero, false);
});

test("DataProvider rapid inline edits: sanitizes negatives/NaN/extremes, preserves exact totals, and latest write wins", async () => {
  const workspace = providerWorkspace({
    documents: [
      providerDocument("d-rapid", {
        ppnEnabled: true,
        ppnRate: 11,
        subtotal: 1000,
        ppnAmount: 110,
        total: 1110,
        itemCount: 1,
      }),
    ],
    items: {
      "d-rapid": [providerItem("r1", 1, 1000)],
    },
  });

  let releaseFirst;
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let holdNextWrite = false;
  const sentPatches = [];
  const fixture = providerFixture(workspace, {
    updateWorkItemRecord: async (itemId, patch) => {
      sentPatches.push({ itemId, patch });
      if (holdNextWrite) {
        holdNextWrite = false;
        await firstGate;
      }
      // Simulasikan pembulatan kolom Postgres numeric(18,6) / numeric(16,2).
      const rounded = { ...patch };
      if (rounded.volume !== undefined) {
        rounded.volume = calc.quantizeRabVolume(rounded.volume);
      }
      if (rounded.unitPrice !== undefined) {
        rounded.unitPrice = calc.quantizeRabUnitPrice(rounded.unitPrice);
      }
      return { ...providerItem("r1", 1, 1000), ...rounded };
    },
  });
  await fixture.render().refresh();
  const data = fixture.render();

  // 1) Invalid / extreme values are sanitized before entering state or queue.
  data.updateWorkItem("d-rapid", "r1", { volume: -5 });
  let current = fixture.render();
  assert.equal(current.getDocumentDetail("d-rapid").items[0].volume, 0);
  assert.equal(current.getDocument("d-rapid").subtotal, 0);
  assert.equal(current.getDocument("d-rapid").total, 0);

  data.updateWorkItem("d-rapid", "r1", { volume: Number.NaN });
  assert.equal(fixture.render().getDocumentDetail("d-rapid").items[0].volume, 0);

  data.updateWorkItem("d-rapid", "r1", {
    volume: 1e20,
    unitPrice: Number.POSITIVE_INFINITY,
  });
  current = fixture.render();
  let item = current.getDocumentDetail("d-rapid").items[0];
  assert.equal(item.volume, calc.RAB_VOLUME_MAX);
  assert.equal(item.unitPrice, 0);
  assert.ok(Number.isFinite(current.getDocument("d-rapid").total));

  // Reset to a clean known state before the rapid burst.
  data.updateWorkItem("d-rapid", "r1", { volume: 1, unitPrice: 1000 });
  await fixture.render().flushDocumentWrites("d-rapid");
  fixture.render();
  sentPatches.length = 0;
  holdNextWrite = true;

  // 2) Five rapid edits while the first write is still in flight: state never
  // resets, totals stay exact on every optimistic step, and the queue sends the
  // latest value last (no stale overwrite).
  data.updateWorkItem("d-rapid", "r1", { volume: 10 });
  const flushing = fixture.render().flushDocumentWrites("d-rapid");
  await Promise.resolve();
  for (const volume of [20, 30, 40, 50]) {
    data.updateWorkItem("d-rapid", "r1", { volume });
    current = fixture.render();
    item = current.getDocumentDetail("d-rapid").items[0];
    assert.equal(item.volume, volume);
    const expected = calc.calculateRabTotals(
      [{ ...item, volume }],
      { ppnEnabled: true, ppnRate: 11 },
    );
    assert.equal(current.getDocument("d-rapid").subtotal, expected.subtotal);
    assert.equal(current.getDocument("d-rapid").ppnAmount, expected.ppnAmount);
    assert.equal(current.getDocument("d-rapid").total, expected.grandTotal);
  }
  assert.equal(sentPatches.length, 1, "writes are serialized per item");
  releaseFirst();
  await flushing;
  fixture.render();

  assert.equal(sentPatches[0].patch.volume, 10);
  assert.equal(sentPatches[sentPatches.length - 1].patch.volume, 50);
  assert.equal(fixture.render().getDocumentDetail("d-rapid").items[0].volume, 50);
  assert.equal(
    fixture.render().getDocument("d-rapid").total,
    calc.calculateRabTotals([{ volume: 50, unitPrice: 1000 }], {
      ppnEnabled: true,
      ppnRate: 11,
    }).grandTotal,
  );

  // 3) DB-rounded acknowledgement (7-decimal volume → 6 decimals) syncs once
  // the queue settles, with totals recomputed from the rounded value.
  data.updateWorkItem("d-rapid", "r1", { volume: 0.1234567 });
  await fixture.render().flushDocumentWrites("d-rapid");
  const afterRound = fixture.render();
  assert.equal(afterRound.getDocumentDetail("d-rapid").items[0].volume, 0.123457);
  assert.equal(
    afterRound.getDocument("d-rapid").total,
    calc.calculateRabTotals([{ volume: 0.123457, unitPrice: 1000 }], {
      ppnEnabled: true,
      ppnRate: 11,
    }).grandTotal,
  );
});
