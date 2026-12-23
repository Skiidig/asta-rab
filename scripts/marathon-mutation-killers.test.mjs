#!/usr/bin/env node
/**
 * Extension Phase C — sharp mutation-killer tests.
 *
 * These tests pin behaviors that survived the first mutation pass. Each
 * assertion is behavioral (no source-text or constant-only fluff beyond
 * documented public constants) and targets a specific surviving mutant.
 *
 * Run: node --test scripts/marathon-mutation-killers.test.mjs
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const rootRequire = createRequire(import.meta.url);
const ts = rootRequire(path.join(repoRoot, "node_modules/typescript"));

function createLoader() {
  const cache = new Map();
  function resolveLocal(specifier, fromDir) {
    let base = null;
    if (specifier.startsWith("@/")) base = path.join(repoRoot, "src", specifier.slice(2));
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
const calc = load("lib/rab-calc.ts");
const ahsp = load("lib/ahsp.ts");
const saveQueueModule = load("lib/save-queue.ts");
const errorsModule = load("lib/supabase/errors.ts");
const excelImport = load("lib/excel-import.ts");
const rabExcel = load("lib/rab-excel.ts");
const { SaveQueue } = saveQueueModule;

/* -------------------------------------------------------------------------- */
/*  rab-calc.ts                                                               */
/* -------------------------------------------------------------------------- */

test("mutation kill (calc): exact half-up tie at the 13th decimal for itemAmountScaled", () => {
  // 5e-7 × 1e-6 = 5e-13; scale 12 half-up must round up to 1e-12.
  assert.equal(
    calc.calculateItemAmount({ volume: 0.0000005, unitPrice: 0.000001 }),
    1e-12,
  );
  // Just below half rounds down to zero at scale 12.
  assert.equal(
    calc.calculateItemAmount({ volume: 0.0000004999, unitPrice: 0.000001 }),
    0,
  );
  assert.equal(calc.calculateItemAmount({ volume: 0, unitPrice: 123 }), 0);
  assert.equal(calc.calculateItemAmount({ volume: 123, unitPrice: 0 }), 0);
});

test("mutation kill (calc): amountToScaled zero fast-path and nonzero scaling", () => {
  assert.equal(calc.amountToScaled(0), 0n);
  assert.equal(calc.amountToScaled(1), 1_000_000_000_000n);
  assert.equal(calc.amountToScaled(1.25), 1_250_000_000_000n);
  assert.equal(calc.amountToScaled(123.456789), 123_456_789_000_000n);
});

test("mutation kill (calc): default PPN rate is 11% and scale is documented 12dp", () => {
  assert.equal(calc.DEFAULT_PPN_RATE, 11);
  assert.equal(calc.RAB_AMOUNT_SCALE, 12);
  assert.deepEqual(
    calc.calculateRabTotals([{ volume: 1, unitPrice: 1000 }], { ppnEnabled: true }),
    { subtotal: 1000, ppnAmount: 110, grandTotal: 1110 },
  );
});

test("mutation kill (calc): percent normalization clamps >100, negatives, strings and fallbacks", () => {
  assert.equal(calc.normalizePercent(150), 100);
  assert.equal(calc.normalizePercent(100.5), 100);
  assert.equal(calc.normalizePercent(-5), 0);
  assert.equal(calc.normalizePercent("12.5"), 12.5);
  assert.equal(calc.normalizePercent(null, 15), 15);
  assert.equal(calc.normalizePercent(undefined, 15), 15);
  assert.equal(calc.normalizePercent("", 15), 15);
  assert.equal(calc.normalizePercent(undefined), 0);
  assert.equal(calc.normalizePercent(undefined, 15.555), 15.56);
  assert.equal(calc.normalizePercent(undefined, undefined), 0);
  assert.equal(calc.normalizePercent(undefined, null), 0);
  assert.equal(calc.normalizePercent(null, "15"), 0);
  assert.equal(calc.normalizePercent(Number.NaN, 11), 11);
  assert.equal(calc.normalizePercent(Number.POSITIVE_INFINITY, 11), 11);
});

test("mutation kill (calc): huge positive exponent scaling and finite output", () => {
  assert.equal(calc.sumAmounts([1e21]), 1e21);
  assert.equal(calc.sumAmounts([1e21, 1]), 1e21);
  assert.equal(
    calc.calculateItemAmount({ volume: 1e21, unitPrice: 1 }),
    1e21,
  );
});

test("mutation kill (calc): PPN 1% is applied (not treated as the zero-rate shortcut)", () => {
  assert.deepEqual(
    calc.calculateRabTotals([{ volume: 1, unitPrice: 1000 }], {
      ppnEnabled: true,
      ppnRate: 1,
    }),
    { subtotal: 1000, ppnAmount: 10, grandTotal: 1010 },
  );
  assert.deepEqual(
    calc.calculateRabTotalsFromSubtotal(1, { ppnEnabled: true, ppnRate: 11 }),
    { subtotal: 1, ppnAmount: 0.11, grandTotal: 1.11 },
  );
  assert.deepEqual(
    calc.calculateRabTotalsFromSubtotal(1000, { ppnEnabled: true, ppnRate: 1 }),
    { subtotal: 1000, ppnAmount: 10, grandTotal: 1010 },
  );
  assert.deepEqual(
    calc.calculateRabTotalsFromSubtotal(1000, { ppnEnabled: false, ppnRate: 11 }),
    { subtotal: 1000, ppnAmount: 0, grandTotal: 1000 },
  );
});

