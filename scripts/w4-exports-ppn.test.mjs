#!/usr/bin/env node
/**
 * Worker W4-3 (Batch 6B): PPN support in RAB exports.
 *
 * Covers the unified `PPN (${formatPercentLabel(rate)})` contract across
 * Excel, PDF, and comparison Excel exports, plus strict backward compatibility
 * when PPN is disabled/absent.
 *
 * Run:
 *   node --test scripts/w4-exports-ppn.test.mjs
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

function createLoader() {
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
const rabCalc = core.load("src/lib/rab-calc.ts");
const hierarchy = core.load("src/lib/rab-hierarchy.ts");
const rabExcel = core.load("src/lib/rab-excel.ts");
const rabPdf = core.load("src/lib/rab-pdf.ts");
const rabCompare = core.load("src/lib/rab-compare.ts");
const compareExcel = core.load("src/lib/rab-compare-excel.ts");

const EMPTY_PROFILE = { name: "", address: "", phone: "", email: "", currency: "IDR" };
const FULL_PROFILE = {
  name: "PT Uji Ekspor",
  address: "Jl. Uji No. 1",
  phone: "0812",
  email: "a@b.co",
  currency: "IDR",
};

function makeItem(id, overrides = {}) {
  return {
    id,
    description: `Item ${id}`,
    volume: 1,
    unit: "m2",
    unitPrice: 1000,
    ...overrides,
  };
}

function makeDetail(items, overrides = {}) {
  const detail = {
    id: "rab-w4-3",
    number: "RAB-2026-W43",
    title: "RAB W4-3",
    projectId: "proj-w4-3",
    projectName: "Proyek W4-3",
    client: "Klien W4-3",
    location: "Jakarta",
    date: "2026-12-19",
    createdAt: "2026-12-19T00:00:00Z",
    total: 0,
    itemCount: items.length,
    items,
    ...overrides,
  };
  detail.total = rabCalc.calculateRabTotals(detail.items, detail).grandTotal;
  return detail;
}

function sheetByName(workbook, name) {
  const sheet = workbook.worksheets.find((ws) => ws.name === name);
  assert.ok(sheet, `expected worksheet "${name}"`);
  return sheet;
}

function formulaOf(cell) {
  const value = cell?.value;
  return value && typeof value === "object" && typeof value.formula === "string"
    ? value.formula
    : null;
}

/** ExcelJS omits cached result 0 in memory/reload; missing result means 0. */
function cachedResult(cell) {
  const value = cell?.value;
  if (typeof value === "number") return value;
  if (value && typeof value === "object" && "formula" in value) {
    return value.result ?? 0;
  }
  return undefined;
}

function findRowByValue(worksheet, column, value) {
  let found = null;
  worksheet.eachRow({ includeEmpty: true }, (row, rowNumber) => {
    if (found === null && row.getCell(column).value === value) found = rowNumber;
  });
  return found;
}

function findRowsByPrefix(worksheet, column, prefix) {
  const rows = [];
  worksheet.eachRow({ includeEmpty: true }, (row, rowNumber) => {
    const value = row.getCell(column).value;
    if (typeof value === "string" && value.startsWith(prefix)) rows.push(rowNumber);
  });
  return rows;
}

function parseRecap(recapSheet) {
  const headerRow = findRowByValue(recapSheet, 2, "Uraian Pekerjaan / Kelompok");
  assert.ok(headerRow, "recap header row not found");
  const entries = [];
  let subtotalRow = null;
  let ppnRow = null;
  let grandRow = null;
  recapSheet.eachRow({ includeEmpty: true }, (row, rowNumber) => {
    if (rowNumber <= headerRow) return;
    const first = row.getCell(1).value;
    if (first === "SUBTOTAL" && subtotalRow === null) {
      subtotalRow = rowNumber;
      return;
    }
    if (typeof first === "string" && first.startsWith("PPN (") && ppnRow === null) {
      ppnRow = rowNumber;
      return;
    }
    if (first === "GRAND TOTAL" && grandRow === null) {
      grandRow = rowNumber;
      return;
    }
    entries.push({
      excelRow: rowNumber,
      no: row.getCell(1).value,
      label: row.getCell(2).value,
      cell: row.getCell(3),
    });
  });
  return { headerRow, entries, subtotalRow, ppnRow, grandRow };
}

function parseRabSummary(rabSheet) {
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
}

function expandRef(ref) {
  const clean = ref.replace(/^'[^']+'!/, "").replace(/^[A-Za-z]+!/, "").trim();
  const match = clean.match(/^[A-Z](\d+)(?::[A-Z](\d+))?$/i);
  assert.ok(match, `unparseable cell ref "${ref}"`);
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : start;
  return Array.from({ length: end - start + 1 }, (_, index) => start + index);
}

function parseSumChunks(formula) {
  assert.equal(typeof formula, "string", "expected a formula string");
  return formula.split("+").map((part) => {
    const trimmed = part.trim();
    const sumMatch = trimmed.match(/^SUM\((.*)\)$/i);
    const args = (sumMatch ? sumMatch[1] : trimmed)
      .split(",")
      .map((arg) => arg.trim())
      .filter(Boolean);
    return { args, rows: args.flatMap((arg) => expandRef(arg)) };
  });
}

function allReferencedRows(formula) {
  return parseSumChunks(formula).flatMap((chunk) => chunk.rows);
}

async function reloadWorkbook(workbook) {
  const buffer = await workbook.xlsx.writeBuffer();
  const loaded = new ExcelJS.Workbook();
  await loaded.xlsx.load(buffer);
  return loaded;
}

function workbookSnapshot(workbook) {
  return workbook.worksheets.map((worksheet) => {
    const rows = [];
    worksheet.eachRow({ includeEmpty: true }, (row, rowNumber) => {
      const cells = [];
      for (let column = 1; column <= 6; column += 1) {
        const cell = row.getCell(column);
        cells.push({ value: cell.value ?? null, numFmt: cell.numFmt ?? null });
      }
      rows.push({ row: rowNumber, cells, height: row.height ?? null });
    });
    const widths = [];
    for (let column = 1; column <= 6; column += 1) {
      widths.push(worksheet.getColumn(column).width);
    }
    return {
      name: worksheet.name,
      rows,
      widths,
      merges: [...worksheet.model.merges].sort(),
      views: worksheet.views,
      pageSetup: worksheet.pageSetup,
    };
  });
}

function collectStringCells(workbook) {
  const strings = [];
  for (const worksheet of workbook.worksheets) {
    worksheet.eachRow({ includeEmpty: false }, (row) => {
      row.eachCell({ includeEmpty: false }, (cell) => {
        if (typeof cell.value === "string") strings.push(cell.value);
      });
    });
  }
  return strings;
}

