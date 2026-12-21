#!/usr/bin/env node
/**
 * Overnight hardening — edge-case suite (Phase 2).
 *
 * Deep edge-case coverage for RAB/AHSP calculations, PPN/overhead rounding,
 * number parsing, and Excel/PDF export data. Uses the repository's existing
 * in-memory TypeScript loader (same pattern as scripts/w4-exports-ppn.test.mjs)
 * so tests run against real source without a build step.
 *
 * Run:
 *   node --test scripts/overnight-edge-cases.test.mjs
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const rootRequire = createRequire(import.meta.url);
const ts = rootRequire(path.join(repoRoot, "node_modules/typescript"));
const ExcelJS = rootRequire(path.join(repoRoot, "node_modules/exceljs"));

function createLoader(mocks = {}) {
  const cache = new Map();

  function resolveLocal(specifier, fromDir) {
    let base = null;
    if (specifier.startsWith("@/")) base = path.join(repoRoot, "src", specifier.slice(2));
    else if (specifier.startsWith("./") || specifier.startsWith("../")) base = path.resolve(fromDir, specifier);
    if (!base) return null;
    for (const candidate of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts"), path.join(base, "index.tsx")]) {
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

  return { load: (relativePath) => load(path.join(repoRoot, relativePath)) };
}

const core = createLoader();
const calc = core.load("src/lib/rab-calc.ts");
const ahsp = core.load("src/lib/ahsp.ts");
const format = core.load("src/lib/format.ts");
const volumeFormat = core.load("src/lib/volume-format.ts");
const rabExcel = core.load("src/lib/rab-excel.ts");
const rabPdf = core.load("src/lib/rab-pdf.ts");
const rabCompare = core.load("src/lib/rab-compare.ts");
const hierarchy = core.load("src/lib/rab-hierarchy.ts");
const excelImport = core.load("src/lib/excel-import.ts");

const EMPTY_PROFILE = { name: "", address: "", phone: "", email: "", currency: "IDR" };

const item = (volume, unitPrice) => ({ volume, unitPrice });

function makeItem(id, overrides = {}) {
  return { id, description: `Item ${id}`, volume: 1, unit: "m2", unitPrice: 1000, ...overrides };
}

function makeDetail(items, overrides = {}) {
  const detail = {
    id: "rab-edge",
    number: "RAB-2026-EDGE",
    title: "RAB Edge Cases",
    projectId: "proj-edge",
    projectName: "Proyek Edge",
    client: "Klien Edge",
    location: "Bandung",
    date: "2026-12-19",
    createdAt: "2026-12-19T00:00:00Z",
    total: 0,
    itemCount: items.length,
    items,
    ...overrides,
  };
  detail.total = calc.calculateRabTotals(detail.items, detail).grandTotal;
  return detail;
}

const formulaOf = (cell) => {
  const value = cell?.value;
  return value && typeof value === "object" && typeof value.formula === "string" ? value.formula : null;
};

/** ExcelJS omits cached result 0 in memory/reload; missing result means 0. */
const cachedResult = (cell) => {
  const value = cell?.value;
  if (typeof value === "number") return value;
  if (value && typeof value === "object" && "formula" in value) return value.result ?? 0;
  return undefined;
};

const findRowByValue = (worksheet, column, value) => {
  let found = null;
  worksheet.eachRow({ includeEmpty: true }, (row, rowNumber) => {
    if (found === null && row.getCell(column).value === value) found = rowNumber;
  });
  return found;
};

const findRowsByPrefix = (worksheet, column, prefix) => {
  const rows = [];
  worksheet.eachRow({ includeEmpty: true }, (row, rowNumber) => {
    const value = row.getCell(column).value;
    if (typeof value === "string" && value.startsWith(prefix)) rows.push(rowNumber);
  });
  return rows;
};

const parseRabSummary = (rabSheet) => {
  const subtotalRow = findRowByValue(rabSheet, 1, "SUBTOTAL");
  const ppnRows = findRowsByPrefix(rabSheet, 1, "PPN (");
  const ppnRow = ppnRows.length === 1 ? ppnRows[0] : null;
  const grandRow = findRowByValue(rabSheet, 1, "GRAND TOTAL");
  return {
    subtotalRow,
    ppnRows,
    ppnRow,
    grandRow,
    subtotalCell: subtotalRow ? rabSheet.getCell(subtotalRow, 6) : null,
    ppnCell: ppnRow ? rabSheet.getCell(ppnRow, 6) : null,
    grandCell: grandRow ? rabSheet.getCell(grandRow, 6) : null,
  };
};

const allStringCells = (workbook) => {
  const strings = [];
  for (const worksheet of workbook.worksheets) {
    worksheet.eachRow({ includeEmpty: false }, (row) => {
      row.eachCell({ includeEmpty: false }, (cell) => {
        if (typeof cell.value === "string") strings.push(cell.value);
      });
    });
  }
  return strings;
};

/* -------------------------------------------------------------------------- */
/* 1. RAB totals — zero, empty, invalid operands                              */
/* -------------------------------------------------------------------------- */

