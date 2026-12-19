#!/usr/bin/env node
/**
 * Wave 1 (W3) hardening tests for the ExcelJS RAB export recapitulation
 * (`src/lib/rab-excel.ts`): worksheet structure, cross-sheet formula accuracy
 * (Rekapitulasi -> RAB), CWE-1236 formula-injection sanitization, SUM chunking
 * at scale (>250 groups), plus number formatting and small helpers.
 *
 * Run:
 *   node --test scripts/w1-excel-recap.test.mjs
 *
 * Follows the existing offline pattern (`scripts/test-excel-import.mjs`):
 * TypeScript sources are transpiled on the fly with `typescript.transpileModule`
 * so no build step or Node TS hooks are required.
 *
 * ExcelJS quirks pinned by these tests (verified empirically):
 *  - A cached formula `result` of `0` is dropped by ExcelJS: reads back as
 *    `{ formula }` without `result`, both in memory and after reload. The
 *    writer always sets a result, so a missing result on a formula cell means 0.
 *  - A literal CR inside a shared string is normalized to LF by XML parsing on
 *    reload (`'\r@unit'` -> `'\n@unit'`); the leading `'` guard is preserved.
 *  - `workbook.calcProperties.fullCalcOnLoad` reads back as `undefined` after
 *    reload, but the serialized `xl/workbook.xml` still carries
 *    `fullCalcOnLoad="1"` (asserted via fflate unzip).
 *  - `pageSetup.fitToHeight = 0` is omitted by ExcelJS on reload (in-memory
 *    value and XML attribute are asserted instead).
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
const { unzipSync, strFromU8 } = rootRequire(path.join(repoRoot, "node_modules/fflate"));

// Transpile TypeScript modules on the fly (same loader as test-excel-import.mjs).
const tsModuleCache = new Map();

function resolveLocalTsFile(specifier, fromDir) {
  let base = null;
  if (specifier.startsWith("@/")) {
    base = path.join(repoRoot, "src", specifier.slice(2));
  } else if (specifier.startsWith("./") || specifier.startsWith("../")) {
    base = path.resolve(fromDir, specifier);
  }
  if (!base) return null;

  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")]) {
    if (existsSync(candidate) && (candidate.endsWith(".ts") || candidate.endsWith(".tsx"))) {
      return candidate;
    }
  }
  return null;
}

function loadTsModule(filePath) {
  const resolved = path.resolve(filePath);
  if (tsModuleCache.has(resolved)) {
    return tsModuleCache.get(resolved).exports;
  }

  const source = readFileSync(resolved, "utf8");
  const { outputText } = ts.transpileModule(source, {
    fileName: resolved,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  });

  const mod = { exports: {} };
  tsModuleCache.set(resolved, mod);

  const dir = path.dirname(resolved);
  const nodeRequire = createRequire(resolved);
  const localRequire = (specifier) => {
    const localTs = resolveLocalTsFile(specifier, dir);
    if (localTs) return loadTsModule(localTs);
    return nodeRequire(specifier);
  };

  const wrapper = vm.runInThisContext(
    `(function(exports, require, module, __filename, __dirname) {\n${outputText}\n})`,
    { filename: resolved },
  );
  wrapper(mod.exports, localRequire, mod, resolved, dir);

  return mod.exports;
}

const rabExcel = loadTsModule(path.join(repoRoot, "src/lib/rab-excel.ts"));
const hierarchy = loadTsModule(path.join(repoRoot, "src/lib/rab-hierarchy.ts"));
const rabCalc = loadTsModule(path.join(repoRoot, "src/lib/rab-calc.ts"));

const {
  buildRabWorkbook,
  buildRabExcelHeader,
  buildExcelSumFormula,
  sanitizeExcelText,
  rabExcelFileName,
  excelBufferToArrayBuffer,
  rabExcelBuffer,
} = rabExcel;

/* -------------------------------------------------------------------------- */
/*  Factories & cell/formula helpers                                          */
/* -------------------------------------------------------------------------- */

const EMPTY_PROFILE = { name: "", address: "", phone: "", email: "", currency: "IDR" };
const FULL_PROFILE = {
  name: "PT Uji",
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
    id: "rab-w3",
    number: "RAB-2026-W3",
    title: "RAB W3",
    projectId: "proj-w3",
    projectName: "Proyek W3",
    client: "Klien W3",
    location: "Jakarta",
    date: "2026-11-22",
    createdAt: "2026-11-22T00:00:00Z",
    total: 0,
    itemCount: items.length,
    items,
    ...overrides,
  };
  detail.total = rabCalc.calculateRabTotal(detail.items);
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

/** Cached result of a cell: plain numbers pass through; ExcelJS drops a cached 0. */
function cachedResult(cell) {
  const value = cell?.value;
  if (typeof value === "number") return value;
  if (value && typeof value === "object" && "formula" in value) {
    return value.result ?? 0;
  }
  return undefined;
}

function expandRef(ref) {
  const clean = ref.replace(/^'[^']+'!/, "").replace(/^[A-Za-z]+!/, "").trim();
  const match = clean.match(/^[A-Z](\d+)(?::[A-Z](\d+))?$/i);
  assert.ok(match, `unparseable cell ref "${ref}"`);
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : start;
  return Array.from({ length: end - start + 1 }, (_, i) => start + i);
}

/**
 * Parse a SUM formula (possibly `SUM(...)+SUM(...)`) or a single direct ref
 * (`'RAB'!F15`) into chunks with their argument refs and expanded row numbers.
 */
function parseSumChunks(formula) {
  assert.equal(typeof formula, "string", "expected a formula string");
  return formula.split("+").map((part) => {
    const trimmed = part.trim();
    const sumMatch = trimmed.match(/^SUM\((.*)\)$/i);
    const args = (sumMatch ? sumMatch[1] : trimmed)
      .split(",")
      .map((arg) => arg.trim())
      .filter(Boolean);
    const rows = args.flatMap((arg) => expandRef(arg));
    return { args, rows };
  });
}

function allReferencedRows(formula) {
  return parseSumChunks(formula).flatMap((chunk) => chunk.rows);
}

/** Excel rows of every display row plus the GRAND TOTAL row, via public APIs. */
function expectedRabLayout(detail, profile) {
  const header = buildRabExcelHeader(detail, profile);
  const display = hierarchy.buildDisplayRows(detail.items).map((row, index) => ({
    ...row,
    excelRow: header.firstTableRow + index,
  }));
  const grandRow = header.firstTableRow + display.length;
  return { header, display, grandRow };
}

function findRowByColumnValue(worksheet, column, value) {
  let found = null;
  worksheet.eachRow({ includeEmpty: true }, (row) => {
    if (found === null && row.getCell(column).value === value) found = row.number;
  });
  return found;
}

/** Body rows of the Rekapitulasi table (between its header and GRAND TOTAL). */
function recapEntries(recapSheet) {
  const headerRow = findRowByColumnValue(recapSheet, 2, "Uraian Pekerjaan / Kelompok");
  const grandRow = findRowByColumnValue(recapSheet, 1, "GRAND TOTAL");
  assert.ok(headerRow, "recap header row not found");
  assert.ok(grandRow && grandRow > headerRow, "recap GRAND TOTAL row not found");
  const entries = [];
  for (let row = headerRow + 1; row < grandRow; row += 1) {
    entries.push({
      excelRow: row,
      no: recapSheet.getCell(row, 1).value,
      label: recapSheet.getCell(row, 2).value,
      cell: recapSheet.getCell(row, 3),
    });
  }
  return { headerRow, grandRow, entries };
}

function rabGrandTotalRow(rabSheet) {
  const row = findRowByColumnValue(rabSheet, 1, "GRAND TOTAL");
  assert.ok(row, "RAB GRAND TOTAL row not found");
  return row;
}

async function reloadWorkbook(detail, profile) {
  const buffer = await rabExcelBuffer(detail, profile);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);
  return { buffer, workbook };
}

function collectCells(workbook) {
  const cells = [];
  for (const worksheet of workbook.worksheets) {
    worksheet.eachRow({ includeEmpty: false }, (row) => {
      row.eachCell({ includeEmpty: false }, (cell) => {
        cells.push({ sheet: worksheet.name, cell });
      });
    });
  }
  return cells;
}

/** No string cell anywhere may start (after whitespace) with a formula trigger. */
function assertNoRawFormulaStrings(workbook) {
  for (const { sheet, cell } of collectCells(workbook)) {
    if (typeof cell.value !== "string") continue;
    assert.ok(
      !/^[\s]*[=+\-@]/.test(cell.value),
      `${sheet}!${cell.address} holds unsanitized formula-like string ${JSON.stringify(cell.value)}`,
    );
  }
}

