#!/usr/bin/env node
/**
 * Wave 4 marathon suite — Supabase/PostgREST frontend hardening.
 *
 * Mocks the Supabase client at the module boundary (no network) to verify:
 *  - every read/insert/update uses explicit column lists (no select("*"))
 *  - client writes clamp text to DB CHECK limits and quantize numerics
 *  - legacy localStorage migration clamps/quantizes values before insert
 *  - error codes/network failures map to friendly messages without leaking
 *    raw Postgres table/constraint names
 *
 * Run: node --test scripts/marathon-supabase-hardening.test.mjs
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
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
    ]) {
      try {
        if (readFileSync(candidate)) return candidate;
      } catch {
        // next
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
  return (relative) => load(path.join(srcRoot, relative));
}

function createFakeSupabase(handler) {
  const calls = [];
  function from(table) {
    const call = {
      table,
      op: "select",
      payload: undefined,
      selectCols: undefined,
      filters: {},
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
      eq(col, value) {
        call.filters[col] = value;
        return builder;
      },
      in(col, values) {
        call.filters[col] = values;
        return builder;
      },
      order() {
        return builder;
      },
      range() {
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

function loadWithClient(relativeFile, client) {
  return createLoader({
    "./client": { getSupabaseClient: () => client },
  })(relativeFile);
}

function rowForInsert(payload) {
  return {
    id: "generated-id",
    user_id: "user-1",
    created_at: "2026-12-23T00:00:00.000Z",
    updated_at: "2026-12-23T00:00:00.000Z",
    sort_order: null,
    ...payload,
  };
}

/* -------------------------------------------------------------------------- */
/*  1. Explicit column lists everywhere                                       */
/* -------------------------------------------------------------------------- */

test("Supabase modules contain no select(\"*\") and reads request explicit columns", async () => {
  const supabaseDir = path.join(repoRoot, "src/lib/supabase");
  for (const file of readdirSync(supabaseDir)) {
    if (!file.endsWith(".ts")) continue;
    const source = readFileSync(path.join(supabaseDir, file), "utf8");
    assert.equal(
      source.includes('.select("*")'),
      false,
      `${file} still contains select("*")`,
    );
  }

  const fake = createFakeSupabase((call) => {
    if (call.table === "rab_document_summaries") return { data: [], error: null };
    if (call.table === "projects") return { data: [], error: null };
    if (call.table === "rab_items") return { data: [], error: null };
    if (call.table === "price_catalog") return { data: [], error: null };
    if (call.table === "ahsp_analyses" || call.table === "ahsp_components") {
      return { data: [], error: null };
    }
    return { data: [], error: null };
  });
  const data = loadWithClient("lib/supabase/data.ts", fake.client);
  const catalog = loadWithClient("lib/supabase/catalog.ts", fake.client);
  const ahsp = loadWithClient("lib/supabase/ahsp.ts", fake.client);

  await data.fetchWorkspace();
  await data.fetchDocumentItems("doc-1");
  await catalog.fetchCatalogItems();
  await ahsp.fetchAhspAnalyses();

  const byTable = (table) => fake.calls.filter((call) => call.table === table);
  assert.equal(
    byTable("projects")[0].selectCols,
    "id, name, client, location, date, status, created_at",
  );
  assert.equal(
    byTable("rab_document_summaries")[0].selectCols,
    "id, project_id, title, date, created_at, ppn_enabled, ppn_rate, item_count, subtotal, ppn_amount, total",
  );
  assert.equal(
    byTable("rab_items")[0].selectCols,
    "id, rab_id, description, volume, unit, unit_price, created_at, group_name, subgroup_name, item_group_name, sort_order",
  );
  assert.equal(
    byTable("price_catalog")[0].selectCols,
    "id, user_id, name, category, unit, unit_price, description, created_at, updated_at",
  );
  assert.equal(
    byTable("ahsp_analyses")[0].selectCols,
    "id, user_id, name, category, unit, description, overhead_profit_percent, created_at, updated_at",
  );
  assert.equal(
    byTable("ahsp_components")[0].selectCols,
    "id, analysis_id, catalog_item_id, resource_name, resource_category, unit, coefficient, unit_price, created_at, updated_at",
  );
  for (const call of fake.calls) {
    if (call.selectCols !== undefined) {
      assert.notEqual(call.selectCols, "*", `${call.table} used select("*")`);
    }
  }
});

/* -------------------------------------------------------------------------- */
/*  2. Client write clamps & quantization                                     */
/* -------------------------------------------------------------------------- */