test("edge/rab: zero volume or zero price yields zero amount and zero totals with PPN on", () => {
  for (const rows of [
    [item(0, 12345)],
    [item(7.25, 0)],
    [item(0, 0)],
  ]) {
    const totals = calc.calculateRabTotals(rows, { ppnEnabled: true, ppnRate: 11 });
    assert.deepEqual(totals, { subtotal: 0, ppnAmount: 0, grandTotal: 0 });
    assert.equal(calc.calculateItemAmount(rows[0]), 0);
  }
});

test("edge/rab: empty item list totals zero for disabled, 0%, 11% and 12%", () => {
  for (const config of [undefined, {}, { ppnEnabled: false }, { ppnEnabled: true, ppnRate: 0 }, { ppnEnabled: true, ppnRate: 11 }, { ppnEnabled: true, ppnRate: 12 }]) {
    assert.deepEqual(calc.calculateRabTotals([], config), { subtotal: 0, ppnAmount: 0, grandTotal: 0 });
  }
});

test("edge/rab: NaN, negative and Infinity operands are treated as zero inside totals", () => {
  const totals = calc.calculateRabTotals(
    [
      item(Number.NaN, 1000),
      item(-2, 1000),
      item(1000, Number.POSITIVE_INFINITY),
      item(Number.NEGATIVE_INFINITY, 500),
      item(3, 250),
    ],
    { ppnEnabled: true, ppnRate: 11 },
  );
  assert.equal(totals.subtotal, 750);
  assert.equal(totals.ppnAmount, 82.5);
  assert.equal(totals.grandTotal, 832.5);
});

/* -------------------------------------------------------------------------- */
/* 2. RAB totals — PPN rates and rounding                                     */
/* -------------------------------------------------------------------------- */

test("edge/rab: PPN 0% (enabled) produces zero PPN and grand equal to subtotal", () => {
  const totals = calc.calculateRabTotals([item(2, 500000)], { ppnEnabled: true, ppnRate: 0 });
  assert.deepEqual(totals, { subtotal: 1000000, ppnAmount: 0, grandTotal: 1000000 });
});

test("edge/rab: PPN 12% computes exact cent PPN on a round subtotal", () => {
  const totals = calc.calculateRabTotals([item(2, 500000)], { ppnEnabled: true, ppnRate: 12 });
  assert.deepEqual(totals, { subtotal: 1000000, ppnAmount: 120000, grandTotal: 1120000 });
});

test("edge/rab: decimal PPN 11,5% and 11,255% (normalized to 11,26%) round half-up", () => {
  const elevenHalf = calc.calculateRabTotals([item(1, 1001)], { ppnEnabled: true, ppnRate: 11.5 });
  assert.equal(elevenHalf.ppnAmount, 115.12);
  assert.equal(elevenHalf.grandTotal, 1116.12);

  const roundedRate = calc.calculateRabTotals([item(1, 200)], { ppnEnabled: true, ppnRate: 11.255 });
  assert.equal(roundedRate.ppnAmount, 22.52);
  assert.equal(roundedRate.grandTotal, 222.52);
});

test("edge/rab: PPN rate is clamped to 0..100 and NaN/garbage falls back to 11", () => {
  const high = calc.calculateRabTotals([item(1, 200)], { ppnEnabled: true, ppnRate: 150 });
  assert.equal(high.ppnAmount, 200);
  assert.equal(high.grandTotal, 400);

  const low = calc.calculateRabTotals([item(1, 200)], { ppnEnabled: true, ppnRate: -5 });
  assert.equal(low.ppnAmount, 0);
  assert.equal(low.grandTotal, 200);

  for (const rate of [Number.NaN, Number.POSITIVE_INFINITY, "garbage"]) {
    const fallback = calc.calculateRabTotals([item(1, 200)], { ppnEnabled: true, ppnRate: rate });
    assert.equal(fallback.ppnAmount, 22, String(rate));
  }
});

test("edge/rab: disabled PPN ignores a custom stored rate", () => {
  const totals = calc.calculateRabTotals([item(1, 1000)], { ppnEnabled: false, ppnRate: 12 });
  assert.deepEqual(totals, { subtotal: 1000, ppnAmount: 0, grandTotal: 1000 });
});

test("edge/rab: half-cent boundaries round half-up (0,05@11% and 0,10@5%)", () => {
  const small = calc.calculateRabTotals([item(1, 0.05)], { ppnEnabled: true, ppnRate: 11 });
  assert.equal(small.ppnAmount, 0.01);
  assert.equal(small.grandTotal, 0.06);

  const halfUp = calc.calculateRabTotals([item(1, 0.1)], { ppnEnabled: true, ppnRate: 5 });
  assert.equal(halfUp.ppnAmount, 0.01);
  assert.equal(halfUp.grandTotal, 0.11);
});

test("edge/rab: 0,1 + 0,2 float noise does not leak into PPN or grand total", () => {
  const totals = calc.calculateRabTotals([item(1, 0.1), item(1, 0.2)], { ppnEnabled: true, ppnRate: 11 });
  assert.equal(totals.ppnAmount, 0.03);
  assert.equal(totals.grandTotal, 0.33);
  assert.equal(String(totals.grandTotal), "0.33");
});

test("edge/rab: long-decimal price keeps declared precision in grand total", () => {
  const totals = calc.calculateRabTotals([item(1, 123.456789)], { ppnEnabled: true, ppnRate: 11 });
  assert.equal(totals.subtotal, 123.456789);
  assert.equal(totals.ppnAmount, 13.58);
  assert.equal(totals.grandTotal, 137.036789);
  assert.equal(String(totals.grandTotal), "137.036789");
});