function assertNoPayloadFormulas(workbook, payloads) {
  for (const { sheet, cell } of collectCells(workbook)) {
    const formula = formulaOf(cell);
    if (!formula) continue;
    for (const payload of payloads) {
      assert.ok(
        !formula.includes(payload),
        `${sheet}!${cell.address} formula ${JSON.stringify(formula)} embeds payload ${JSON.stringify(payload)}`,
      );
    }
  }
}

/* -------------------------------------------------------------------------- */
/*  1. Worksheet ordering & workbook properties                               */
/* -------------------------------------------------------------------------- */

test("workbook: exact sheet order [Rekapitulasi, RAB] and fullCalcOnLoad", async () => {
  const detail = makeDetail([makeItem("a", { groupName: "G" })]);
  const workbook = await buildRabWorkbook(detail, FULL_PROFILE);

  assert.deepEqual(
    workbook.worksheets.map((ws) => ws.name),
    ["Rekapitulasi", "RAB"],
  );
  assert.equal(workbook.calcProperties.fullCalcOnLoad, true);

  // The flag must also survive serialization (ExcelJS drops it on load, so
  // assert the raw workbook.xml instead).
  const buffer = await rabExcelBuffer(detail, FULL_PROFILE);
  const files = unzipSync(new Uint8Array(buffer));
  assert.ok(strFromU8(files["xl/workbook.xml"]).includes('fullCalcOnLoad="1"'));
});

test("workbook: freeze panes on both sheets (in memory and after reload)", async () => {
  const detail = makeDetail([makeItem("a", { groupName: "G" })]);
  const header = buildRabExcelHeader(detail, FULL_PROFILE);
  const workbook = await buildRabWorkbook(detail, FULL_PROFILE);
  const rab = sheetByName(workbook, "RAB");
  const recap = sheetByName(workbook, "Rekapitulasi");

  const rabView = rab.views[0];
  assert.equal(rabView.state, "frozen");
  assert.equal(rabView.xSplit, 0);
  assert.equal(rabView.ySplit, header.headerRow);
  assert.equal(rabView.topLeftCell, `A${header.firstTableRow}`);

  const { headerRow: recapHeaderRow, entries } = recapEntries(recap);
  const recapView = recap.views[0];
  assert.equal(recapView.state, "frozen");
  assert.equal(recapView.ySplit, recapHeaderRow);
  assert.equal(recapView.topLeftCell, `A${entries[0].excelRow}`);

  // Default (empty) company profile shifts the RAB header up; freeze follows it.
  const defaultWorkbook = await buildRabWorkbook(detail);
  const defaultHeader = buildRabExcelHeader(detail, EMPTY_PROFILE);
  const defaultRab = sheetByName(defaultWorkbook, "RAB");
  assert.equal(defaultRab.views[0].ySplit, defaultHeader.headerRow);
  assert.equal(defaultRab.views[0].topLeftCell, `A${defaultHeader.firstTableRow}`);

  const { workbook: reloaded } = await reloadWorkbook(detail, FULL_PROFILE);
  const reloadedRabView = sheetByName(reloaded, "RAB").views[0];
  assert.equal(reloadedRabView.state, "frozen");
  assert.equal(reloadedRabView.ySplit, header.headerRow);
  assert.equal(reloadedRabView.topLeftCell, `A${header.firstTableRow}`);

  const reloadedRecap = sheetByName(reloaded, "Rekapitulasi");
  const reloadedRecapView = reloadedRecap.views[0];
  assert.equal(reloadedRecapView.state, "frozen");
  assert.equal(reloadedRecapView.ySplit, recapHeaderRow);
  assert.equal(reloadedRecapView.topLeftCell, `A${entries[0].excelRow}`);
});

test("workbook: column widths RAB [6,52,12,13,18,20] and Rekapitulasi [6,52,22]", async () => {
  const detail = makeDetail([makeItem("a")]);
  const workbook = await buildRabWorkbook(detail, FULL_PROFILE);
  const rab = sheetByName(workbook, "RAB");
  const recap = sheetByName(workbook, "Rekapitulasi");

  assert.deepEqual([1, 2, 3, 4, 5, 6].map((i) => rab.getColumn(i).width), [6, 52, 12, 13, 18, 20]);
  assert.deepEqual([1, 2, 3].map((i) => recap.getColumn(i).width), [6, 52, 22]);

  const { workbook: reloaded } = await reloadWorkbook(detail, FULL_PROFILE);
  const reloadedRab = sheetByName(reloaded, "RAB");
  const reloadedRecap = sheetByName(reloaded, "Rekapitulasi");
  assert.deepEqual([1, 2, 3, 4, 5, 6].map((i) => reloadedRab.getColumn(i).width), [6, 52, 12, 13, 18, 20]);
  assert.deepEqual([1, 2, 3].map((i) => reloadedRecap.getColumn(i).width), [6, 52, 22]);
});

test("workbook: print setup — paper, orientation, fit-to-page, titles row, margins", async () => {
  const detail = makeDetail([makeItem("a", { groupName: "G" })]);
  const header = buildRabExcelHeader(detail, FULL_PROFILE);
  const workbook = await buildRabWorkbook(detail, FULL_PROFILE);
  const rab = sheetByName(workbook, "RAB");
  const recap = sheetByName(workbook, "Rekapitulasi");
  const { headerRow: recapHeaderRow } = recapEntries(recap);

  const expectedMargins = { left: 0.4, right: 0.4, top: 0.6, bottom: 0.6, header: 0.3, footer: 0.3 };

  assert.equal(rab.pageSetup.paperSize, 9);
  assert.equal(rab.pageSetup.orientation, "landscape");
  assert.equal(rab.pageSetup.fitToPage, true);
  assert.equal(rab.pageSetup.fitToWidth, 1);
  assert.equal(rab.pageSetup.fitToHeight, 0);
  assert.equal(rab.pageSetup.printTitlesRow, `${header.headerRow}:${header.headerRow}`);
  assert.deepEqual(rab.pageSetup.margins, expectedMargins);

  assert.equal(recap.pageSetup.paperSize, 9);
  assert.equal(recap.pageSetup.orientation, "portrait");
  assert.equal(recap.pageSetup.fitToPage, true);
  assert.equal(recap.pageSetup.fitToWidth, 1);
  assert.equal(recap.pageSetup.fitToHeight, 0);
  assert.equal(recap.pageSetup.printTitlesRow, `${recapHeaderRow}:${recapHeaderRow}`);
  assert.deepEqual(recap.pageSetup.margins, expectedMargins);

  const { workbook: reloaded } = await reloadWorkbook(detail, FULL_PROFILE);
  const reloadedRab = sheetByName(reloaded, "RAB");
  const reloadedRecap = sheetByName(reloaded, "Rekapitulasi");
  assert.equal(reloadedRab.pageSetup.paperSize, 9);
  assert.equal(reloadedRab.pageSetup.orientation, "landscape");
  assert.equal(reloadedRab.pageSetup.fitToPage, true);
  assert.equal(reloadedRab.pageSetup.fitToWidth, 1);
  assert.equal(reloadedRab.pageSetup.printTitlesRow, `${header.headerRow}:${header.headerRow}`);
  assert.deepEqual(reloadedRab.pageSetup.margins, expectedMargins);
  assert.equal(reloadedRecap.pageSetup.paperSize, 9);
  assert.equal(reloadedRecap.pageSetup.orientation, "portrait");
  assert.equal(reloadedRecap.pageSetup.printTitlesRow, `${recapHeaderRow}:${recapHeaderRow}`);
  assert.deepEqual(reloadedRecap.pageSetup.margins, expectedMargins);
});