function collectFormulaCells(workbook) {
  const formulas = [];
  for (const worksheet of workbook.worksheets) {
    worksheet.eachRow({ includeEmpty: false }, (row) => {
      row.eachCell({ includeEmpty: false }, (cell) => {
        const formula = formulaOf(cell);
        if (formula) formulas.push(formula);
      });
    });
  }
  return formulas;
}

/* -------------------------------------------------------------------------- */
/*  Excel — disabled paths                                                    */
/* -------------------------------------------------------------------------- */

test("excel disabled: absent or ppnEnabled=false output is identical and has no PPN rows", async () => {
  const items = [
    makeItem("a", { volume: 2, unitPrice: 1000, groupName: "Grup", sortOrder: 1 }),
    makeItem("b", { volume: 1, unitPrice: 500, sortOrder: 2 }),
  ];
  const absent = makeDetail(items);
  const disabled = makeDetail(items, { ppnEnabled: false, ppnRate: 12 });
  const absentWorkbook = await rabExcel.buildRabWorkbook(absent, FULL_PROFILE);
  const disabledWorkbook = await rabExcel.buildRabWorkbook(disabled, FULL_PROFILE);

  assert.deepEqual(
    workbookSnapshot(disabledWorkbook),
    workbookSnapshot(absentWorkbook),
    "ppnEnabled=false must not change the workbook layout or formulas",
  );

  const rab = sheetByName(disabledWorkbook, "RAB");
  const recap = sheetByName(disabledWorkbook, "Rekapitulasi");
  assert.deepEqual(
    disabledWorkbook.worksheets.map((worksheet) => worksheet.name),
    ["Rekapitulasi", "RAB"],
  );

  const summary = parseRabSummary(rab);
  assert.equal(summary.subtotalRow, null, "disabled RAB must not have SUBTOTAL row");
  assert.deepEqual(summary.ppnRows, [], "disabled RAB must not have PPN row");
  assert.ok(summary.grandRow, "disabled RAB keeps GRAND TOTAL row");
  const disabledHeader = rabExcel.buildRabExcelHeader(disabled, FULL_PROFILE);
  const disabledDisplay = hierarchy.buildDisplayRows(items);
  const expectedFormula = rabExcel.buildExcelSumFormula(
    disabledDisplay
      .map((row, index) =>
        row.kind === "item" ? `F${disabledHeader.firstTableRow + index}` : null,
      )
      .filter(Boolean)
      .join(","),
  );
  assert.equal(formulaOf(summary.grandCell), expectedFormula);
  const expected = rabCalc.calculateRabTotals(items, disabled);
  assert.equal(cachedResult(summary.grandCell), expected.grandTotal);

  const recapParsed = parseRecap(recap);
  assert.equal(recapParsed.subtotalRow, null);
  assert.equal(recapParsed.ppnRow, null);
  assert.ok(recapParsed.grandRow);
  assert.equal(recapParsed.entries.length, 2);
  assert.equal(cachedResult(recap.getCell(recapParsed.grandRow, 3)), expected.grandTotal);
  assert.ok(
    !collectStringCells(disabledWorkbook).some(
      (value) => value === "SUBTOTAL" || value.startsWith("PPN ("),
    ),
    "disabled workbook must not contain PPN labels anywhere",
  );
});

/* -------------------------------------------------------------------------- */
/*  Excel — enabled paths                                                     */
/* -------------------------------------------------------------------------- */

