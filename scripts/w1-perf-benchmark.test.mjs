#!/usr/bin/env node
/**
 * Wave 1 hardening — deterministic large-scale RAB performance & cross-engine
 * parity tests.
 *
 * Loads the TypeScript library modules through the same transpile loader used
 * by `scripts/calc-core.test.mjs`, then benchmarks the shared engines on the
 * deterministic large fixture in `scripts/fixtures/w1-large-rab-fixture.mjs`.
 *
 * Upper time budgets are intentionally generous (an order of magnitude above
 * observed timings) so CI/dev machines stay non-flaky while still catching
 * accidental quadratic/exponential regressions. The default run stays fast
 * (< 5 s total).
 *
 * Run:
 *   node --test scripts/w1-perf-benchmark.test.mjs
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { performance } from "node:perf_hooks";

import {
  createLargeRabFixture,
  W1_DEFAULT_ITEM_COUNT,
  W1_LARGE_ITEM_COUNT,
} from "./fixtures/w1-large-rab-fixture.mjs";

const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const rootRequire = createRequire(import.meta.url);
const ts = rootRequire(path.join(repoRoot, "node_modules/typescript"));

function createLoader(mocks = {}) {
  const cache = new Map();

  function resolveLocal(specifier, fromDir) {
    let base = null;
    if (specifier.startsWith("@/")) {
      base = path.join(repoRoot, "src", specifier.slice(2));
    } else if (specifier.startsWith("./") || specifier.startsWith("../")) {
      base = path.resolve(fromDir, specifier);
    }
    if (!base) return null;

    const candidates = [
      base,
      `${base}.ts`,
      `${base}.tsx`,
      path.join(base, "index.ts"),
      path.join(base, "index.tsx"),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate) && /\.(ts|tsx)$/.test(candidate)) return candidate;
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

    const mod = { exports: {} };
    cache.set(resolved, mod);
    const dir = path.dirname(resolved);
    const nodeRequire = createRequire(resolved);
    const localRequire = (specifier) => {
      if (Object.hasOwn(mocks, specifier)) return mocks[specifier];
      const local = resolveLocal(specifier, dir);
      if (local) return load(local);
      return nodeRequire(specifier);
    };

    const wrapper = vm.runInThisContext(
      `(function(exports, require, module, __filename, __dirname) {\n${outputText}\n})`,
      { filename: resolved },
    );
    wrapper(mod.exports, localRequire, mod, resolved, dir);
    return mod.exports;
  }

  return {
    load: (relativePath) => load(path.join(repoRoot, relativePath)),
  };
}

// ExcelJS's Node entry (`require("exceljs")`) cold-loads hundreds of CJS
// modules, which alone can take 2–6 s on Windows and would blow the default
// `npm test` runtime budget. The bundled browser entry is the same ExcelJS
// 4.4.0 library (and is what the Next.js client bundle resolves via the
// package's `browser` field), while loading in ~50–150 ms. Injecting it via the
// loader's mocks keeps the export benchmark measuring RAB workbook construction
// rather than Windows filesystem/module resolution noise.
const excelJsBundle = rootRequire(
  path.join(repoRoot, "node_modules/exceljs/dist/exceljs.min.js"),
);

const core = createLoader({ exceljs: excelJsBundle });
const rabCalc = core.load("src/lib/rab-calc.ts");
const hierarchy = core.load("src/lib/rab-hierarchy.ts");
const rabSearch = core.load("src/lib/rab-search.ts");
const rabCollapse = core.load("src/lib/rab-collapse.ts");
const rabPdf = core.load("src/lib/rab-pdf.ts");
const rabExcel = core.load("src/lib/rab-excel.ts");

/* -------------------------------------------------------------------------- */
/*  Helpers & budgets                                                         */
/* -------------------------------------------------------------------------- */

// Generous, non-flaky ceilings. Observed timings are typically single-digit ms
// for core engines, a few hundred ms for XLSX, and ~1 s for PDF on 248 items.
const BUDGET_MS = {
  core240PerOp: 1500,
  core520PerOp: 2500,
  excelBuild: 6000,
  excelWriteBuffer: 6000,
  pdfBuild: 12000,
};

function measure(fn) {
  const start = performance.now();
  const result = fn();
  return { result, ms: performance.now() - start };
}