test("client writes clamp text to DB limits and quantize numeric fields", async () => {
  const fake = createFakeSupabase((call) => {
    if (call.op === "select") return { data: [], error: null };
    return { data: rowForInsert(call.payload), error: null };
  });
  const data = loadWithClient("lib/supabase/data.ts", fake.client);
  const catalog = loadWithClient("lib/supabase/catalog.ts", fake.client);
  const ahsp = loadWithClient("lib/supabase/ahsp.ts", fake.client);

  await data.createProjectRecord({
    name: "N".repeat(250),
    client: "C".repeat(250),
    location: "L".repeat(400),
    startDate: "2026-12-23",
    status: "active",
  });
  const projectInsert = fake.calls.find(
    (call) => call.table === "projects" && call.op === "insert",
  );
  assert.equal(projectInsert.payload.name.length, 200);
  assert.equal(projectInsert.payload.client.length, 200);
  assert.equal(projectInsert.payload.location.length, 300);

  await data.createWorkItemRecord("rab-1", {
    description: "D".repeat(2500),
    volume: 1.23456789,
    unit: "U".repeat(80),
    unitPrice: 999.999,
    groupName: "G".repeat(300),
    subgroupName: "S".repeat(300),
    itemGroupName: "I".repeat(300),
  });
  const itemInsert = fake.calls.find(
    (call) => call.table === "rab_items" && call.op === "insert",
  );
  assert.equal(itemInsert.payload.description.length, 2000);
  assert.equal(itemInsert.payload.unit.length, 64);
  assert.equal(itemInsert.payload.group_name.length, 250);
  assert.equal(itemInsert.payload.subgroup_name.length, 250);
  assert.equal(itemInsert.payload.item_group_name.length, 250);
  assert.equal(itemInsert.payload.volume, 1.234568);
  assert.equal(itemInsert.payload.unit_price, 1000);

  await data.updateWorkItemRecord("item-1", {
    description: "E".repeat(2100),
    unit: "V".repeat(90),
    groupName: "H".repeat(280),
    subgroupName: "T".repeat(280),
    itemGroupName: "J".repeat(280),
  });
  const itemUpdate = fake.calls.find(
    (call) => call.table === "rab_items" && call.op === "update",
  );
  assert.equal(itemUpdate.payload.description.length, 2000);
  assert.equal(itemUpdate.payload.unit.length, 64);
  assert.equal(itemUpdate.payload.group_name.length, 250);
  assert.equal(itemUpdate.payload.subgroup_name.length, 250);
  assert.equal(itemUpdate.payload.item_group_name.length, 250);

  fake.calls.length = 0;
  const fakeClient = createFakeSupabase((call) => {
    if (call.table === "rab_items" && call.op === "update") {
      return { data: [{ id: "item-1" }], error: null };
    }
    return { data: rowForInsert(call.payload), error: null };
  });
  const data2 = loadWithClient("lib/supabase/data.ts", fakeClient.client);
  await data2.updateWorkItemsStructureRecord([
    {
      id: "item-1",
      patch: {
        groupName: "A".repeat(300),
        subgroupName: "B".repeat(300),
        itemGroupName: "C".repeat(300),
        sortOrder: 2.9,
      },
    },
  ]);
  const structureUpdate = fakeClient.calls.find(
    (call) => call.table === "rab_items" && call.op === "update",
  );
  assert.equal(structureUpdate.payload.group_name.length, 250);
  assert.equal(structureUpdate.payload.subgroup_name.length, 250);
  assert.equal(structureUpdate.payload.item_group_name.length, 250);
  assert.equal(structureUpdate.payload.sort_order, 2);

  await catalog.createCatalogItemRecord({
    name: "K".repeat(250),
    category: "Kat".repeat(100),
    unit: "m2",
    unitPrice: 123.456,
    description: "Desc ".repeat(600),
  });
  const catalogInsert = fake.calls.find(
    (call) => call.table === "price_catalog" && call.op === "insert",
  );
  assert.equal(catalogInsert.payload.name.length, 200);
  assert.ok(catalogInsert.payload.category.length <= 100);
  assert.equal(catalogInsert.payload.description.length, 2000);
  assert.equal(catalogInsert.payload.unit_price, 123.46);

  await ahsp.createAhspAnalysisRecord({
    name: "A".repeat(260),
    category: "K".repeat(150),
    unit: "m3",
    description: "D".repeat(2400),
    overheadProfitPercent: 15,
  });
  const analysisInsert = fake.calls.find(
    (call) => call.table === "ahsp_analyses" && call.op === "insert",
  );
  assert.equal(analysisInsert.payload.name.length, 200);
  assert.ok(analysisInsert.payload.category.length <= 100);
  assert.equal(analysisInsert.payload.description.length, 2000);

  await ahsp.createAhspComponentRecord("analysis-1", {
    catalogItemId: null,
    resourceName: "R".repeat(260),
    resourceCategory: "Bahan",
    unit: "U".repeat(90),
    coefficient: 1.23456789,
    unitPrice: 5000.555,
  });
  const componentInsert = fake.calls.find(
    (call) => call.table === "ahsp_components" && call.op === "insert",
  );
  assert.equal(componentInsert.payload.resource_name.length, 200);
  assert.equal(componentInsert.payload.unit.length, 64);
  assert.equal(componentInsert.payload.coefficient, 1.234568);
  assert.equal(componentInsert.payload.unit_price, 5000.56);
});

