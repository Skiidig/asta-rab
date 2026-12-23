#!/usr/bin/env node
/**
 * Wave 2 marathon suite — import/export pipeline hardening.
 *
 * Covers:
 *  - automatic detail-sheet selection when re-importing exported workbooks
 *  - header continuation detection without swallowing short data/heading rows
 *  - structural heading recognition (description-only cells, merged labels,
 *    summary-driven levels) preserving hierarchy on export -> re-import
 *  - formula-injection neutrality on export and literal preservation on import
 *  - export parity (Excel cached results + PDF data model) at 500/1500 rows
 *
 * Run: node --test scripts/marathon-import-export-hardening.test.mjs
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
const ExcelJS = rootRequire(path.join(repoRoot, "node_modules/exceljs"));

function createLoader(mocks = {}) {
  const cache = new Map();
  function resolveLocal(specifier, fromDir) {
    let base = null;
    if (specifier.startsWith("@/")) base = path.join(repoRoot, "src", specifier.slice(2));
    else if (specifier.startsWith("./") || specifier.startsWith("../")) {
      base = path.resolve(fromDir, specifier);
    }
    if (!base) return null;
    const candidates = [
      `${base}.ts`,
      `${base}.tsx`,
      path.join(base, "index.ts"),
      path.join(base, "index.tsx"),
    ];
    for (const candidate of candidates) {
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
    new Function("require", "module", "exports", outputText)(
      localRequire,
      mod,
      mod.exports,
    );
    return mod.exports;
  }
  return (relative) => load(path.join(repoRoot, "src", relative));
}

const load = createLoader();
const excelImport = load("lib/excel-import.ts");
const rabExcel = load("lib/rab-excel.ts");
const rabPdf = load("lib/rab-pdf.ts");
const calc = load("lib/rab-calc.ts");

function toBytes(output) {
  if (output instanceof ArrayBuffer) return new Uint8Array(output);
  if (ArrayBuffer.isView(output)) {
    return new Uint8Array(output.buffer, output.byteOffset, output.byteLength);
  }
  return new Uint8Array(output);
}

async function workbookFile(workbook, name = "test.xlsx") {
  const bytes = toBytes(await workbook.xlsx.writeBuffer());
  const arrayBuffer = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  );
  return {
    name,
    size: bytes.byteLength,
    async arrayBuffer() {
      return arrayBuffer.slice(0);
    },
  };
}

async function bufferFile(buffer, name = "RAB_test.xlsx") {
  return {
    name,
    size: buffer.byteLength,
    async arrayBuffer() {
      return buffer.slice(0);
    },
  };
}

function makeItem(id, overrides = {}) {
  return {
    id,
    description: `Pekerjaan ${id}`,
    volume: 1,
    unit: "m2",
    unitPrice: 1000,
    ...overrides,
  };
}

function makeDetail(items, overrides = {}) {
  return {
    id: "rab-w2",
    number: "RAB-2026-W2",
    title: "RAB W2",
    projectId: "proj-1",
    projectName: "Proyek W2",
    client: "Klien W2",
    location: "Lokasi W2",
    date: "2026-12-23",
    createdAt: "2026-12-23T00:00:00.000Z",
    total: calc.calculateRabTotal(items),
    itemCount: items.length,
    items,
    ...overrides,
  };
}

const RAB_HEADER = ["No", "Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan", "Jumlah Harga"];

function planFor(matrix, headerIndex = 0) {
  const mapping = excelImport.mapColumns(excelImport.resolveHeader(matrix, headerIndex).labels);
  return { mapping, plan: excelImport.classifyImportMatrix(matrix, mapping, headerIndex) };
}

/* -------------------------------------------------------------------------- */
/*  1. Default sheet selection for exported workbooks                         */
/* -------------------------------------------------------------------------- */