async function measureAsync(fn) {
  const start = performance.now();
  const result = await fn();
  return { result, ms: performance.now() - start };
}

const timings = {};

function recordTimings(label, entries) {
  const rounded = {};
  for (const [key, value] of Object.entries(entries)) {
    rounded[key] = Math.round(value * 100) / 100;
  }
  timings[label] = rounded;
  console.log(`[w1-perf] ${label}: ${JSON.stringify(rounded)} ms`);
}

function buildCollapseInput(rows, query = "") {
  const filtered = rabSearch.filterDisplayRows(rows, query);
  const identities = rabCollapse.groupIdentities(rows);
  const signature = rabCollapse.groupStructureSignature(identities);
  const state = {
    signature,
    collapsed: new Set(identities.slice(0, 2).map((entry) => entry.id)),
  };
  return { filtered, identities, signature, state };
}

const company = {
  name: "PT Contoh Konstruksi Nusantara",
  address: "Jl. Merdeka No. 10, Bandung",
  phone: "022-555-0101",
  email: "admin@contoh-nusantara.example",
  currency: "IDR",
};

/* -------------------------------------------------------------------------- */
/*  Fixture traits                                                            */
/* -------------------------------------------------------------------------- */

test("w1 fixture: deterministic realistic large dataset covers edge traits", () => {
  const first = createLargeRabFixture();
  const second = createLargeRabFixture();

  assert.equal(first.items.length, W1_DEFAULT_ITEM_COUNT);
  assert.ok(first.items.length >= 240, "default fixture must contain 240+ items");
  assert.equal(first.meta.requestedItemCount, W1_DEFAULT_ITEM_COUNT);
  assert.equal(first.meta.groupedCount + first.meta.promotedCount + first.meta.ungroupedCount, first.items.length);

  // Determinism: identical options produce byte-identical items and totals.
  assert.equal(first.total, second.total);
  assert.deepEqual(first.items, second.items);

  const rows = hierarchy.buildDisplayRows(first.items);
  const headingRows = rows.filter((row) => row.kind === "heading");
  const depths = new Set(headingRows.map((row) => row.depth));
  assert.deepEqual([...depths].sort(), [0, 1, 2], "fixture spans GROUP/SUBGROUP/ITEM GROUP");
  assert.ok(rows.some((row) => row.kind === "item"));
  assert.ok(rows.some((row) => row.kind === "subtotal"));

  // Repeated group labels in separate contiguous blocks.
  const groupLabels = new Map();
  const groupHeadingSequence = [];
  for (const row of headingRows) {
    if (row.depth !== 0) continue;
    groupHeadingSequence.push(row.label);
    groupLabels.set(row.label, (groupLabels.get(row.label) ?? 0) + 1);
  }
  const repeatedLabels = [...groupLabels.entries()].filter(([, count]) => count > 1);
  assert.ok(repeatedLabels.length >= 5, "fixture must repeat group labels across blocks");
  // Verify the first repeated label is separated by another group heading.
  const [repeatedLabel] = repeatedLabels.sort(([a], [b]) => a.localeCompare(b))[0];
  const positions = groupHeadingSequence
    .map((label, index) => (label === repeatedLabel ? index : -1))
    .filter((index) => index >= 0);
  assert.ok(positions.length >= 2);
  assert.ok(
    groupHeadingSequence
      .slice(positions[0] + 1, positions[1])
      .some((label) => label !== repeatedLabel),
    "repeated group labels must live in separate blocks",
  );

  const promoted = first.items.filter(
    (item) => item.groupName && item.itemGroupName && !item.subgroupName,
  );
  assert.ok(promoted.length >= 6, "fixture includes promoted itemGroupName items");
  assert.equal(first.meta.promotedCount, promoted.length);

  const ungrouped = first.items.filter(
    (item) => !item.groupName && !item.subgroupName && !item.itemGroupName,
  );
  assert.ok(ungrouped.length >= 4, "fixture includes ungrouped items");
  assert.equal(first.meta.ungroupedCount, ungrouped.length);

  // 6-decimal volumes.
  const sixDecimal = first.items.filter(
    (item) => String(item.volume).split(".")[1]?.length >= 6,
  );
  assert.ok(sixDecimal.length >= 20, "fixture includes 6-decimal volumes");
  assert.equal(first.meta.sixDecimalVolumeCount, sixDecimal.length);

  // Varied units including custom units from Excel imports.
  const units = new Set(first.items.map((item) => item.unit));
  assert.ok(units.size >= 12, "fixture uses varied Indonesian units");
  assert.ok(units.has("m'"), "fixture includes custom unit m'");
  assert.ok(units.has("Point"), "fixture includes custom unit Point");
  assert.equal(first.meta.customUnitCount, first.items.filter((item) => !["m2", "m3", "m", "m1", "kg", "unit", "ls", "titik", "set", "hari", "bh", "zak", "batang", "lembar"].includes(item.unit)).length);

  // Long descriptions.
  assert.ok(first.meta.longDescriptionCount >= 10);
  assert.ok(first.items.some((item) => item.description.length > 180));

  // Configurable 500+ item mode.
  const large = createLargeRabFixture({ itemCount: W1_LARGE_ITEM_COUNT });
  assert.equal(large.items.length, W1_LARGE_ITEM_COUNT);
  assert.ok(large.items.length >= 500);
  assert.equal(large.itemCount, W1_LARGE_ITEM_COUNT);
  assert.equal(large.items[0].id, first.items[0].id);
  assert.equal(large.items[large.items.length - 1].sortOrder, W1_LARGE_ITEM_COUNT);
});