test("legacy migration clamps text and quantizes numeric values before insert", async () => {
  const inserts = [];
  const fake = createFakeSupabase((call) => {
    if (call.op === "insert") {
      inserts.push(call.payload);
      return { data: null, error: null };
    }
    return { data: null, error: null };
  });
  const { migrateLegacySnapshot } = loadWithClient(
    "lib/supabase/migrate.ts",
    fake.client,
  );
  const calc = createLoader()("lib/rab-calc.ts");

  await migrateLegacySnapshot({
    projects: [
      {
        id: "p1",
        name: "P".repeat(260),
        client: "C".repeat(260),
        location: "L".repeat(400),
        startDate: "2026-12-23",
        status: "active",
      },
    ],
    documents: [
      {
        id: "d1",
        projectId: "p1",
        title: "T".repeat(300),
        createdAt: "2026-12-23T00:00:00.000Z",
      },
    ],
    workItems: {
      d1: [
        {
          id: "w1",
          description: "D".repeat(2300),
          volume: 1e15,
          unit: "U".repeat(90),
          unitPrice: 1e16,
        },
      ],
    },
  });

  const projectRow = inserts[0][0];
  assert.equal(projectRow.name.length, 200);
  assert.equal(projectRow.client.length, 200);
  assert.equal(projectRow.location.length, 300);
  const documentRow = inserts[1][0];
  assert.equal(documentRow.title.length, 200);
  const itemRow = inserts[2][0];
  assert.equal(itemRow.description.length, 2000);
  assert.equal(itemRow.unit.length, 64);
  assert.equal(itemRow.volume, calc.RAB_VOLUME_MAX);
  assert.equal(itemRow.unit_price, calc.RAB_UNIT_PRICE_MAX);
});

/* -------------------------------------------------------------------------- */
/*  3. Data-layer error mapping (mocked Supabase error payloads)              */
/* -------------------------------------------------------------------------- */

test("data layer maps PGRST116, 23505, 42501, expired JWT, and network failures safely", async () => {
  const errorFor = (error) => {
    const fake = createFakeSupabase(() => ({ data: null, error }));
    return fake.client;
  };

  const data23505 = loadWithClient("lib/supabase/data.ts", errorFor({
    code: "23505",
    message:
      'duplicate key value violates unique constraint "projects_pkey" on table public.projects',
    details: "Key (id)=(...) already exists.",
  }));
  await assert.rejects(
    () =>
      data23505.createProjectRecord({
        name: "Proyek",
        client: "",
        location: "",
        startDate: "2026-12-23",
        status: "active",
      }),
    (error) => {
      assert.match(error.message, /Data yang sama sudah terdaftar/);
      assert.equal(/projects_pkey|public\.projects|constraint/i.test(error.message), false);
      return true;
    },
  );

  const data42501 = loadWithClient("lib/supabase/data.ts", errorFor({
    code: "42501",
    message: 'permission denied for table rab_documents',
  }));
  await assert.rejects(
    () => data42501.deleteDocumentRecord("doc-1"),
    (error) => {
      assert.match(error.message, /tidak memiliki izin/i);
      assert.equal(/permission denied|rab_documents|table/i.test(error.message), false);
      return true;
    },
  );

  const dataPgrst = loadWithClient("lib/supabase/data.ts", errorFor({
    code: "PGRST116",
    message: "JSON object requested, multiple (or no) rows returned",
  }));
  await assert.rejects(
    () => dataPgrst.updateDocumentRecord("doc-1", { title: "Baru" }),
    /Data tidak ditemukan/,
  );

  const data403 = loadWithClient("lib/supabase/data.ts", errorFor({
    code: "PGRST301",
    message: "JWT expired",
  }));
  await assert.rejects(
    () =>
      data403.createWorkItemRecord("rab-1", {
        description: "Baru",
        volume: 1,
        unit: "m2",
        unitPrice: 1000,
      }),
    /Sesi Anda telah berakhir/,
  );

  const networkClient = createFakeSupabase((call) => {
    if (call.table === "projects") {
      return { data: null, error: { message: "TypeError: Failed to fetch" } };
    }
    return { data: [], error: null };
  });
  const dataNetwork = loadWithClient("lib/supabase/data.ts", networkClient.client);
  await assert.rejects(
    () => dataNetwork.fetchWorkspace(),
    /Tidak dapat menghubungi server/,
  );
});