test("edge/rab: 6-decimal volume x 2-decimal price with 12% PPN stays finite and ordered", () => {
  const rows = [item(0.123456, 1234567.89), item(169.423201, 0.01)];
  const totals = calc.calculateRabTotals(rows, { ppnEnabled: true, ppnRate: 12 });
  assert.ok(Number.isFinite(totals.subtotal));
  assert.ok(totals.subtotal > 152416 && totals.subtotal < 152417);
  assert.equal(totals.ppnAmount, 18289.98);
  assert.ok(totals.grandTotal >= totals.subtotal);
  assert.equal(typeof totals.grandTotal, "number");
});

test("edge/rab: PPN matches exact 8-decimal database arithmetic at the cent boundary", () => {
  // Reproduces the H-1 audit fixture: exact subtotal has 8 decimals
  // (numeric(18,6) x numeric(16,2)); 11% of it lands 1.7e-8 above the
  // half-cent boundary, so the database view rounds PPN up to .86.
  const rows = [
    item(99.299304, 59535.73),
    item(307.843268, 110150.0),
    item(142.057435, 437029.65),
    item(198.413212, 538125.98),
  ];
  const totals = calc.calculateRabTotals(rows, { ppnEnabled: true, ppnRate: 11 });
  assert.equal(totals.subtotal, 208675407.77272743);
  assert.equal(totals.ppnAmount, 22954294.86);
  assert.equal(totals.grandTotal, Number("231629702.63272743"));

  const fromSubtotal = calc.calculateRabTotalsFromSubtotal(208675407.77272743, {
    ppnEnabled: true,
    ppnRate: 11,
  });
  assert.equal(fromSubtotal.ppnAmount, 22954294.86);
  assert.equal(fromSubtotal.grandTotal, Number("231629702.63272743"));
});

test("edge/rab: exact totals survive Number rounding of a long subtotal (editor must use totals object)", () => {
  const rows = [item(1, 208675407.49), item(0.000001, 9999.99)];
  const totals = calc.calculateRabTotals(rows, { ppnEnabled: true, ppnRate: 11 });
  assert.equal(totals.subtotal, 208675407.5);
  assert.equal(totals.ppnAmount, 22954294.82);
  assert.equal(totals.grandTotal, 231629702.32);

  // Re-deriving PPN from the rounded Number subtotal is the off-by-1-cent
  // path the editor components used to take; the exact totals object avoids it.
  const fromRounded = calc.calculateRabTotalsFromSubtotal(totals.subtotal, {
    ppnEnabled: true,
    ppnRate: 11,
  });
  assert.equal(fromRounded.ppnAmount, 22954294.83);
  assert.notEqual(fromRounded.ppnAmount, totals.ppnAmount);
});

test("edge/rab: PPN 0% enabled still uses exact decimal subtotal (no float noise)", () => {
  const totals = calc.calculateRabTotals([item(1, 0.1), item(1, 0.2)], {
    ppnEnabled: true,
    ppnRate: 0,
  });
  assert.deepEqual(totals, { subtotal: 0.3, ppnAmount: 0, grandTotal: 0.3 });
});

test("edge/rab: calculateRabTotalsFromSubtotal handles zero, negative and fractional subtotals", () => {
  assert.deepEqual(calc.calculateRabTotalsFromSubtotal(200, { ppnEnabled: true, ppnRate: 11 }), {
    subtotal: 200,
    ppnAmount: 22,
    grandTotal: 222,
  });
  assert.deepEqual(calc.calculateRabTotalsFromSubtotal(0, { ppnEnabled: true, ppnRate: 11 }), {
    subtotal: 0,
    ppnAmount: 0,
    grandTotal: 0,
  });
  assert.deepEqual(calc.calculateRabTotalsFromSubtotal(-50, { ppnEnabled: true, ppnRate: 11 }), {
    subtotal: 0,
    ppnAmount: 0,
    grandTotal: 0,
  });
  assert.deepEqual(calc.calculateRabTotalsFromSubtotal(1000, { ppnEnabled: false, ppnRate: 12 }), {
    subtotal: 1000,
    ppnAmount: 0,
    grandTotal: 1000,
  });
});

test("edge/rab: configured totals and subtotal helper agree for exact inputs", () => {
  for (const rows of [
    [item(2, 500000)],
    [item(1, 200)],
    [item(3, 0.1), item(2, 0.5)],
  ]) {
    const fromItems = calc.calculateRabTotals(rows, { ppnEnabled: true, ppnRate: 11 });
    const fromSubtotal = calc.calculateRabTotalsFromSubtotal(calc.calculateRabTotal(rows), { ppnEnabled: true, ppnRate: 11 });
    assert.equal(fromSubtotal.ppnAmount, fromItems.ppnAmount);
    assert.equal(fromSubtotal.grandTotal, fromItems.grandTotal);
  }
});

/* -------------------------------------------------------------------------- */
/* 3. sanitizeNumber / normalizePercent / parseNumberInput                    */
/* -------------------------------------------------------------------------- */