test("mutation kill (calc): countFilledItems ignores blank, whitespace and non-string descriptions", () => {
  const items = [
    { description: "A" },
    { description: " " },
    { description: "" },
    { description: null },
    { description: 123 },
    { description: "  Uraian  " },
  ];
  assert.equal(calc.countFilledItems(items), 2);
  assert.equal(calc.countFilledItems([]), 0);
});

test("mutation kill (calc): quantize helpers coerce numeric strings and reject zero/negative branches", () => {
  assert.equal(calc.quantizeRabVolume("0.1234565"), 0.123457);
  assert.equal(calc.quantizeRabUnitPrice("12.345"), 12.35);
  assert.equal(calc.quantizeRabVolume(0), 0);
  assert.equal(calc.quantizeRabUnitPrice(0), 0);
  assert.equal(calc.quantizeRabVolume(-0), 0);
});

test("mutation kill (calc): formatNumberInput keeps two-decimal id-ID rounding", () => {
  assert.equal(calc.formatNumberInput(1.234), "1,23");
  assert.equal(calc.formatNumberInput(1234.5), "1.234,5");
});

/* -------------------------------------------------------------------------- */
/*  ahsp.ts                                                                   */
/* -------------------------------------------------------------------------- */

function ahspComponent(overrides = {}) {
  return {
    id: "c1",
    analysisId: "a1",
    catalogItemId: null,
    resourceName: "Semen",
    resourceCategory: "Material",
    unit: "zak",
    coefficient: 1,
    unitPrice: 1000,
    createdAt: "",
    updatedAt: "",
    ...overrides,
  };
}

test("mutation kill (ahsp): overhead half-basis boundary and default 0% normalization", () => {
  const oneCent = [{ coefficient: 0.01, unitPrice: 1 }];
  assert.equal(ahsp.totalCostCents(oneCent), 1n);
  // 49.99% of 1 cent = 0.4999 -> rounds down to 0; boundary 5000+1 bug would round up.
  assert.equal(ahsp.overheadProfitCents(oneCent, 49.99), 0n);
  // 50% of 1 cent = 0.5 -> rounds half-up to 1 cent.
  assert.equal(ahsp.overheadProfitCents(oneCent, 50), 1n);
  assert.equal(ahsp.normalizeOverheadProfitPercent(undefined), 0);
});

test("mutation kill (ahsp): coefficient/unit-price clamps and coercion at exact boundaries", () => {
  assert.equal(
    ahsp.clampCoefficient(999_999_999_999.5),
    ahsp.MAX_AHSP_COEFFICIENT,
  );
  assert.equal(ahsp.clampCoefficient(1e15), ahsp.MAX_AHSP_COEFFICIENT);
  assert.equal(
    ahsp.clampUnitPrice(99_999_999_999_999.5),
    ahsp.MAX_AHSP_UNIT_PRICE,
  );
  assert.equal(ahsp.clampUnitPrice(1e16), ahsp.MAX_AHSP_UNIT_PRICE);
  assert.equal(ahsp.normalizeNonNegative("12.5"), 12.5);
  assert.equal(ahsp.normalizeNonNegative(0.5), 0.5);
  assert.equal(ahsp.normalizeNonNegative(Number.NaN), 0);
  assert.equal(ahsp.normalizeNonNegative(Number.POSITIVE_INFINITY), 0);
  assert.equal(ahsp.normalizeNonNegative(-1), 0);
  assert.equal(ahsp.normalizeNonNegative(0), 0);
});

test("mutation kill (ahsp): half-micro and half-cent rounding boundaries", () => {
  assert.equal(ahsp.coefficientToMicro(0.0000005), 1n);
  assert.equal(ahsp.coefficientToMicro(0.0000004), 0n);
  assert.equal(ahsp.priceToCents(0.005), 1n);
  assert.equal(ahsp.priceToCents(0.004), 0n);
  assert.equal(
    ahsp.coefficientToMicro(ahsp.MAX_AHSP_COEFFICIENT + 10),
    BigInt(ahsp.MAX_AHSP_COEFFICIENT) * 1_000_000n,
  );
  assert.equal(
    ahsp.priceToCents(ahsp.MAX_AHSP_UNIT_PRICE + 10),
    BigInt(ahsp.MAX_AHSP_UNIT_PRICE) * 100n,
  );
});

test("mutation kill (ahsp): componentCost keeps positive zero and clamps component costs", () => {
  assert.equal(Object.is(ahsp.componentCost(0, 100), 0), true);
  assert.equal(Object.is(ahsp.componentCost(100, 0), 0), true);
  assert.equal(ahsp.componentCost(1.5, 2000), 3000);
});