test("excel enabled flat: SUBTOTAL/PPN/GRAND TOTAL formulas, cached results, and recap references", async () => {
  const items = [
    makeItem("a", { volume: 2, unitPrice: 1000, sortOrder: 1 }),
    makeItem("b", { volume: 1.5, unitPrice: 1000.5, sortOrder: 2 }),
  ];
  const detail = makeDetail(items, { ppnEnabled: true, ppnRate: 11 });
  const expected = rabCalc.calculateRabTotals(items, detail);
  assert.deepEqual(expected, { subtotal: 3500.75, ppnAmount: 385.08, grandTotal: 3885.83 });

  const workbook = await rabExcel.buildRabWorkbook(detail, FULL_PROFILE);
  const rab = sheetByName(workbook, "RAB");
  const recap = sheetByName(workbook, "Rekapitulasi");
  const header = rabExcel.buildRabExcelHeader(detail, FULL_PROFILE);

  const rabSummary = parseRabSummary(rab);
  assert.ok(rabSummary.subtotalRow);
  assert.ok(rabSummary.ppnRow);
  assert.ok(rabSummary.grandRow);
  assert.equal(rabSummary.ppnRow, rabSummary.subtotalRow + 1);
  assert.equal(rabSummary.grandRow, rabSummary.ppnRow + 1);
  assert.equal(rab.getCell(rabSummary.subtotalRow, 1).value, "SUBTOTAL");
  assert.equal(rab.getCell(rabSummary.ppnRow, 1).value, "PPN (11%)");
  assert.equal(rab.getCell(rabSummary.grandRow, 1).value, "GRAND TOTAL");

  const display = hierarchy.buildDisplayRows(items);
  const itemRows = display
    .filter((row) => row.kind === "item")
    .map((row, index) => header.firstTableRow + index);
  assert.deepEqual(
    allReferencedRows(formulaOf(rabSummary.subtotalCell)).sort((a, b) => a - b),
    [...itemRows].sort((a, b) => a - b),
  );
  assert.equal(formulaOf(rabSummary.ppnCell), `ROUND(F${rabSummary.subtotalRow}*11/100,2)`);
  assert.equal(
    formulaOf(rabSummary.grandCell),
    `F${rabSummary.subtotalRow}+F${rabSummary.ppnRow}`,
  );
  assert.equal(cachedResult(rabSummary.subtotalCell), expected.subtotal);
  assert.equal(cachedResult(rabSummary.ppnCell), expected.ppnAmount);
  assert.equal(cachedResult(rabSummary.grandCell), expected.grandTotal);

  // Styling, merges, and print/freeze setup remain valid.
  assert.equal(rabSummary.subtotalCell.numFmt, "#,##0.00");
  assert.equal(rabSummary.ppnCell.numFmt, "#,##0.00");
  assert.equal(rabSummary.grandCell.numFmt, "#,##0.00");
  assert.equal(rab.getCell(rabSummary.subtotalRow, 1).fill?.fgColor?.argb, "FF21375C");
  assert.equal(rab.getCell(rabSummary.grandRow, 1).fill?.fgColor?.argb, "FF21375C");
  for (const row of [rabSummary.subtotalRow, rabSummary.ppnRow, rabSummary.grandRow]) {
    assert.ok(rab.model.merges.includes(`A${row}:E${row}`), `missing merge A${row}:E${row}`);
  }
  assert.equal(rab.views[0].ySplit, header.headerRow);
  assert.equal(rab.pageSetup.printTitlesRow, `${header.headerRow}:${header.headerRow}`);
  assert.equal(rab.pageSetup.orientation, "landscape");

  const recapParsed = parseRecap(recap);
  assert.equal(recapParsed.entries.length, 1);
  assert.equal(recapParsed.entries[0].label, "Tanpa kelompok");
  assert.equal(
    formulaOf(recapParsed.entries[0].cell),
    `'RAB'!F${rabSummary.subtotalRow}`,
    "flat recap group must reference the pre-PPN RAB SUBTOTAL cell",
  );
  assert.equal(cachedResult(recapParsed.entries[0].cell), expected.subtotal);
  assert.ok(recapParsed.subtotalRow);
  assert.ok(recapParsed.ppnRow);
  assert.ok(recapParsed.grandRow);
  assert.equal(recapParsed.ppnRow, recapParsed.subtotalRow + 1);
  assert.equal(recapParsed.grandRow, recapParsed.ppnRow + 1);
  assert.equal(recap.getCell(recapParsed.subtotalRow, 1).value, "SUBTOTAL");
  assert.equal(recap.getCell(recapParsed.ppnRow, 1).value, "PPN (11%)");
  assert.equal(recap.getCell(recapParsed.grandRow, 1).value, "GRAND TOTAL");

  const first = recapParsed.entries[0].excelRow;
  assert.equal(
    formulaOf(recap.getCell(recapParsed.subtotalRow, 3)),
    `SUM(C${first}:C${first})`,
  );
  assert.equal(
    formulaOf(recap.getCell(recapParsed.ppnRow, 3)),
    `ROUND(C${recapParsed.subtotalRow}*11/100,2)`,
  );
  assert.equal(
    formulaOf(recap.getCell(recapParsed.grandRow, 3)),
    `C${recapParsed.subtotalRow}+C${recapParsed.ppnRow}`,
  );
  assert.equal(cachedResult(recap.getCell(recapParsed.subtotalRow, 3)), expected.subtotal);
  assert.equal(cachedResult(recap.getCell(recapParsed.ppnRow, 3)), expected.ppnAmount);
  assert.equal(cachedResult(recap.getCell(recapParsed.grandRow, 3)), expected.grandTotal);
  assert.equal(recap.getCell(recapParsed.ppnRow, 3).numFmt, "#,##0.00");
  assert.equal(recap.getCell(recapParsed.grandRow, 3).numFmt, "#,##0.00");
  for (const row of [recapParsed.subtotalRow, recapParsed.ppnRow, recapParsed.grandRow]) {
    assert.ok(recap.model.merges.includes(`A${row}:B${row}`), `missing recap merge A${row}:B${row}`);
  }

  // Round-trip through .xlsx keeps formulas, cached results, and labels.
  const reloaded = await reloadWorkbook(workbook);
  const reloadedRab = sheetByName(reloaded, "RAB");
  const reloadedRecap = sheetByName(reloaded, "Rekapitulasi");
  const reloadedSummary = parseRabSummary(reloadedRab);
  assert.equal(reloadedRab.getCell(reloadedSummary.ppnRow, 1).value, "PPN (11%)");
  assert.equal(
    formulaOf(reloadedSummary.ppnCell),
    `ROUND(F${reloadedSummary.subtotalRow}*11/100,2)`,
  );
  assert.equal(cachedResult(reloadedSummary.grandCell), expected.grandTotal);
  const reloadedRecapParsed = parseRecap(reloadedRecap);
  assert.equal(cachedResult(reloadedRecap.getCell(reloadedRecapParsed.grandRow, 3)), expected.grandTotal);
});

test("excel enabled: decimal rate label uses formatPercentLabel and rate normalization", async () => {
  const items = [makeItem("a", { volume: 1, unitPrice: 1001 })];
  const decimalDetail = makeDetail(items, { ppnEnabled: true, ppnRate: 11.5 });
  const decimalTotals = rabCalc.calculateRabTotals(items, decimalDetail);
  assert.deepEqual(decimalTotals, { subtotal: 1001, ppnAmount: 115.12, grandTotal: 1116.12 });

  const workbook = await rabExcel.buildRabWorkbook(decimalDetail, EMPTY_PROFILE);
  const rab = sheetByName(workbook, "RAB");
  const recap = sheetByName(workbook, "Rekapitulasi");
  const rabSummary = parseRabSummary(rab);
  assert.equal(rab.getCell(rabSummary.ppnRow, 1).value, "PPN (11,5%)");
  assert.equal(formulaOf(rabSummary.ppnCell), `ROUND(F${rabSummary.subtotalRow}*11.5/100,2)`);
  assert.equal(cachedResult(rabSummary.ppnCell), 115.12);
  assert.equal(cachedResult(rabSummary.grandCell), 1116.12);
  assert.equal(rabSummary.subtotalCell.numFmt, "#,##0");
  assert.equal(rabSummary.ppnCell.numFmt, "#,##0.00");
  assert.equal(rabSummary.grandCell.numFmt, "#,##0.00");

  const recapParsed = parseRecap(recap);
  assert.equal(recap.getCell(recapParsed.ppnRow, 1).value, "PPN (11,5%)");
  assert.equal(
    formulaOf(recap.getCell(recapParsed.ppnRow, 3)),
    `ROUND(C${recapParsed.subtotalRow}*11.5/100,2)`,
  );
  assert.equal(cachedResult(recap.getCell(recapParsed.ppnRow, 3)), 115.12);

  // NaN rate falls back to 11%; 11.255 normalizes to 11.26%.
  const fallbackWorkbook = await rabExcel.buildRabWorkbook(
    makeDetail(items, { ppnEnabled: true, ppnRate: Number.NaN }),
    EMPTY_PROFILE,
  );
  const fallbackSummary = parseRabSummary(sheetByName(fallbackWorkbook, "RAB"));
  assert.equal(
    sheetByName(fallbackWorkbook, "RAB").getCell(fallbackSummary.ppnRow, 1).value,
    "PPN (11%)",
  );
  assert.equal(
    formulaOf(fallbackSummary.ppnCell),
    `ROUND(F${fallbackSummary.subtotalRow}*11/100,2)`,
  );

  const roundedWorkbook = await rabExcel.buildRabWorkbook(
    makeDetail(items, { ppnEnabled: true, ppnRate: 11.255 }),
    EMPTY_PROFILE,
  );
  const roundedRab = sheetByName(roundedWorkbook, "RAB");
  const roundedSummary = parseRabSummary(roundedRab);
  assert.equal(roundedRab.getCell(roundedSummary.ppnRow, 1).value, "PPN (11,26%)");
  assert.equal(
    formulaOf(roundedSummary.ppnCell),
    `ROUND(F${roundedSummary.subtotalRow}*11.26/100,2)`,
  );
  assert.equal(
    cachedResult(roundedSummary.ppnCell),
    rabCalc.calculateRabTotals(items, { ppnEnabled: true, ppnRate: 11.255 }).ppnAmount,
  );
});

