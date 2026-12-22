import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

// W5: mocked Supabase data layer, error mapping, pagination, structure
// chunking, SaveQueue races, and DataProvider structural-flush ordering.
// 100% isolated: the Supabase client is always a fake; no network calls.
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

function deferred() {
  let resolvePromise;
  let rejectPromise;
  const promise = new Promise((done, fail) => {
    resolvePromise = done;
    rejectPromise = fail;
  });
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

const settledTurn = () => new Promise((done) => setImmediate(done));
async function settle(turns = 5) {
  for (let i = 0; i < turns; i += 1) await settledTurn();
}

const LEAKY = {
  message:
    'duplicate key value violates unique constraint "rab_items_pkey" on table rab_items in schema public',
  details: 'Key (id)=(x) already exists in table "rab_items".',
  hint: "See migration 0007_rab_document_summaries.sql",
};

/** Fake Supabase client: fluent, thenable builder recording every call. */
function createFakeSupabase(handler) {
  const calls = [];
  let inFlight = 0;
  let maxInFlight = 0;
  function from(table) {
    const call = {
      table,
      op: "select",
      payload: undefined,
      selectCols: undefined,
      filters: {},
      range: null,
      single: null,
      activeAtStart: 0,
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
        inFlight += 1;
        call.activeAtStart = inFlight;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const run = Promise.resolve()
          .then(() => handler(call))
          .then(
            (value) => {
              inFlight -= 1;
              return value;
            },
            (err) => {
              inFlight -= 1;
              throw err;
            },
          );
        return run.then(onFulfilled, onRejected);
      },
    };
    return builder;
  }
  return {
    client: { from },
    calls,
    get maxInFlight() {
      return maxInFlight;
    },
  };
}

function loadData(client) {
  return sourceLoader({
    "./client": { getSupabaseClient: () => client },
  })("lib/supabase/data.ts");
}

const unusedClient = {
  from() {
    throw new Error("unused client must not be called");
  },
};
const pureData = () => loadData(unusedClient);

/* -------------------------------------------------------------------------- */
/* 1. Supabase error mapping                                                  */
/* -------------------------------------------------------------------------- */

const { mapSupabaseError } = sourceLoader()("lib/supabase/errors.ts");

const CODE_EXPECTATIONS = [
  ["42501", "Anda tidak memiliki izin untuk mengakses atau mengubah data ini."],
  ["23505", "Data yang sama sudah terdaftar."],
  ["23503", "Data referensi yang dipilih sudah tidak tersedia."],
  ["23514", "Nilai yang dimasukkan tidak memenuhi batas atau ketentuan data."],
  ["22001", "Teks yang dimasukkan terlalu panjang."],
  ["22003", "Angka yang dimasukkan melebihi batas yang dapat disimpan."],
  ["22P02", "Format data tidak valid."],
  ["PGRST116", "Data tidak ditemukan."],
  ["PGRST205", "Layanan data belum tersedia. Silakan coba lagi nanti."],
  ["PGRST301", "Sesi Anda telah berakhir. Silakan masuk kembali."],
];