test("mutation kill (ahsp): filterAhspAnalyses category, query, and combination semantics", () => {
  const list = [
    { id: "1", name: "Galian Tanah", category: "Tanah" },
    { id: "2", name: "Pondasi Batu", category: "Pondasi" },
    { id: "3", name: "Cat Dinding", category: "Finishing" },
  ];
  assert.deepEqual(
    ahsp.filterAhspAnalyses(list, { query: "  galian " }).map((a) => a.id),
    ["1"],
  );
  assert.deepEqual(
    ahsp.filterAhspAnalyses(list, { query: "z" }).map((a) => a.id),
    [],
  );
  assert.deepEqual(
    ahsp.filterAhspAnalyses(list, { category: "all" }).map((a) => a.id),
    ["1", "2", "3"],
  );
  assert.deepEqual(
    ahsp.filterAhspAnalyses(list, { category: "Tanah" }).map((a) => a.id),
    ["1"],
  );
  assert.deepEqual(
    ahsp.filterAhspAnalyses(list, { category: "tanah" }).map((a) => a.id),
    [],
  );
  assert.deepEqual(
    ahsp.filterAhspAnalyses(list, { category: "Tanah", query: "pondasi" }).map(
      (a) => a.id,
    ),
    [],
  );
  assert.deepEqual(
    ahsp.filterAhspAnalyses(list, { category: "", query: "" }).map((a) => a.id),
    ["1", "2", "3"],
  );
});

test("mutation kill (ahsp): category option and normalization helpers", () => {
  const options = ahsp.ahspCategoryOptions([
    { category: "Struktur" },
    { category: " Struktur " },
    { category: " " },
    { category: "Khusus" },
    { category: "Khusus" },
  ]);
  assert.equal(options.filter((value) => value === "Struktur").length, 1);
  assert.equal(options.filter((value) => value === "Khusus").length, 1);
  assert.equal(options.includes(""), false);
  assert.equal(options[0], ahsp.AHSP_CATEGORIES[0]);

  assert.equal(ahsp.normalizeAhspCategory("  Tanah "), "Tanah");
  assert.equal(ahsp.normalizeAhspCategory(null), "Lainnya");
  assert.equal(ahsp.normalizeAhspCategory(123), "Lainnya");
  assert.equal(ahsp.normalizeResourceCategory("Material"), "Material");
  assert.equal(ahsp.normalizeResourceCategory("Tenaga kerja"), "Tenaga kerja");
  assert.equal(ahsp.normalizeResourceCategory("Peralatan"), "Peralatan");
  assert.equal(ahsp.normalizeResourceCategory("Upah"), "Material");
  assert.equal(ahsp.normalizeResourceCategory(null), "Material");
});

test("mutation kill (ahsp): catalog category mapping branches", () => {
  assert.equal(ahsp.resourceCategoryFromCatalogCategory("Upah"), "Tenaga kerja");
  assert.equal(
    ahsp.resourceCategoryFromCatalogCategory("Tenaga Kerja"),
    "Tenaga kerja",
  );
  assert.equal(ahsp.resourceCategoryFromCatalogCategory("Buruh"), "Tenaga kerja");
  assert.equal(ahsp.resourceCategoryFromCatalogCategory("Alat"), "Peralatan");
  assert.equal(
    ahsp.resourceCategoryFromCatalogCategory("Peralatan"),
    "Peralatan",
  );
  assert.equal(ahsp.resourceCategoryFromCatalogCategory("Mesin"), "Peralatan");
  assert.equal(ahsp.resourceCategoryFromCatalogCategory("Material"), "Material");
  assert.equal(ahsp.resourceCategoryFromCatalogCategory(""), "Material");
});

test("mutation kill (ahsp): applyCatalogPriceToAnalyses updates only matching components and preserves identities", () => {
  const untouchedAnalysis = {
    id: "a2",
    name: "B",
    category: "Struktur",
    unit: "m3",
    description: "",
    components: [ahspComponent({ id: "c2", catalogItemId: "other", unitPrice: 500 })],
  };
  const samePriceAnalysis = {
    id: "a3",
    name: "C",
    category: "Struktur",
    unit: "m3",
    description: "",
    components: [ahspComponent({ id: "c3", catalogItemId: "cat-1", unitPrice: 2500 })],
  };
  const changedAnalysis = {
    id: "a1",
    name: "A",
    category: "Struktur",
    unit: "m3",
    description: "",
    components: [
      ahspComponent({ id: "c1", catalogItemId: "cat-1", unitPrice: 1000 }),
      ahspComponent({ id: "c4", catalogItemId: "cat-2", unitPrice: 3000 }),
    ],
  };
  const analyses = [changedAnalysis, untouchedAnalysis, samePriceAnalysis];

  const noMatch = ahsp.applyCatalogPriceToAnalyses(analyses, "missing", 5000);
  assert.equal(noMatch, analyses, "no matching catalog id keeps array identity");

  const samePrice = ahsp.applyCatalogPriceToAnalyses(
    [samePriceAnalysis],
    "cat-1",
    2500,
  );
  assert.equal(samePrice[0], samePriceAnalysis, "same price keeps analysis identity");

  const updated = ahsp.applyCatalogPriceToAnalyses(analyses, "cat-1", 2500);
  assert.notEqual(updated, analyses);
  assert.equal(updated[1], untouchedAnalysis);
  assert.equal(updated[2], samePriceAnalysis);
  assert.equal(updated[0].components[0].unitPrice, 2500);
  assert.equal(updated[0].components[1].unitPrice, 3000);
  assert.equal(changedAnalysis.components[0].unitPrice, 1000, "input not mutated");

  const clampTest = ahsp.applyCatalogPriceToAnalyses(analyses, "cat-1", Number.NaN);
  assert.equal(clampTest[0].components[0].unitPrice, 0);
});