test("workbook: merges for title, metadata, headings, subtotals, and grand totals", async () => {
  const detail = makeDetail([
    makeItem("a", { groupName: "G1", volume: 2, unitPrice: 1000 }),
    makeItem("b", { groupName: "G2", volume: 1, unitPrice: 500 }),
  ]);
  const { header } = expectedRabLayout(detail, FULL_PROFILE);
  const workbook = await buildRabWorkbook(detail, FULL_PROFILE);
  const rab = sheetByName(workbook, "RAB");
  const recap = sheetByName(workbook, "Rekapitulasi");
  const { grandRow: recapGrandRow } = recapEntries(recap);
  const rabGrandRow = rabGrandTotalRow(rab);

  const rabMerges = rab.model.merges;
  for (const expected of [
    "A1:F1",
    `A${header.nameRow}:F${header.nameRow}`,
    `A${header.contactRow}:F${header.contactRow}`,
    `B${header.projectRow}:C${header.projectRow}`,
    `E${header.projectRow}:F${header.projectRow}`,
    `B${header.locationRow}:F${header.locationRow}`,
    `A${rabGrandRow}:E${rabGrandRow}`,
  ]) {
    assert.ok(rabMerges.includes(expected), `RAB merges missing ${expected}: ${rabMerges.join(",")}`);
  }
  // Every heading spans A:F and every subtotal spans A:E on the RAB sheet.
  const { display } = expectedRabLayout(detail, FULL_PROFILE);
  for (const row of display) {
    if (row.kind === "heading") {
      assert.ok(rabMerges.includes(`A${row.excelRow}:F${row.excelRow}`), `heading merge missing at row ${row.excelRow}`);
    }
    if (row.kind === "subtotal") {
      assert.ok(rabMerges.includes(`A${row.excelRow}:E${row.excelRow}`), `subtotal merge missing at row ${row.excelRow}`);
    }
  }

  const recapMerges = recap.model.merges;
  for (const expected of ["A1:C1", `A${recapGrandRow}:B${recapGrandRow}`]) {
    assert.ok(recapMerges.includes(expected), `Rekapitulasi merges missing ${expected}: ${recapMerges.join(",")}`);
  }

  const { workbook: reloaded } = await reloadWorkbook(detail, FULL_PROFILE);
  assert.deepEqual(
    [...sheetByName(reloaded, "RAB").model.merges].sort(),
    [...rabMerges].sort(),
  );
  assert.deepEqual(
    [...sheetByName(reloaded, "Rekapitulasi").model.merges].sort(),
    [...recapMerges].sort(),
  );
});

/* -------------------------------------------------------------------------- */
/*  2. Cross-sheet formula accuracy (Rekapitulasi -> RAB)                     */
/* -------------------------------------------------------------------------- */

test("recap: every level-0 group references its exact RAB subtotal cell and totals agree", async () => {
  const items = [
    makeItem("a1", { groupName: "Grup Satu", subgroupName: "Sub A", volume: 2, unitPrice: 1000, sortOrder: 1 }),
    makeItem("a2", { groupName: "Grup Satu", subgroupName: "Sub A", volume: 1, unitPrice: 500, sortOrder: 2 }),
    makeItem("a3", { groupName: "Grup Satu", subgroupName: "Sub B", volume: 3, unitPrice: 100, sortOrder: 3 }),
    makeItem("b1", { groupName: "Grup Dua", volume: 1, unitPrice: 700, sortOrder: 4 }),
  ];
  const detail = makeDetail(items);
  const { display } = expectedRabLayout(detail, FULL_PROFILE);
  const summary = hierarchy.summarizeGroups(items);
  const levelZero = display.filter((row) => row.kind === "subtotal" && row.depth === 0);
  assert.equal(levelZero.length, 2);
  assert.equal(summary.rows.length, 2);

  const workbook = await buildRabWorkbook(detail, FULL_PROFILE);
  const rab = sheetByName(workbook, "RAB");
  const recap = sheetByName(workbook, "Rekapitulasi");
  const { entries, grandRow: recapGrandRow } = recapEntries(recap);
  assert.equal(entries.length, summary.rows.length);

  entries.forEach((entry, index) => {
    const group = summary.rows[index];
    const subtotal = levelZero[index];

    // Labels agree across recap and RAB subtotal rows.
    assert.equal(entry.label, group.label);
    assert.equal(entry.no, index + 1);
    assert.equal(rab.getCell(subtotal.excelRow, 1).value, `Total ${group.label}`);

    // Exact cross-sheet reference, no shifting or duplication.
    const expectedFormula = `'RAB'!F${subtotal.excelRow}`;
    assert.equal(formulaOf(entry.cell), expectedFormula);

    // Cached results: recap == RAB subtotal == summarizeGroups == item sum.
    const rabSubtotalCell = rab.getCell(subtotal.excelRow, 6);
    assert.equal(cachedResult(entry.cell), group.amount);
    assert.equal(cachedResult(rabSubtotalCell), group.amount);
    assert.equal(cachedResult(entry.cell), cachedResult(rabSubtotalCell));
    assert.equal(entry.cell.numFmt, "#,##0");
  });

  // Recap grand total sums the recap body and matches the RAB grand total.
  const recapGrandCell = recap.getCell(recapGrandRow, 3);
  assert.equal(formulaOf(recapGrandCell), `SUM(C${entries[0].excelRow}:C${entries[entries.length - 1].excelRow})`);
  assert.equal(cachedResult(recapGrandCell), summary.total);
  assert.equal(cachedResult(recapGrandCell), rabCalc.calculateRabTotal(items));
  const rabGrandCell = rab.getCell(rabGrandTotalRow(rab), 6);
  assert.equal(cachedResult(rabGrandCell), cachedResult(recapGrandCell));
});

test("recap: repeated group names point to distinct level-0 subtotal rows", async () => {
  const items = [
    makeItem("r1", { description: "A1", volume: 1, unitPrice: 100, groupName: "Grup Sama", sortOrder: 1 }),
    makeItem("r2", { description: "B1", volume: 1, unitPrice: 200, groupName: "Grup Lain", sortOrder: 2 }),
    makeItem("r3", { description: "A2", volume: 1, unitPrice: 300, groupName: "Grup Sama", sortOrder: 3 }),
  ];
  const detail = makeDetail(items);
  const { display } = expectedRabLayout(detail, FULL_PROFILE);
  const summary = hierarchy.summarizeGroups(items);
  const levelZeroRows = display
    .filter((row) => row.kind === "subtotal" && row.depth === 0)
    .map((row) => row.excelRow);
  assert.equal(levelZeroRows.length, 3);
  assert.equal(new Set(levelZeroRows).size, 3);

  const workbook = await buildRabWorkbook(detail, FULL_PROFILE);
  const rab = sheetByName(workbook, "RAB");
  const recap = sheetByName(workbook, "Rekapitulasi");
  const { entries } = recapEntries(recap);
  assert.equal(entries.length, 3);

  const referencedRows = entries.map((entry) => {
    const formula = formulaOf(entry.cell);
    assert.ok(formula, `recap row ${entry.excelRow} has no formula`);
    // Duplicate labels must still resolve to different RAB rows, in order.
    assert.equal(formula, `'RAB'!F${levelZeroRows[entries.indexOf(entry)]}`);
    const referencedRow = Number(formula.match(/F(\d+)$/)[1]);
    assert.equal(cachedResult(entry.cell), cachedResult(rab.getCell(referencedRow, 6)));
    return referencedRow;
  });
  assert.equal(new Set(referencedRows).size, 3, "repeated groups collapsed onto one subtotal row");
  assert.deepEqual(
    entries.map((entry) => cachedResult(entry.cell)),
    summary.rows.map((row) => row.amount),
  );
  assert.deepEqual(
    entries.map((entry) => entry.label),
    ["Grup Sama", "Grup Lain", "Grup Sama"],
  );
});

test("recap: mixed grouped + ungrouped — Tanpa kelompok sums only ungrouped RAB item rows", async () => {
  const items = [
    makeItem("u1", { description: "U1", volume: 1, unitPrice: 10, sortOrder: 1 }),
    makeItem("g1", { description: "G1", volume: 1, unitPrice: 20, groupName: "Grup", sortOrder: 2 }),
    makeItem("u2", { description: "U2", volume: 1, unitPrice: 30, sortOrder: 3 }),
    makeItem("u3", { description: "U3", volume: 1, unitPrice: 40, sortOrder: 4 }),
  ];
  const detail = makeDetail(items);
  const { display } = expectedRabLayout(detail, FULL_PROFILE);
  const summary = hierarchy.summarizeGroups(items);
  const ungrouped = summary.rows.find((row) => row.key === "ungrouped");
  assert.ok(ungrouped);
  assert.equal(ungrouped.label, "Tanpa kelompok");
  assert.equal(ungrouped.amount, 80);

  const expectedUngroupedRows = display
    .filter((row) => row.kind === "item" && !row.item.groupName)
    .map((row) => row.excelRow)
    .sort((a, b) => a - b);
  const groupedItemRows = display
    .filter((row) => row.kind === "item" && row.item.groupName)
    .map((row) => row.excelRow);
  const subtotalRows = display
    .filter((row) => row.kind === "subtotal")
    .map((row) => row.excelRow);

  const workbook = await buildRabWorkbook(detail, FULL_PROFILE);
  const rab = sheetByName(workbook, "RAB");
  const recap = sheetByName(workbook, "Rekapitulasi");
  const { entries, grandRow: recapGrandRow } = recapEntries(recap);

  const ungroupedEntry = entries.find((entry) => entry.label === "Tanpa kelompok");
  assert.ok(ungroupedEntry, "Tanpa kelompok recap row missing");
  const referenced = allReferencedRows(formulaOf(ungroupedEntry.cell)).sort((a, b) => a - b);
  assert.deepEqual(referenced, expectedUngroupedRows);
  for (const row of [...groupedItemRows, ...subtotalRows]) {
    assert.ok(!referenced.includes(row), `Tanpa kelompok formula touches non-ungrouped row ${row}`);
  }
  assert.equal(cachedResult(ungroupedEntry.cell), ungrouped.amount);

  // Recap grand total == RAB grand total == plain item total.
  const expectedTotal = rabCalc.calculateRabTotal(items);
  assert.equal(cachedResult(recap.getCell(recapGrandRow, 3)), expectedTotal);
  assert.equal(cachedResult(rab.getCell(rabGrandTotalRow(rab), 6)), expectedTotal);
  assert.equal(summary.total, expectedTotal);
});