/* -------------------------------------------------------------------------- */
/*  240+ item core engine pipeline                                            */
/* -------------------------------------------------------------------------- */

test("w1 perf: 240+ item core engines stay correct and within budget", () => {
  const fixture = createLargeRabFixture();
  const items = fixture.items;

  const totalTimed = measure(() => rabCalc.calculateRabTotal(items));
  const rowsTimed = measure(() => hierarchy.buildDisplayRows(items));
  const summaryTimed = measure(() => hierarchy.summarizeGroups(items));
  const searchTimed = measure(() => rabSearch.filterDisplayRows(rowsTimed.result, "beton"));
  const numericSearchTimed = measure(() => rabSearch.filterDisplayRows(rowsTimed.result, "17"));

  const collapseTimed = measure(() => {
    const input = buildCollapseInput(rowsTimed.result);
    return {
      ...input,
      view: rabCollapse.buildCollapseView({
        rows: rowsTimed.result,
        searchRows: input.filtered.rows,
        isSearching: false,
        state: input.state,
      }),
      searchView: rabCollapse.buildCollapseView({
        rows: rowsTimed.result,
        searchRows: input.filtered.rows,
        isSearching: true,
        state: input.state,
      }),
    };
  });

  recordTimings("core-240", {
    calculateRabTotal: totalTimed.ms,
    buildDisplayRows: rowsTimed.ms,
    summarizeGroups: summaryTimed.ms,
    filterDisplayRows: searchTimed.ms,
    filterNumeric: numericSearchTimed.ms,
    buildCollapseView: collapseTimed.ms,
  });

  // Correctness assertions.
  assert.equal(totalTimed.result, fixture.total);
  assert.equal(summaryTimed.result.total, totalTimed.result);
  assert.equal(summaryTimed.result.itemCount, items.length);

  const rows = rowsTimed.result;
  const itemRows = rows.filter((row) => row.kind === "item");
  assert.equal(itemRows.length, items.length);
  assert.ok(rows.filter((row) => row.kind === "heading").length >= 40);
  assert.ok(rows.filter((row) => row.kind === "subtotal").length >= 40);

  const filtered = searchTimed.result;
  assert.equal(filtered.totalItems, items.length);
  assert.ok(filtered.matchCount > 0 && filtered.matchCount < items.length);
  assert.equal(filtered.rows.filter((row) => row.kind === "item").length, filtered.matchCount);
  for (const row of filtered.rows) {
    if (row.kind !== "item") continue;
    assert.match(row.item.description.toLowerCase(), /beton/);
  }
  // Subtotal rows shown during search retain full-document amounts.
  const fullSubtotals = new Map(
    rows.filter((row) => row.kind === "subtotal").map((row) => [row.key, row.amount]),
  );
  for (const row of filtered.rows) {
    if (row.kind !== "subtotal") continue;
    assert.equal(row.amount, fullSubtotals.get(row.key));
  }

  const numeric = numericSearchTimed.result;
  assert.ok(numeric.matchCount >= 1);
  assert.ok(numeric.rows.some((row) => row.kind === "item" && row.number === 17));

  const collapsed = collapseTimed.result;
  assert.equal(collapsed.identities.length, rows.filter((row) => row.kind === "heading" && row.depth === 0).length);
  assert.equal(collapsed.view.collapsedKeys.size, 2);
  assert.ok(collapsed.view.rows.length < rows.length, "collapsed groups hide their contents");
  assert.equal(collapsed.searchView.rows, collapsed.filtered.rows);

  // Non-flaky time budgets.
  assert.ok(totalTimed.ms < BUDGET_MS.core240PerOp, `calculateRabTotal ${totalTimed.ms}ms`);
  assert.ok(rowsTimed.ms < BUDGET_MS.core240PerOp, `buildDisplayRows ${rowsTimed.ms}ms`);
  assert.ok(summaryTimed.ms < BUDGET_MS.core240PerOp, `summarizeGroups ${summaryTimed.ms}ms`);
  assert.ok(searchTimed.ms < BUDGET_MS.core240PerOp, `filterDisplayRows ${searchTimed.ms}ms`);
  assert.ok(collapseTimed.ms < BUDGET_MS.core240PerOp, `buildCollapseView ${collapseTimed.ms}ms`);
});