/* -------------------------------------------------------------------------- */
/*  save-queue.ts                                                             */
/* -------------------------------------------------------------------------- */

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeQueueItem(id, overrides = {}) {
  return {
    id,
    description: "Pekerjaan",
    volume: 1,
    unit: "m2",
    unitPrice: 1000,
    createdAt: "",
    ...overrides,
  };
}

function makeQueueDocument(id, overrides = {}) {
  return {
    id,
    projectId: "project-1",
    title: "Dokumen",
    date: "2026-01-01",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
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

async function flushTurns(count = 8) {
  for (let index = 0; index < count; index += 1) {
    await Promise.resolve();
  }
}

test("mutation kill (save): messageOf handles Error, string, and blank/unknown rejections", async () => {
  const cases = [
    [new Error("  "), "Terjadi kesalahan saat menyimpan."],
    [new Error("network down"), "network down"],
    ["   ", "Terjadi kesalahan saat menyimpan."],
    ["string failure", "string failure"],
    [{ message: "object message" }, "Terjadi kesalahan saat menyimpan."],
  ];
  for (const [thrown, expected] of cases) {
    const queue = new SaveQueue(
      baseOps({
        writeItem: async () => {
          throw thrown;
        },
      }),
      {},
      { debounceMs: 10_000 },
    );
    queue.updateItem("doc", "item", { volume: 2 });
    await queue.flushItem("item");
    assert.equal(queue.snapshot("doc").message, expected, `caught ${String(thrown)}`);
    queue.clearAll();
  }
});

test("mutation kill (save): createClientId UUID branch, fallback bytes, version/variant, and unsupported", () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  const setCrypto = (value) => {
    Object.defineProperty(globalThis, "crypto", {
      value,
      configurable: true,
      writable: true,
    });
  };
  try {
    setCrypto({ randomUUID: () => "11111111-2222-4333-8444-555555555555" });
    assert.equal(
      saveQueueModule.createClientId(),
      "11111111-2222-4333-8444-555555555555",
    );

    let requestedLength = null;
    setCrypto({
      getRandomValues: (bytes) => {
        requestedLength = bytes.length;
        for (let index = 0; index < bytes.length; index += 1) bytes[index] = index;
        return bytes;
      },
    });
    assert.equal(
      saveQueueModule.createClientId(),
      "00010203-0405-4607-8809-0a0b0c0d0e0f",
    );
    assert.equal(requestedLength, 16);

    setCrypto({});
    assert.throws(
      () => saveQueueModule.createClientId(),
      /Browser ini tidak mendukung pembuatan ID item/,
    );
    setCrypto(undefined);
    assert.throws(
      () => saveQueueModule.createClientId(),
      /Browser ini tidak mendukung pembuatan ID item/,
    );
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "crypto", descriptor);
    else delete globalThis.crypto;
  }
});

test("mutation kill (save): discardItem, per-source hasUnsavedChanges, and clearDocument isolation", async () => {
  assert.equal(new SaveQueue(baseOps(), {}, {}).debounceMs, 500);

  const itemOnly = new SaveQueue(baseOps(), {}, { debounceMs: 10_000 });
  itemOnly.updateItem("doc", "item", { volume: 2 });
  assert.equal(itemOnly.hasUnsavedChanges(), true);
  itemOnly.discardItem("item");
  assert.equal(itemOnly.hasUnsavedChanges(), false);
  itemOnly.discardItem("missing");

  const docDeferred = deferred();
  const docQueue = new SaveQueue(
    baseOps({ writeDocument: () => docDeferred.promise }),
    {},
    { debounceMs: 10_000 },
  );
  const docPending = docQueue.updateDocument("doc", { title: "Baru" });
  await flushTurns(2);
  assert.equal(docQueue.hasUnsavedChanges(), true);
  docDeferred.resolve(makeQueueDocument("doc", { title: "Baru" }));
  await docPending;
  assert.equal(docQueue.hasUnsavedChanges(), false);

  const activeDeferred = deferred();
  const activeQueue = new SaveQueue(
    baseOps({ deleteItem: () => activeDeferred.promise }),
    {},
    { debounceMs: 10_000 },
  );
  const activePending = activeQueue.deleteItem("doc", "item-1");
  await flushTurns(2);
  assert.equal(activeQueue.hasUnsavedChanges(), true);
  activeDeferred.resolve(undefined);
  await activePending;
  assert.equal(activeQueue.hasUnsavedChanges(), false);

  const failedQueue = new SaveQueue(
    baseOps({
      deleteItem: async () => {
        throw new Error("gagal hapus");
      },
    }),
    {},
    { debounceMs: 10_000 },
  );
  await assert.rejects(failedQueue.deleteItem("doc", "item-1"), /gagal hapus/);
  assert.equal(failedQueue.hasUnsavedChanges(), true);
  failedQueue.clearAll();

  const twoDocs = new SaveQueue(baseOps(), {}, { debounceMs: 10_000 });
  twoDocs.updateItem("doc-1", "item-1", { volume: 2 });
  twoDocs.updateItem("doc-2", "item-2", { volume: 3 });
  twoDocs.clearDocument("doc-1");
  assert.equal(twoDocs.snapshot("doc-1").phase, "saved");
  assert.equal(twoDocs.snapshot("doc-2").phase, "pending");
  assert.equal(twoDocs.hasUnsavedChanges(), true);
  twoDocs.clearAll();
});