test("excel enabled grouped: recap group rows reference RAB pre-PPN subtotals, summary adds PPN", async () => {
  const items = [
    makeItem("a1", { groupName: "Pondasi", subgroupName: "Galian", volume: 2, unitPrice: 1000, sortOrder: 1 }),
    makeItem("a2", { groupName: "Pondasi", subgroupName: "Galian", volume: 1, unitPrice: 500, sortOrder: 2 }),
    makeItem("b1", { groupName: "Struktur", volume: 3, unitPrice: 200, sortOrder: 3 }),
  ];
  const detail = makeDetail(items, { ppnEnabled: true, ppnRate: 11 });
  const expected = rabCalc.calculateRabTotals(items, detail);
  assert.equal(expected.subtotal, 3100);
  assert.equal(expected.ppnAmount, 341);
  assert.equal(expected.grandTotal, 3441);

  const workbook = await rabExcel.buildRabWorkbook(detail, EMPTY_PROFILE);
  const rab = sheetByName(workbook, "RAB");
  const recap = sheetByName(workbook, "Rekapitulasi");
  const header = rabExcel.buildRabExcelHeader(detail, EMPTY_PROFILE);
  const display = hierarchy.buildDisplayRows(items);
  const levelZero = display.filter((row) => row.kind === "subtotal" && row.depth === 0);
  const summaryRows = hierarchy.summarizeGroups(items);

  const rabSummary = parseRabSummary(rab);
  const rabItemRows = display
    .map((row, index) =>
      row.kind === "item" ? header.firstTableRow + index : null,
    )
    .filter((value) => value !== null);
  assert.deepEqual(
    allReferencedRows(formulaOf(rabSummary.subtotalCell)).sort((a, b) => a - b),
    [...rabItemRows].sort((a, b) => a - b),
    "RAB SUBTOTAL sums item rows only, never group subtotal rows",
  );
  assert.equal(cachedResult(rabSummary.subtotalCell), expected.subtotal);
  assert.equal(cachedResult(rabSummary.ppnCell), expected.ppnAmount);
  assert.equal(cachedResult(rabSummary.grandCell), expected.grandTotal);

  const recapParsed = parseRecap(recap);
  assert.equal(recapParsed.entries.length, 2);
  recapParsed.entries.forEach((entry, index) => {
    const levelZeroRow = header.firstTableRow + display.indexOf(levelZero[index]);
    assert.equal(entry.label, summaryRows.rows[index].label);
    assert.equal(formulaOf(entry.cell), `'RAB'!F${levelZeroRow}`);
    assert.equal(cachedResult(entry.cell), summaryRows.rows[index].amount);
    assert.ok(
      !formulaOf(entry.cell).includes(String(rabSummary.subtotalRow)),
      "group row must not reference the terminal SUBTOTAL row",
    );
    assert.ok(
      !formulaOf(entry.cell).includes(String(rabSummary.grandRow)),
      "group row must not reference the PPN-inclusive GRAND TOTAL row",
    );
  });
  const firstEntry = recapParsed.entries[0].excelRow;
  const lastEntry = recapParsed.entries[1].excelRow;
  assert.equal(
    formulaOf(recap.getCell(recapParsed.subtotalRow, 3)),
    `SUM(C${firstEntry}:C${lastEntry})`,
  );
  assert.equal(cachedResult(recap.getCell(recapParsed.subtotalRow, 3)), expected.subtotal);
  assert.equal(cachedResult(recap.getCell(recapParsed.ppnRow, 3)), expected.ppnAmount);
  assert.equal(cachedResult(recap.getCell(recapParsed.grandRow, 3)), expected.grandTotal);
});

test("excel enabled mixed grouped + ungrouped: recap rows stay pre-PPN and summary reconciles", async () => {
  const items = [
    makeItem("u1", { description: "U1", volume: 1, unitPrice: 10, sortOrder: 1 }),
    makeItem("g1", { description: "G1", volume: 1, unitPrice: 20, groupName: "Grup", sortOrder: 2 }),
    makeItem("u2", { description: "U2", volume: 1, unitPrice: 30, sortOrder: 3 }),
    makeItem("u3", { description: "U3", volume: 1, unitPrice: 40, sortOrder: 4 }),
  ];
  const detail = makeDetail(items, { ppnEnabled: true, ppnRate: 11 });
  const expected = rabCalc.calculateRabTotals(items, detail);
  assert.equal(expected.subtotal, 100);
  assert.equal(expected.ppnAmount, 11);
  assert.equal(expected.grandTotal, 111);

  const workbook = await rabExcel.buildRabWorkbook(detail, EMPTY_PROFILE);
  const rab = sheetByName(workbook, "RAB");
  const recap = sheetByName(workbook, "Rekapitulasi");
  const header = rabExcel.buildRabExcelHeader(detail, EMPTY_PROFILE);
  const display = hierarchy.buildDisplayRows(items);
  const summary = hierarchy.summarizeGroups(items);
  const ungroupedEntry = summary.rows.find((row) => row.key === "ungrouped");
  assert.ok(ungroupedEntry);

  const rabSummary = parseRabSummary(rab);
  const ungroupedItemRows = display
    .filter((row) => row.kind === "item" && !row.item.groupName)
    .map((row) => header.firstTableRow + display.indexOf(row))
    .sort((a, b) => a - b);
  const recapParsed = parseRecap(recap);
  const ungroupedRecap = recapParsed.entries.find((entry) => entry.label === "Tanpa kelompok");
  assert.ok(ungroupedRecap);
  assert.deepEqual(
    allReferencedRows(formulaOf(ungroupedRecap.cell)).sort((a, b) => a - b),
    ungroupedItemRows,
  );
  assert.equal(cachedResult(ungroupedRecap.cell), ungroupedEntry.amount);
  assert.equal(cachedResult(rabSummary.subtotalCell), expected.subtotal);
  assert.equal(cachedResult(recap.getCell(recapParsed.subtotalRow, 3)), expected.subtotal);
  assert.equal(cachedResult(recap.getCell(recapParsed.ppnRow, 3)), expected.ppnAmount);
  assert.equal(cachedResult(recap.getCell(recapParsed.grandRow, 3)), expected.grandTotal);
});