test("recap: purely flat document references the RAB grand total cell", async () => {
  const items = [
    makeItem("f1", { description: "Flat A", volume: 2, unitPrice: 1000, sortOrder: 1 }),
    makeItem("f2", { description: "Flat B", volume: 1, unitPrice: 500, sortOrder: 2 }),
  ];
  const detail = makeDetail(items);
  const summary = hierarchy.summarizeGroups(items);
  assert.deepEqual(summary.rows.map((row) => row.key), ["ungrouped"]);
  assert.equal(summary.total, 2500);

  const workbook = await buildRabWorkbook(detail, FULL_PROFILE);
  const rab = sheetByName(workbook, "RAB");
  const recap = sheetByName(workbook, "Rekapitulasi");
  const { entries } = recapEntries(recap);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].label, "Tanpa kelompok");

  const rabGrandRow = rabGrandTotalRow(rab);
  assert.equal(formulaOf(entries[0].cell), `'RAB'!F${rabGrandRow}`);
  assert.equal(cachedResult(entries[0].cell), 2500);
  assert.equal(cachedResult(entries[0].cell), rabCalc.calculateRabTotal(items));

  // The RAB grand total itself sums exactly the two flat item rows.
  assert.deepEqual(
    allReferencedRows(formulaOf(rab.getCell(rabGrandRow, 6))).sort((a, b) => a - b),
    [rabGrandRow - 2, rabGrandRow - 1],
  );
});

test("recap: empty (0-item) document stays valid and references the RAB grand total", async () => {
  const detail = makeDetail([]);
  assert.equal(detail.total, 0);
  assert.deepEqual(hierarchy.summarizeGroups([]), { rows: [], itemCount: 0, total: 0 });

  const workbook = await buildRabWorkbook(detail, FULL_PROFILE);
  const rab = sheetByName(workbook, "RAB");
  const recap = sheetByName(workbook, "Rekapitulasi");
  const { entries, grandRow: recapGrandRow } = recapEntries(recap);

  assert.equal(entries.length, 1);
  assert.equal(entries[0].label, "Belum ada item pekerjaan");
  assert.equal(entries[0].cell.value, 0);
  assert.equal(formulaOf(entries[0].cell), null);

  const rabGrandRow = rabGrandTotalRow(rab);
  const recapGrandCell = recap.getCell(recapGrandRow, 3);
  assert.equal(formulaOf(recapGrandCell), `'RAB'!F${rabGrandRow}`);
  assert.equal(cachedResult(recapGrandCell), 0);

  // RAB grand total of an empty document is a plain 0 (no SUM over nothing).
  const rabGrandCell = rab.getCell(rabGrandRow, 6);
  assert.equal(rabGrandCell.value, 0);
  assert.equal(formulaOf(rabGrandCell), null);

  const { workbook: reloaded } = await reloadWorkbook(detail, FULL_PROFILE);
  const reloadedRecap = sheetByName(reloaded, "Rekapitulasi");
  const reloadedGrandRow = findRowByColumnValue(reloadedRecap, 1, "GRAND TOTAL");
  assert.equal(formulaOf(reloadedRecap.getCell(reloadedGrandRow, 3)), `'RAB'!F${rabGrandRow}`);
  assert.equal(cachedResult(reloadedRecap.getCell(reloadedGrandRow, 3)), 0);
});

test("hierarchy: multi-level subtotals never double-count inner subtotals", async () => {
  const items = [
    makeItem("n1", { description: "I1", volume: 1, unitPrice: 100, groupName: "G", subgroupName: "S", itemGroupName: "IG", sortOrder: 1 }),
    makeItem("n2", { description: "I2", volume: 1, unitPrice: 200, groupName: "G", subgroupName: "S", itemGroupName: "IG", sortOrder: 2 }),
    makeItem("n3", { description: "I3", volume: 1, unitPrice: 400, groupName: "G", subgroupName: "S", sortOrder: 3 }),
    makeItem("n4", { description: "I4", volume: 1, unitPrice: 800, groupName: "G", sortOrder: 4 }),
  ];
  const detail = makeDetail(items);
  const { display, grandRow } = expectedRabLayout(detail, FULL_PROFILE);
  const itemRows = display.filter((row) => row.kind === "item").map((row) => row.excelRow);
  const nonItemRows = new Set([
    ...display.filter((row) => row.kind !== "item").map((row) => row.excelRow),
    grandRow,
  ]);

  const workbook = await buildRabWorkbook(detail, FULL_PROFILE);
  const rab = sheetByName(workbook, "RAB");
  const recap = sheetByName(workbook, "Rekapitulasi");

  // Every subtotal SUM references item rows only — never another subtotal row.
  for (const row of display.filter((entry) => entry.kind === "subtotal")) {
    const formula = formulaOf(rab.getCell(row.excelRow, 6));
    assert.ok(formula, `subtotal at row ${row.excelRow} has no formula`);
    const referenced = allReferencedRows(formula);
    assert.ok(referenced.length > 0);
    for (const referencedRow of referenced) {
      assert.ok(itemRows.includes(referencedRow), `subtotal row ${row.excelRow} references non-item row ${referencedRow}`);
      assert.ok(!nonItemRows.has(referencedRow), `subtotal row ${row.excelRow} double-counts row ${referencedRow}`);
    }
    // No item row is counted twice inside one subtotal.
    assert.equal(new Set(referenced).size, referenced.length);
    // Cached subtotal equals the sum of its own items.
    const expectedAmount = display
      .filter((entry) => entry.kind === "item" && referenced.includes(entry.excelRow))
      .reduce((sum, entry) => sum + rabCalc.calculateItemAmount(entry.item), 0);
    assert.equal(cachedResult(rab.getCell(row.excelRow, 6)), expectedAmount);
    assert.equal(cachedResult(rab.getCell(row.excelRow, 6)), row.amount);
  }

  // Grand total covers every item row exactly once.
  const grandFormula = formulaOf(rab.getCell(grandRow, 6));
  const grandReferenced = allReferencedRows(grandFormula);
  assert.deepEqual([...grandReferenced].sort((a, b) => a - b), [...itemRows].sort((a, b) => a - b));
  assert.equal(new Set(grandReferenced).size, grandReferenced.length);

  // The single recap group points at the level-0 subtotal (which sums items directly).
  const { entries } = recapEntries(recap);
  assert.equal(entries.length, 1);
  const levelZero = display.find((row) => row.kind === "subtotal" && row.depth === 0);
  assert.equal(formulaOf(entries[0].cell), `'RAB'!F${levelZero.excelRow}`);
  assert.equal(cachedResult(entries[0].cell), cachedResult(rab.getCell(grandRow, 6)));
  assert.equal(cachedResult(entries[0].cell), rabCalc.calculateRabTotal(items));
});