test("edge/number: sanitizeNumber maps -0, negatives, NaN and Infinity to +0", () => {
  assert.ok(Object.is(calc.sanitizeNumber(-0), 0));
  assert.equal(calc.sanitizeNumber(-0.0001), 0);
  assert.equal(calc.sanitizeNumber(Number.NaN), 0);
  assert.equal(calc.sanitizeNumber(Number.POSITIVE_INFINITY), 0);
  assert.equal(calc.sanitizeNumber(-1e12), 0);
  assert.equal(calc.sanitizeNumber(3.5), 3.5);
  assert.equal(calc.sanitizeNumber(0), 0);
});

test("edge/number: normalizePercent quantizes half-up to 2 decimals and clamps 0..100", () => {
  assert.equal(calc.normalizePercent(12.345), 12.35);
  assert.equal(calc.normalizePercent(99.995), 100);
  assert.equal(calc.normalizePercent(11.255), 11.26);
  assert.equal(calc.normalizePercent(150), 100);
  assert.equal(calc.normalizePercent(-1), 0);
  assert.equal(calc.normalizePercent(null, 11), 11);
  assert.equal(calc.normalizePercent(undefined, 11), 11);
  assert.equal(calc.normalizePercent("", 11), 11);
  assert.equal(calc.normalizePercent("garbage", 11), 11);
  assert.equal(calc.normalizePercent(Number.NaN, 11), 11);
});

test("edge/number: parseNumberInput accepts Indonesian and dot-decimal forms", () => {
  assert.equal(calc.parseNumberInput("1.500.000"), 1500000);
  assert.equal(calc.parseNumberInput("2,5"), 2.5);
  assert.equal(calc.parseNumberInput("1.234.567,89"), 1234567.89);
  assert.equal(calc.parseNumberInput("1,500.50"), 1500.5);
  assert.equal(calc.parseNumberInput("Rp 150.000,-"), 150000);
  assert.equal(calc.parseNumberInput("0.333333", { dotAsDecimal: true }), 0.333333);
  assert.equal(calc.parseNumberInput("12.345", { dotAsDecimal: true }), 12.345);
  assert.equal(calc.parseNumberInput("1.500.000", { dotAsDecimal: true }), 1500000);
  assert.equal(calc.parseNumberInput("169.423201", { dotAsDecimal: true }), 169.423201);
  assert.equal(calc.parseNumberInput("0"), 0);
});

test("edge/number: parseNumberInput rejects malformed, negative, scientific and overflowing strings", () => {
  for (const raw of [
    "",
    "   ",
    "-5",
    "(500)",
    "1e3",
    "9".repeat(400),
    ".",
    "..",
    ",",
    ",,",
    "123.",
    ".5",
    "1,234,567",
    "1.234,56.7",
    "abc",
  ]) {
    assert.equal(calc.parseNumberInput(raw, { dotAsDecimal: raw.includes("1.2.3") }), null, JSON.stringify(raw.slice(0, 20)));
  }
});

test("edge/format: formatIDRMoney and formatPercentLabel stay stable at extremes", () => {
  assert.equal(format.formatIDRMoney(0), "Rp 0");
  assert.equal(format.formatIDRMoney(0.004), "Rp 0");
  assert.equal(format.formatIDRMoney(0.005), "Rp 0,01");
  assert.equal(format.formatIDRMoney(-5), "-Rp 5");
  assert.equal(format.formatPercentLabel(0), "0%");
  assert.equal(format.formatPercentLabel(11.255), "11,26%");
  assert.equal(format.formatPercentLabel(120), "100%");
  assert.equal(format.formatPercentLabel(Number.NaN), "0%");
  assert.equal(volumeFormat.formatVolumeForDisplay(0.004, 1000, 4), "0,004");
});

/* -------------------------------------------------------------------------- */
/* 4. AHSP — overhead, profit and component cost extremes                     */
/* -------------------------------------------------------------------------- */

test("edge/ahsp: empty and zero-priced component lists total zero with any overhead", () => {
  assert.equal(ahsp.analysisTotal({ components: [], overheadProfitPercent: 15 }), 0);
  assert.equal(ahsp.analysisTotal({ components: [], overheadProfitPercent: 100 }), 0);
  assert.equal(ahsp.analysisTotal({ components: [{ coefficient: 2.5, unitPrice: 0 }], overheadProfitPercent: 15 }), 0);
  assert.equal(ahsp.analysisOverhead({ components: [], overheadProfitPercent: 15 }), 0);
});

test("edge/ahsp: overhead and profit 0%, 15%, 100% and out-of-range clamps", () => {
  const components = [{ coefficient: 2.5, unitPrice: 100000 }];
  assert.equal(ahsp.analysisOverhead({ components, overheadProfitPercent: 0 }), 0);
  assert.equal(ahsp.analysisTotal({ components, overheadProfitPercent: 0 }), 250000);
  assert.equal(ahsp.analysisOverhead({ components, overheadProfitPercent: 15 }), 37500);
  assert.equal(ahsp.analysisTotal({ components, overheadProfitPercent: 15 }), 287500);
  assert.equal(ahsp.analysisTotal({ components, overheadProfitPercent: 100 }), 500000);
  assert.equal(ahsp.analysisTotal({ components, overheadProfitPercent: 150 }), 500000);
  assert.equal(ahsp.analysisTotal({ components, overheadProfitPercent: -10 }), 250000);
});