/* -------------------------------------------------------------------------- */
/*  500+ item core engine pipeline                                            */
/* -------------------------------------------------------------------------- */

test("w1 perf: 500+ item calc/hierarchy/search/collapse stay fast", () => {
  const fixture = createLargeRabFixture({ itemCount: W1_LARGE_ITEM_COUNT });
  const items = fixture.items;
  assert.equal(items.length, W1_LARGE_ITEM_COUNT);

  const totalTimed = measure(() => rabCalc.calculateRabTotal(items));
  const rowsTimed = measure(() => hierarchy.buildDisplayRows(items));
  const summaryTimed = measure(() => hierarchy.summarizeGroups(items));
  const searchTimed = measure(() =>
    rabSearch.filterDisplayRows(rowsTimed.result, "pekerjaan"),
  );

  const collapseTimed = measure(() => {
    const input = buildCollapseInput(rowsTimed.result, "pekerjaan");
    // Collapse a chunk of groups to exercise the hide/show path.
    const collapsed = new Set(input.identities.slice(0, 8).map((entry) => entry.id));
    const state = { signature: input.signature, collapsed };
    return rabCollapse.buildCollapseView({
      rows: rowsTimed.result,
      searchRows: input.filtered.rows,
      isSearching: false,
      state,
    });
  });

  recordTimings("core-520", {
    calculateRabTotal: totalTimed.ms,
    buildDisplayRows: rowsTimed.ms,
    summarizeGroups: summaryTimed.ms,
    filterDisplayRows: searchTimed.ms,
    buildCollapseView: collapseTimed.ms,
  });

  assert.equal(totalTimed.result, fixture.total);
  assert.equal(summaryTimed.result.total, totalTimed.result);
  assert.equal(summaryTimed.result.itemCount, items.length);
  assert.equal(rowsTimed.result.filter((row) => row.kind === "item").length, items.length);
  assert.ok(searchTimed.result.matchCount > 0);
  assert.ok(searchTimed.result.matchCount < items.length);
  assert.equal(collapseTimed.result.collapsedKeys.size, 8);
  assert.ok(collapseTimed.result.rows.length < rowsTimed.result.length);

  assert.ok(totalTimed.ms < BUDGET_MS.core520PerOp, `calculateRabTotal ${totalTimed.ms}ms`);
  assert.ok(rowsTimed.ms < BUDGET_MS.core520PerOp, `buildDisplayRows ${rowsTimed.ms}ms`);
  assert.ok(summaryTimed.ms < BUDGET_MS.core520PerOp, `summarizeGroups ${summaryTimed.ms}ms`);
  assert.ok(searchTimed.ms < BUDGET_MS.core520PerOp, `filterDisplayRows ${searchTimed.ms}ms`);
  assert.ok(collapseTimed.ms < BUDGET_MS.core520PerOp, `buildCollapseView ${collapseTimed.ms}ms`);
});

/* -------------------------------------------------------------------------- */
/*  XLSX + PDF export & exact cross-engine parity                             */
/* -------------------------------------------------------------------------- */