test("reload: formulas, cached results, and number formats survive the .xlsx round-trip", async () => {
  const items = [
    makeItem("a", { groupName: "G1", subgroupName: "S1", volume: 1.5, unitPrice: 1000.5, sortOrder: 1 }),
    makeItem("b", { groupName: "G1", subgroupName: "S1", volume: 2, unitPrice: 100, sortOrder: 2 }),
    makeItem("c", { volume: 1, unitPrice: 50, sortOrder: 3 }),
  ];
  const detail = makeDetail(items);
  const workbook = await buildRabWorkbook(detail, FULL_PROFILE);
  const { workbook: reloaded } = await reloadWorkbook(detail, FULL_PROFILE);

  const addresses = {
    RAB: [],
    Rekapitulasi: [],
  };
  for (const name of Object.keys(addresses)) {
    const sheet = sheetByName(workbook, name);
    sheet.eachRow({ includeEmpty: false }, (row) => {
      row.eachCell({ includeEmpty: false }, (cell) => addresses[name].push(cell.address));
    });
  }

  for (const name of Object.keys(addresses)) {
    const before = sheetByName(workbook, name);
    const after = sheetByName(reloaded, name);
    for (const address of addresses[name]) {
      const beforeCell = before.getCell(address);
      const afterCell = after.getCell(address);
      assert.equal(formulaOf(afterCell), formulaOf(beforeCell), `${name}!${address} formula changed on reload`);
      assert.equal(cachedResult(afterCell), cachedResult(beforeCell), `${name}!${address} result changed on reload`);
      assert.equal(afterCell.numFmt, beforeCell.numFmt, `${name}!${address} numFmt changed on reload`);
      if (typeof beforeCell.value === "string") {
        assert.equal(afterCell.value, beforeCell.value, `${name}!${address} string changed on reload`);
      }
    }
  }
});

/* -------------------------------------------------------------------------- */
/*  3. Formula injection (CWE-1236) & special characters                      */
/* -------------------------------------------------------------------------- */

test("sanitizeExcelText: neutralizes =, +, -, @, |, %, tab/CR-led and space-led payloads", () => {
  const payloads = [
    "=SUM(A1:A2)",
    "=CMD|' /C calc'!A0",
    "+SUM(A1:A2)",
    "-1+1",
    "@HYPERLINK(\"https://evil.example\")",
    "\t=1+1",
    "\r=1+1",
    "\n=1+1",
    " =SUM(A1:A2)",
    "  \t  =SUM(A1:A2)",
    "\u00A0=SUM(A1:A2)",
  ];
  for (const payload of payloads) {
    assert.equal(sanitizeExcelText(payload), `'${payload}`, `payload ${JSON.stringify(payload)} not neutralized`);
  }

  // Safe text passes through untouched.
  for (const safe of ["", " ", "Beton K-250", "a=b", "—", "Total =GRUP", "0812  ·  a@b.co", "Tab\ttext"]) {
    assert.equal(sanitizeExcelText(safe), safe, `safe text ${JSON.stringify(safe)} was altered`);
  }

  // Characterization (current regex): tab/CR are triggers themselves, so any
  // string starting with one is neutralized; a leading LF is neutralized only
  // when a trigger follows the whitespace run. FIXED (W2-1): "|" and "%" are
  // now triggers too (OWASP extended set).
  assert.equal(sanitizeExcelText("\thello"), "'\thello");
  assert.equal(sanitizeExcelText("\rhello"), "'\rhello");
  assert.equal(sanitizeExcelText("\nhello"), "\nhello");
  assert.equal(sanitizeExcelText("|5+5"), "'|5+5");
  assert.equal(sanitizeExcelText("%SUM(A1)"), "'%SUM(A1)");
});

const EVIL_PAYLOADS = ["=1+1", "EVIL", "SUM(A1:A2)", "@evil", "+num", "=PT Evil", "=phone", "=GRUP"];

function evilDetail() {
  return makeDetail(
    [
      makeItem("e1", {
        description: "\t=EVIL",
        unit: "\r@unit",
        unitPrice: 100,
        groupName: "=GRUP",
        subgroupName: " +sub",
        itemGroupName: "-ig",
        sortOrder: 1,
      }),
    ],
    {
      projectName: " =SUM(A1:A2)",
      client: "=1+1",
      location: "@evil",
      number: "+num",
      title: "TITLE-SENTINEL-XYZ",
    },
  );
}

const EVIL_PROFILE = {
  name: " =PT Evil",
  address: "ADDR-SENTINEL-XYZ",
  phone: "=phone",
  email: "",
  currency: "IDR",
};

test("injection: metadata and company profile payloads are neutralized in memory", async () => {
  const detail = evilDetail();
  const workbook = await buildRabWorkbook(detail, EVIL_PROFILE);
  const rab = sheetByName(workbook, "RAB");
  const recap = sheetByName(workbook, "Rekapitulasi");
  const header = buildRabExcelHeader(detail, EVIL_PROFILE);

  // RAB header cells (profile name is trimmed before sanitizing).
  assert.equal(rab.getCell(`A${header.nameRow}`).value, "'=PT Evil");
  assert.equal(rab.getCell(`A${header.contactRow}`).value, "'=phone");
  assert.equal(rab.getCell(header.projectRow, 2).value, "' =SUM(A1:A2)");
  assert.equal(rab.getCell(header.projectRow, 5).value, "'+num");
  assert.equal(rab.getCell(header.clientRow, 2).value, "'=1+1");
  assert.equal(rab.getCell(header.locationRow, 2).value, "'@evil");

  // Rekapitulasi metadata mirrors the same neutralization.
  const metadata = new Map();
  recap.eachRow({ includeEmpty: true }, (row) => {
    const label = row.getCell(1).value;
    if (typeof label === "string" && ["Proyek", "No. Dokumen", "Klien", "Tanggal", "Lokasi"].includes(label)) {
      metadata.set(label, row.getCell(2).value);
    }
  });
  assert.equal(metadata.get("Proyek"), "' =SUM(A1:A2)");
  assert.equal(metadata.get("No. Dokumen"), "'+num");
  assert.equal(metadata.get("Klien"), "'=1+1");
  assert.equal(metadata.get("Lokasi"), "'@evil");

  // Global invariant: no raw formula-like string, no payload inside a formula.
  assertNoRawFormulaStrings(workbook);
  assertNoPayloadFormulas(workbook, EVIL_PAYLOADS);
});

test("injection: group/subgroup/item-group, description, and unit payloads in memory", async () => {
  const detail = evilDetail();
  const { display } = expectedRabLayout(detail, EVIL_PROFILE);
  const workbook = await buildRabWorkbook(detail, EVIL_PROFILE);
  const rab = sheetByName(workbook, "RAB");
  const recap = sheetByName(workbook, "Rekapitulasi");

  const headingRows = display.filter((row) => row.kind === "heading");
  assert.equal(rab.getCell(headingRows[0].excelRow, 1).value, "'=GRUP");
  // effectiveHierarchyPath trims surrounding whitespace on hierarchy labels,
  // so " +sub" normalizes to "+sub" and is still neutralized with a leading "'".
  assert.equal(rab.getCell(headingRows[1].excelRow, 1).value, "'+sub");
  assert.equal(rab.getCell(headingRows[2].excelRow, 1).value, "'-ig");

  const itemRow = display.find((row) => row.kind === "item");
  assert.equal(rab.getCell(itemRow.excelRow, 2).value, "'\t=EVIL");
  assert.equal(rab.getCell(itemRow.excelRow, 4).value, "'\r@unit");

  // Subtotal labels embed the payload after "Total "/"Subtotal " and therefore
  // do not start with a trigger; they must remain plain strings equal to the label.
  for (const row of display.filter((entry) => entry.kind === "subtotal")) {
    const value = rab.getCell(row.excelRow, 1).value;
    assert.equal(typeof value, "string");
    assert.equal(value, row.label);
    assert.equal(formulaOf(rab.getCell(row.excelRow, 1)), null);
  }

  const { entries } = recapEntries(recap);
  assert.equal(entries[0].label, "'=GRUP");

  assertNoRawFormulaStrings(workbook);
  assertNoPayloadFormulas(workbook, EVIL_PAYLOADS);
});

test("injection: title and company address payloads are never written to cells", async () => {
  const detail = evilDetail();
  detail.title = "TITLE-SENTINEL-XYZ";
  const workbook = await buildRabWorkbook(detail, EVIL_PROFILE);
  const { workbook: reloaded } = await reloadWorkbook(detail, EVIL_PROFILE);

  for (const book of [workbook, reloaded]) {
    for (const { cell } of collectCells(book)) {
      if (typeof cell.value === "string") {
        assert.ok(!cell.value.includes("TITLE-SENTINEL-XYZ"), "document title leaked into a cell");
        assert.ok(!cell.value.includes("ADDR-SENTINEL-XYZ"), "company address leaked into a cell");
      }
    }
  }
});