test("selectInitialSheet picks the detail sheet instead of the first (Rekapitulasi) sheet", async () => {
  const detail = makeDetail([
    makeItem("a", { description: "Beton K-250", volume: 1.234, unit: "m3", unitPrice: 1_000_000 }),
    makeItem("b", { description: "Plesteran", volume: 15, unit: "m2", unitPrice: 25_000 }),
  ]);
  const buffer = await rabExcel.rabExcelBuffer(detail);
  const parsed = await excelImport.parseWorkbookFile(await bufferFile(buffer));

  assert.deepEqual(parsed.sheetNames, ["Rekapitulasi", "RAB"]);
  assert.equal(typeof excelImport.selectInitialSheet, "function");
  const selected = excelImport.selectInitialSheet(parsed);
  assert.equal(selected.sheetName, "RAB");
  assert.equal(
    selected.headerIndex,
    excelImport.detectHeaderRow(parsed.sheets.RAB),
  );
  const mapping = excelImport.mapColumns(
    excelImport.resolveHeader(parsed.sheets.RAB, selected.headerIndex).labels,
  );
  assert.notEqual(mapping.description, null);
  assert.notEqual(mapping.volume, null);
  assert.notEqual(mapping.unitPrice, null);
});

test("selectInitialSheet keeps the first sheet when it is already a valid detail sheet and falls back safely", () => {
  const valid = {
    sheetNames: ["Detail", "Catatan"],
    sheets: {
      Detail: [
        ["Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan"],
        ["Galian", 2, "m3", 100_000],
      ],
      Catatan: [["Terima kasih"]],
    },
  };
  const selected = excelImport.selectInitialSheet(valid);
  assert.equal(selected.sheetName, "Detail");
  assert.equal(selected.headerIndex, 0);

  const noValid = {
    sheetNames: ["Sampul", "Catatan"],
    sheets: { Sampul: [["Dokumen"]], Catatan: [["Terima kasih"]] },
  };
  const fallback = excelImport.selectInitialSheet(noValid);
  assert.equal(fallback.sheetName, "Sampul");
  assert.equal(fallback.headerIndex, 0);
});

/* -------------------------------------------------------------------------- */
/*  2. Header continuation vs short data rows / headings                      */
/* -------------------------------------------------------------------------- */

test("resolveHeader no longer swallows a short data row as header continuation", () => {
  const matrix = [
    ["Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan"],
    ["", 1, "m2", 1000],
    ["Item Valid", 1, "m2", 1000],
  ];
  const resolved = excelImport.resolveHeader(matrix, 0);
  assert.equal(resolved.usesSecondRow, false);
  const { plan } = planFor(matrix);
  assert.deepEqual(
    plan.problems.map((problem) => problem.rowNumber),
    [2],
  );
  assert.ok(plan.problems[0].reasons.includes("Uraian pekerjaan kosong"));
  assert.deepEqual(
    plan.items.map((item) => item.description),
    ["Item Valid"],
  );
});

test("resolveHeader still recognizes genuine two-row headers", () => {
  const matrix = [
    RAB_HEADER,
    ["", "", "", "", "(Rp)", "(Rp)"],
    [1, "Galian tanah", 2, "m3", 100_000, 200_000],
  ];
  const resolved = excelImport.resolveHeader(matrix, 0);
  assert.equal(resolved.usesSecondRow, true);
  const mapping = excelImport.mapColumns(resolved.labels);
  assert.notEqual(mapping.description, null);
  assert.notEqual(mapping.volume, null);
  assert.notEqual(mapping.unit, null);
  assert.notEqual(mapping.unitPrice, null);
  assert.notEqual(mapping.amount, null);
  const plan = excelImport.classifyImportMatrix(matrix, mapping, 0);
  assert.equal(plan.items.length, 1);
  assert.equal(plan.items[0].description, "Galian tanah");
  assert.equal(plan.items[0].volume, 2);
  assert.equal(plan.items[0].unitPrice, 100_000);
});

test("short group heading after the header is not swallowed as a header continuation", () => {
  const matrix = [
    ["No", "Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan", "Jumlah Harga"],
    ["Pondasi"],
    [1, "Galian tanah", 2, "m3", 100_000, 200_000],
    ["Total Pondasi"],
    ["Beton"],
    [2, "Beton K-250", 1, "m3", 1_000_000, 1_000_000],
    ["Total Beton"],
    ["", "GRAND TOTAL", "", "", "", 1_200_000],
  ];
  const resolved = excelImport.resolveHeader(matrix, 0);
  assert.equal(resolved.usesSecondRow, false);
  const { plan } = planFor(matrix);
  assert.equal(plan.rows.find((row) => row.rowNumber === 2)?.kind, "group");
  assert.equal(plan.rows.find((row) => row.rowNumber === 5)?.kind, "group");
  assert.equal(plan.items.length, 2);
  assert.equal(plan.items[0].groupName, "Pondasi");
  assert.equal(plan.items[1].groupName, "Beton");
});