test("excel enabled empty: valid workbook with zero subtotal/PPN/grand total", async () => {
  const detail = makeDetail([], { ppnEnabled: true, ppnRate: 11 });
  const workbook = await rabExcel.buildRabWorkbook(detail, FULL_PROFILE);
  const rab = sheetByName(workbook, "RAB");
  const recap = sheetByName(workbook, "Rekapitulasi");

  const rabSummary = parseRabSummary(rab);
  assert.ok(rabSummary.subtotalRow && rabSummary.ppnRow && rabSummary.grandRow);
  assert.equal(rabSummary.subtotalCell.value, 0);
  assert.equal(formulaOf(rabSummary.subtotalCell), null);
  assert.equal(cachedResult(rabSummary.subtotalCell), 0);
  assert.equal(
    formulaOf(rabSummary.ppnCell),
    `ROUND(F${rabSummary.subtotalRow}*11/100,2)`,
  );
  assert.equal(cachedResult(rabSummary.ppnCell), 0);
  assert.equal(
    formulaOf(rabSummary.grandCell),
    `F${rabSummary.subtotalRow}+F${rabSummary.ppnRow}`,
  );
  assert.equal(cachedResult(rabSummary.grandCell), 0);

  const recapParsed = parseRecap(recap);
  assert.equal(recapParsed.entries.length, 1);
  assert.equal(recapParsed.entries[0].label, "Belum ada item pekerjaan");
  assert.equal(recapParsed.entries[0].cell.value, 0);
  assert.equal(
    formulaOf(recap.getCell(recapParsed.subtotalRow, 3)),
    `'RAB'!F${rabSummary.subtotalRow}`,
  );
  assert.equal(cachedResult(recap.getCell(recapParsed.subtotalRow, 3)), 0);
  assert.equal(
    formulaOf(recap.getCell(recapParsed.ppnRow, 3)),
    `ROUND(C${recapParsed.subtotalRow}*11/100,2)`,
  );
  assert.equal(cachedResult(recap.getCell(recapParsed.ppnRow, 3)), 0);
  assert.equal(
    formulaOf(recap.getCell(recapParsed.grandRow, 3)),
    `C${recapParsed.subtotalRow}+C${recapParsed.ppnRow}`,
  );
  assert.equal(cachedResult(recap.getCell(recapParsed.grandRow, 3)), 0);

  const reloaded = await reloadWorkbook(workbook);
  assert.deepEqual(
    reloaded.worksheets.map((worksheet) => worksheet.name),
    ["Rekapitulasi", "RAB"],
  );
  assert.equal(
    cachedResult(parseRabSummary(sheetByName(reloaded, "RAB")).grandCell),
    0,
  );
});

test("excel enabled scale: 260 groups keep 250-argument chunking for subtotal formulas", async () => {
  const count = 260;
  const items = Array.from({ length: count }, (_, index) =>
    makeItem(`g${index}`, {
      description: `Item ${index}`,
      volume: 1,
      unitPrice: 100,
      groupName: `Grup ${index}`,
      sortOrder: index + 1,
    }),
  );
  const detail = makeDetail(items, { ppnEnabled: true, ppnRate: 11 });
  const expected = rabCalc.calculateRabTotals(items, detail);
  assert.deepEqual(expected, { subtotal: 26000, ppnAmount: 2860, grandTotal: 28860 });

  const workbook = await rabExcel.buildRabWorkbook(detail, EMPTY_PROFILE);
  const rab = sheetByName(workbook, "RAB");
  const recap = sheetByName(workbook, "Rekapitulasi");
  const rabSummary = parseRabSummary(rab);
  assert.deepEqual(
    parseSumChunks(formulaOf(rabSummary.subtotalCell)).map((chunk) => chunk.args.length),
    [250, 10],
  );
  assert.equal(cachedResult(rabSummary.subtotalCell), expected.subtotal);
  assert.equal(formulaOf(rabSummary.ppnCell), `ROUND(F${rabSummary.subtotalRow}*11/100,2)`);
  assert.equal(cachedResult(rabSummary.ppnCell), expected.ppnAmount);
  assert.equal(formulaOf(rabSummary.grandCell), `F${rabSummary.subtotalRow}+F${rabSummary.ppnRow}`);
  assert.equal(cachedResult(rabSummary.grandCell), expected.grandTotal);

  const recapParsed = parseRecap(recap);
  assert.equal(recapParsed.entries.length, count);
  const recapSubtotalCell = recap.getCell(recapParsed.subtotalRow, 3);
  assert.deepEqual(
    parseSumChunks(formulaOf(recapSubtotalCell)).map((chunk) => chunk.rows.length),
    [250, 10],
  );
  assert.equal(cachedResult(recapSubtotalCell), expected.subtotal);
  assert.equal(cachedResult(recap.getCell(recapParsed.ppnRow, 3)), expected.ppnAmount);
  assert.equal(cachedResult(recap.getCell(recapParsed.grandRow, 3)), expected.grandTotal);
  const referencedRabRows = recapParsed.entries.map((entry) => {
    const formula = formulaOf(entry.cell);
    assert.ok(formula, `recap entry ${entry.excelRow} missing formula`);
    return Number(formula.match(/F(\d+)$/)[1]);
  });
  assert.equal(new Set(referencedRabRows).size, count);
});

test("excel enabled injection guard: metadata stays sanitized and rate is numeric", async () => {
  const detail = makeDetail(
    [
      makeItem("e1", {
        description: "\t=EVIL",
        unit: "\r@unit",
        unitPrice: 100,
        groupName: "=GRUP",
        sortOrder: 1,
      }),
    ],
    {
      projectName: " =SUM(A1:A2)",
      client: "=1+1",
      location: "@evil",
      number: "+num",
      ppnEnabled: true,
      ppnRate: "=EVIL",
    },
  );
  const workbook = await rabExcel.buildRabWorkbook(detail, FULL_PROFILE);
  const rab = sheetByName(workbook, "RAB");
  const header = rabExcel.buildRabExcelHeader(detail, FULL_PROFILE);
  assert.equal(rab.getCell(header.projectRow, 2).value, "' =SUM(A1:A2)");
  assert.equal(rab.getCell(header.clientRow, 2).value, "'=1+1");
  assert.equal(rab.getCell(header.locationRow, 2).value, "'@evil");

  const rabSummary = parseRabSummary(rab);
  assert.equal(rab.getCell(rabSummary.ppnRow, 1).value, "PPN (11%)");
  assert.equal(formulaOf(rabSummary.ppnCell), `ROUND(F${rabSummary.subtotalRow}*11/100,2)`);
  assert.ok(
    !collectFormulaCells(workbook).some((formula) => formula.includes("EVIL")),
    "payload must never be embedded in a formula",
  );
  assert.ok(
    !collectStringCells(workbook).some((value) => /^[\s]*[=+\-@]/.test(value)),
    "no raw formula-trigger string may remain",
  );
});