test("errors: every known Postgres/PostgREST code maps, without leaking raw SQL/table/constraint", () => {
  const prevEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  const logged = [];
  const originalError = console.error;
  console.error = (...args) => logged.push(args);
  try {
    for (const [code, mapped] of CODE_EXPECTATIONS) {
      const err = mapSupabaseError("Gagal menyimpan", { code, ...LEAKY });
      assert.equal(err.message, `Gagal menyimpan. ${mapped}`, `code ${code}`);
      assert.doesNotMatch(err.message, /rab_items|pkey|constraint|migration|public|duplicate key/i, `code ${code} leaks`);
    }
    assert.equal(logged.length, 0, "no dev logging in production");
  } finally {
    console.error = originalError;
    if (prevEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevEnv;
  }
});

test("errors: custom overrides take precedence over defaults (exact message, no prefix)", () => {
  assert.equal(
    mapSupabaseError("Gagal menyimpan", { code: "23505", ...LEAKY }, { "23505": "Sudah ada data itu." }).message,
    "Sudah ada data itu.",
  );
  // Override also wins for an otherwise-unknown code.
  assert.equal(
    mapSupabaseError("Gagal", { code: "XX999", message: "weird" }, { XX999: "Pesan khusus." }).message,
    "Pesan khusus.",
  );
  // Empty override is falsy and falls through to the default mapping.
  assert.match(
    mapSupabaseError("Gagal", { code: "23505", message: "dup" }, { "23505": "" }).message,
    /sudah terdaftar/i,
  );
  // Whitespace-padded codes are trimmed before lookup.
  assert.match(
    mapSupabaseError("Gagal", { code: " 23505 ", message: "dup" }).message,
    /sudah terdaftar/i,
  );
});

test("errors: known code wins over network-flavoured raw text", () => {
  const err = mapSupabaseError("Gagal", { code: "23505", message: "Failed to fetch" });
  assert.match(err.message, /sudah terdaftar/i);
  assert.doesNotMatch(err.message, /internet/i);
});

test("errors: network failures map to the connectivity message", () => {
  const cases = [
    "TypeError: Failed to fetch",
    "fetch failed",
    "Load failed",
    "request timeout after 30000ms",
    "The operation was aborted",
    "NetworkError when attempting to fetch resource",
  ];
  for (const message of cases) {
    const err = mapSupabaseError("Gagal memuat", { message, details: LEAKY.details });
    assert.match(err.message, /^Gagal memuat\. Tidak dapat menghubungi server/, message);
    assert.doesNotMatch(err.message, /rab_items|timeout after/i, message);
  }
  // Network takes priority over auth wording when both appear.
  assert.match(
    mapSupabaseError("Gagal", { message: "timeout, session expired" }).message,
    /Tidak dapat menghubungi server/,
  );
});

test("errors: expired JWT / session failures map to the re-login message", () => {
  for (const message of ["JWT expired", "invalid jwt", "Not authenticated", "session expired", "Auth session missing"]) {
    const err = mapSupabaseError("Gagal", { message });
    assert.match(err.message, /Sesi Anda telah berakhir\. Silakan masuk kembali\./, message);
  }
});

test("errors: unknown / null errors fall back generically and never leak", () => {
  for (const raw of [
    { code: "XX000", ...LEAKY },
    { message: "something bizarre happened in rab_items" },
    { details: LEAKY.details, hint: LEAKY.hint },
    null,
    {},
    { message: "   " },
  ]) {
    const err = mapSupabaseError("Gagal menyimpan proyek", raw);
    assert.equal(err.message, "Gagal menyimpan proyek. Silakan coba lagi.");
    assert.doesNotMatch(err.message, /rab_items|pkey|migration|bizarre/i);
  }
});

/* -------------------------------------------------------------------------- */
/* 2. Pagination helper                                                       */
/* -------------------------------------------------------------------------- */

const { fetchAllPages } = sourceLoader()("lib/supabase/paginate.ts");

function pagedFetcher(rows, calls) {
  return async (from, to) => {
    calls.push([from, to]);
    return { data: rows.slice(from, to + 1), error: null };
  };
}

test("paginate: exact multiple of pageSize triggers one extra boundary page", async () => {
  const calls = [];
  const rows = await fetchAllPages("widget", pagedFetcher([1, 2, 3, 4], calls), { pageSize: 2 });
  assert.deepEqual(rows, [1, 2, 3, 4]);
  assert.deepEqual(calls, [
    [0, 1],
    [2, 3],
    [4, 5],
  ]);
});

test("paginate: empty dataset stops immediately; short last page stops without extra call", async () => {
  const emptyCalls = [];
  assert.deepEqual(await fetchAllPages("widget", pagedFetcher([], emptyCalls), { pageSize: 2 }), []);
  assert.deepEqual(emptyCalls, [[0, 1]]);

  const calls = [];
  assert.deepEqual(await fetchAllPages("widget", pagedFetcher([1, 2, 3, 4, 5], calls), { pageSize: 2 }), [1, 2, 3, 4, 5]);
  assert.deepEqual(calls, [
    [0, 1],
    [2, 3],
    [4, 5],
  ]);

  // data:null with no error is an empty page, not a crash.
  assert.deepEqual(
    await fetchAllPages("widget", async () => ({ data: null, error: null }), { pageSize: 2 }),
    [],
  );
});

test("paginate: mid-pagination failure throws the mapped error and never returns partial rows", async () => {
  const calls = [];
  const fetchPage = async (from, to) => {
    calls.push([from, to]);
    if (from === 0) return { data: [{ id: 1 }, { id: 2 }], error: null };
    return { data: null, error: { code: "42501", ...LEAKY } };
  };
  await assert.rejects(fetchAllPages("daftar item", fetchPage, { pageSize: 2 }), (err) => {
    assert.match(err.message, /Gagal memuat daftar item \(halaman 2\)\. Anda tidak memiliki izin/);
    assert.doesNotMatch(err.message, /rab_items|pkey|permission/i);
    return true;
  });
  assert.deepEqual(calls, [
    [0, 1],
    [2, 3],
  ]);
});

test("paginate: maxPages safety guard throws cleanly (and maxPages 0 fetches nothing)", async () => {
  const calls = [];
  const endless = async (from, to) => {
    calls.push([from, to]);
    return { data: [from], error: null }; // always a full page of size 1
  };
  await assert.rejects(fetchAllPages("widget", endless, { pageSize: 1, maxPages: 3 }), (err) => {
    assert.match(err.message, /Gagal memuat widget: melebihi batas 3 halaman\./);
    return true;
  });
  assert.equal(calls.length, 3);

  let called = 0;
  await assert.rejects(
    fetchAllPages("widget", async () => {
      called += 1;
      return { data: [], error: null };
    }, { maxPages: 0 }),
    /melebihi batas 0 halaman/,
  );
  assert.equal(called, 0);
});

test("paginate: pageSize is floored/min-1 and defaults to 500", async () => {
  const calls = [];
  await fetchAllPages("w", pagedFetcher([1, 2], calls), { pageSize: 2.9 });
  assert.deepEqual(calls[0], [0, 1]);

  const zeroCalls = [];
  await fetchAllPages("w", pagedFetcher([1], zeroCalls), { pageSize: 0 });
  assert.deepEqual(zeroCalls[0], [0, 0]);

  const defaultCalls = [];
  await fetchAllPages("w", pagedFetcher([1], defaultCalls));
  assert.deepEqual(defaultCalls, [[0, 499]]);
});

/* -------------------------------------------------------------------------- */
/* 3. Pure mapping / validation in data.ts                                    */
/* -------------------------------------------------------------------------- */

const projectRow = (overrides = {}) => ({
  id: "p1",
  name: "Proyek Satu",
  client: "Klien A",
  location: "Jakarta",
  date: "2026-01-15",
  status: "active",
  created_at: "2026-01-01T00:00:00Z",
  ...overrides,
});
const documentRow = (overrides = {}) => ({
  id: "abcdef12-3456-7890-abcd-ef1234567890",
  project_id: "p1",
  title: "Dokumen A",
  date: "2026-02-01",
  created_at: "2026-01-02T00:00:00Z",
  ...overrides,
});
const itemRow = (overrides = {}) => ({
  id: "i1",
  rab_id: "d1",
  description: "Pekerjaan pondasi",
  volume: 2,
  unit: "m3",
  unit_price: 1500,
  created_at: "2026-01-03T00:00:00Z",
  group_name: null,
  subgroup_name: null,
  item_group_name: null,
  sort_order: null,
  ...overrides,
});

test("normalizeDate: valid ISO dates pass (incl. leap day and surrounding whitespace)", () => {
  const { normalizeDate } = pureData();
  assert.equal(normalizeDate("2026-02-28"), "2026-02-28");
  assert.equal(normalizeDate("2024-02-29"), "2024-02-29"); // leap year
  assert.equal(normalizeDate(" 2026-01-15 "), "2026-01-15");
  assert.equal(normalizeDate("1999-12-31"), "1999-12-31");
});

test("normalizeDate: invalid calendar dates and malformed values become null", () => {
  const { normalizeDate } = pureData();
  const invalid = [
    "2026-02-30", // Feb never has 30 days (Date would roll into March)
    "2026-02-29", // 2026 is not a leap year
    "2023-02-29",
    "2026-04-31",
    "2026-06-31",
    "2026-13-01",
    "2026-00-01",
    "2026-01-00",
    "2026-01-32",
    "",
    "   ",
    null,
    undefined,
    "2026-1-15",
    "15/01/2026",
    "2026/01/15",
    "20260115",
    "2026-01-15T00:00:00Z",
    "abcd-ef-gh",
  ];
  for (const value of invalid) {
    assert.equal(normalizeDate(value), null, JSON.stringify(value));
  }
});

test("mapProjectRow: nullables to empty strings, unknown status coerced, derived totals zeroed", () => {
  const { mapProjectRow } = pureData();
  assert.deepEqual(mapProjectRow(projectRow()), {
    id: "p1",
    name: "Proyek Satu",
    client: "Klien A",
    location: "Jakarta",
    startDate: "2026-01-15",
    status: "active",
    createdAt: "2026-01-01T00:00:00Z",
    documentCount: 0,
    totalRab: 0,
  });
  const sparse = mapProjectRow(projectRow({ client: null, location: null, date: null, status: "bogus" }));
  assert.equal(sparse.client, "");
  assert.equal(sparse.location, "");
  assert.equal(sparse.startDate, "");
  assert.equal(sparse.status, "planning");
});

test("mapDocumentRow / mapDocumentSummaryRow: number derivation, title fallback, sanitized totals", () => {
  const { mapDocumentRow, mapDocumentSummaryRow } = pureData();
  const doc = mapDocumentRow(documentRow());
  assert.equal(doc.number, "RAB-2026-ABCDEF12");
  assert.equal(doc.title, "Dokumen A");
  assert.equal(doc.projectName, "");
  assert.equal(doc.total, 0);
  assert.equal(doc.itemCount, 0);
  assert.equal(mapDocumentRow(documentRow({ title: "" })).title, "Dokumen RAB");
  assert.equal(mapDocumentRow(documentRow({ title: null })).title, "Dokumen RAB");
  assert.equal(mapDocumentRow(documentRow({ date: null })).date, "");
  // Unparseable created_at falls back to the current year rather than NaN.
  assert.match(mapDocumentRow(documentRow({ created_at: "not-a-date" })).number, new RegExp(`^RAB-${new Date().getFullYear()}-`));

  const summary = mapDocumentSummaryRow(documentRow({ item_count: "7", total: "1500.5" }));
  assert.equal(summary.itemCount, 7);
  assert.equal(summary.total, 1500.5);
  assert.equal(mapDocumentSummaryRow(documentRow({ item_count: 3.9, total: 100 })).itemCount, 3);
  const negative = mapDocumentSummaryRow(documentRow({ item_count: -2, total: -50 }));
  assert.equal(negative.itemCount, 0);
  assert.equal(negative.total, 0);
  const garbage = mapDocumentSummaryRow(documentRow({ item_count: "abc", total: Number.NaN }));
  assert.equal(garbage.itemCount, 0);
  assert.equal(garbage.total, 0);
});

test("mapWorkItemRow: legacy rows omit all hierarchy fields; present values are trimmed", () => {
  const { mapWorkItemRow } = pureData();
  const legacy = mapWorkItemRow(itemRow());
  assert.deepEqual(legacy, {
    id: "i1",
    description: "Pekerjaan pondasi",
    volume: 2,
    unit: "m3",
    unitPrice: 1500,
  });
  for (const key of ["groupName", "subgroupName", "itemGroupName", "sortOrder"]) {
    assert.equal(key in legacy, false, key);
  }
  // Whitespace-only labels are omitted too.
  const blank = mapWorkItemRow(itemRow({ group_name: "   ", sort_order: Number.NaN }));
  assert.equal("groupName" in blank, false);
  assert.equal("sortOrder" in blank, false);

  const structured = mapWorkItemRow(itemRow({
    group_name: "  Group A ",
    subgroup_name: "Sub A",
    item_group_name: "",
    sort_order: 0,
  }));
  assert.equal(structured.groupName, "Group A");
  assert.equal(structured.subgroupName, "Sub A");
  assert.equal("itemGroupName" in structured, false);
  assert.equal(structured.sortOrder, 0); // 0 is a real value, kept
  // Non-number sort_order (e.g. string from a loose payload) is dropped.
  assert.equal("sortOrder" in mapWorkItemRow(itemRow({ sort_order: "5" })), false);
});

test("mapWorkItemRow: negative/NaN/garbage numbers clamp to 0; unit falls back to 'unit'", () => {
  const { mapWorkItemRow } = pureData();
  const dirty = mapWorkItemRow(itemRow({ volume: -3, unit_price: "abc", unit: "  ", description: null }));
  assert.equal(dirty.volume, 0);
  assert.equal(dirty.unitPrice, 0);
  assert.equal(dirty.unit, "unit");
  assert.equal(dirty.description, "");
  const strings = mapWorkItemRow(itemRow({ volume: "2.5", unit_price: "1000", unit: " Point " }));
  assert.equal(strings.volume, 2.5);
  assert.equal(strings.unitPrice, 1000);
  assert.equal(strings.unit, "Point"); // custom units preserved, trimmed
  assert.equal(mapWorkItemRow(itemRow({ volume: Number.POSITIVE_INFINITY })).volume, 0);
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
const domainItem = (id, volume, unitPrice) => ({ id, description: id, volume, unit: "m2", unitPrice });

test("recomputeWorkspace: loaded items recompute, lazy summaries preserved, loaded-empty zeroes", () => {
  const { recomputeWorkspace } = pureData();
  const out = recomputeWorkspace({
    projects: [domainProject("p1"), domainProject("p2")],
    documents: [
      domainDocument("d1", "p1", { total: 999, itemCount: 99, createdAt: "2026-01-03T00:00:00Z" }),
      domainDocument("d2", "p1", { total: 700, itemCount: 7.9, createdAt: "2026-01-02T00:00:00Z" }),
      domainDocument("d3", "p2", { total: 500, itemCount: 5, createdAt: "2026-01-01T00:00:00Z" }),
    ],
    items: {
      d1: [domainItem("a", 2, 100), domainItem("b", 1, 50)], // loaded: total 250, count 2
      // d2 absent => lazy: keep summary total 700, count trunc(7.9)=7
      d3: [], // loaded empty: total 0, count 0 (overrides summary)
    },
  });
  const byId = Object.fromEntries(out.documents.map((d) => [d.id, d]));
  assert.equal(byId.d1.total, 250);
  assert.equal(byId.d1.itemCount, 2);
  assert.equal(byId.d1.projectName, "Proyek p1");
  assert.equal(byId.d2.total, 700);
  assert.equal(byId.d2.itemCount, 7);
  assert.equal(byId.d3.total, 0);
  assert.equal(byId.d3.itemCount, 0);
  // Sorted newest first.
  assert.deepEqual(out.documents.map((d) => d.id), ["d1", "d2", "d3"]);
  // Lazy key stays absent; loaded-empty stays present.
  assert.equal("d2" in out.items, false);
  assert.deepEqual(out.items.d3, []);
  // Per-project aggregates.
  const p1 = out.projects.find((p) => p.id === "p1");
  const p2 = out.projects.find((p) => p.id === "p2");
  assert.equal(p1.documentCount, 2);
  assert.equal(p1.totalRab, 950); // 250 loaded + 700 lazy summary
  assert.equal(p2.documentCount, 1);
  assert.equal(p2.totalRab, 0);
});

test("recomputeWorkspace: orphans and unknown/non-array item entries are dropped; inputs untouched", () => {
  const { recomputeWorkspace } = pureData();
  const projects = [domainProject("p1")];
  const out = recomputeWorkspace({
    projects,
    documents: [
      domainDocument("d1", "p1", { total: 100, itemCount: 1 }),
      domainDocument("d-orphan", "missing-project", { total: 555, itemCount: 3 }),
    ],
    items: {
      d1: [domainItem("a", 1, 100)],
      "d-orphan": [domainItem("ghost", 9, 9)],
      "unknown-doc": [domainItem("ghost2", 9, 9)],
    },
  });
  assert.deepEqual(out.documents.map((d) => d.id), ["d1"]);
  assert.deepEqual(Object.keys(out.items), ["d1"]);
  assert.equal(out.projects[0].documentCount, 1);
  assert.equal(out.projects[0].totalRab, 100);
  assert.equal(projects[0].documentCount, 99); // input not mutated

  // Explicit undefined / non-array entries behave as lazy (not loaded).
  const lazy = recomputeWorkspace({
    projects: [domainProject("p1")],
    documents: [domainDocument("d1", "p1", { total: -5, itemCount: Number.NaN })],
    items: { d1: undefined },
  });
  assert.equal(lazy.documents[0].total, 0); // sanitized, not -5
  assert.equal(lazy.documents[0].itemCount, 0);
  assert.equal("d1" in lazy.items, false);
});

/* -------------------------------------------------------------------------- */
/* 5. fetchWorkspace: summary success, missing-view fallback, RLS no-fallback */
/* -------------------------------------------------------------------------- */

function pageOf(rows, call) {
  const [from, to] = call.range ?? [0, rows.length - 1];
  return { data: rows.slice(from, to + 1), error: null };
}
function workspaceHandler({ projects = [], summaries = [], documents = [], items = [], summaryError = null, projectError = null }) {
  return (call) => {
    if (call.table === "projects") {
      if (projectError) return { data: null, error: projectError };
      return pageOf(projects, call);
    }
    if (call.table === "rab_document_summaries") {
      if (summaryError) return { data: null, error: summaryError };
      return pageOf(summaries, call);
    }
    if (call.table === "rab_documents") return pageOf(documents, call);
    if (call.table === "rab_items") {
      const rows = call.filters.rab_id ? items.filter((r) => r.rab_id === call.filters.rab_id) : items;
      return pageOf(rows, call);
    }
    return { data: [], error: null };
  };
}

const wsProjects = [projectRow({ id: "p1" }), projectRow({ id: "p2", name: "Proyek Dua" })];
const wsSummaries = [
  { ...documentRow({ id: "d1", project_id: "p1" }), item_count: 2, total: 250 },
  { ...documentRow({ id: "d2", project_id: "p1", title: "Dokumen B", created_at: "2026-01-01T00:00:00Z" }), item_count: 0, total: 0 },
  { ...documentRow({ id: "d-orphan", project_id: "gone", title: "Yatim" }), item_count: 1, total: 10 },
];

test("fetchWorkspace: summaries path preserves totals, drops orphans, stays lazy (no rab_items read)", async () => {
  const fake = createFakeSupabase(workspaceHandler({ projects: wsProjects, summaries: wsSummaries }));
  const { fetchWorkspace } = loadData(fake.client);
  const ws = await fetchWorkspace();
  assert.deepEqual(ws.documents.map((d) => d.id), ["d1", "d2"]); // orphan dropped, newest first
  assert.equal(ws.documents[0].total, 250);
  assert.equal(ws.documents[0].itemCount, 2);
  assert.equal(ws.projects.find((p) => p.id === "p1").documentCount, 2);
  assert.equal(ws.projects.find((p) => p.id === "p1").totalRab, 250);
  assert.equal(fake.calls.some((c) => c.table === "rab_items"), false);
  assert.deepEqual(ws.items, {});
});

test("fetchWorkspace: missing summaries view (codes + message form) falls back to documents+item totals", async () => {
  const fallbackDocs = [
    documentRow({ id: "d1", project_id: "p1" }),
    documentRow({ id: "d2", project_id: "p1", title: "Dokumen B", created_at: "2026-01-01T00:00:00Z" }),
  ];
  const fallbackItems = [
    itemRow({ id: "a", rab_id: "d1", volume: 2, unit_price: 100 }), // 200
    itemRow({ id: "b", rab_id: "d1", volume: 1, unit_price: 50 }), // 50
    itemRow({ id: "c", rab_id: "d2", volume: -4, unit_price: 999 }), // clamped 0
  ];
  const errors = [
    { code: "PGRST205", message: "Could not find the table 'public.rab_document_summaries' in the schema cache" },
    { code: "42P01", message: 'relation "rab_document_summaries" does not exist' },
    { code: "42703", message: "column rab_document_summaries.item_count does not exist" },
    { message: "Could not find the table 'public.rab_document_summaries' in the schema cache" },
  ];
  for (const summaryError of errors) {
    const fake = createFakeSupabase(workspaceHandler({
      projects: wsProjects,
      documents: fallbackDocs,
      items: fallbackItems,
      summaryError,
    }));
    const { fetchWorkspace } = loadData(fake.client);
    const ws = await fetchWorkspace();
    const d1 = ws.documents.find((d) => d.id === "d1");
    const d2 = ws.documents.find((d) => d.id === "d2");
    assert.equal(d1.total, 250, JSON.stringify(summaryError));
    assert.equal(d1.itemCount, 2);
    assert.equal(d2.total, 0);
    assert.equal(d2.itemCount, 1); // count includes the clamped row
    assert.equal(fake.calls.some((c) => c.table === "rab_documents"), true);
    assert.equal(fake.calls.some((c) => c.table === "rab_items"), true);
    assert.deepEqual(ws.items, {}); // still lazy after fallback
  }
});

test("fetchWorkspace: RLS error on summaries must NOT silently fall back — it throws mapped", async () => {
  const fake = createFakeSupabase(workspaceHandler({
    projects: wsProjects,
    summaries: wsSummaries,
    documents: [documentRow()],
    summaryError: { code: "42501", ...LEAKY },
  }));
  const { fetchWorkspace } = loadData(fake.client);
  await assert.rejects(fetchWorkspace(), (err) => {
    assert.match(err.message, /tidak memiliki izin/i);
    assert.doesNotMatch(err.message, /rab_items|pkey|permission denied/i);
    return true;
  });
  assert.equal(fake.calls.some((c) => c.table === "rab_documents"), false);
  assert.equal(fake.calls.some((c) => c.table === "rab_items"), false);
});

test("fetchWorkspace: projects read failure throws mapped error (no partial workspace)", async () => {
  const fake = createFakeSupabase(workspaceHandler({
    projects: wsProjects,
    summaries: wsSummaries,
    projectError: { code: "42501", ...LEAKY },
  }));
  const { fetchWorkspace } = loadData(fake.client);
  await assert.rejects(fetchWorkspace(), /Gagal memuat daftar proyek \(halaman 1\)\. Anda tidak memiliki izin/);
});

/* -------------------------------------------------------------------------- */
/* 6. Write sanitization: create / update / insert work items                 */
/* -------------------------------------------------------------------------- */

function echoInsertedRow(payload) {
  return {
    id: payload.id ?? "srv-1",
    rab_id: payload.rab_id,
    description: payload.description,
    volume: payload.volume,
    unit: payload.unit,
    unit_price: payload.unit_price,
    created_at: "2026-01-01T00:00:00Z",
    group_name: payload.group_name ?? null,
    subgroup_name: payload.subgroup_name ?? null,
    item_group_name: payload.item_group_name ?? null,
    sort_order: payload.sort_order ?? null,
  };
}

test("createWorkItemRecord: negative/NaN/Infinity clamp to 0, sortOrder truncated, labels trimmed, id preserved", async () => {
  const fake = createFakeSupabase((call) => ({ data: echoInsertedRow(call.payload), error: null }));
  const { createWorkItemRecord } = loadData(fake.client);
  const created = await createWorkItemRecord("d1", {
    id: "client-id-1",
    description: "Pekerjaan",
    volume: -5,
    unit: "m2",
    unitPrice: Number.NaN,
    groupName: "  Group A ",
    subgroupName: "   ",
    itemGroupName: undefined,
    sortOrder: 3.9,
  });
  assert.equal(fake.calls.length, 1);
  const payload = fake.calls[0].payload;
  assert.equal(payload.id, "client-id-1");
  assert.equal(payload.volume, 0);
  assert.equal(payload.unit_price, 0);
  assert.equal(payload.group_name, "Group A");
  assert.equal(payload.subgroup_name, null);
  assert.equal(payload.item_group_name, null);
  assert.equal(payload.sort_order, 3);
  assert.equal(created.volume, 0);
  assert.equal(created.groupName, "Group A");

  // Defaults: volume 1, unitPrice 0, unit m2, sort_order null; Infinity -> 0.
  const fake2 = createFakeSupabase((call) => ({ data: echoInsertedRow(call.payload), error: null }));
  await loadData(fake2.client).createWorkItemRecord("d1", { volume: Number.POSITIVE_INFINITY });
  assert.equal(fake2.calls[0].payload.volume, 0);
  const fake3 = createFakeSupabase((call) => ({ data: echoInsertedRow(call.payload), error: null }));
  await loadData(fake3.client).createWorkItemRecord("d1");
  assert.equal(fake3.calls[0].payload.volume, 1);
  assert.equal(fake3.calls[0].payload.unit_price, 0);
  assert.equal(fake3.calls[0].payload.unit, "m2");
  assert.equal(fake3.calls[0].payload.sort_order, null);
  assert.equal("id" in fake3.calls[0].payload, false);
});

test("updateWorkItemRecord: sanitizes patch, empty/undefined-only patches skip the network entirely", async () => {
  const fake = createFakeSupabase((call) => {
    const p = call.payload;
    return {
      data: {
        id: "i1",
        rab_id: "d1",
        description: p.description ?? "Lama",
        volume: p.volume ?? 1,
        unit: p.unit ?? "m2",
        unit_price: p.unit_price ?? 100,
        created_at: "2026-01-01T00:00:00Z",
        group_name: "group_name" in p ? p.group_name : null,
        subgroup_name: null,
        item_group_name: null,
        sort_order: "sort_order" in p ? p.sort_order : null,
      },
      error: null,
    };
  });
  const { updateWorkItemRecord } = loadData(fake.client);
  const updated = await updateWorkItemRecord("i1", {
    volume: -2,
    unitPrice: Number.NaN,
    sortOrder: 4.8,
    groupName: "  X ",
  });
  assert.deepEqual(fake.calls[0].payload, { volume: 0, unit_price: 0, group_name: "X", sort_order: 4 });
  assert.equal(fake.calls[0].filters.id, "i1");
  assert.equal(updated.sortOrder, 4);

  // sort_order: null is a real patch (clears ordering); NaN becomes null too.
  await updateWorkItemRecord("i1", { sortOrder: null });
  assert.deepEqual(fake.calls[1].payload, { sort_order: null });
  await updateWorkItemRecord("i1", { sortOrder: Number.NaN });
  assert.deepEqual(fake.calls[2].payload, { sort_order: null });

  const before = fake.calls.length;
  assert.equal(await updateWorkItemRecord("i1", {}), null);
  assert.equal(await updateWorkItemRecord("i1", { description: undefined, volume: undefined }), null);
  assert.equal(fake.calls.length, before); // no network for no-ops
});

test("insertWorkItemsRecord: sanitizes rows, staggers created_at by 1ms, empty input skips network", async () => {
  const fake = createFakeSupabase((call) => ({
    data: call.payload.map((p, i) => ({ ...echoInsertedRow(p), id: `srv-${i}` })),
    error: null,
  }));
  const { insertWorkItemsRecord } = loadData(fake.client);
  const baseTime = Date.parse("2026-01-01T00:00:00.000Z");
  const inserted = await insertWorkItemsRecord("d1", [
    { description: "A", volume: -1, unit: "m2", unitPrice: 100, groupName: " G ", sortOrder: 2.9 },
    { description: "B", volume: Number.NaN, unit: "unit", unitPrice: -50 },
    { description: "C", volume: 3, unit: "m", unitPrice: 10, sortOrder: Number.NaN },
  ], baseTime);
  const rows = fake.calls[0].payload;
  assert.equal(rows[0].volume, 0);
  assert.equal(rows[0].group_name, "G");
  assert.equal(rows[0].sort_order, 2);
  assert.equal(rows[1].volume, 0);
  assert.equal(rows[1].unit_price, 0);
  assert.equal(rows[1].sort_order, null);
  assert.equal(rows[2].sort_order, null);
  assert.deepEqual(rows.map((r) => r.created_at), [
    "2026-01-01T00:00:00.000Z",
    "2026-01-01T00:00:00.001Z",
    "2026-01-01T00:00:00.002Z",
  ]);
  assert.deepEqual(inserted.map((i) => i.id), ["srv-0", "srv-1", "srv-2"]);

  const quiet = createFakeSupabase(() => {
    throw new Error("must not be called");
  });
  assert.deepEqual(await loadData(quiet.client).insertWorkItemsRecord("d1", []), []);
  assert.equal(quiet.calls.length, 0);
});

test("work-item writes: server errors surface as mapped writeError without leaking internals", async () => {
  const fake = createFakeSupabase(() => ({ data: null, error: { code: "23505", ...LEAKY } }));
  const { insertWorkItemsRecord, createWorkItemRecord } = loadData(fake.client);
  await assert.rejects(
    insertWorkItemsRecord("d1", [{ description: "A", volume: 1, unit: "m2", unitPrice: 1 }]),
    (err) => {
      assert.match(err.message, /Gagal menyalin item pekerjaan\. Data yang sama sudah terdaftar\./);
      assert.doesNotMatch(err.message, /rab_items|pkey|constraint/i);
      return true;
    },
  );
  await assert.rejects(createWorkItemRecord("d1", {}), /Gagal menambah item pekerjaan\. Data yang sama sudah terdaftar\./);
});

test("createProjectRecord/updateDocumentRecord: date normalization and empty-patch guard hit the payload", async () => {
  const fake = createFakeSupabase((call) => ({
    data: call.table === "projects"
      ? projectRow({ name: call.payload.name, date: call.payload.date })
      : documentRow({ title: call.payload.title ?? "Dokumen", date: call.payload.date ?? null }),
    error: null,
  }));
  const data = loadData(fake.client);
  await data.createProjectRecord({ name: "  P  ", client: " ", location: "", startDate: "2026-02-30", status: "active" });
  // 2026-02-30 is not a real calendar date -> stored as null, never rolled over.
  assert.equal(fake.calls[0].payload.date, null);
  assert.equal(fake.calls[0].payload.name, "P");
  assert.equal(fake.calls[0].payload.client, null);

  await data.updateDocumentRecord("d1", { date: " 2024-02-29 " });
  assert.equal(fake.calls[1].payload.date, "2024-02-29");

  const before = fake.calls.length;
  await assert.rejects(data.updateDocumentRecord("d1", {}), /Tidak ada perubahan dokumen/);
  assert.equal(fake.calls.length, before);
});

/* -------------------------------------------------------------------------- */
/* 7. updateWorkItemsStructureRecord chunking (25 per wave)                   */
/* -------------------------------------------------------------------------- */

function structureUpdates(count, failId = null) {
  return Array.from({ length: count }, (_, i) => ({
    id: `id-${i}`,
    patch: { groupName: `G${i}` },
  })).concat(failId ? [] : []);
}
function structureClient(failId = null) {
  return createFakeSupabase(async (call) => {
    await settledTurn();
    if (failId && call.filters.id === failId) {
      return { data: null, error: { code: "42501", ...LEAKY } };
    }
    return { data: [{ id: call.filters.id }], error: null };
  });
}

test("structure chunking: 25 rows = 1 wave, 26 = 25+1, 60 = 25+25+10; concurrency never exceeds 25", async () => {
  const cases = [
    { count: 25, waves: [[0, 25]] },
    { count: 26, waves: [[0, 25], [25, 26]] },
    { count: 60, waves: [[0, 25], [25, 50], [50, 60]] },
  ];
  for (const { count, waves } of cases) {
    const fake = structureClient();
    const { updateWorkItemsStructureRecord } = loadData(fake.client);
    await updateWorkItemsStructureRecord(structureUpdates(count));
    assert.equal(fake.calls.length, count, `count ${count}`);
    assert.ok(fake.maxInFlight <= 25, `count ${count} maxInFlight ${fake.maxInFlight}`);
    assert.equal(fake.maxInFlight, Math.min(count, 25), `count ${count} should saturate its wave`);
    // Starts happen in input order with per-item payloads.
    assert.deepEqual(fake.calls.map((c) => c.filters.id), Array.from({ length: count }, (_, i) => `id-${i}`));
    assert.deepEqual(fake.calls[0].payload, { group_name: "G0" });
    // Wave boundaries: first call of each later wave starts with nothing in flight.
    for (const [start] of waves.slice(1)) {
      assert.equal(fake.calls[start].activeAtStart, 1, `count ${count} wave start ${start}`);
    }
    assert.equal(fake.calls[0].activeAtStart, 1);
    if (count > 26) assert.ok(fake.calls[26].activeAtStart > 1);
  }
});

test("structure chunking: empty patches and empty ids are skipped; sortOrder truncated in payload", async () => {
  const fake = structureClient();
  const { updateWorkItemsStructureRecord } = loadData(fake.client);
  await updateWorkItemsStructureRecord([
    { id: "skip-empty", patch: {} },
    { id: "", patch: { groupName: "X" } },
    { id: "skip-undef", patch: { groupName: undefined, sortOrder: undefined } },
    { id: "keep-1", patch: { sortOrder: 5.9 } },
    { id: "keep-2", patch: { groupName: "  " } },
    { id: "keep-3", patch: { sortOrder: Number.NaN } },
  ]);
  assert.deepEqual(fake.calls.map((c) => c.filters.id), ["keep-1", "keep-2", "keep-3"]);
  assert.deepEqual(fake.calls[0].payload, { sort_order: 5 });
  assert.deepEqual(fake.calls[1].payload, { group_name: null });
  assert.deepEqual(fake.calls[2].payload, { sort_order: null });

  const quiet = structureClient();
  await loadData(quiet.client).updateWorkItemsStructureRecord([]);
  assert.equal(quiet.calls.length, 0);
});

test("structure chunking: failure in chunk 2 surfaces mapped writeError and chunk 3 never starts", async () => {
  const fake = structureClient("id-30");
  const { updateWorkItemsStructureRecord } = loadData(fake.client);
  await assert.rejects(updateWorkItemsStructureRecord(structureUpdates(60)), (err) => {
    assert.match(err.message, /Gagal memperbarui struktur item pekerjaan\. Anda tidak memiliki izin/);
    assert.doesNotMatch(err.message, /rab_items|pkey|permission denied/i);
    return true;
  });
  assert.equal(fake.calls.length, 50); // wave 1 (25) + wave 2 (25); wave 3 untouched
  assert.equal(fake.calls.some((c) => c.filters.id === "id-55"), false);
});

test("structure chunking: failure in chunk 1 aborts before chunk 2", async () => {
  const fake = structureClient("id-0");
  const { updateWorkItemsStructureRecord } = loadData(fake.client);
  await assert.rejects(updateWorkItemsStructureRecord(structureUpdates(26)), /tidak memiliki izin/i);
  assert.equal(fake.calls.length, 25);
  assert.equal(fake.calls.some((c) => c.filters.id === "id-25"), false);
});

/* -------------------------------------------------------------------------- */
/* 8. SaveQueue races (direct, mocked I/O)                                    */
/* -------------------------------------------------------------------------- */

const { SaveQueue } = sourceLoader()("lib/save-queue.ts");
const DOC_A = "doc-a";
const DOC_B = "doc-b";

function queueHarness(t, writeItemImpl, handlers = {}) {
  const writes = [];
  const queue = new SaveQueue({
    writeItem(id, patch) {
      const request = deferred();
      writes.push({ id, patch, request });
      if (writeItemImpl) return writeItemImpl(id, patch, request, writes.length);
      return request.promise;
    },
    writeDocument: async () => {
      throw new Error("unused");
    },
    createItem: async () => {
      throw new Error("unused");
    },
    fetchItem: async () => null,
    deleteItem: async () => {},
  }, handlers, { debounceMs: 60_000 });
  t.after(() => queue.clearAll());
  return { queue, writes };
}

test("SaveQueue: rapid edits coalesce per item across multiple items and documents", async (t) => {
  const { queue, writes } = queueHarness(t);
  queue.updateItem(DOC_A, "a1", { description: "A" });
  queue.updateItem(DOC_A, "a1", { description: "AB", volume: 2 });
  queue.updateItem(DOC_A, "a1", { description: "ABC" });
  queue.updateItem(DOC_A, "a2", { description: "X" });
  queue.updateItem(DOC_A, "a2", { unitPrice: 42 });
  queue.updateItem(DOC_B, "b1", { description: "Y" });
  queue.updateItem(DOC_B, "b1", { description: "YZ", unitPrice: 7 });
  assert.equal(queue.snapshot(DOC_A).phase, "pending");
  assert.equal(queue.snapshot(DOC_B).phase, "pending");
  assert.equal(writes.length, 0);

  const flushA = queue.flushDocument(DOC_A);
  await settle();
  assert.deepEqual(writes.map((w) => [w.id, w.patch]), [
    ["a1", { description: "ABC", volume: 2 }],
    ["a2", { description: "X", unitPrice: 42 }],
  ]);
  for (const w of writes) w.request.resolve();
  await flushA;
  assert.equal(queue.snapshot(DOC_A).phase, "saved");
  assert.equal(queue.snapshot(DOC_B).phase, "pending"); // other document untouched

  const flushB = queue.flushDocument(DOC_B);
  await settle();
  assert.deepEqual(writes.at(-1).patch, { description: "YZ", unitPrice: 7 });
  writes.at(-1).request.resolve();
  await flushB;
  assert.equal(queue.snapshot(DOC_B).phase, "saved");
  assert.equal(queue.hasUnsavedChanges(), false);
});

test("SaveQueue: out-of-order acks across items never mark a newer dirty revision saved", async (t) => {
  const phases = [];
  let queueRef;
  const { queue, writes } = queueHarness(t, null, {
    onChanged: (id) => {
      if (queueRef) phases.push(queueRef.snapshot(id).phase);
    },
  });
  queueRef = queue;
  queue.updateItem(DOC_A, "a1", { description: "A1" });
  queue.updateItem(DOC_A, "a2", { description: "A2" });
  const flushing = queue.flushDocument(DOC_A);
  await settle();
  assert.equal(writes.length, 2);

  // Newer revision of a1 while its first write is still in flight.
  queue.updateItem(DOC_A, "a1", { description: "A1-newer" });
  // a2 acknowledges first (out of order relative to a1).
  writes.find((w) => w.id === "a2").request.resolve();
  await settle();
  assert.equal(queue.snapshot(DOC_A).phase, "saving");
  // a1's first (stale) ack arrives: the newer revision must go out next,
  // and the document must still not read "saved".
  writes.find((w) => w.id === "a1").request.resolve();
  await settle();
  assert.equal(writes.length, 3);
  assert.deepEqual(writes.at(-1).patch, { description: "A1-newer" });
  assert.equal(queue.snapshot(DOC_A).phase, "saving");
  assert.equal(phases.includes("saved"), false);

  writes.at(-1).request.resolve();
  await flushing;
  assert.equal(queue.snapshot(DOC_A).phase, "saved");
});

test("SaveQueue: document patch acks arriving behind a newer patch keep state saving until the latest ack", async (t) => {
  const docWrites = [];
  const queue = new SaveQueue({
    writeItem: async () => {},
    writeDocument(id, patch) {
      const request = deferred();
      docWrites.push({ id, patch, request });
      return request.promise;
    },
    createItem: async () => {},
    fetchItem: async () => null,
    deleteItem: async () => {},
  }, {}, { debounceMs: 60_000 });
  t.after(() => queue.clearAll());

  const first = queue.updateDocument(DOC_A, { title: "First" });
  await settle();
  const second = queue.updateDocument(DOC_A, { title: "Second", date: "2026-11-22" });
  assert.deepEqual(docWrites.map((w) => w.patch), [{ title: "First" }]);

  docWrites[0].request.resolve({ id: DOC_A, title: "First" });
  await settle();
  assert.equal(queue.snapshot(DOC_A).phase, "saving"); // stale ack did not save
  assert.deepEqual(docWrites[1].patch, { title: "Second", date: "2026-11-22" });

  docWrites[1].request.resolve({ id: DOC_A, title: "Second", date: "2026-11-22" });
  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(r2.title, "Second");
  assert.equal(r1.title, "Second"); // updateDocument returns latest known result
  assert.equal(queue.snapshot(DOC_A).phase, "saved");
});

test("SaveQueue: RLS/network failure retains the merged patch for explicit retry(documentId) and recovers", async (t) => {
  const rlsMessage = mapSupabaseError("Gagal memperbarui item pekerjaan", { code: "42501", ...LEAKY }).message;
  const networkMessage = mapSupabaseError("Gagal memperbarui item pekerjaan", { message: "Failed to fetch" }).message;
  const { queue, writes } = queueHarness(t);

  // Another document has an unrelated pending edit; retry(A) must not touch it.
  queue.updateItem(DOC_B, "b1", { description: "Keep pending" });

  queue.updateItem(DOC_A, "a1", { description: "A", unitPrice: 50 });
  const flushing = queue.flushDocument(DOC_A);
  const flushFailure = assert.rejects(flushing, /tidak memiliki izin/i);
  await settle();
  // Newer field arrives while the doomed write is in flight.
  queue.updateItem(DOC_A, "a1", { volume: 3 });
  writes[0].request.reject(new Error(rlsMessage));
  await flushFailure;

  assert.deepEqual(queue.snapshot(DOC_A), { phase: "error", message: rlsMessage });
  assert.equal(queue.hasUnsavedChanges(), true);
  assert.equal(writes.length, 1); // no silent best-effort resend

  // First explicit retry fails too (network) and still retains everything.
  const retry1 = queue.retry(DOC_A);
  const retry1Failure = assert.rejects(retry1, /Tidak dapat menghubungi server/);
  await settle();
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1].patch, { description: "A", unitPrice: 50, volume: 3 });
  writes[1].request.reject(new Error(networkMessage));
  await retry1Failure;
  assert.deepEqual(queue.snapshot(DOC_A), { phase: "error", message: networkMessage });
  assert.equal(writes.some((w) => w.id === "b1"), false);

  // Second retry (now healthy) sends the same merged patch and clears to saved.
  const retry2 = queue.retry(DOC_A);
  assert.equal(queue.retry(DOC_A), retry2); // concurrent retries coalesce
  await settle();
  assert.equal(writes.length, 3);
  assert.deepEqual(writes[2].patch, { description: "A", unitPrice: 50, volume: 3 });
  writes[2].request.resolve();
  await retry2;
  assert.equal(queue.snapshot(DOC_A).phase, "saved");

  // Document B was never flushed by A's retries.
  assert.equal(queue.snapshot(DOC_B).phase, "pending");
  const flushB = queue.flushDocument(DOC_B);
  await settle();
  writes.at(-1).request.resolve();
  await flushB;
  assert.equal(queue.snapshot(DOC_B).phase, "saved");
});

test("SaveQueue: failed document patch is retained and recovered by retry(documentId)", async (t) => {
  const docWrites = [];
  let attempt = 0;
  const queue = new SaveQueue({
    writeItem: async () => {},
    writeDocument(id, patch) {
      attempt += 1;
      if (attempt === 1) return Promise.reject(new Error("offline"));
      const request = deferred();
      docWrites.push({ id, patch, request });
      return request.promise;
    },
    createItem: async () => {},
    fetchItem: async () => null,
    deleteItem: async () => {},
  }, {}, { debounceMs: 60_000 });
  t.after(() => queue.clearAll());

  await assert.rejects(
    queue.updateDocument(DOC_A, { title: "Judul", date: "2026-11-22" }),
    /offline/,
  );
  assert.deepEqual(queue.snapshot(DOC_A), { phase: "error", message: "offline" });
  assert.equal(queue.getDocumentWriteError(DOC_A), "offline");

  const retrying = queue.retry(DOC_A);
  await settle();
  assert.deepEqual(docWrites[0].patch, { title: "Judul", date: "2026-11-22" });
  docWrites[0].request.resolve({ id: DOC_A, title: "Judul", date: "2026-11-22" });
  await retrying;
  assert.equal(queue.snapshot(DOC_A).phase, "saved");
  assert.equal(queue.getDocumentWriteError(DOC_A), null);
});

/* -------------------------------------------------------------------------- */
/* 9. DataProvider structural mutations flush pending edits first             */
/* -------------------------------------------------------------------------- */

function providerWorkspace() {
  const item = (id, overrides = {}) => ({
    id,
    description: `Item ${id}`,
    volume: 1,
    unit: "m2",
    unitPrice: 100,
    ...overrides,
  });
  return {
    projects: [{
      id: "p1",
      name: "Proyek Satu",
      client: "Klien",
      location: "Jakarta",
      startDate: "2026-01-01",
      status: "active",
      createdAt: "2026-01-01T00:00:00Z",
      documentCount: 1,
      totalRab: 400,
    }],
    documents: [{
      id: DOC_A,
      number: "RAB-2026-AAAAAA",
      title: "Dokumen A",
      projectId: "p1",
      projectName: "Proyek Satu",
      date: "2026-01-10",
      total: 400,
      itemCount: 3,
      createdAt: "2026-01-02T00:00:00Z",
    }],
    items: {
      [DOC_A]: [
        item("item-1", { groupName: "Group A", subgroupName: "Sub A", sortOrder: 1 }),
        item("item-2", { volume: 2, groupName: "Group A", subgroupName: "Sub A", sortOrder: 2 }),
        item("item-3", { groupName: "Group B", sortOrder: 3 }),
      ],
    },
  };
}

function providerFixture(dataOverrides = {}) {
  const slots = [];
  const effects = [];
  let cursor = 0;
  function depsEqual(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) if (!Object.is(a[i], b[i])) return false;
    return true;
  }
  function useState(initial) {
    const slot = cursor++;
    if (!(slot in slots)) slots[slot] = typeof initial === "function" ? initial() : initial;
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

  const events = [];
  const baseItems = providerWorkspace().items[DOC_A];
  const findItem = (id) => baseItems.find((i) => i.id === id) ?? { ...baseItems[0], id };
  const dataMock = {
    EMPTY_WORKSPACE: { projects: [], documents: [], items: {} },
    fetchWorkspace: async () => providerWorkspace(),
    fetchDocumentItems: async () => providerWorkspace().items[DOC_A],
    recomputeWorkspace: pureData().recomputeWorkspace,
    countDocumentItems: async () => 3,
    createProjectRecord: async (input) => ({ ...input, id: "p-new", createdAt: "2026-01-01T00:00:00Z", documentCount: 0, totalRab: 0 }),
    updateProjectRecord: async (id, input) => ({ ...input, id, createdAt: "2026-01-01T00:00:00Z", documentCount: 0, totalRab: 0 }),
    deleteProjectRecord: async () => {},
    createDocumentRecord: async (input) => ({ ...input, id: "d-new", number: "RAB-2026-NEW", projectName: "", total: 0, itemCount: 0, createdAt: "2026-01-01T00:00:00Z" }),
    updateDocumentRecord: async (id, patch) => ({ ...providerWorkspace().documents[0], ...patch }),
    deleteDocumentRecord: async () => {},
    createWorkItemRecord: async (_docId, preset) => ({ ...findItem("item-1"), ...preset }),
    fetchWorkItemRecord: async () => null,
    deleteWorkItemRecord: async () => {},
    updateWorkItemRecord: async (itemId, patch) => {
      events.push({ type: "item", id: itemId, patch });
      return { ...findItem(itemId), ...patch };
    },
    updateWorkItemsStructureRecord: async (updates) => {
      events.push({ type: "structure", updates });
    },
    insertWorkItemsRecord: async (_docId, items) => items.map((i) => ({ ...findItem("item-1"), ...i })),
    ...dataOverrides,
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
  return { render, events };
}

test("DataProvider.renameGroup: pending item edit is flushed before the structural write", async () => {
  const writeRequest = deferred();
  const order = [];
  const { render, events } = providerFixture({
    updateWorkItemRecord: (itemId, patch) => {
      order.push(`item:${itemId}`);
      return writeRequest.promise.then(() => ({ ...providerWorkspace().items[DOC_A][0], ...patch }));
    },
    updateWorkItemsStructureRecord: async (updates) => {
      order.push("structure");
      events.push({ type: "structure", updates });
    },
  });
  await render().refresh();
  const data = render();
  data.updateWorkItem(DOC_A, "item-1", { description: "Edited before rename" });

  const renaming = data.renameGroup(DOC_A, { level: "group", groupName: "Group A" }, "Group Baru");
  await settle();
  assert.deepEqual(order, ["item:item-1"]); // structural write has NOT happened yet

  writeRequest.resolve();
  await renaming;
  assert.deepEqual(order, ["item:item-1", "structure"]);
  const structure = events.find((e) => e.type === "structure");
  assert.deepEqual(
    structure.updates.map((u) => [u.id, u.patch.groupName]),
    [["item-1", "Group Baru"], ["item-2", "Group Baru"]],
  );
  const items = render().getDocumentDetail(DOC_A).items;
  assert.equal(items[0].groupName, "Group Baru");
  assert.equal(items[0].description, "Edited before rename");
  assert.equal(items[2].groupName, "Group B"); // untouched
  assert.equal(render().getDocumentSaveState(DOC_A).phase, "saved");
});

test("DataProvider.moveItemToGroup / reorderItem: pending edits flush before structural writes", async () => {
  // moveItemToGroup
  {
    const { render, events } = providerFixture();
    await render().refresh();
    const data = render();
    data.updateWorkItem(DOC_A, "item-1", { unitPrice: 777 });
    await data.moveItemToGroup(DOC_A, "item-1", { groupName: "Group B" });
    assert.deepEqual(events.map((e) => e.type), ["item", "structure"]);
    assert.deepEqual(events[0].patch, { unitPrice: 777 });
    const moved = events[1].updates.find((u) => u.id === "item-1");
    assert.equal(moved.patch.groupName, "Group B");
    assert.equal(render().getDocumentDetail(DOC_A).items.find((i) => i.id === "item-1").groupName, "Group B");
  }
  // reorderItem
  {
    const { render, events } = providerFixture();
    await render().refresh();
    const data = render();
    data.updateWorkItem(DOC_A, "item-2", { description: "Edited before reorder" });
    await data.reorderItem(DOC_A, "item-1", "down");
    assert.deepEqual(events.map((e) => e.type), ["item", "structure"]);
    assert.deepEqual(
      events[1].updates.map((u) => [u.id, u.patch.sortOrder]).sort((a, b) => a[1] - b[1]),
      [["item-2", 1], ["item-1", 2]],
    );
    const reordered = render().getDocumentDetail(DOC_A).items;
    assert.equal(reordered.find((i) => i.id === "item-1").sortOrder, 2);
    assert.equal(reordered.find((i) => i.id === "item-2").sortOrder, 1);
    assert.equal(reordered.find((i) => i.id === "item-2").description, "Edited before reorder");
  }
});

test("DataProvider structural ops: pre-flush failure aborts the structural write cleanly; retry recovers the edit only", async () => {
  let attempts = 0;
  const structureCalls = [];
  const { render } = providerFixture({
    updateWorkItemRecord: async (itemId, patch) => {
      attempts += 1;
      if (attempts === 1) throw new Error("offline");
      return { ...providerWorkspace().items[DOC_A][0], ...patch };
    },
    updateWorkItemsStructureRecord: async (updates) => {
      structureCalls.push(updates);
    },
  });
  await render().refresh();
  const data = render();
  data.updateWorkItem(DOC_A, "item-1", { description: "Will fail first" });

  await assert.rejects(
    data.renameGroup(DOC_A, { level: "group", groupName: "Group A" }, "Group Baru"),
    /belum tersimpan.*offline/,
  );
  assert.equal(structureCalls.length, 0); // structural write never attempted
  const afterFailure = render().getDocumentDetail(DOC_A).items;
  assert.equal(afterFailure[0].groupName, "Group A"); // local structure unchanged
  assert.equal(afterFailure[0].description, "Will fail first"); // optimistic edit retained
  assert.equal(render().getDocumentSaveState(DOC_A).phase, "error");

  // Explicit retry recovers the item edit; it does NOT replay the rename.
  await render().retryDocumentSave(DOC_A);
  assert.equal(render().getDocumentSaveState(DOC_A).phase, "saved");
  assert.equal(structureCalls.length, 0);
  assert.equal(render().getDocumentDetail(DOC_A).items[0].groupName, "Group A");

  // Re-issuing the rename now flushes (nothing pending) and writes structure.
  await render().renameGroup(DOC_A, { level: "group", groupName: "Group A" }, "Group Baru");
  assert.equal(structureCalls.length, 1);
  assert.equal(render().getDocumentDetail(DOC_A).items[0].groupName, "Group Baru");
});

test("DataProvider.reorderItem: pre-flush failure likewise aborts before any structural write", async () => {
  const structureCalls = [];
  const { render } = providerFixture({
    updateWorkItemRecord: async () => {
      throw new Error("offline");
    },
    updateWorkItemsStructureRecord: async (updates) => {
      structureCalls.push(updates);
    },
  });
  await render().refresh();
  const data = render();
  data.updateWorkItem(DOC_A, "item-1", { volume: 9 });
  await assert.rejects(data.reorderItem(DOC_A, "item-1", "down"), /belum tersimpan.*offline/);
  assert.equal(structureCalls.length, 0);
  assert.equal(render().getDocumentDetail(DOC_A).items[0].sortOrder, 1);
});