/* -------------------------------------------------------------------------- */
/*  3. Structural headings without a code column                              */
/* -------------------------------------------------------------------------- */

test("classification recognizes description-only structural headings (group/subgroup/item_group)", () => {
  const matrix = [
    ["Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan"],
    ["I PEKERJAAN PERSIAPAN"],
    ["Pembersihan lahan", 100, "m2", 15_000],
    ["A. PEKERJAAN TANAH"],
    ["Galian tanah", 12.5, "m3", 85_000],
    ["A.1 Pekerjaan Galian"],
    ["Galian pondasi", 10, "m3", 120_000],
    ["II PEKERJAAN STRUKTUR"],
    ["Pondasi batu kali", 8.25, "m3", 550_000],
  ];
  const { mapping, plan } = planFor(matrix);
  assert.equal(mapping.description, 0);
  assert.equal(plan.rows.find((row) => row.rowNumber === 2)?.kind, "group");
  assert.equal(plan.rows.find((row) => row.rowNumber === 4)?.kind, "subgroup");
  assert.equal(plan.rows.find((row) => row.rowNumber === 6)?.kind, "item_group");
  assert.equal(plan.rows.find((row) => row.rowNumber === 8)?.kind, "group");

  const [pembersihan, galian, galianPondasi, pondasi] = plan.items;
  assert.equal(pembersihan.groupName, "I PEKERJAAN PERSIAPAN");
  assert.equal(pembersihan.subgroupName, null);
  assert.equal(galian.groupName, "I PEKERJAAN PERSIAPAN");
  assert.equal(galian.subgroupName, "A. PEKERJAAN TANAH");
  assert.equal(galian.itemGroupName, null);
  assert.equal(galianPondasi.itemGroupName, "A.1 Pekerjaan Galian");
  assert.equal(pondasi.groupName, "II PEKERJAAN STRUKTUR");
  assert.equal(pondasi.subgroupName, null);
  assert.equal(pondasi.itemGroupName, null);
});

test("plain merged heading rows resolve their level from exported summary rows", () => {
  const matrix = [
    RAB_HEADER,
    ["Pondasi"],
    [1, "Galian tanah", 2, "m3", 100_000, 200_000],
    ["Total Pondasi"],
    ["Atap"],
    [2, "Rangka atap", 10, "m2", 150_000, 1_500_000],
    ["Total Atap"],
  ];
  const { plan } = planFor(matrix);
  assert.equal(plan.rows.find((row) => row.rowNumber === 2)?.kind, "group");
  assert.equal(plan.rows.find((row) => row.rowNumber === 5)?.kind, "group");
  assert.equal(plan.items[0].groupName, "Pondasi");
  assert.equal(plan.items[1].groupName, "Atap");
});

/* -------------------------------------------------------------------------- */
/*  4. Export -> re-import round-trip keeps hierarchy and values              */
/* -------------------------------------------------------------------------- */