test("edge/ahsp: fractional overhead rounds half-up to cents (12,5% of 3,33) and small coefficients round correctly", () => {
  assert.equal(ahsp.analysisOverhead({ components: [{ coefficient: 1, unitPrice: 3.33 }], overheadProfitPercent: 12.5 }), 0.42);
  assert.equal(ahsp.componentCost(0.333333, 150000), 49999.95);
  assert.equal(ahsp.componentCost(0, 150000), 0);
  assert.equal(ahsp.componentCost(1, 0), 0);
  assert.equal(ahsp.componentCost(1, 0.004), 0);
});

test("edge/ahsp: coefficient and price clamp at DB maxima instead of overflowing", () => {
  assert.equal(ahsp.clampCoefficient(Number.MAX_VALUE), 999999999999);
  assert.equal(ahsp.clampUnitPrice(Number.MAX_VALUE), 99999999999999);
  assert.equal(ahsp.clampCoefficient(-1), 0);
  assert.equal(ahsp.clampUnitPrice(Number.POSITIVE_INFINITY), 0);
  const maxCost = ahsp.componentCost(999999999999, 99999999999999);
  assert.ok(Number.isFinite(maxCost));
  assert.ok(maxCost > 9e25 && maxCost < 1e26);
});

test("edge/ahsp: analysis preset copies name, unit and total unit price", () => {
  const analysis = {
    name: "Galian tanah",
    unit: "m3",
    overheadProfitPercent: 15,
    components: [{ coefficient: 1, unitPrice: 1000 }],
  };
  assert.deepEqual(ahsp.ahspAnalysisToWorkItemPreset(analysis), {
    description: "Galian tanah",
    unit: "m3",
    unitPrice: 1150,
  });
  assert.deepEqual(ahsp.ahspAnalysisToWorkItemPreset({ name: "Kosong", unit: "ls", overheadProfitPercent: 0, components: [] }), {
    description: "Kosong",
    unit: "ls",
    unitPrice: 0,
  });
});

/* -------------------------------------------------------------------------- */
/* 5. Excel workbook edge cases                                               */
/* -------------------------------------------------------------------------- */

test("edge/excel: empty document with PPN 12% writes zero subtotal/PPN/grand rows and a 'no items' recap", async () => {
  const detail = makeDetail([], { ppnEnabled: true, ppnRate: 12 });
  const workbook = await rabExcel.buildRabWorkbook(detail, EMPTY_PROFILE);
  const rab = workbook.worksheets.find((sheet) => sheet.name === "RAB");
  const recap = workbook.worksheets.find((sheet) => sheet.name === "Rekapitulasi");
  assert.ok(rab && recap);

  const summary = parseRabSummary(rab);
  assert.ok(summary.subtotalRow);
  assert.equal(summary.ppnRows.length, 1);
  assert.equal(rab.getCell(summary.subtotalRow, 1).value, "SUBTOTAL");
  assert.equal(rab.getCell(summary.ppnRow, 1).value, "PPN (12%)");
  assert.equal(rab.getCell(summary.grandRow, 1).value, "GRAND TOTAL");
  assert.equal(cachedResult(summary.subtotalCell), 0);
  assert.equal(cachedResult(summary.ppnCell), 0);
  assert.equal(cachedResult(summary.grandCell), 0);
  assert.equal(formulaOf(summary.ppnCell), `ROUND(F${summary.subtotalRow}*12/100,2)`);
  assert.equal(formulaOf(summary.grandCell), `F${summary.subtotalRow}+F${summary.ppnRow}`);

  const strings = allStringCells(workbook);
  assert.ok(strings.includes("Belum ada item pekerjaan"));
  assert.ok(!strings.some((value) => value.includes("NaN")));
});

test("edge/excel: empty document without PPN has no PPN/subtotal rows and zero grand total", async () => {
  const workbook = await rabExcel.buildRabWorkbook(makeDetail([]), EMPTY_PROFILE);
  const rab = workbook.worksheets.find((sheet) => sheet.name === "RAB");
  const summary = parseRabSummary(rab);
  assert.equal(summary.subtotalRow, null);
  assert.equal(summary.ppnRows.length, 0);
  assert.ok(summary.grandRow);
  assert.equal(cachedResult(summary.grandCell), 0);
  assert.ok(allStringCells(workbook).includes("Belum ada item pekerjaan"));
});