test("mutation kill (save): retry cleans retrying state and flushes pending retry alongside flushDocument", async () => {
  const createCalls = [];
  let failFirstCreate = true;
  const fetchDeferred = deferred();
  let fetchCalls = 0;
  const queue = new SaveQueue(
    baseOps({
      createItem: async (_docId, preset) => {
        createCalls.push(preset.id);
        if (failFirstCreate) throw new Error("timeout membuat item");
        return makeQueueItem(preset.id, preset);
      },
      fetchItem: async () => {
        fetchCalls += 1;
        if (fetchCalls === 1) return fetchDeferred.promise;
        return null;
      },
    }),
    {},
    { debounceMs: 10_000 },
  );

  await assert.rejects(
    queue.addItem("doc", { id: "add-1", description: "Item" }),
    /timeout membuat item/,
  );
  assert.deepEqual(queue.pendingDocumentIds(), ["doc"]);
  failFirstCreate = false;

  const retryPromise = queue.retry("doc");
  await flushTurns(3);
  let flushError = null;
  const flushPromise = queue.flushDocument("doc").catch((error) => {
    flushError = error;
  });
  await flushTurns(10);
  assert.equal(flushError, null, "flushDocument must wait for an in-flight retry");
  fetchDeferred.resolve(null);
  await Promise.all([retryPromise, flushPromise]);
  assert.equal(queue.hasUnsavedChanges(), false);
  assert.deepEqual(queue.pendingDocumentIds(), []);
  assert.equal(queue.snapshot("doc").phase, "saved");
  assert.equal(createCalls.length, 2);
});

test("mutation kill (save): overlapping active operations keep the document pending until all settle", async () => {
  const first = deferred();
  const second = deferred();
  const queue = new SaveQueue(
    baseOps({
      deleteItem: (itemId) => (itemId === "one" ? first.promise : second.promise),
    }),
    {},
    { debounceMs: 10_000 },
  );
  const firstPending = queue.deleteItem("doc", "one");
  const secondPending = queue.deleteItem("doc", "two");
  await flushTurns(2);
  first.resolve(undefined);
  await firstPending;
  assert.deepEqual(queue.pendingDocumentIds(), ["doc"]);
  assert.equal(queue.hasUnsavedChanges(), true);
  assert.equal(queue.snapshot("doc").phase, "saving");
  second.resolve(undefined);
  await secondPending;
  assert.deepEqual(queue.pendingDocumentIds(), []);
  assert.equal(queue.hasUnsavedChanges(), false);
  assert.equal(queue.snapshot("doc").phase, "saved");
});

test("mutation kill (save): recoverItem rejects wrong-document or missing re-fetch after a create failure", async () => {
  for (const secondFetch of [
    null,
    { documentId: "other-doc", item: makeQueueItem("add-1") },
  ]) {
    let createCalls = 0;
    let fetchCalls = 0;
    const recovered = [];
    const queue = new SaveQueue(
      baseOps({
        createItem: async () => {
          createCalls += 1;
          throw new Error(`create fail ${createCalls}`);
        },
        fetchItem: async () => {
          fetchCalls += 1;
          return fetchCalls === 1 ? null : secondFetch;
        },
      }),
      {
        onItemRecovered: (_docId, item) => recovered.push(item),
      },
      { debounceMs: 10_000 },
    );

    await assert.rejects(
      queue.addItem("doc", { id: "add-1", description: "Item" }),
      /create fail 1/,
    );
    // Second explicit add enters recoverItem: fetch #1 null, create fails again,
    // fetch #2 returns null/wrong-document -> must rethrow original create error.
    await assert.rejects(
      queue.addItem("doc", { id: "add-1", description: "Item" }),
      /create fail 2/,
    );
    assert.deepEqual(recovered, []);
    queue.clearAll();
  }
});