test("exported workbook re-imports with identical items, hierarchy, units, volumes, prices, and total", async () => {
  const items = [
    { id: "1", description: "Pembersihan lahan", volume: 100, unit: "m2", unitPrice: 15_000, groupName: "I PEKERJAAN PERSIAPAN", sortOrder: 2 },
    { id: "2", description: "Galian tanah", volume: 12.5, unit: "m3", unitPrice: 85_000, groupName: "I PEKERJAAN PERSIAPAN", subgroupName: "A. PEKERJAAN TANAH", sortOrder: 3 },
    { id: "3", description: "Galian pondasi", volume: 10, unit: "m3", unitPrice: 120_000, groupName: "I PEKERJAAN PERSIAPAN", subgroupName: "A. PEKERJAAN TANAH", itemGroupName: "A.1 Pekerjaan Galian", sortOrder: 4 },
    { id: "4", description: "Urugan kembali", volume: 4.5, unit: "m3", unitPrice: 45_000, groupName: "I PEKERJAAN PERSIAPAN", subgroupName: "A. PEKERJAAN TANAH", sortOrder: 5 },
    { id: "5", description: "Pondasi batu kali", volume: 8.25, unit: "m3", unitPrice: 550_000, groupName: "II PEKERJAAN STRUKTUR", sortOrder: 6 },
    { id: "6", description: "Item tanpa kelompok", volume: 2, unit: "unit", unitPrice: 1_000, sortOrder: 7 },
    { id: "7", description: "Item kelompok berulang", volume: 1, unit: "ls", unitPrice: 2_500, groupName: "I PEKERJAAN PERSIAPAN", sortOrder: 8 },
    { id: "8", description: "Satuan kustom", volume: 3.125, unit: "m'", unitPrice: 9_999.5, sortOrder: 9 },
  ];
  const detail = makeDetail(items);
  const buffer = await rabExcel.rabExcelBuffer(detail);
  const parsed = await excelImport.parseWorkbookFile(await bufferFile(buffer));
  const selection = excelImport.selectInitialSheet(parsed);
  assert.equal(selection.sheetName, "RAB");
  const matrix = parsed.sheets[selection.sheetName];
  const mapping = excelImport.mapColumns(
    excelImport.resolveHeader(matrix, selection.headerIndex).labels,
  );
  const plan = excelImport.classifyImportMatrix(matrix, mapping, selection.headerIndex);

  assert.equal(plan.problems.length, 0, JSON.stringify(plan.problems));
  assert.equal(plan.items.length, items.length);
  assert.equal(plan.total, calc.calculateRabTotal(items));

  const imported = plan.items.map((row) => ({
    description: row.description,
    volume: row.volume,
    unit: row.unit,
    unitPrice: row.unitPrice,
    groupName: row.groupName,
    subgroupName: row.subgroupName,
    itemGroupName: row.itemGroupName,
  }));
  const expected = items.map((item) => ({
    description: item.description,
    volume: item.volume,
    unit: item.unit,
    unitPrice: item.unitPrice,
    groupName: item.groupName ?? null,
    subgroupName: item.subgroupName ?? null,
    itemGroupName: item.itemGroupName ?? null,
  }));
  assert.deepEqual(imported, expected);
});

/* -------------------------------------------------------------------------- */
/*  6. Large multi-section exports (500 & 1,500 rows) — parity & pagination    */
/* -------------------------------------------------------------------------- */

function makeLargeDetail(rowCount, ppnRate = 11.5) {
  const units = ["m2", "m3", "m", "kg", "unit", "ls", "titik", "set", "bh"];
  const groupCount = 15;
  const items = [];
  for (let index = 0; index < rowCount; index += 1) {
    const groupIndex = Math.floor((index * groupCount) / rowCount);
    const subgroupIndex = Math.floor((index * groupCount * 3) / rowCount) % 3;
    items.push({
      id: `large-${index}`,
      description: `Pekerjaan contoh nomor ${index} dengan uraian cukup panjang untuk menguji pembungkusan teks pada ekspor`,
      volume: Number((1 + (index % 137) + (index % 7) / 8).toFixed(6)),
      unit: units[index % units.length],
      unitPrice: Number(((index % 2 ? 12_500.5 : 987_654.25) + index * 13.33).toFixed(2)),
      groupName: `Kelompok ${String.fromCharCode(65 + groupIndex)} Pekerjaan`,
      subgroupName: `Subkelompok ${groupIndex}-${subgroupIndex}`,
      itemGroupName: index % 5 === 0 ? `Kelompok Item ${index}` : undefined,
      sortOrder: index + 2,
    });
  }
  return {
    id: "large-doc",
    number: "RAB-2026-LARGE",
    title: "RAB Besar",
    projectId: "proj-large",
    projectName: "Proyek Besar",
    client: "Klien Besar",
    location: "Lokasi Besar",
    date: "2026-12-23",
    createdAt: "2026-12-23T00:00:00.000Z",
    ppnEnabled: true,
    ppnRate,
    items,
    itemCount: items.length,
    total: calc.calculateRabTotal(items),
  };
}

async function loadWorkbookFromBuffer(buffer) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(Buffer.from(toBytes(buffer)));
  return workbook;
}