test("edge/excel: grouped + ungrouped document keeps formulas, cached totals and recap references consistent", async () => {
  const items = [
    makeItem("a", { groupName: "G1", sortOrder: 1 }),
    makeItem("b", { volume: 2, unitPrice: 500, groupName: "G1", subgroupName: "Sub", sortOrder: 2 }),
    makeItem("c", { unitPrice: 300, sortOrder: 3 }),
  ];
  const detail = makeDetail(items, { ppnEnabled: true, ppnRate: 11 });
  const workbook = await rabExcel.buildRabWorkbook(detail, EMPTY_PROFILE);
  const rab = workbook.worksheets.find((sheet) => sheet.name === "RAB");
  const recap = workbook.worksheets.find((sheet) => sheet.name === "Rekapitulasi");
  const summary = parseRabSummary(rab);
  const expected = calc.calculateRabTotals(items, detail);
  assert.deepEqual(expected, { subtotal: 2300, ppnAmount: 253, grandTotal: 2553 });

  assert.equal(cachedResult(summary.subtotalCell), 2300);
  assert.equal(cachedResult(summary.ppnCell), 253);
  assert.equal(cachedResult(summary.grandCell), 2553);
  assert.match(formulaOf(summary.subtotalCell), /^SUM\(/);
  assert.equal(formulaOf(summary.ppnCell), `ROUND(F${summary.subtotalRow}*11/100,2)`);
  assert.equal(formulaOf(summary.grandCell), `F${summary.subtotalRow}+F${summary.ppnRow}`);

  const groupRow = findRowByValue(recap, 2, "G1");
  const ungroupedRow = findRowByValue(recap, 2, "Tanpa kelompok");
  assert.ok(groupRow && ungroupedRow);
  assert.equal(formulaOf(recap.getCell(groupRow, 3)), `'RAB'!F13`);
  assert.equal(cachedResult(recap.getCell(groupRow, 3)), 2000);
  assert.match(formulaOf(recap.getCell(ungroupedRow, 3)), /^SUM\('RAB'!F\d+\)$/);
  assert.equal(cachedResult(recap.getCell(ungroupedRow, 3)), 300);
  assert.equal(cachedResult(recap.getCell(findRowByValue(recap, 1, "SUBTOTAL"), 3)), 2300);

  // Round-trip reload keeps the cached results.
  const buffer = await workbook.xlsx.writeBuffer();
  const reloaded = new ExcelJS.Workbook();
  await reloaded.xlsx.load(buffer);
  const reloadedRab = reloaded.worksheets.find((sheet) => sheet.name === "RAB");
  assert.equal(cachedResult(parseRabSummary(reloadedRab).grandCell), 2553);
});

test("edge/excel: decimal rate label and formula use id-ID label with numeric rate", async () => {
  const detail = makeDetail([makeItem("a", { unitPrice: 1001 })], { ppnEnabled: true, ppnRate: 11.5 });
  const workbook = await rabExcel.buildRabWorkbook(detail, EMPTY_PROFILE);
  const rab = workbook.worksheets.find((sheet) => sheet.name === "RAB");
  const summary = parseRabSummary(rab);
  assert.equal(rab.getCell(summary.ppnRow, 1).value, "PPN (11,5%)");
  assert.equal(formulaOf(summary.ppnCell), `ROUND(F${summary.subtotalRow}*11.5/100,2)`);
  assert.equal(cachedResult(summary.ppnCell), 115.12);
  assert.equal(cachedResult(summary.grandCell), 1116.12);
});

test("edge/excel: long description/group text is preserved and formula-like text is neutralized", async () => {
  const longDescription = "x".repeat(2000);
  const longGroup = "G".repeat(250);
  const items = [
    makeItem("a", { description: longDescription, groupName: longGroup, sortOrder: 1 }),
    makeItem("b", { description: "=SUM(A1:A2)", unitPrice: 500, sortOrder: 2 }),
  ];
  const workbook = await rabExcel.buildRabWorkbook(makeDetail(items), EMPTY_PROFILE);
  const strings = allStringCells(workbook);
  assert.ok(strings.includes(longDescription));
  assert.ok(strings.includes(longGroup));
  assert.ok(strings.includes("'=SUM(A1:A2)"));
  assert.ok(!strings.includes("=SUM(A1:A2)"));
});

test("edge/excel: import classifier rejects prices/volumes outside DB numeric bounds before commit", () => {
  const matrix = [
    ["No", "Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan", "Jumlah Harga"],
    [1, "Harga di atas batas", 1, "m2", 100000000000000, null],
    [2, "Volume di atas batas", 1000000000000, "m3", 1000, null],
    [3, "Tepat di bawah batas", 999999999999.99, "m3", 99999999999999.9, null],
    [4, "Normal", 2, "m2", 5000, 10000],
  ];
  const mapping = excelImport.mapColumns(excelImport.resolveHeader(matrix, 0).labels);
  const plan = excelImport.classifyImportMatrix(matrix, mapping, 0);

  assert.deepEqual(plan.items.map((row) => row.rowNumber), [4, 5]);
  assert.equal(plan.counts.item, 2);
  assert.equal(plan.counts.problem, 2);

  const priceProblem = plan.problems.find((row) => row.rowNumber === 2);
  const volumeProblem = plan.problems.find((row) => row.rowNumber === 3);
  assert.ok(priceProblem, "price over numeric(16,2) must be a problem row");
  assert.ok(volumeProblem, "volume over numeric(18,6) must be a problem row");
  assert.match(priceProblem.reasons.join(" "), /Harga satuan.*batas/i);
  assert.match(volumeProblem.reasons.join(" "), /Volume.*batas/i);
});

test("edge/excel: createDocumentRecord clamps an over-limit import title to DB_LIMITS.documentTitle", async () => {
  const captured = [];
  const fakeClient = {
    from() {
      const builder = {
        insert(payload) {
          captured.push(payload);
          return builder;
        },
        select() {
          return builder;
        },
        single() {
          return Promise.resolve({
            data: {
              id: "doc-title-test",
              project_id: captured.at(-1).project_id,
              title: captured.at(-1).title,
              date: captured.at(-1).date,
              created_at: "2026-12-19T00:00:00Z",
              ppn_enabled: false,
              ppn_rate: 11,
            },
            error: null,
          });
        },
      };
      return builder;
    },
  };
  const dataLayer = createLoader({
    "./client": { getSupabaseClient: () => fakeClient },
  }).load("src/lib/supabase/data.ts");

  const longTitle = "J".repeat(250);
  const created = await dataLayer.createDocumentRecord({
    projectId: "proj-1",
    title: longTitle,
    date: "2026-12-19",
  });
  assert.equal(captured.length, 1);
  assert.equal(captured[0].title.length, 200);
  assert.equal(captured[0].title, "J".repeat(200));
  assert.equal(created.title, "J".repeat(200));
});

test("edge/excel: zero-volume and zero-price rows export numeric zeros without NaN", async () => {
  const items = [makeItem("zero", { volume: 0, unitPrice: 5000 }), makeItem("free", { volume: 2, unitPrice: 0 })];
  const workbook = await rabExcel.buildRabWorkbook(makeDetail(items), EMPTY_PROFILE);
  const rab = workbook.worksheets.find((sheet) => sheet.name === "RAB");
  const summary = parseRabSummary(rab);
  assert.equal(cachedResult(summary.grandCell), 0);
  assert.ok(!allStringCells(workbook).some((value) => value.includes("NaN")));
  // Item amount cells for both rows are numeric zero.
  const zeros = [];
  rab.eachRow({ includeEmpty: true }, (row) => {
    const first = row.getCell(1).value;
    if (first === 1 || first === 2) zeros.push(cachedResult(row.getCell(6)));
  });
  assert.deepEqual(zeros, [0, 0]);
});

/* -------------------------------------------------------------------------- */
/* 6. PDF data edge cases                                                     */
/* -------------------------------------------------------------------------- */

test("edge/pdf: empty document with PPN 12% has only terminal rows and zero totals", () => {
  const data = rabPdf.buildRabPdfData(makeDetail([], { ppnEnabled: true, ppnRate: 12 }));
  assert.deepEqual(
    data.rows.map((row) => [row.kind, row.text, row.amount]),
    [
      ["subtotal_total", "SUBTOTAL", 0],
      ["ppn", "PPN (12%)", 0],
      ["grand_total", "GRAND TOTAL", 0],
    ],
  );
  assert.equal(data.subtotal, 0);
  assert.equal(data.ppnAmount, 0);
  assert.equal(data.grandTotal, 0);
  assert.deepEqual(data.recap.rows, []);
});

test("edge/pdf: empty descriptions become 'Tanpa uraian' and zero values stay 0", () => {
  const data = rabPdf.buildRabPdfData(makeDetail([makeItem("a", { description: "", volume: 0, unitPrice: 0 })]));
  const itemRow = data.rows.find((row) => row.kind === "item");
  assert.equal(itemRow.text, "Tanpa uraian");
  assert.equal(itemRow.volume, 0);
  assert.equal(itemRow.unitPrice, 0);
  assert.equal(itemRow.amount, 0);

  const cells = rabPdf.buildPdfBodyRows([itemRow])[0].map((cell) => cell.content);
  assert.deepEqual(cells, ["1", "Tanpa uraian", "0", "m2", "0", "0"]);
});

test("edge/pdf: body cells format fractional volume and rupiah consistently", () => {
  const data = rabPdf.buildRabPdfData(
    makeDetail([
      makeItem("z", { volume: 0.004, unit: "m3", unitPrice: 1000 }),
      makeItem("w", { unitPrice: 1500.5 }),
    ]),
  );
  const body = rabPdf.buildPdfBodyRows(data.rows.filter((row) => row.kind === "item"));
  assert.deepEqual(body.map((row) => row.map((cell) => cell.content)), [
    ["1", "Item z", "0,004", "m3", "1.000", "4"],
    ["2", "Item w", "1", "m2", "1.500,50", "1.500,50"],
  ]);
});

test("edge/pdf: long description is clamped and still renders without throwing", async () => {
  const longDescription = "Pekerjaan ".repeat(120).trim();
  const detail = makeDetail(
    [makeItem("a", { description: longDescription }), makeItem("b", { description: "Singkat", unitPrice: 500 })],
    { ppnEnabled: true, ppnRate: 12 },
  );
  const data = rabPdf.buildRabPdfData(detail);
  const longRow = data.rows.find((row) => row.kind === "item" && row.index === 1);
  // PDF clamps long descriptions at 900 characters with an ellipsis.
  assert.ok(longRow.text.endsWith("…"));
  assert.ok(longRow.text.length <= 900);
  assert.ok(longRow.text.startsWith(longDescription.slice(0, 400)));
  const doc = await rabPdf.buildRabPdf(detail, { compress: false });
  assert.ok(doc.getNumberOfPages() >= 1);
  assert.ok(doc.output("arraybuffer").byteLength > 1000);
});

test("edge/pdf: recap percentages handle zero totals and grouped distribution", () => {
  const zeroRecap = rabPdf.buildRabPdfRecapData(
    makeDetail([makeItem("g", { volume: 5, unitPrice: 0, groupName: "Gratis" }), makeItem("h", { volume: 3, unitPrice: 0 })]),
  );
  assert.equal(zeroRecap.total, 0);
  assert.deepEqual(zeroRecap.rows.map((row) => row.percent), [0, 0]);
  assert.ok(!JSON.stringify(zeroRecap).includes("NaN"));

  const grouped = rabPdf.buildRabPdfRecapData(
    makeDetail([
      makeItem("a", { groupName: "G1", unitPrice: 250, sortOrder: 1 }),
      makeItem("b", { groupName: "G2", unitPrice: 750, sortOrder: 2 }),
    ]),
  );
  assert.equal(grouped.total, 1000);
  assert.deepEqual(grouped.rows.map((row) => row.label), ["G1", "G2"]);
  assert.deepEqual(grouped.rows.map((row) => row.percent), [25, 75]);
});

test("edge/pdf: negative and NaN values never render NaN or negative rupiah in body rows", () => {
  const rows = rabPdf.buildPdfBodyRows([
    { kind: "item", index: 1, text: "Rusak", volume: Number.NaN, unit: "m2", unitPrice: -50, amount: Number.POSITIVE_INFINITY, indent: 0 },
    { kind: "grand_total", text: "GRAND TOTAL", amount: Number.NaN, indent: 0 },
  ]);
  const cells = rows.flat().map((cell) => cell.content);
  assert.ok(!cells.some((value) => String(value).includes("NaN")));
  assert.ok(!cells.some((value) => String(value).includes("Infinity")));
  assert.ok(!cells.some((value) => /^\-Rp/.test(String(value))));
});

/* -------------------------------------------------------------------------- */
/* 7. Compare summary + hierarchy edge cases                                  */
/* -------------------------------------------------------------------------- */

test("edge/compare: PPN summary handles both disabled, mixed and different rates", () => {
  const disabled = rabCompare.buildComparisonPpnSummary(
    { items: [item(1, 100)] },
    { items: [item(2, 100)] },
  );
  assert.equal(disabled.anyEnabled, false);
  assert.equal(disabled.ratesDiffer, false);
  assert.equal(disabled.note, null);
  assert.equal(disabled.baseline.subtotal, 100);
  assert.equal(disabled.comparison.grandTotal, 200);

  const mixed = rabCompare.buildComparisonPpnSummary(
    { items: [item(1, 1000)], ppnEnabled: true, ppnRate: 12 },
    { items: [item(1, 2000)] },
  );
  assert.equal(mixed.anyEnabled, true);
  assert.equal(mixed.ratesDiffer, false);
  assert.equal(mixed.baseline.ppnAmount, 120);
  assert.equal(mixed.baseline.grandTotal, 1120);
  assert.equal(mixed.comparison.grandTotal, 2000);

  const rates = rabCompare.buildComparisonPpnSummary(
    { items: [item(1, 1000)], ppnEnabled: true, ppnRate: 12 },
    { items: [item(1, 1000)], ppnEnabled: true, ppnRate: 11 },
  );
  assert.equal(rates.ratesDiffer, true);
  assert.match(rates.note, /12%/);
  assert.match(rates.note, /11%/);
});

test("edge/hierarchy: whitespace-only group names behave as ungrouped (export/compare truth)", () => {
  const items = [
    makeItem("a", { groupName: "Grup", sortOrder: 1 }),
    makeItem("b", { groupName: "   ", sortOrder: 2 }),
    makeItem("c", { groupName: "", sortOrder: 3 }),
  ];
  const summary = hierarchy.summarizeGroups(items);
  assert.ok(summary.rows.some((row) => row.label === "Grup"));
  const ungrouped = summary.rows.find((row) => row.key === "ungrouped");
  assert.ok(ungrouped);
  assert.equal(ungrouped.itemCount, 2);
  assert.equal(ungrouped.amount, 2000);
});

/* -------------------------------------------------------------------------- */
/* 8. Combined sanity: totals exported to Excel/PDF match calculateRabTotals  */
/* -------------------------------------------------------------------------- */

test("edge/exports: Excel cached totals and PDF data match calculateRabTotals with 12% PPN", async () => {
  const items = [
    makeItem("a", { volume: 12.5, unitPrice: 85000, groupName: "Pekerjaan A", sortOrder: 1 }),
    makeItem("b", { volume: 0.75, unitPrice: 125000.5, groupName: "Pekerjaan A", subgroupName: "Sub", sortOrder: 2 }),
    makeItem("c", { volume: 2, unitPrice: 0, sortOrder: 3 }),
  ];
  const detail = makeDetail(items, { ppnEnabled: true, ppnRate: 12 });
  const expected = calc.calculateRabTotals(items, detail);
  const workbook = await rabExcel.buildRabWorkbook(detail, EMPTY_PROFILE);
  const rab = workbook.worksheets.find((sheet) => sheet.name === "RAB");
  const summary = parseRabSummary(rab);
  assert.equal(cachedResult(summary.subtotalCell), expected.subtotal);
  assert.equal(cachedResult(summary.ppnCell), expected.ppnAmount);
  assert.equal(cachedResult(summary.grandCell), expected.grandTotal);

  const data = rabPdf.buildRabPdfData(detail);
  assert.equal(data.subtotal, expected.subtotal);
  assert.equal(data.ppnAmount, expected.ppnAmount);
  assert.equal(data.grandTotal, expected.grandTotal);
  const terminal = data.rows.slice(-3);
  assert.deepEqual(terminal.map((row) => row.text), ["SUBTOTAL", "PPN (12%)", "GRAND TOTAL"]);
  assert.deepEqual(terminal.map((row) => row.amount), [expected.subtotal, expected.ppnAmount, expected.grandTotal]);
});