test("injection: sanitized values survive .xlsx write + reload as plain strings", async () => {
  const detail = evilDetail();
  const header = buildRabExcelHeader(detail, EVIL_PROFILE);
  const { display } = expectedRabLayout(detail, EVIL_PROFILE);
  const { workbook: reloaded } = await reloadWorkbook(detail, EVIL_PROFILE);
  const rab = sheetByName(reloaded, "RAB");
  const recap = sheetByName(reloaded, "Rekapitulasi");

  assert.equal(rab.getCell(`A${header.nameRow}`).value, "'=PT Evil");
  assert.equal(rab.getCell(`A${header.contactRow}`).value, "'=phone");
  assert.equal(rab.getCell(header.projectRow, 2).value, "' =SUM(A1:A2)");
  assert.equal(rab.getCell(header.projectRow, 5).value, "'+num");
  assert.equal(rab.getCell(header.clientRow, 2).value, "'=1+1");
  assert.equal(rab.getCell(header.locationRow, 2).value, "'@evil");

  const itemRow = display.find((row) => row.kind === "item");
  assert.equal(rab.getCell(itemRow.excelRow, 2).value, "'\t=EVIL");
  // ExcelJS writes the CR literally; XML parsing normalizes it to LF on reload.
  // The leading "'" guard (the security-relevant part) is preserved either way.
  const reloadedUnit = rab.getCell(itemRow.excelRow, 4).value;
  assert.equal(typeof reloadedUnit, "string");
  assert.ok(reloadedUnit.startsWith("'"), `unit lost its guard on reload: ${JSON.stringify(reloadedUnit)}`);
  assert.ok(reloadedUnit.includes("@unit"), `unit payload mangled on reload: ${JSON.stringify(reloadedUnit)}`);

  const { entries } = recapEntries(recap);
  assert.equal(entries[0].label, "'=GRUP");

  // Every payload cell is still a string (never promoted to a formula object).
  for (const { cell } of collectCells(reloaded)) {
    if (typeof cell.value === "string") {
      assert.ok(!EVIL_PAYLOADS.includes(cell.value), `raw payload survived reload: ${JSON.stringify(cell.value)}`);
    }
  }
  assertNoRawFormulaStrings(reloaded);
  assertNoPayloadFormulas(reloaded, EVIL_PAYLOADS);
});

test("special characters: quotes, &, <>, Unicode, and emoji survive write + reload", async () => {
  const projectName = `Proyek & <X> "q" 'a' 🚧 Café`;
  const groupName = `G & <B> "x" 'y' 🏗️ Café`;
  const description = `Grup & "Kutip" <tag> 'apos' 🏗️ Café`;
  const detail = makeDetail(
    [makeItem("s1", { description, groupName, sortOrder: 1 })],
    { projectName },
  );
  const { header, display } = expectedRabLayout(detail, FULL_PROFILE);

  const workbook = await buildRabWorkbook(detail, FULL_PROFILE);
  const rabInMemory = sheetByName(workbook, "RAB");
  assert.equal(rabInMemory.getCell(header.projectRow, 2).value, projectName);
  const headingRow = display.find((row) => row.kind === "heading");
  assert.equal(rabInMemory.getCell(headingRow.excelRow, 1).value, groupName);
  const itemRow = display.find((row) => row.kind === "item");
  assert.equal(rabInMemory.getCell(itemRow.excelRow, 2).value, description);

  const { workbook: reloaded } = await reloadWorkbook(detail, FULL_PROFILE);
  const rab = sheetByName(reloaded, "RAB");
  const recap = sheetByName(reloaded, "Rekapitulasi");
  assert.equal(rab.getCell(header.projectRow, 2).value, projectName);
  assert.equal(rab.getCell(headingRow.excelRow, 1).value, groupName);
  assert.equal(rab.getCell(itemRow.excelRow, 2).value, description);
  const { entries } = recapEntries(recap);
  assert.equal(entries[0].label, groupName);
});

/* -------------------------------------------------------------------------- */
/*  4. Scale & SUM chunking (>250 groups)                                     */
/* -------------------------------------------------------------------------- */

test("buildExcelSumFormula: chunks of at most 250 arguments (0/1/250/251/260/510)", () => {
  assert.equal(buildExcelSumFormula(""), null);
  assert.equal(buildExcelSumFormula("F1"), "SUM(F1)");
  assert.equal(buildExcelSumFormula("F1:F3,F5"), "SUM(F1:F3,F5)");

  const refs = (n) => Array.from({ length: n }, (_, i) => `F${i + 1}`).join(",");

  for (const [count, expectedChunks] of [
    [250, [250]],
    [251, [250, 1]],
    [260, [250, 10]],
    [510, [250, 250, 10]],
  ]) {
    const formula = buildExcelSumFormula(refs(count));
    assert.ok(formula, `no formula for ${count} refs`);
    const chunks = parseSumChunks(formula);
    assert.deepEqual(
      chunks.map((chunk) => chunk.args.length),
      expectedChunks,
      `${count} refs chunked incorrectly`,
    );
    for (const chunk of chunks) {
      assert.ok(chunk.args.length <= 250, `SUM chunk exceeds 250 arguments (${chunk.args.length})`);
    }
    assert.deepEqual(
      chunks.flatMap((chunk) => chunk.rows),
      Array.from({ length: count }, (_, i) => i + 1),
      `${count} refs lost or reordered`,
    );
  }
});

function manyGroupsDetail(count, unitPrice) {
  const items = Array.from({ length: count }, (_, i) =>
    makeItem(`g${i}`, {
      description: `Item ${i}`,
      volume: 1,
      unitPrice,
      groupName: `Grup ${i}`,
      sortOrder: i + 1,
    }),
  );
  return makeDetail(items);
}

test("scale: 260 groups — RAB and Rekapitulasi grand totals chunk at 250", async () => {
  const count = 260;
  const detail = manyGroupsDetail(count, 100);
  const expectedTotal = rabCalc.calculateRabTotal(detail.items);
  assert.equal(expectedTotal, 26000);

  const workbook = await buildRabWorkbook(detail, EMPTY_PROFILE);
  const rab = sheetByName(workbook, "RAB");
  const recap = sheetByName(workbook, "Rekapitulasi");

  const rabGrandCell = rab.getCell(rabGrandTotalRow(rab), 6);
  const rabChunks = parseSumChunks(formulaOf(rabGrandCell));
  assert.deepEqual(rabChunks.map((chunk) => chunk.args.length), [250, 10]);
  assert.equal(cachedResult(rabGrandCell), expectedTotal);

  const { entries, grandRow: recapGrandRow } = recapEntries(recap);
  assert.equal(entries.length, count);
  const recapGrandCell = recap.getCell(recapGrandRow, 3);
  const recapChunks = parseSumChunks(formulaOf(recapGrandCell));
  assert.deepEqual(
    recapChunks.map((chunk) => chunk.rows.length),
    [250, 10],
    `recap grand spans: ${JSON.stringify(recapChunks.map((c) => c.rows.length))}`,
  );
  // Each recap chunk is one SUM over a contiguous span of at most 250 rows.
  for (const chunk of recapChunks) {
    assert.equal(chunk.args.length, 1);
    assert.ok(chunk.rows.length <= 250);
    assert.equal(Math.max(...chunk.rows) - Math.min(...chunk.rows) + 1, chunk.rows.length);
  }
  assert.equal(cachedResult(recapGrandCell), expectedTotal);

  // All 260 named recap rows reference distinct RAB subtotal cells.
  const referenced = entries.map((entry) => {
    const formula = formulaOf(entry.cell);
    assert.ok(formula, `recap row ${entry.excelRow} missing formula`);
    return Number(formula.match(/F(\d+)$/)[1]);
  });
  assert.equal(new Set(referenced).size, count);
  assert.equal(cachedResult(entries[0].cell), 100);
  assert.equal(cachedResult(entries[count - 1].cell), 100);
});