test("mutation kill (save): hide flush handles pending writes and retries failed document metadata once", async () => {
  let itemWrites = 0;
  let docWrites = 0;
  const pendingQueue = new SaveQueue(
    baseOps({
      writeItem: async (id, patch) => {
        itemWrites += 1;
        return makeQueueItem(id, patch);
      },
      writeDocument: async (id, patch) => {
        docWrites += 1;
        return makeQueueDocument(id, patch);
      },
    }),
    {},
    { debounceMs: 10_000 },
  );
  pendingQueue.updateItem("doc", "item", { volume: 5 });
  void pendingQueue.updateDocument("doc", { title: "Baru" }).catch(() => undefined);
  pendingQueue.flushAllBestEffort();
  await flushTurns(10);
  assert.equal(itemWrites, 1);
  assert.equal(docWrites, 1);
  assert.equal(pendingQueue.hasUnsavedChanges(), false);
  pendingQueue.clearAll();

  let attempts = 0;
  const retryQueue = new SaveQueue(
    baseOps({
      writeDocument: async (id, patch) => {
        attempts += 1;
        if (attempts === 1) throw new Error("metadata gagal");
        return makeQueueDocument(id, patch);
      },
    }),
    {},
    { debounceMs: 10_000 },
  );
  await assert.rejects(
    retryQueue.updateDocument("doc", { title: "Baru" }),
    /metadata gagal/,
  );
  assert.equal(attempts, 1);
  retryQueue.flushAllBestEffort();
  await flushTurns(10);
  assert.equal(attempts, 2);
  assert.equal(retryQueue.hasUnsavedChanges(), false);
  assert.equal(retryQueue.snapshot("doc").phase, "saved");
  retryQueue.clearAll();

  // After retriedOnHide is spent, another hide must not retry again.
  let alwaysFailAttempts = 0;
  const failingQueue = new SaveQueue(
    baseOps({
      writeDocument: async () => {
        alwaysFailAttempts += 1;
        throw new Error("selalu gagal");
      },
    }),
    {},
    { debounceMs: 10_000 },
  );
  await assert.rejects(
    failingQueue.updateDocument("doc", { title: "Baru" }),
    /selalu gagal/,
  );
  failingQueue.flushAllBestEffort();
  await flushTurns(10);
  const afterFirstHide = alwaysFailAttempts;
  failingQueue.flushAllBestEffort();
  await flushTurns(10);
  assert.equal(afterFirstHide, 2, "first hide retries metadata once");
  assert.equal(alwaysFailAttempts, 2, "second hide must not retry again");
  failingQueue.clearAll();
});

test("mutation kill (errors): HTTP 500 and 501 both map to server-error message", () => {
  for (const status of [500, 501]) {
    const message = errorsModule.mapSupabaseError("Gagal", {
      status,
      message: "internal secrets",
    }).message;
    assert.match(message, /Server sedang bermasalah/);
    assert.doesNotMatch(message, /internal secrets/);
  }
});

/* -------------------------------------------------------------------------- */
/*  excel-import.ts / rab-excel.ts                                            */
/* -------------------------------------------------------------------------- */

test("mutation kill (import): combineHeaderRows merges nullish secondary cells correctly", () => {
  assert.deepEqual(excelImport.combineHeaderRows(["Harga"], ["(Rp)"]), ["Harga (Rp)"]);
  assert.deepEqual(
    excelImport.combineHeaderRows(["A", null, "C", undefined], [null, "B", undefined, "D"]),
    ["A", "B", "C", "D"],
  );
  assert.deepEqual(excelImport.combineHeaderRows(["A"], undefined), ["A"]);
  assert.deepEqual(excelImport.combineHeaderRows(["A", "B"], ["  "]), ["A", "B"]);
  assert.deepEqual(excelImport.combineHeaderRows([], ["X", "Y"]), ["X", "Y"]);
  assert.deepEqual(excelImport.combineHeaderRows([null, ""], [undefined, "Z"]), ["", "Z"]);
});

test("mutation kill (import): looksLikeHeaderContinuation boundaries and blank filtering", () => {
  assert.equal(excelImport.looksLikeHeaderContinuation(undefined), false);
  assert.equal(excelImport.looksLikeHeaderContinuation([]), false);
  assert.equal(excelImport.looksLikeHeaderContinuation([null, "", "   "]), false);
  assert.equal(excelImport.looksLikeHeaderContinuation(["123456789"]), false);
  assert.equal(excelImport.looksLikeHeaderContinuation(["a", "b", "c", "d", "e"]), false);
  assert.equal(excelImport.looksLikeHeaderContinuation(["12345678"]), true);
  assert.equal(excelImport.looksLikeHeaderContinuation(["(Rp)"]), true);
  assert.equal(
    excelImport.looksLikeHeaderContinuation(["", "", "", "", "(Rp)", "(IDR)", "%", "m2"]),
    true,
  );
  assert.equal(
    excelImport.looksLikeHeaderContinuation(["", "Rp", "IDR", "%", "m2"]),
    true,
  );
});