test("w1 perf: Excel + PDF exports agree exactly with core totals", async () => {
  const fixture = createLargeRabFixture();
  const detail = fixture;

  const coreTotal = rabCalc.calculateRabTotal(detail.items);
  const summary = hierarchy.summarizeGroups(detail.items);
  const pdfData = rabPdf.buildRabPdfData(detail);

  const workbookBuildTimed = await measureAsync(() =>
    rabExcel.buildRabWorkbook(detail, company),
  );
  const workbook = workbookBuildTimed.result;

  const excelSheet = workbook.getWorksheet("RAB");
  const recapSheet = workbook.getWorksheet("Rekapitulasi");
  assert.ok(excelSheet, "RAB worksheet exists");
  assert.ok(recapSheet, "Rekapitulasi worksheet exists");

  let excelGrandTotalResult = null;
  let itemRowCount = 0;
  excelSheet.eachRow((row) => {
    const first = row.getCell(1).value;
    if (first === "GRAND TOTAL") {
      const cell = row.getCell(6).value;
      excelGrandTotalResult =
        cell && typeof cell === "object" && "result" in cell ? cell.result : cell;
    }
    if (typeof row.getCell(1).value === "number") itemRowCount += 1;
  });
  assert.equal(itemRowCount, detail.items.length, "Excel writes one numbered row per item");
  assert.ok(excelSheet.views?.some((view) => view.state === "frozen"));

  const writeTimed = await measureAsync(() => workbook.xlsx.writeBuffer());
  const buffer = writeTimed.result;
  const byteLength = buffer?.byteLength ?? buffer?.length ?? 0;
  assert.ok(byteLength > 10_000, `xlsx buffer unexpectedly small: ${byteLength}`);

  // PDF export with compression enabled (production default).
  const pdfTimed = await measureAsync(() =>
    rabPdf.buildRabPdf(detail, {
      compress: true,
      preparedBy: "Pengguna Uji",
      company,
    }),
  );
  const pdfDoc = pdfTimed.result;
  const pageCount = pdfDoc.getNumberOfPages();
  assert.ok(pageCount >= 2, `expected multi-page PDF, got ${pageCount}`);
  const pdfOutput = pdfDoc.output("arraybuffer");
  assert.ok(pdfOutput.byteLength > 1_000);
  assert.equal(pdfData.itemCount, detail.items.length);
  assert.equal(pdfData.recap.total, coreTotal);
  assert.equal(pdfData.recap.itemCount, detail.items.length);
  const lastPdfRow = pdfData.rows[pdfData.rows.length - 1];
  assert.equal(lastPdfRow.kind, "grand_total");
  assert.equal(lastPdfRow.amount, coreTotal);

  recordTimings("export-240", {
    buildRabWorkbook: workbookBuildTimed.ms,
    xlsxWriteBuffer: writeTimed.ms,
    buildRabPdf: pdfTimed.ms,
  });

  // Exact cross-engine total parity (no rounding drift between engines).
  assert.equal(coreTotal, fixture.total);
  assert.equal(summary.total, coreTotal);
  assert.equal(pdfData.total, coreTotal);
  assert.equal(pdfData.recap.total, coreTotal);
  assert.equal(excelGrandTotalResult, coreTotal);
  // Group rows are accumulated exactly in integer space, then each row is
  // converted to a Number. Re-summing those converted Numbers can differ from
  // the exact total by at most one double ULP, so reconciliation is asserted at
  // Rupiah cent precision (the displayed/exported unit).
  const rowSum = summary.rows.reduce((sum, row) => sum + row.amount, 0);
  assert.equal(Math.round(rowSum * 100), Math.round(coreTotal * 100));

  assert.ok(
    workbookBuildTimed.ms < BUDGET_MS.excelBuild,
    `buildRabWorkbook ${workbookBuildTimed.ms}ms`,
  );
  assert.ok(
    writeTimed.ms < BUDGET_MS.excelWriteBuffer,
    `xlsx.writeBuffer ${writeTimed.ms}ms`,
  );
  assert.ok(pdfTimed.ms < BUDGET_MS.pdfBuild, `buildRabPdf ${pdfTimed.ms}ms`);
});

test.after(() => {
  assert.ok(Object.keys(timings).length >= 3, "benchmark timings were recorded");
});