test("scale: 510 groups — [250, 250, 10] chunks with exact totals on both sheets", async () => {
  const count = 510;
  const detail = manyGroupsDetail(count, 10);
  const expectedTotal = rabCalc.calculateRabTotal(detail.items);
  assert.equal(expectedTotal, 5100);

  const workbook = await buildRabWorkbook(detail, EMPTY_PROFILE);
  const rab = sheetByName(workbook, "RAB");
  const recap = sheetByName(workbook, "Rekapitulasi");

  const rabGrandCell = rab.getCell(rabGrandTotalRow(rab), 6);
  assert.deepEqual(
    parseSumChunks(formulaOf(rabGrandCell)).map((chunk) => chunk.args.length),
    [250, 250, 10],
  );
  assert.equal(cachedResult(rabGrandCell), expectedTotal);

  const { entries, grandRow: recapGrandRow } = recapEntries(recap);
  assert.equal(entries.length, count);
  const recapGrandCell = recap.getCell(recapGrandRow, 3);
  assert.deepEqual(
    parseSumChunks(formulaOf(recapGrandCell)).map((chunk) => chunk.rows.length),
    [250, 250, 10],
  );
  assert.equal(cachedResult(recapGrandCell), expectedTotal);
  assert.equal(cachedResult(recapGrandCell), cachedResult(rabGrandCell));

  const referenced = entries.map((entry) => Number(formulaOf(entry.cell).match(/F(\d+)$/)[1]));
  assert.equal(new Set(referenced).size, count);
});

/* -------------------------------------------------------------------------- */
/*  5. Number/currency formatting & helpers                                   */
/* -------------------------------------------------------------------------- */

test("formats: integer vs decimal money (#,##0 / #,##0.00) and volume (#,##0 / #,##0.######)", async () => {
  const items = [
    makeItem("int", { description: "Integer", volume: 2, unitPrice: 1000, sortOrder: 1 }),
    makeItem("dec", { description: "Decimal", volume: 1.5, unitPrice: 1000.5, sortOrder: 2 }),
  ];
  const detail = makeDetail(items);
  const { display, grandRow } = expectedRabLayout(detail, EMPTY_PROFILE);
  const workbook = await buildRabWorkbook(detail, EMPTY_PROFILE);
  const rab = sheetByName(workbook, "RAB");
  const recap = sheetByName(workbook, "Rekapitulasi");

  const intRow = display.find((row) => row.kind === "item" && row.item.id === "int");
  assert.equal(rab.getCell(intRow.excelRow, 3).numFmt, "#,##0");
  assert.equal(rab.getCell(intRow.excelRow, 5).numFmt, "#,##0");
  assert.equal(rab.getCell(intRow.excelRow, 6).numFmt, "#,##0");
  assert.equal(cachedResult(rab.getCell(intRow.excelRow, 6)), 2000);

  const decRow = display.find((row) => row.kind === "item" && row.item.id === "dec");
  assert.equal(rab.getCell(decRow.excelRow, 3).numFmt, "#,##0.######");
  assert.equal(rab.getCell(decRow.excelRow, 5).numFmt, "#,##0.00");
  assert.equal(rab.getCell(decRow.excelRow, 6).numFmt, "#,##0.00");
  assert.equal(cachedResult(rab.getCell(decRow.excelRow, 6)), 1500.75);

  // Grand total 3500.75 is fractional -> decimal money format on both sheets.
  assert.equal(detail.total, 3500.75);
  assert.equal(rab.getCell(grandRow, 6).numFmt, "#,##0.00");
  const { entries, grandRow: recapGrandRow } = recapEntries(recap);
  assert.equal(entries[0].cell.numFmt, "#,##0.00");
  assert.equal(recap.getCell(recapGrandRow, 3).numFmt, "#,##0.00");

  // Integer-only grouped document keeps integer formats on subtotal + recap.
  const grouped = makeDetail([
    makeItem("g1", { groupName: "GInt", volume: 3, unitPrice: 700, sortOrder: 1 }),
  ]);
  const groupedLayout = expectedRabLayout(grouped, EMPTY_PROFILE);
  const groupedWorkbook = await buildRabWorkbook(grouped, EMPTY_PROFILE);
  const groupedRab = sheetByName(groupedWorkbook, "RAB");
  const groupedRecap = sheetByName(groupedWorkbook, "Rekapitulasi");
  const subtotalRow = groupedLayout.display.find((row) => row.kind === "subtotal" && row.depth === 0);
  assert.equal(groupedRab.getCell(subtotalRow.excelRow, 6).numFmt, "#,##0");
  const groupedEntries = recapEntries(groupedRecap).entries;
  assert.equal(groupedEntries[0].cell.numFmt, "#,##0");
  assert.equal(cachedResult(groupedEntries[0].cell), 2100);
});

test("invalid numbers: NaN/negative/Infinity volume or price sanitize to 0 in cells and totals", async () => {
  const items = [
    makeItem("ok", { description: "Valid Decimal", volume: 1.5, unitPrice: 1000.5, groupName: "Grup", sortOrder: 1 }),
    makeItem("nan-vol", { description: "NaN Vol", volume: Number.NaN, unitPrice: 1000, groupName: "Grup", sortOrder: 2 }),
    makeItem("neg-vol", { description: "Neg Vol", volume: -5, unitPrice: 1000, groupName: "Grup", sortOrder: 3 }),
    makeItem("neg-price", { description: "Neg Price", volume: 2, unitPrice: -100, groupName: "Grup", sortOrder: 4 }),
    makeItem("inf-price", { description: "Inf Price", volume: 2, unitPrice: Number.POSITIVE_INFINITY, sortOrder: 5 }),
    makeItem("inf-vol", { description: "Inf Vol", volume: Number.POSITIVE_INFINITY, unitPrice: 100, sortOrder: 6 }),
  ];
  const detail = makeDetail(items);
  assert.equal(detail.total, 1500.75);
  assert.equal(rabCalc.sanitizeNumber(Number.NaN), 0);
  assert.equal(rabCalc.sanitizeNumber(-1), 0);
  assert.equal(rabCalc.sanitizeNumber(Number.POSITIVE_INFINITY), 0);
  assert.equal(rabCalc.calculateItemAmount(items[1]), 0);
  assert.equal(rabCalc.calculateItemAmount(items[4]), 0);

  const { display, grandRow } = expectedRabLayout(detail, EMPTY_PROFILE);
  const workbook = await buildRabWorkbook(detail, EMPTY_PROFILE);
  const rab = sheetByName(workbook, "RAB");
  const recap = sheetByName(workbook, "Rekapitulasi");

  const rowById = (id) => display.find((row) => row.kind === "item" && row.item.id === id).excelRow;

  // Valid row keeps its real values.
  assert.equal(rab.getCell(rowById("ok"), 3).value, 1.5);
  assert.equal(rab.getCell(rowById("ok"), 5).value, 1000.5);
  assert.equal(cachedResult(rab.getCell(rowById("ok"), 6)), 1500.75);

  // Invalid rows are written as 0 with a zero cached amount, never NaN/negative.
  for (const [id, volumeCell, priceCell] of [
    ["nan-vol", 0, 1000],
    ["neg-vol", 0, 1000],
    ["neg-price", 2, 0],
    ["inf-price", 2, 0],
    ["inf-vol", 0, 100],
  ]) {
    const excelRow = rowById(id);
    assert.equal(rab.getCell(excelRow, 3).value, volumeCell, `${id} volume`);
    assert.equal(rab.getCell(excelRow, 5).value, priceCell, `${id} unit price`);
    assert.equal(formulaOf(rab.getCell(excelRow, 6)), `C${excelRow}*E${excelRow}`);
    assert.equal(cachedResult(rab.getCell(excelRow, 6)), 0, `${id} amount`);
  }

  // Totals include only the valid item, identically on RAB and Rekapitulasi.
  assert.equal(cachedResult(rab.getCell(grandRow, 6)), 1500.75);
  const { entries, grandRow: recapGrandRow } = recapEntries(recap);
  assert.equal(cachedResult(recap.getCell(recapGrandRow, 3)), 1500.75);
  const summary = hierarchy.summarizeGroups(items);
  assert.equal(summary.total, 1500.75);
  const groupEntry = entries.find((entry) => entry.label === "Grup");
  const ungroupedEntry = entries.find((entry) => entry.label === "Tanpa kelompok");
  assert.equal(cachedResult(groupEntry.cell), 1500.75);
  assert.equal(cachedResult(ungroupedEntry.cell), 0);
});