function findSummaryCells(workbook) {
  const sheet = workbook.worksheets.find((entry) => entry.name === "Rekapitulasi");
  assert.ok(sheet, "Rekapitulasi sheet missing");
  const found = {};
  for (let rowIndex = 1; rowIndex <= sheet.rowCount; rowIndex += 1) {
    const label = sheet.getCell(rowIndex, 1).value;
    if (typeof label !== "string") continue;
    if (label === "SUBTOTAL") found.subtotal = sheet.getCell(rowIndex, 3).value;
    if (label.startsWith("PPN (")) found.ppn = sheet.getCell(rowIndex, 3).value;
    if (label === "GRAND TOTAL") found.grand = sheet.getCell(rowIndex, 3).value;
  }
  return found;
}

test("500-row and 1,500-row multi-section exports keep exact formulas, cached totals, and PDF pagination", async () => {
  for (const rowCount of [500, 1500]) {
    const detail = makeLargeDetail(rowCount, rowCount === 500 ? 11.5 : 12);
    const totals = calc.calculateRabTotals(detail.items, {
      ppnEnabled: true,
      ppnRate: detail.ppnRate,
    });

    const buffer = await rabExcel.rabExcelBuffer(detail);
    const workbook = await loadWorkbookFromBuffer(buffer);
    const summary = findSummaryCells(workbook);

    assert.ok(summary.subtotal && typeof summary.subtotal === "object", "SUBTOTAL formula missing");
    assert.ok(summary.ppn && typeof summary.ppn === "object", "PPN formula missing");
    assert.ok(summary.grand && typeof summary.grand === "object", "GRAND TOTAL formula missing");
    assert.match(summary.subtotal.formula, /^SUM\(/);
    assert.match(summary.ppn.formula, /^ROUND\(/);
    assert.match(summary.grand.formula, /^C\d+\+C\d+$/);
    assert.equal(summary.subtotal.result, totals.subtotal);
    assert.equal(summary.ppn.result, totals.ppnAmount);
    assert.equal(summary.grand.result, totals.grandTotal);

    // No NaN/Infinity/error strings in any cell of the workbook.
    for (const sheet of workbook.worksheets) {
      sheet.eachRow({ includeEmpty: false }, (row) => {
        row.eachCell({ includeEmpty: false }, (cell) => {
          const value = cell.value;
          if (typeof value === "number") {
            assert.ok(Number.isFinite(value), `${sheet.name}!${cell.address} non-finite`);
          } else if (typeof value === "string") {
            assert.ok(
              !/#REF!|#DIV\/0!|#VALUE!|NaN|Infinity/.test(value),
              `${sheet.name}!${cell.address} error text: ${value}`,
            );
          } else if (value && typeof value === "object" && "result" in value) {
            if (typeof value.result === "number") {
              assert.ok(Number.isFinite(value.result), `${sheet.name}!${cell.address} result non-finite`);
            } else if (typeof value.result === "string") {
              assert.ok(
                !/#REF!|#DIV\/0!|#VALUE!|NaN|Infinity/.test(value.result),
                `${sheet.name}!${cell.address} result error text`,
              );
            }
          }
        });
      });
    }

    // All rowCount items made it to the RAB sheet (detail rows contain a
    // numeric volume and unit price; formulas live only in the amount col).
    const rabSheet = workbook.worksheets.find((entry) => entry.name === "RAB");
    let numericAmountCells = 0;
    rabSheet.eachRow({ includeEmpty: false }, (row) => {
      const amount = row.getCell(6).value;
      if (
        typeof amount === "number" ||
        (amount && typeof amount === "object" && "formula" in amount)
      ) {
        numericAmountCells += 1;
      }
    });
    assert.ok(
      numericAmountCells >= rowCount,
      `expected >= ${rowCount} amount cells, got ${numericAmountCells}`,
    );

    // PDF data model and real PDF build handle the same large document.
    const pdfData = rabPdf.buildRabPdfData(detail);
    assert.equal(pdfData.itemCount, rowCount);
    assert.equal(pdfData.total, totals.grandTotal);
    assert.equal(pdfData.subtotal, totals.subtotal);
    assert.equal(pdfData.ppnAmount, totals.ppnAmount);
    assert.equal(pdfData.grandTotal, totals.grandTotal);
    assert.equal(pdfData.groupTotals.length, 15);
    assert.ok(pdfData.rows.length > rowCount);

    const pdfDoc = await rabPdf.buildRabPdf(detail, { compress: false });
    assert.ok(pdfDoc.getNumberOfPages() > 10, "large PDF must paginate");
    const pdfBytes = pdfDoc.output("arraybuffer");
    assert.ok(pdfBytes.byteLength > 100_000, "large PDF unexpectedly tiny");
  }
});

test("large export re-import caps at 1000 items via the truncation guard without errors", async () => {
  const detail = makeLargeDetail(1500, 11);
  const buffer = await rabExcel.rabExcelBuffer(detail);
  const parsed = await excelImport.parseWorkbookFile(await bufferFile(buffer));
  const selection = excelImport.selectInitialSheet(parsed);
  assert.equal(selection.sheetName, "RAB");
  const matrix = parsed.sheets[selection.sheetName];
  const mapping = excelImport.mapColumns(
    excelImport.resolveHeader(matrix, selection.headerIndex).labels,
  );
  const plan = excelImport.classifyImportMatrix(matrix, mapping, selection.headerIndex);
  assert.equal(plan.truncated, true);
  assert.equal(plan.items.length, 1000);
  assert.equal(plan.problems.length, 0);
  assert.equal(plan.total, calc.calculateRabTotal(plan.items));
});

test("import side: hostile/malformed workbook payloads fail cleanly or classify safely", async () => {
  // Empty workbook (no sheets) — parse must not hang; sheets empty.
  const emptyWorkbook = new ExcelJS.Workbook();
  const emptyBuffer = await emptyWorkbook.xlsx.writeBuffer();
  const emptyFile = await bufferFile(emptyBuffer, "empty.xlsx");
  await assert.rejects(
    () => excelImport.parseWorkbookFile(emptyFile),
    /tidak memiliki sheet|kosong|tidak dikenali/i,
  );

  // Workbook with an empty sheet and an absurd title row / missing required
  // columns: selection prefers the first sheet and mapping stays incomplete.
  const noColumns = new ExcelJS.Workbook();
  const sheet = noColumns.addWorksheet("Data");
  sheet.addRow(["Judul " + "X".repeat(600)]);
  sheet.addRow(["Uraian Pekerjaan", "Satuan"]);
  sheet.addRow(["Galian", "m3"]);
  const parsed = await excelImport.parseWorkbookFile(
    await workbookFile(noColumns, "wrong-columns.xlsx"),
  );
  const selection = excelImport.selectInitialSheet(parsed);
  assert.equal(selection.sheetName, "Data");
  const matrix = parsed.sheets.Data;
  const mapping = excelImport.mapColumns(excelImport.resolveHeader(matrix, selection.headerIndex).labels);
  assert.equal(mapping.volume, null);
  assert.equal(mapping.unitPrice, null);

  // Scientific notation, negative quantities, currency prefixes, and Unicode
  // strings are handled without NaN/Infinity leaking into totals.
  const hostile = [
    ["Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan"],
    ["Satuan ilmiah", "1e3", "m2", "2,5e4"],
    ["Kuantitas negatif", -4, "m3", 100000],
    ["Awalan mata uang", "Rp 1.250,5", "m2", "IDR 99.900"],
    ["Unicode 🚧", 2, "m2", 3000],
    ["NaN teks", "NaN", "m2", 4000],
    ["Infinity teks", "Infinity", "m2", 5000],
    ["Kosong", "", "", ""],
  ];
  const plan = planFor(hostile);
  const descriptions = plan.plan.items.map((item) => item.description);
  assert.deepEqual(descriptions, ["Unicode 🚧"]);
  // Scientific notation, negative quantities, ambiguous currency-prefixed
  // text, NaN & Infinity strings are rejected as visible problems instead of
  // imported with corrupted/NaN values.
  assert.deepEqual(
    plan.plan.problems.map((problem) => problem.rowNumber),
    [2, 3, 4, 6, 7],
  );
  assert.ok(plan.plan.problems[0].reasons.some((reason) => reason.includes("bukan angka")));
  assert.ok(plan.plan.problems[1].reasons.some((reason) => reason.includes("negatif")));
  assert.ok(plan.plan.problems[2].reasons.some((reason) => reason.includes("ambigu")));
  assert.equal(plan.plan.total, 6000);
  for (const item of plan.plan.items) {
    assert.ok(Number.isFinite(item.volume ?? 0));
    assert.ok(Number.isFinite(item.unitPrice ?? 0));
    assert.ok(Number.isFinite(item.amount ?? 0));
  }
  assert.ok(Number.isFinite(plan.plan.total));
});

/* -------------------------------------------------------------------------- */
/*  5. Formula injection neutrality on export + literal preservation on import */
/* -------------------------------------------------------------------------- */

test("export neutralizes formula-trigger text while import keeps dangerous strings as plain text", async () => {
  const detail = makeDetail([
    makeItem("f1", { description: "=SUM(A1:A2)", volume: 1, unit: "+m2", unitPrice: 1000, groupName: "@Kelompok" }),
    makeItem("f2", { description: "-pengurangan", volume: 2, unit: "\tm", unitPrice: 2000 }),
    makeItem("f3", { description: "teks biasa & unicode ✓", volume: 3, unit: "m2", unitPrice: 3000 }),
  ]);
  const buffer = await rabExcel.rabExcelBuffer(detail);
  const parsed = await excelImport.parseWorkbookFile(await bufferFile(buffer));
  const sheet = parsed.sheets.RAB;
  const flatText = sheet.flat().filter((cell) => typeof cell === "string");
  for (const trigger of ["=SUM(A1:A2)", "+m2", "@Kelompok", "-pengurangan"]) {
    assert.equal(
      flatText.some((cell) => cell === trigger),
      false,
      `unneutralized exported cell ${trigger}`,
    );
  }
  assert.ok(flatText.some((cell) => cell === "'=SUM(A1:A2)"));
  assert.ok(flatText.some((cell) => cell === "'+m2"));
  assert.ok(flatText.some((cell) => cell === "'@Kelompok"));
  assert.ok(flatText.some((cell) => cell === "'-pengurangan"));
  assert.ok(flatText.some((cell) => cell.includes("unicode ✓")));

  // Import side: literal formula-like text from an arbitrary workbook stays
  // text; numeric negatives are still rejected rather than imported.
  const workbook = new ExcelJS.Workbook();
  const worksheet = workbook.addWorksheet("RAB");
  worksheet.addRow(["Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan"]);
  worksheet.addRow(["=SUM(A1:A2)", 1, "m2", 1000]);
  worksheet.addRow(["+cmd|' /C calc'!A0", 2, "m2", 2000]);
  worksheet.addRow(["@SUM(1,2)", 3, "m2", 3000]);
  worksheet.addRow(["\tleading tab", 4, "m2", 4000]);
  worksheet.addRow(["\rleading cr", 5, "m2", 5000]);
  worksheet.addRow(["Negatif numerik", -1, "m2", 6000]);
  const imported = await excelImport.parseWorkbookFile(await workbookFile(workbook, "formula.xlsx"));
  const matrix = imported.sheets.RAB;
  const mapping = excelImport.mapColumns(excelImport.resolveHeader(matrix, 0).labels);
  const plan = excelImport.classifyImportMatrix(matrix, mapping, 0);
  assert.deepEqual(
    plan.items.map((item) => item.description),
    ["=SUM(A1:A2)", "+cmd|' /C calc'!A0", "@SUM(1,2)", "leading tab", "leading cr"],
  );
  // Control characters inside the text remain intact (only outer whitespace
  // is trimmed by the importer's normal field normalization).
  const workbook2 = new ExcelJS.Workbook();
  const sheet2 = workbook2.addWorksheet("RAB");
  sheet2.addRow(["Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan"]);
  sheet2.addRow(["baris\tdengan\ttab\ndan\nnewline", 1, "m2", 1000]);
  const parsed2 = await excelImport.parseWorkbookFile(await workbookFile(workbook2, "ctrl.xlsx"));
  const mapping2 = excelImport.mapColumns(
    excelImport.resolveHeader(parsed2.sheets.RAB, 0).labels,
  );
  const plan2 = excelImport.classifyImportMatrix(parsed2.sheets.RAB, mapping2, 0);
  assert.equal(plan2.items[0].description, "baris\tdengan\ttab\ndan\nnewline");
  assert.deepEqual(
    plan.problems.map((row) => row.rowNumber),
    [7],
  );
});