test("mutation kill (import): resolveHeader continuation token, length and substring branches", () => {
  const header = ["Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan"];
  const resolve = (secondary) => excelImport.resolveHeader([header, secondary], 0);

  // Token annotations that survive normalizeHeader (IDR/unit). "Rp" is stripped by
  // normalizeHeader before the token lookup and is not a continuation cell.
  assert.equal(resolve(["", "", "", "IDR"]).usesSecondRow, true);
  assert.equal(resolve(["", "", "", "m2"]).usesSecondRow, true);
  assert.equal(resolve(["", "", "", "Rp"]).usesSecondRow, false);
  assert.equal(resolve(["", "", "", "(Rp)"]).usesSecondRow, true);
  // Substring of primary header is allowed only up to the 8-char cell cap.
  assert.equal(resolve(["", "", "", "HargaSat"]).usesSecondRow, true);
  assert.equal(resolve(["", "", "", "HargaSatu"]).usesSecondRow, false);
  // Unmatched short cell is not a continuation.
  assert.equal(resolve(["", "", "", "Custom"]).usesSecondRow, false);
  // Whitespace-separated "R p" is not the "rp" token; mutation that compacts it would accept.
  assert.equal(resolve(["", "", "", "R p"]).usesSecondRow, false);
  // "%" currently normalizes to empty and is rejected before the percent check.
  assert.equal(resolve(["", "", "", "%"]).usesSecondRow, false);
  // More than four filled short continuation tokens must be rejected even though each is a token.
  const fiveMappedHeader = ["Volume", "Satuan", "Harga Satuan", "Jumlah Harga", ""];
  const fiveTokens = ["m2", "Rp", "Rp", "Rp", "Rp"];
  assert.equal(
    excelImport.resolveHeader([fiveMappedHeader, fiveTokens], 0).usesSecondRow,
    false,
  );
  // Null cell in an unmapped titled column is ignored; a token there is rejected.
  const codeHeader = ["No", "Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan"];
  assert.equal(
    excelImport.resolveHeader([codeHeader, [null, "", "", "", "(Rp)"]], 0).usesSecondRow,
    true,
  );
  assert.equal(
    excelImport.resolveHeader([codeHeader, ["Rp", "", "", "", ""]], 0).usesSecondRow,
    false,
  );
});

test("mutation kill (import): mapColumns ignores unrelated headers and breaks ties by column order", () => {
  const empty = excelImport.mapColumns(["foo", "bar"]);
  assert.deepEqual(empty, {
    description: null,
    volume: null,
    unit: null,
    unitPrice: null,
    amount: null,
  });
  const duplicate = excelImport.mapColumns(["Harga Satuan", "Harga"]);
  assert.equal(duplicate.unitPrice, 0);
  const swapped = excelImport.mapColumns(["Jumlah Harga", "Volume", "Uraian Pekerjaan"]);
  assert.equal(swapped.amount, 0);
  assert.equal(swapped.volume, 1);
  assert.equal(swapped.description, 2);
});

test("mutation kill (import): detectHeaderRow scan bounds, loop stride, ties, and 2-field threshold", () => {
  const four = ["Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan"];
  const three = ["Uraian Pekerjaan", "Volume", "Harga Satuan"];
  const two = ["Uraian Pekerjaan", "Volume"];

  // First row beats a weaker second row; starting the loop at 1 would choose row 1.
  assert.equal(excelImport.detectHeaderRow([four, three]), 0);
  // Equal scores keep the earliest row.
  assert.equal(excelImport.detectHeaderRow([four, [...four]]), 0);
  // One implied continuations scan every other row; stride 2 must not skip row 1.
  assert.equal(excelImport.detectHeaderRow([["foo", "bar"], three]), 1);
  // Exactly two mapped fields still count as a header; >2 would return 0.
  assert.equal(excelImport.detectHeaderRow([["foo", "bar"], two]), 1);
  // One mapped field is below the threshold.
  assert.equal(excelImport.detectHeaderRow([["foo"], ["Uraian Pekerjaan"]]), 0);
  // Row at index 20 must not be found by the default 20-row scan, but explicit scan 21 finds it.
  const rows = Array.from({ length: 21 }, () => ["foo", "bar"]);
  rows[20] = three;
  assert.equal(excelImport.detectHeaderRow(rows), 0);
  assert.equal(excelImport.detectHeaderRow(rows, 21), 20);
  // For inclusive limit bug: header at index 20 must not be seen with maxScan=20.
  assert.equal(excelImport.detectHeaderRow(rows, 20), 0);
});

test("mutation kill (import): selectInitialSheet requires all three fields, counts mapped columns, and handles data rows/empty input", () => {
  assert.deepEqual(excelImport.selectInitialSheet({ sheetNames: [], sheets: {} }), {
    sheetName: "",
    headerIndex: 0,
  });

  const headerPartial = ["Uraian Pekerjaan", "Satuan", "Jumlah Harga"];
  const headerFull = ["Uraian Pekerjaan", "Volume", "Harga Satuan"];
  const data = ["Item", "m2", 1000];
  const parsed = (sheetNames, sheets) => ({ sheetNames, sheets });

  const required = excelImport.selectInitialSheet(
    parsed(["Partial", "Full"], {
      Partial: [headerPartial, data],
      Full: [headerFull, data],
    }),
  );
  assert.equal(required.sheetName, "Full");

  const partialWithPriceOnly = ["Uraian Pekerjaan", "Harga Satuan", "Jumlah Harga"];
  const requiredPrice = excelImport.selectInitialSheet(
    parsed(["NoVolume", "Full"], {
      NoVolume: [partialWithPriceOnly, data],
      Full: [headerFull, data],
    }),
  );
  assert.equal(requiredPrice.sheetName, "Full");

  const mappedCount = excelImport.selectInitialSheet(
    parsed(["Few", "Many"], {
      Few: [headerFull, data],
      Many: [
        ["Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan", "Jumlah Harga"],
        data,
      ],
    }),
  );
  assert.equal(mappedCount.sheetName, "Many");

  const scoreScaling = excelImport.selectInitialSheet(
    parsed(["FewWithData", "ManyNoData"], {
      FewWithData: [headerFull, data],
      ManyNoData: [
        ["Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan", "Jumlah Harga"],
      ],
    }),
  );
  assert.equal(scoreScaling.sheetName, "ManyNoData");

  const dataRows = excelImport.selectInitialSheet(
    parsed(["NoData", "WithData"], {
      NoData: [headerFull],
      WithData: [headerFull, data],
    }),
  );
  assert.equal(dataRows.sheetName, "WithData");
});