test("rabExcelFileName: fallbacks, truncation, unicode, and year edge cases", () => {
  const currentYear = String(new Date().getFullYear());
  const nameFor = (overrides) => rabExcelFileName(makeDetail([], overrides));

  assert.equal(
    nameFor({ projectName: "Renovasi Rumah", title: "T", date: "2026-01-15", createdAt: "2025-01-01T00:00:00Z" }),
    "RAB_Renovasi_Rumah_2026.xlsx",
  );
  // Empty projectName falls back to title; empty date falls back to createdAt year.
  assert.equal(
    nameFor({ projectName: "", title: "Judul Dokumen", date: "", createdAt: "2025-06-01T00:00:00Z" }),
    "RAB_Judul_Dokumen_2025.xlsx",
  );
  // Both names empty: source falls back to "RAB" (quirk pinned as-is).
  assert.equal(
    nameFor({ projectName: "", title: "", date: "", createdAt: "" }),
    `RAB_RAB_${currentYear}.xlsx`,
  );
  // Symbols-only name slugifies to empty -> "Dokumen" fallback inside slugify.
  assert.equal(
    nameFor({ projectName: "!!!", title: "", date: "2024-02-02", createdAt: "" }),
    "RAB_Dokumen_2024.xlsx",
  );
  // Long single-word name truncates the slug to 60 chars.
  assert.equal(
    nameFor({ projectName: "a".repeat(100), title: "", date: "2026-01-01", createdAt: "" }),
    `RAB_${"a".repeat(60)}_2026.xlsx`,
  );
  // Truncation landing exactly on a separator must not leave a dangling "_"
  // (would render as a double underscore before the year). Regression-pinned.
  assert.equal(
    nameFor({ projectName: `${"a".repeat(59)} ${"b".repeat(10)}`, title: "", date: "2026-01-01", createdAt: "" }),
    `RAB_${"a".repeat(59)}_2026.xlsx`,
  );
  // Emoji/accents are stripped by the slugifier.
  assert.equal(
    nameFor({ projectName: "Pondasi 🏗️ Rumah Café", title: "", date: "2026-02-02", createdAt: "" }),
    "RAB_Pondasi_Rumah_Cafe_2026.xlsx",
  );
  // FIXED (W2-1): a truthy but non-date `date` no longer shadows a valid
  // `createdAt` year; it falls back to createdAt before the current year,
  // while a 4-digit prefix passes the year check as-is.
  assert.equal(
    nameFor({ projectName: "X", title: "", date: "bad-date", createdAt: "2023-01-01T00:00:00Z" }),
    "RAB_X_2023.xlsx",
  );
  assert.equal(
    nameFor({ projectName: "X", title: "", date: "2026-13-45", createdAt: "" }),
    "RAB_X_2026.xlsx",
  );
  assert.equal(
    nameFor({ projectName: "X", title: "", date: "", createdAt: "2023-05-05T00:00:00Z" }),
    "RAB_X_2023.xlsx",
  );

  // Generic invariant: slug body never ends in "_" (no "__YYYY" artifacts) and
  // never exceeds the 60-char slug budget.
  for (const projectName of ["a".repeat(59) + " " + "b".repeat(30), "Kata ".repeat(30).trim(), "!!!", ""]) {
    const fileName = nameFor({ projectName, title: "", date: "2026-01-01", createdAt: "" });
    assert.match(fileName, /^RAB_.+_\d{4}\.xlsx$/, `malformed: ${fileName}`);
    assert.ok(!/__\d{4}\.xlsx$/.test(fileName), `dangling separator in: ${fileName}`);
    const slug = fileName.slice("RAB_".length, -"_2026.xlsx".length);
    assert.ok(slug.length <= 60, `slug too long (${slug.length}): ${fileName}`);
  }
});

test("excelBufferToArrayBuffer: ArrayBuffer passthrough, views, and TypeError rejection", () => {
  const whole = new ArrayBuffer(3);
  assert.equal(excelBufferToArrayBuffer(whole), whole);

  // Offset views must copy exactly their own byte range (independent copy).
  const backing = new Uint8Array([9, 9, 1, 2, 3, 9]);
  const subarray = backing.subarray(2, 5);
  const copied = excelBufferToArrayBuffer(subarray);
  assert.ok(copied instanceof ArrayBuffer);
  assert.deepEqual(Array.from(new Uint8Array(copied)), [1, 2, 3]);
  backing[2] = 99;
  assert.deepEqual(Array.from(new Uint8Array(copied)), [1, 2, 3], "copy must not alias the source");

  assert.deepEqual(
    Array.from(new Uint8Array(excelBufferToArrayBuffer(Buffer.from([4, 5, 6])))),
    [4, 5, 6],
  );
  assert.deepEqual(
    Array.from(new Uint8Array(excelBufferToArrayBuffer(new DataView(new Uint8Array([7, 8]).buffer)))),
    [7, 8],
  );

  for (const invalid of ["nope", null, undefined, 42, {}]) {
    assert.throws(
      () => excelBufferToArrayBuffer(invalid),
      (error) => error instanceof TypeError && /tidak dikenali/.test(error.message),
      `expected TypeError for ${String(invalid)}`,
    );
  }
});

test("buildRabExcelHeader: empty vs partial vs full CompanyProfile layouts", () => {
  const detail = makeDetail([], {
    number: "RAB-1",
    projectName: "P",
    client: "K",
    location: "L",
    date: "2026-01-01",
    createdAt: "2026-01-01T00:00:00Z",
  });

  const indicesOf = (layout) => ({
    nameRow: layout.nameRow,
    contactRow: layout.contactRow,
    projectRow: layout.projectRow,
    clientRow: layout.clientRow,
    locationRow: layout.locationRow,
    headerRow: layout.headerRow,
    firstTableRow: layout.firstTableRow,
  });

  // Empty profile: no name/contact rows at all (header starts two rows earlier).
  const empty = buildRabExcelHeader(detail, EMPTY_PROFILE);
  assert.deepEqual(indicesOf(empty), {
    nameRow: null,
    contactRow: null,
    projectRow: 3,
    clientRow: 4,
    locationRow: 5,
    headerRow: 7,
    firstTableRow: 8,
  });
  assert.deepEqual(empty.rows, [
    ["RENCANA ANGGARAN BIAYA"],
    [],
    ["Proyek", "P", "", "No. Dokumen", "RAB-1"],
    ["Klien", "K", "", "Tanggal", "1 Jan 2026"],
    ["Lokasi", "L"],
    [],
    ["No", "Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan (Rp)", "Jumlah Harga (Rp)"],
  ]);

  // Name only.
  const nameOnly = buildRabExcelHeader(detail, { ...EMPTY_PROFILE, name: "PT X" });
  assert.deepEqual(indicesOf(nameOnly), {
    nameRow: 2,
    contactRow: null,
    projectRow: 4,
    clientRow: 5,
    locationRow: 6,
    headerRow: 8,
    firstTableRow: 9,
  });
  assert.deepEqual(nameOnly.rows[1], ["PT X"]);

  // Phone only / email only: single-value contact line without dangling separator.
  const phoneOnly = buildRabExcelHeader(detail, { ...EMPTY_PROFILE, phone: "0812" });
  assert.equal(phoneOnly.nameRow, null);
  assert.equal(phoneOnly.contactRow, 2);
  assert.deepEqual(phoneOnly.rows[1], ["0812"]);
  assert.equal(phoneOnly.headerRow, 8);

  const emailOnly = buildRabExcelHeader(detail, { ...EMPTY_PROFILE, email: "a@b.co" });
  assert.equal(emailOnly.nameRow, null);
  assert.equal(emailOnly.contactRow, 2);
  assert.deepEqual(emailOnly.rows[1], ["a@b.co"]);

  // Full profile.
  const full = buildRabExcelHeader(detail, FULL_PROFILE);
  assert.deepEqual(indicesOf(full), {
    nameRow: 2,
    contactRow: 3,
    projectRow: 5,
    clientRow: 6,
    locationRow: 7,
    headerRow: 9,
    firstTableRow: 10,
  });
  assert.deepEqual(full.rows[2], ["0812  ·  a@b.co"]);

  // Whitespace-only identity fields behave exactly like the empty profile.
  const whitespace = buildRabExcelHeader(detail, { ...EMPTY_PROFILE, name: "   ", phone: "  " });
  assert.deepEqual(indicesOf(whitespace), indicesOf(empty));
});

test("buildRabExcelHeader: empty client/location fall back to em dash; values sanitized", () => {
  const detail = makeDetail([], {
    projectName: "=evil-project",
    number: "+num",
    client: "",
    location: "",
    date: "2026-01-01",
    createdAt: "2026-01-01T00:00:00Z",
  });
  const layout = buildRabExcelHeader(detail, EMPTY_PROFILE);
  const rowAt = (oneBasedRow) => layout.rows[oneBasedRow - 1];

  assert.equal(rowAt(layout.projectRow)[1], "'=evil-project");
  assert.equal(rowAt(layout.projectRow)[4], "'+num");
  assert.equal(rowAt(layout.clientRow)[1], "—");
  assert.equal(rowAt(layout.locationRow)[1], "—");
});