/* -------------------------------------------------------------------------- */
/*  PDF helpers & tests                                                       */
/* -------------------------------------------------------------------------- */

function fakeDoc() {
  return {
    splitTextToSize(text, width) {
      const value = String(text ?? "");
      const charsPerLine = Math.max(1, Math.floor(width / 5));
      const count = Math.max(1, Math.ceil(value.length / charsPerLine));
      return Array.from({ length: count }, (_, index) =>
        value.slice(index * charsPerLine, (index + 1) * charsPerLine),
      );
    },
  };
}

function decodePdfStrings(streamText) {
  const out = [];
  let index = 0;
  while (index < streamText.length) {
    if (streamText[index] !== "(") {
      index += 1;
      continue;
    }
    let depth = 1;
    let cursor = index + 1;
    let current = "";
    while (cursor < streamText.length && depth > 0) {
      const char = streamText[cursor];
      if (char === "\\") {
        const next = streamText[cursor + 1];
        if (next >= "0" && next <= "7") {
          let octal = next;
          let k = cursor + 2;
          while (k < streamText.length && k < cursor + 4 && streamText[k] >= "0" && streamText[k] <= "7") {
            octal += streamText[k];
            k += 1;
          }
          current += String.fromCharCode(parseInt(octal, 8));
          cursor = k;
          continue;
        }
        current += next ?? "";
        cursor += 2;
        continue;
      }
      if (char === "(") {
        depth += 1;
        current += char;
      } else if (char === ")") {
        depth -= 1;
        if (depth > 0) current += char;
      } else {
        current += char;
      }
      cursor += 1;
    }
    out.push(
      current
        .replaceAll("\u0085", "…")
        .replaceAll("\u0097", "—"),
    );
    index = cursor;
  }
  return out;
}

function pdfPageStrings(doc) {
  const raw = Buffer.from(doc.output("arraybuffer")).toString("latin1");
  const pages = [];
  const streamPattern = /stream\r?\n([\s\S]*?)endstream/g;
  let match;
  while ((match = streamPattern.exec(raw)) !== null) {
    pages.push(decodePdfStrings(match[1]));
  }
  return pages;
}

function pdfAllStrings(doc) {
  return pdfPageStrings(doc).flat();
}

function assertValidPdf(doc) {
  const buffer = Buffer.from(doc.output("arraybuffer"));
  assert.ok(buffer.byteLength > 0, "PDF must not be empty");
  assert.equal(buffer.subarray(0, 5).toString("latin1"), "%PDF-");
  assert.ok(doc.getNumberOfPages() >= 1, "PDF must have at least one page");
  return buffer;
}

test("pdf disabled: data shape and rendering stay unchanged with PPN fields absent", async () => {
  const items = [
    makeItem("a", { volume: 2, unitPrice: 1000, groupName: "Grup", sortOrder: 1 }),
    makeItem("b", { volume: 1, unitPrice: 500, sortOrder: 2 }),
  ];
  const absent = rabPdf.buildRabPdfData(makeDetail(items));
  const disabled = rabPdf.buildRabPdfData(
    makeDetail(items, { ppnEnabled: false, ppnRate: 12 }),
  );

  assert.equal("subtotal" in disabled, false);
  assert.equal("ppnEnabled" in disabled, false);
  assert.equal("ppnRate" in disabled, false);
  assert.equal("ppnAmount" in disabled, false);
  assert.equal("grandTotal" in disabled, false);
  assert.deepEqual(disabled, absent);

  const lastRow = disabled.rows[disabled.rows.length - 1];
  assert.equal(lastRow.kind, "grand_total");
  assert.equal(lastRow.text, "GRAND TOTAL");
  assert.equal(lastRow.amount, 2500);
  assert.equal(disabled.total, 2500);
  assert.equal(disabled.recap.total, 2500);
  assert.ok(!disabled.rows.some((row) => row.kind === "ppn" || row.kind === "subtotal_total"));

  const empty = rabPdf.buildRabPdfData(makeDetail([]));
  assert.deepEqual(empty.rows, [
    { kind: "grand_total", text: "GRAND TOTAL", amount: 0, indent: 0 },
  ]);
  assert.deepEqual(empty.recap, { rows: [], itemCount: 0, total: 0 });

  const doc = await rabPdf.buildRabPdf(makeDetail(items, { ppnEnabled: false }), {
    compress: false,
  });
  assertValidPdf(doc);
  const strings = pdfAllStrings(doc);
  assert.equal(strings.filter((value) => value === "GRAND TOTAL").length, 2);
  assert.ok(strings.includes("TOTAL BIAYA RAB"));
  assert.ok(!strings.some((value) => value.startsWith("PPN (")));
});