test("mutation kill (import): inspectSpreadsheetNumber zero/negative/currency edge branches", () => {
  assert.equal(excelImport.inspectSpreadsheetNumber(0).value, 0);
  assert.equal(excelImport.inspectSpreadsheetNumber(1).value, 1);
  assert.equal(excelImport.inspectSpreadsheetNumber("0").status, "ok");
  assert.equal(excelImport.inspectSpreadsheetNumber("0").value, 0);
  assert.equal(excelImport.inspectSpreadsheetNumber("1").value, 1);
  assert.equal(excelImport.inspectSpreadsheetNumber("(150)").status, "negative");
  assert.equal(excelImport.inspectSpreadsheetNumber("(Rp 150)").status, "negative");
  assert.equal(excelImport.inspectSpreadsheetNumber("Rp -1").status, "negative");
  assert.equal(excelImport.inspectSpreadsheetNumber("Rp 150.000,-").value, 150000);
  assert.equal(excelImport.inspectSpreadsheetNumber("-0").status, "negative");
  assert.equal(excelImport.inspectSpreadsheetNumber("1.234").status, "ambiguous");
});

test("mutation kill (import): Excel magic byte checks reject every corrupted byte and short buffers", () => {
  const validZip = [0x50, 0x4b, 0x03, 0x04];
  assert.equal(excelImport.hasValidExcelMagicBytes(new Uint8Array(validZip)), true);
  for (const length of [0, 1, 2, 3]) {
    assert.equal(excelImport.hasValidExcelMagicBytes(new Uint8Array(validZip.slice(0, length))), false);
  }
  for (let index = 0; index < validZip.length; index += 1) {
    const mutated = [...validZip];
    mutated[index] = mutated[index] ^ 0xff;
    assert.equal(
      excelImport.hasValidExcelMagicBytes(new Uint8Array(mutated)),
      false,
      `byte ${index}`,
    );
  }
});

test("mutation kill (import): OLE magic bytes fail with legacy message only for exact D0 CF 11 E0", async () => {
  const fakeFile = (bytes) => ({
    name: "foo.xlsx",
    size: bytes.length,
    arrayBuffer: async () => new Uint8Array(bytes).buffer,
  });
  const exact = [0xd0, 0xcf, 0x11, 0xe0];
  await assert.rejects(
    excelImport.parseWorkbookFile(fakeFile(exact)),
    /Format \.xls lama tidak didukung/,
  );
  for (let index = 0; index < exact.length; index += 1) {
    const mutated = [...exact];
    mutated[index] = mutated[index] ^ 0xff;
    await assert.rejects(
      excelImport.parseWorkbookFile(fakeFile(mutated)),
      /bukan format Excel \.xlsx yang valid/,
      `byte ${index}`,
    );
  }
  await assert.rejects(
    excelImport.parseWorkbookFile(fakeFile(exact.slice(0, 3))),
    /bukan format Excel \.xlsx yang valid/,
  );
});

test("mutation kill (import): buildExcelSumFormula empty, single, and >250 argument chunking", () => {
  assert.equal(rabExcel.buildExcelSumFormula(""), null);
  assert.equal(rabExcel.buildExcelSumFormula(",,"), null);
  assert.equal(rabExcel.buildExcelSumFormula("A1"), "SUM(A1)");
  assert.equal(rabExcel.buildExcelSumFormula("A1,B2"), "SUM(A1,B2)");
  const ranges = Array.from({ length: 251 }, (_, index) => `A${index + 1}`);
  const formula = rabExcel.buildExcelSumFormula(ranges.join(","));
  assert.ok(formula);
  const chunks = formula.split(")+");
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].split(",").length, 250);
  assert.equal(chunks[1], "SUM(A251)");
});

test("mutation kill (import): rabExcelFileName fallback chain and 60-char slug limit", () => {
  assert.equal(
    rabExcel.rabExcelFileName({
      projectName: "",
      title: "Rumah Baru",
      date: "2026-01-01",
      createdAt: "2026-01-01T00:00:00.000Z",
    }),
    "RAB_Rumah_Baru_2026.xlsx",
  );
  assert.equal(
    rabExcel.rabExcelFileName({
      projectName: "Rumah",
      title: "",
      date: "",
      createdAt: "2026-01-01T00:00:00.000Z",
    }),
    "RAB_Rumah_2026.xlsx",
  );
  assert.equal(
    rabExcel.rabExcelFileName({
      projectName: "",
      title: "",
      date: "rusak",
      createdAt: "2026-01-01T00:00:00.000Z",
    }),
    "RAB_RAB_2026.xlsx",
  );
  const longName = "x".repeat(80);
  assert.equal(
    rabExcel.rabExcelFileName({
      projectName: longName,
      title: "",
      date: "2026-01-01",
      createdAt: "",
    }),
    `RAB_${"x".repeat(60)}_2026.xlsx`,
  );
});