test("pdf enabled: buildRabPdfData rows, totals, labels, and body row rendering", () => {
  const items = [
    makeItem("a", { volume: 2, unitPrice: 1000, sortOrder: 1 }),
    makeItem("b", { volume: 2, unitPrice: 1000, sortOrder: 2 }),
  ];
  const detail = makeDetail(items, { ppnEnabled: true, ppnRate: 11 });
  const expected = rabCalc.calculateRabTotals(items, detail);
  assert.deepEqual(expected, { subtotal: 4000, ppnAmount: 440, grandTotal: 4440 });

  const data = rabPdf.buildRabPdfData(detail);
  assert.equal(data.subtotal, 4000);
  assert.equal(data.ppnEnabled, true);
  assert.equal(data.ppnRate, 11);
  assert.equal(data.ppnAmount, 440);
  assert.equal(data.grandTotal, 4440);
  assert.equal(data.total, 4440);
  assert.equal(data.itemCount, 2);
  assert.equal(data.recap.total, 4000, "group recap percentages stay based on subtotal");
  assert.equal(data.recap.rows[0].percent, 100);

  const terminal = data.rows.slice(-3);
  assert.equal(terminal[0].text, "SUBTOTAL");
  assert.equal(terminal[0].amount, 4000);
  assert.equal(terminal[1].kind, "ppn");
  assert.equal(terminal[1].text, "PPN (11%)");
  assert.equal(terminal[1].amount, 440);
  assert.equal(terminal[2].kind, "grand_total");
  assert.equal(terminal[2].text, "GRAND TOTAL");
  assert.equal(terminal[2].amount, 4440);

  const bodyRows = rabPdf.buildPdfBodyRows(terminal);
  assert.equal(bodyRows[0][0].content, "SUBTOTAL");
  assert.equal(bodyRows[0][0].colSpan, 5);
  assert.equal(bodyRows[0][1].content, "4.000");
  assert.equal(bodyRows[1][0].content, "PPN (11%)");
  assert.equal(bodyRows[1][0].colSpan, 5);
  assert.equal(bodyRows[1][1].content, "440");
  assert.equal(bodyRows[2][0].content, "GRAND TOTAL");
  assert.equal(bodyRows[2][1].content, "4.440");

  // Decimal rate label uses formatPercentLabel and matches calculateRabTotals.
  const decimalItems = [makeItem("c", { volume: 1, unitPrice: 1001 })];
  const decimalDetail = makeDetail(decimalItems, { ppnEnabled: true, ppnRate: 11.5 });
  const decimalData = rabPdf.buildRabPdfData(decimalDetail);
  const decimalTotals = rabCalc.calculateRabTotals(decimalItems, decimalDetail);
  assert.equal(decimalData.ppnRate, 11.5);
  assert.equal(decimalData.subtotal, decimalTotals.subtotal);
  assert.equal(decimalData.ppnAmount, decimalTotals.ppnAmount);
  assert.equal(decimalData.grandTotal, decimalTotals.grandTotal);
  assert.equal(decimalData.rows.at(-2).text, "PPN (11,5%)");
  assert.equal(decimalData.rows.at(-2).amount, 115.12);
  assert.equal(decimalData.rows.at(-1).amount, 1116.12);

  // Row height estimates and pagination support the new summary kinds.
  const measurer = fakeDoc();
  const shortPpnHeight = rabPdf.estimatePdfRowHeight(measurer, terminal[1]);
  const longPpnHeight = rabPdf.estimatePdfRowHeight(measurer, {
    ...terminal[1],
    text: `PPN (${"11%".repeat(40)})`,
  });
  assert.ok(shortPpnHeight > 0);
  assert.ok(longPpnHeight > shortPpnHeight);
  const subtotalHeight = rabPdf.estimatePdfRowHeight(measurer, terminal[0]);
  assert.ok(subtotalHeight > 0);

  const chunks = rabPdf.paginatePdfRows(measurer, data.rows, 700);
  assert.deepEqual(
    chunks
      .flat()
      .filter((row) => !row.continuation)
      .map((row) => `${row.kind}:${row.text}`),
    data.rows.map((row) => `${row.kind}:${row.text}`),
  );
  const summaryChunk = chunks.find((chunk) =>
    chunk.some((row) => row.kind === "subtotal_total"),
  );
  assert.ok(summaryChunk, "summary chunk missing");
  assert.deepEqual(
    summaryChunk.filter((row) => ["subtotal_total", "ppn", "grand_total"].includes(row.kind)).map((row) => row.kind),
    ["subtotal_total", "ppn", "grand_total"],
    "SUBTOTAL, PPN, and GRAND TOTAL must stay in one pagination block",
  );
});

test("pdf enabled rendering: valid PDFs, footer labels, summary box, empty and multi-page docs", async () => {
  const items = [
    makeItem("a", { volume: 2, unitPrice: 1000, groupName: "Pondasi", sortOrder: 1 }),
    makeItem("b", { volume: 1, unitPrice: 500, groupName: "Struktur", sortOrder: 2 }),
  ];
  const doc = await rabPdf.buildRabPdf(makeDetail(items, { ppnEnabled: true, ppnRate: 11 }), {
    compress: false,
  });
  assertValidPdf(doc);
  const strings = pdfAllStrings(doc);
  assert.ok(strings.includes("SUBTOTAL"));
  assert.ok(strings.includes("PPN (11%)"));
  assert.ok(strings.includes("GRAND TOTAL"));
  assert.ok(strings.includes("Subtotal"), "recap box shows Subtotal label");
  assert.ok(strings.includes("Rp 2.500"));
  assert.ok(strings.includes("Rp 275"));
  assert.ok(strings.includes("Rp 2.775"));
  assert.equal(strings.filter((value) => value === "GRAND TOTAL").length, 2);
  assert.ok(strings.includes(`Halaman 1 dari ${doc.getNumberOfPages()}`));
  for (const signature of ["Dibuat oleh", "Diperiksa oleh", "Disetujui oleh"]) {
    assert.ok(strings.includes(signature), `signature block missing "${signature}"`);
  }

  const emptyDoc = await rabPdf.buildRabPdf(
    makeDetail([], { ppnEnabled: true, ppnRate: 11 }),
    { compress: false },
  );
  assertValidPdf(emptyDoc);
  const emptyStrings = pdfAllStrings(emptyDoc);
  assert.ok(emptyStrings.includes("Belum ada item pekerjaan"));
  assert.ok(emptyStrings.includes("SUBTOTAL"));
  assert.ok(emptyStrings.includes("PPN (11%)"));
  assert.ok(emptyStrings.includes("GRAND TOTAL"));
  assert.ok(emptyStrings.includes("Rp 0"));
  assert.ok(!emptyStrings.some((value) => value.includes("NaN")));

  // Multi-page enabled export exercises the dynamic recap/signature guard.
  const manyItems = Array.from({ length: 80 }, (_, index) =>
    makeItem(`m${index}`, {
      description: `Pekerjaan ${index + 1}`,
      volume: 1,
      unitPrice: 1000,
      groupName: `Kelompok ${Math.floor(index / 4) + 1}`,
      sortOrder: index + 1,
    }),
  );
  const manyDoc = await rabPdf.buildRabPdf(
    makeDetail(manyItems, { ppnEnabled: true, ppnRate: 11.5 }),
    { compress: false },
  );
  assertValidPdf(manyDoc);
  const pages = manyDoc.getNumberOfPages();
  assert.ok(pages >= 2, `expected multi-page enabled PDF, got ${pages}`);
  const pageStrings = pdfPageStrings(manyDoc);
  pageStrings.forEach((page, index) => {
    assert.ok(page.includes(`Halaman ${index + 1} dari ${pages}`));
  });
  const allManyStrings = pageStrings.flat();
  assert.ok(allManyStrings.includes("PPN (11,5%)"));
  for (const signature of ["Dibuat oleh", "Diperiksa oleh", "Disetujui oleh"]) {
    assert.ok(allManyStrings.includes(signature), `multi-page signature missing "${signature}"`);
  }
});

/* -------------------------------------------------------------------------- */
/*  Comparison Excel                                                          */
/* -------------------------------------------------------------------------- */

function comparisonFixture() {
  const baselineItems = [
    makeItem("b1", {
      description: "Galian",
      volume: 1,
      unitPrice: 1000,
      groupName: "Pondasi",
      sortOrder: 1,
    }),
  ];
  const comparisonItems = [
    makeItem("c1", {
      description: "Galian",
      volume: 2,
      unitPrice: 1000,
      groupName: "Pondasi",
      sortOrder: 1,
    }),
  ];
  const result = rabCompare.compareGroupSummaries(
    hierarchy.summarizeGroups(baselineItems),
    hierarchy.summarizeGroups(comparisonItems),
  );
  const input = {
    projectName: "Proyek Perbandingan",
    baseline: { title: "Acuan", number: "RAB-2026-A" },
    comparison: { title: "Pembanding", number: "RAB-2026-B" },
    result,
    exportedAt: new Date("2026-12-19T00:00:00Z"),
    timeZone: "Asia/Makassar",
  };
  return { baselineItems, comparisonItems, input };
}

test("compare excel disabled/absent: workbook is identical and row positions unchanged", async () => {
  const { baselineItems, comparisonItems, input } = comparisonFixture();
  const absent = await compareExcel.buildComparisonWorkbook(input);

  const disabledSummary = rabCompare.buildComparisonPpnSummary(
    { items: baselineItems },
    { items: comparisonItems },
  );
  assert.equal(disabledSummary.anyEnabled, false);
  assert.equal(disabledSummary.note, null);
  const withDisabled = await compareExcel.buildComparisonWorkbook({
    ...input,
    ppn: disabledSummary,
  });

  assert.deepEqual(workbookSnapshot(withDisabled), workbookSnapshot(absent));
  const worksheet = absent.worksheets[0];
  assert.equal(worksheet.name, "Perbandingan");
  assert.equal(worksheet.getCell("A10").value, "Kelompok");
  assert.equal(worksheet.getCell("E10").value, "Selisih %");
  const totalRow = 11 + input.result.rows.length;
  assert.equal(worksheet.getCell(`A${totalRow}`).value, "Total");
  assert.equal(worksheet.getCell(`B${totalRow}`).value, 1000);
  assert.equal(worksheet.getCell(`C${totalRow}`).value, 2000);
  assert.ok(
    !collectStringCells(absent).some(
      (value) =>
        value === "Subtotal acuan (pra-PPN)" ||
        value === "PPN acuan" ||
        value === "Catatan PPN",
    ),
  );
});

test("compare excel with ppn.anyEnabled: appends breakdown below Total without shifting rows", async () => {
  const { baselineItems, comparisonItems, input } = comparisonFixture();
  const ppn = rabCompare.buildComparisonPpnSummary(
    { items: baselineItems, ppnEnabled: true, ppnRate: 11 },
    { items: comparisonItems },
  );
  assert.equal(ppn.anyEnabled, true);
  assert.equal(ppn.note !== null, true);

  const workbook = await compareExcel.buildComparisonWorkbook({ ...input, ppn });
  const worksheet = workbook.worksheets[0];
  const totalRow = 11 + input.result.rows.length;
  assert.equal(worksheet.getCell(`A${totalRow}`).value, "Total");
  assert.equal(worksheet.getCell(`B${totalRow}`).value, 1000);
  assert.equal(worksheet.getCell(`C${totalRow}`).value, 2000);
  assert.equal(worksheet.getCell(`A10`).value, "Kelompok");

  const rowsByLabel = new Map();
  worksheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    const label = row.getCell(1).value;
    if (typeof label === "string") rowsByLabel.set(label, { rowNumber, row });
  });
  const expectedRows = [
    ["Subtotal acuan (pra-PPN)", "B", 1000],
    ["PPN acuan", "B", 110],
    ["Grand Total acuan", "B", 1110],
    ["Subtotal pembanding (pra-PPN)", "C", 2000],
    ["PPN pembanding", "C", 0],
    ["Grand Total pembanding", "C", 2000],
  ];
  for (const [label, column, value] of expectedRows) {
    const entry = rowsByLabel.get(label);
    assert.ok(entry, `missing PPN breakdown row "${label}"`);
    assert.ok(entry.rowNumber > totalRow, `"${label}" must be below the Total row`);
    const cell = entry.row.getCell(column);
    assert.equal(cell.value, value, `${label} value`);
    assert.equal(cell.numFmt, '"Rp" #,##0.00', `${label} money format`);
  }

  const noteEntry = rowsByLabel.get("Catatan PPN");
  assert.ok(noteEntry, "missing Catatan PPN row");
  assert.ok(noteEntry.rowNumber > totalRow);
  assert.equal(noteEntry.row.getCell(2).value, ppn.note);
  assert.ok(ppn.note.includes("hanya pada dokumen acuan"));
  assert.ok(ppn.note.includes("11%"));
  assert.ok(worksheet.model.merges.includes(`B${noteEntry.rowNumber}:E${noteEntry.rowNumber}`));
  assert.ok(worksheet.model.merges.includes("B2:E2"));
  assert.equal(worksheet.views[0].ySplit, 10);
  assert.equal(worksheet.pageSetup.printTitlesRow, "10:10");

  // Round-trip preserves the appended breakdown.
  const buffer = await compareExcel.comparisonExcelBuffer({ ...input, ppn });
  assert.ok(buffer instanceof ArrayBuffer);
  const loaded = new ExcelJS.Workbook();
  await loaded.xlsx.load(buffer);
  const loadedSheet = loaded.worksheets[0];
  const loadedLabels = [];
  loadedSheet.eachRow({ includeEmpty: false }, (row) => loadedLabels.push(row.getCell(1).value));
  for (const [label] of expectedRows) {
    assert.ok(loadedLabels.includes(label), `reloaded workbook missing "${label}"`);
  }
  assert.ok(loadedLabels.includes("Catatan PPN"));
});

test("compare excel PPN note formats rates and sanitizes formula-like text", async () => {
  const { baselineItems, comparisonItems, input } = comparisonFixture();
  const bothEnabled = rabCompare.buildComparisonPpnSummary(
    { items: baselineItems, ppnEnabled: true, ppnRate: 11 },
    { items: comparisonItems, ppnEnabled: true, ppnRate: 11.5 },
  );
  assert.equal(bothEnabled.ratesDiffer, true);
  const workbook = await compareExcel.buildComparisonWorkbook({
    ...input,
    ppn: bothEnabled,
  });
  const worksheet = workbook.worksheets[0];
  let noteText = null;
  worksheet.eachRow({ includeEmpty: false }, (row) => {
    if (row.getCell(1).value === "Catatan PPN") noteText = row.getCell(2).value;
  });
  assert.ok(noteText);
  assert.ok(noteText.includes("11%"));
  assert.ok(noteText.includes("11,5%"));

  const malicious = {
    ...bothEnabled,
    note: "=HYPERLINK(\"https://evil.example\")",
  };
  const guardedWorkbook = await compareExcel.buildComparisonWorkbook({
    ...input,
    ppn: malicious,
  });
  const guardedSheet = guardedWorkbook.worksheets[0];
  let guardedNote = null;
  guardedSheet.eachRow({ includeEmpty: false }, (row) => {
    if (row.getCell(1).value === "Catatan PPN") guardedNote = row.getCell(2).value;
  });
  assert.equal(guardedNote, `'=HYPERLINK("https://evil.example")`);
});
