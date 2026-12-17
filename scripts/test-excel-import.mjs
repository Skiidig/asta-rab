#!/usr/bin/env node
/**
 * Deterministic regression tests for the Excel import pipeline.
 *
 * Run:
 *   node --test scripts/test-excel-import.mjs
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

// Transpile TypeScript modules on the fly using the installed `typescript` package
// so the test suite does not depend on Node 22.15+ `registerHooks` or native TS stripping.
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

const excelImport = loadTsModule(path.join(repoRoot, "src/lib/excel-import.ts"));
const rabExcel = loadTsModule(path.join(repoRoot, "src/lib/rab-excel.ts"));

const {
  classifyImportMatrix,
  detectHeaderRow,
  evaluateImportGuard,
  fallbackMergedLabel,
  hasSubtotalWarning,
  inspectSpreadsheetNumber,
  isUnreadableSubtotalCheck,
  mapColumns,
  numberFormatForField,
  parseSpreadsheetNumber,
  parseWorkbookFile,
  resolveHeader,
  resolveNumberFormatConfig,
} = excelImport;

const { buildRabWorkbook } = rabExcel;

function worksheetByName(workbook, name) {
  const sheet = workbook.worksheets.find((worksheet) => worksheet.name === name);
  assert.ok(sheet, `expected worksheet "${name}"`);
  return sheet;
}

function addSheet(workbook, name, rows) {
  const worksheet = workbook.addWorksheet(name);
  rows.forEach((row, rowIndex) => {
    row.forEach((value, columnIndex) => {
      if (value === null || value === undefined || value === "") return;
      worksheet.getCell(rowIndex + 1, columnIndex + 1).value = value;
    });
  });
  return worksheet;
}

function excelOutputToBytes(output) {
  if (output instanceof ArrayBuffer) return new Uint8Array(output);
  if (ArrayBuffer.isView(output)) {
    return new Uint8Array(output.buffer, output.byteOffset, output.byteLength);
  }
  return new Uint8Array(output);
}

async function writeWorkbookBytes(workbook) {
  return excelOutputToBytes(await workbook.xlsx.writeBuffer());
}

async function makeMockExcelFile(workbook, name = "test.xlsx") {
  const bytes = await writeWorkbookBytes(workbook);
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

test("numeric parsing policy: Excel numeric cells are independent of text locale mode", () => {
  for (const mode of ["auto", "id-ID", "en-US"]) {
    assert.deepEqual(inspectSpreadsheetNumber(1.234, mode), {
      status: "ok",
      value: 1.234,
      raw: "1.234",
    });
    assert.deepEqual(inspectSpreadsheetNumber(1234, mode), {
      status: "ok",
      value: 1234,
      raw: "1234",
    });
    assert.deepEqual(inspectSpreadsheetNumber(0, mode), {
      status: "ok",
      value: 0,
      raw: "0",
    });
    assert.deepEqual(inspectSpreadsheetNumber(-0, mode), {
      status: "ok",
      value: 0,
      raw: "0",
    });
    assert.equal(inspectSpreadsheetNumber(-5, mode).status, "negative");
    assert.equal(inspectSpreadsheetNumber(Number.NaN, mode).status, "invalid");
    assert.equal(inspectSpreadsheetNumber(Number.POSITIVE_INFINITY, mode).status, "invalid");
  }
});

test("numeric parsing policy: ambiguous 3-digit single separators are rejected in auto and resolved explicitly by locale", () => {
  for (const ambiguous of ["1,234", "1.234", "150.000", "150,000", "Rp 1.234", "Rp 150.000"]) {
    const inspected = inspectSpreadsheetNumber(ambiguous, "auto");
    assert.equal(inspected.status, "ambiguous", `expected "${ambiguous}" to be ambiguous in auto mode`);
    assert.equal(inspected.value, null);
    assert.equal(parseSpreadsheetNumber(ambiguous, "auto"), null);
  }

  // Explicit Indonesian mode: "." = thousands, "," = decimal.
  assert.equal(parseSpreadsheetNumber("1,234", "id-ID"), 1.234);
  assert.equal(parseSpreadsheetNumber("1.234", "id-ID"), 1234);
  assert.equal(parseSpreadsheetNumber("150.000", "id-ID"), 150000);
  assert.equal(parseSpreadsheetNumber("150,000", "id-ID"), 150);
  assert.equal(parseSpreadsheetNumber("Rp 1.234", "id-ID"), 1234);
  assert.equal(parseSpreadsheetNumber("Rp 150.000", "id-ID"), 150000);

  // Explicit International mode: "," = thousands, "." = decimal.
  assert.equal(parseSpreadsheetNumber("1,234", "en-US"), 1234);
  assert.equal(parseSpreadsheetNumber("1.234", "en-US"), 1.234);
  assert.equal(parseSpreadsheetNumber("150.000", "en-US"), 150);
  assert.equal(parseSpreadsheetNumber("150,000", "en-US"), 150000);
  assert.equal(parseSpreadsheetNumber("Rp 1.234", "en-US"), 1.234);
});

test("numeric parsing policy: unambiguous mixed, multi-group, decimal, and Indonesian trailing dash formats", () => {
  // Mixed thousands + decimal.
  assert.equal(parseSpreadsheetNumber("1.234,56", "auto"), 1234.56);
  assert.equal(parseSpreadsheetNumber("1.234,56", "id-ID"), 1234.56);
  assert.equal(inspectSpreadsheetNumber("1.234,56", "en-US").status, "invalid");

  assert.equal(parseSpreadsheetNumber("1,234.56", "auto"), 1234.56);
  assert.equal(parseSpreadsheetNumber("1,234.56", "en-US"), 1234.56);
  assert.equal(inspectSpreadsheetNumber("1,234.56", "id-ID").status, "invalid");

  // Multi-group thousands (regression: "1,234,567" previously parsed as 1234.567).
  assert.equal(parseSpreadsheetNumber("1.234.567", "auto"), 1234567);
  assert.equal(parseSpreadsheetNumber("1.234.567", "id-ID"), 1234567);
  assert.equal(inspectSpreadsheetNumber("1.234.567", "en-US").status, "invalid");

  assert.equal(parseSpreadsheetNumber("1,234,567", "auto"), 1234567);
  assert.equal(parseSpreadsheetNumber("1,234,567", "en-US"), 1234567);
  assert.equal(inspectSpreadsheetNumber("1,234,567", "id-ID").status, "invalid");

  // Indonesian trailing currency dash ",-".
  assert.equal(parseSpreadsheetNumber("Rp 150.000,-", "auto"), 150000);
  assert.equal(parseSpreadsheetNumber("Rp 150.000,-", "id-ID"), 150000);
  assert.equal(parseSpreadsheetNumber("150.000,-", "auto"), 150000);
  assert.equal(parseSpreadsheetNumber("1.234.567,-", "auto"), 1234567);
  assert.equal(parseSpreadsheetNumber("Rp 500,-", "auto"), 500);
  assert.equal(inspectSpreadsheetNumber("Rp 150.000,-", "en-US").status, "invalid");

  // Unambiguous decimals (non-3 fractional digits, leading zero, or 4+ integer digits).
  assert.equal(parseSpreadsheetNumber("0,234", "auto"), 0.234);
  assert.equal(parseSpreadsheetNumber("0.234", "auto"), 0.234);
  assert.equal(parseSpreadsheetNumber("0,000", "auto"), 0);
  assert.equal(parseSpreadsheetNumber("0.000", "auto"), 0);
  assert.equal(parseSpreadsheetNumber("1,23", "auto"), 1.23);
  assert.equal(parseSpreadsheetNumber("1.23", "auto"), 1.23);
  assert.equal(parseSpreadsheetNumber("1,2345", "auto"), 1.2345);
  assert.equal(parseSpreadsheetNumber("1.2345", "auto"), 1.2345);
  assert.equal(parseSpreadsheetNumber("1000,234", "auto"), 1000.234);
  assert.equal(parseSpreadsheetNumber("1000.234", "auto"), 1000.234);
});

test("numeric parsing policy: empty, negative, and invalid inputs are accurately classified", () => {
  for (const empty of [null, undefined, "", "   ", "\u00a0"]) {
    assert.equal(inspectSpreadsheetNumber(empty, "auto").status, "empty");
  }

  for (const neg of [
    -1,
    "-5",
    "-1.234,56",
    "-1,234",
    "-1.234",
    "(500)",
    "(1.234,56)",
    "Rp -150.000",
    "-Rp 150.000",
    "(Rp 150.000,-)",
  ]) {
    assert.equal(
      inspectSpreadsheetNumber(neg, "auto").status,
      "negative",
      `expected "${String(neg)}" to be negative`,
    );
    assert.equal(parseSpreadsheetNumber(neg, "auto"), null);
  }

  for (const invalid of [
    true,
    false,
    "abc",
    "abc12",
    "10 m2",
    "#DIV/0!",
    "#REF!",
    "1e3",
    "-",
    "--",
    "—",
    "1.2.3",
    "1,2,3",
    "1.23,45",
    "1,23.45",
    "123.",
    ".5",
    "Rp",
    "Supply by owner",
    "(-500)",
    "--5",
  ]) {
    assert.equal(
      inspectSpreadsheetNumber(invalid, "auto").status,
      "invalid",
      `expected "${String(invalid)}" to be invalid`,
    );
    assert.equal(parseSpreadsheetNumber(invalid, "auto"), null);
  }
});

test("row classification (P0-B): invalid and ambiguous item rows stay visible as problems and never corrupt hierarchy", () => {
  const matrix = [
    ["No", "Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan", "Jumlah Harga"],
    ["I", "PEKERJAAN STRUKTUR", null, null, null, null],
    ["A.", "PEKERJAAN BETON", null, null, null, null],
    [1, "Beton Kolom (both invalid text)", "abc", "m3", "TBD", null],
    [2, "Besi Tulangan (valid after invalid text)", 10, "kg", 25000, 250000],
    [3, "Galian Tanah (both negative)", -5, "m3", -100000, null],
    [4, "Pasang Bata (valid after negative)", 20, "m2", 150000, 3000000],
    [5, "Pengecatan (invalid vol, empty price)", "N/A", "m2", "", null],
    [6, "Pintu Utama (empty vol, text price)", "", "unit", "Supply by owner", null],
    ["", "Plafon (no code, both invalid)", "abc", "m2", "xyz", null],
    [7, "Beton K-250 (ambiguous text volume)", "1,234", "m3", 1000000, 1234000],
    [8, "Keramik (missing vol and price, has unit)", "", "m2", "", null],
    [9, "Bekisting (valid at end)", 5, "m2", 100000, 500000],
  ];

  const mapping = mapColumns(resolveHeader(matrix, 0).labels);
  const plan = classifyImportMatrix(matrix, mapping, 0);

  // Only the 3 truly valid rows are imported.
  assert.deepEqual(
    plan.items.map((item) => item.rowNumber),
    [5, 7, 13],
  );

  // Hierarchy of valid items must NEVER be corrupted by preceding invalid rows.
  for (const item of plan.items) {
    assert.equal(item.groupName, "I PEKERJAAN STRUKTUR");
    assert.equal(item.subgroupName, "A. PEKERJAAN BETON");
    assert.equal(item.itemGroupName, null);
  }

  // Every single invalid/ambiguous row must appear in plan.problems (never headings/notes).
  assert.deepEqual(
    plan.problems.map((problem) => problem.rowNumber),
    [4, 6, 8, 9, 10, 11, 12],
  );
  assert.equal(plan.ambiguousNumberCount, 1);
  assert.equal(plan.counts.item_group, 0);

  // Check explicit negative and ambiguous reasons.
  const negativeProblem = plan.problems.find((p) => p.rowNumber === 6);
  assert.ok(negativeProblem?.reasons.some((r) => /negatif/i.test(r)));

  const ambiguousProblem = plan.problems.find((p) => p.rowNumber === 11);
  assert.equal(ambiguousProblem?.hasAmbiguousNumber, true);
  assert.ok(ambiguousProblem?.reasons.some((r) => /ambigu/i.test(r)));
});

test("row classification (P0-B): flat sheet without groups still reports invalid rows instead of dropping to notes", () => {
  const matrix = [
    ["Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan"],
    ["Item Valid", 2, "m2", 50000],
    ["Item Salah Tanpa Kode", "abc", "", "xyz"],
  ];

  const mapping = mapColumns(resolveHeader(matrix, 0).labels);
  const plan = classifyImportMatrix(matrix, mapping, 0);

  assert.equal(plan.items.length, 1);
  assert.deepEqual(
    plan.problems.map((p) => p.rowNumber),
    [3],
  );
  assert.equal(plan.counts.note, 0);
});

test("row classification: section total followed by invalid/ambiguous items does not swallow them into recap", () => {
  const matrix = [
    ["No", "Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan", "Jumlah Harga"],
    ["I", "SEKSI 1", null, null, null, null],
    [1, "Item Seksi 1", 2, "m2", 100000, 200000],
    ["", "TOTAL SEKSI 1", null, null, null, 200000],
    ["II", "SEKSI 2", null, null, null, null],
    [1, "Item Seksi 2 Ambigu", "1,234", "m3", 500000, null],
    ["", "GRAND TOTAL", null, null, null, 200000],
    ["", "PPN 11%", null, null, null, 22000],
    ["", "Terbilang: dua ratus ribu", null, null, null, null],
  ];

  const mapping = mapColumns(resolveHeader(matrix, 0).labels);
  const plan = classifyImportMatrix(matrix, mapping, 0);

  assert.deepEqual(
    plan.problems.map((p) => p.rowNumber),
    [6],
  );
  // Rows after GRAND TOTAL (recap) remain notes and are not misreported as problems.
  assert.equal(plan.rows.find((r) => r.rowNumber === 8)?.kind, "note");
  assert.equal(plan.rows.find((r) => r.rowNumber === 9)?.kind, "note");
});

test("contextual bare dash handling: structural headings stay headings while attempted item rows are flagged", () => {
  const matrix = [
    ["No", "Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan", "Jumlah Harga"],
    ["I", "PEKERJAAN PERSIAPAN", "-", "", "-", 15000000],
    ["A.", "PEKERJAAN TANAH", "-", "-", "-", null],
    ["A.1", "Pekerjaan Galian", "", "", "-", null],
    [1, "Galian Pondasi (valid)", 10, "m3", 100000, 1000000],
    [2, "Item Opsional (dash with unit)", "-", "ls", "-", null],
    [3, "Item Dash Tanpa Unit", "-", "", "-", null],
    [4, "Item Harga Dash", 5, "m2", "-", null],
    ["", "Item Tanpa Kode Dash", "-", "", "", null],
    ["II", "Heading Dengan Satuan (invalid)", "-", "m3", "-", null],
    ["", "II. PEKERJAAN FINISHING", "-", "", "-", null],
    [5, "Pengecatan (valid)", 20, "m2", 50000, 1000000],
  ];

  const mapping = mapColumns(resolveHeader(matrix, 0).labels);
  const plan = classifyImportMatrix(matrix, mapping, 0);

  // Obvious structural headings with bare dashes remain headings.
  assert.equal(plan.rows.find((r) => r.rowNumber === 2)?.kind, "group");
  assert.equal(plan.rows.find((r) => r.rowNumber === 3)?.kind, "subgroup");
  assert.equal(plan.rows.find((r) => r.rowNumber === 4)?.kind, "item_group");
  assert.equal(plan.rows.find((r) => r.rowNumber === 11)?.kind, "item_group");

  // Valid item under structural dash headings retains full hierarchy.
  const galian = plan.items.find((item) => item.rowNumber === 5);
  assert.equal(galian?.groupName, "I PEKERJAAN PERSIAPAN");
  assert.equal(galian?.subgroupName, "A. PEKERJAAN TANAH");
  assert.equal(galian?.itemGroupName, "A.1 Pekerjaan Galian");

  // Attempted item rows with dashes (or structural code with a real unit) are problems.
  assert.deepEqual(
    plan.problems.map((p) => p.rowNumber),
    [6, 7, 8, 9, 10],
  );

  // Valid items are only rows 5 and 12.
  assert.deepEqual(
    plan.items.map((item) => item.rowNumber),
    [5, 12],
  );
});

test("override to item never silently imports zero when numeric fields are missing or invalid", () => {
  const matrix = [
    ["No", "Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan"],
    ["I", "JUDUL TANPA ITEM", null, null, null],
  ];

  const mapping = mapColumns(resolveHeader(matrix, 0).labels);
  const plan = classifyImportMatrix(matrix, mapping, 0, {
    overrides: { 2: "item" },
  });

  assert.equal(plan.items.length, 0);
  assert.deepEqual(
    plan.problems.map((p) => p.rowNumber),
    [2],
  );
});

test("end-to-end workbook: Excel numeric cells, ambiguous text locale switching, and formula error cells", async () => {
  const wb = new ExcelJS.Workbook();
  const ws = addSheet(wb, "RAB", [
    ["No", "Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan", "Jumlah Harga"],
    ["I", "PEKERJAAN STRUKTUR", null, null, null, null],
    [1, "Beton Numeric Cell", 1.234, "m3", 1000000, 1234000],
    [2, "Beton Text Comma", "1,234", "m3", "Rp 150.000,-", null],
    [3, "Beton Text Dot", "1.234", "m3", 1000000, null],
    [4, "Formula Error Row 1", null, "m3", 100000, null],
    [5, "Formula Error Row 2", null, "m3", null, null],
    [6, "Item Valid Setelah Error", 2, "m3", 500000, 1000000],
  ]);

  // Inject real Excel error cells: direct error object and formula cached
  // error result (`{ formula, result: { error } }`).
  ws.getCell("C6").value = { error: "#DIV/0!" };
  ws.getCell("C7").value = { formula: "1/0", result: { error: "#REF!" } };
  ws.getCell("E7").value = { error: "#VALUE!" };

  const parsed = await parseWorkbookFile(await makeMockExcelFile(wb));
  const matrix = parsed.sheets["RAB"];
  const headerIdx = detectHeaderRow(matrix);
  const mapping = mapColumns(resolveHeader(matrix, headerIdx).labels);

  // Formula error cells were preserved as strings, never silently dropped to null.
  assert.equal(matrix[5][2], "#DIV/0!");
  assert.equal(matrix[6][2], "#REF!");
  assert.equal(matrix[6][4], "#VALUE!");

  // 1) Default "auto" (strict): numeric cell (row 3) + valid item (row 8) succeed;
  //    ambiguous text rows (4, 5) and formula error rows (6, 7) are problems.
  const autoPlan = classifyImportMatrix(matrix, mapping, headerIdx, {
    numberFormat: "auto",
  });
  assert.deepEqual(
    autoPlan.items.map((item) => item.rowNumber),
    [3, 8],
  );
  assert.equal(autoPlan.items[0].volume, 1.234);
  assert.equal(autoPlan.items[0].amount, 1234000);
  assert.equal(autoPlan.items[1].groupName, "I PEKERJAAN STRUKTUR");
  assert.equal(autoPlan.items[1].itemGroupName, null);
  assert.deepEqual(
    autoPlan.problems.map((p) => p.rowNumber),
    [4, 5, 6, 7],
  );
  assert.equal(autoPlan.ambiguousNumberCount, 2);

  // 2) Explicit "id-ID": "1,234" => 1.234, "Rp 150.000,-" => 150000, "1.234" => 1234;
  //    Excel numeric cell 1.234 stays 1.234; formula error rows (6, 7) remain problems.
  const idPlan = classifyImportMatrix(matrix, mapping, headerIdx, {
    numberFormat: "id-ID",
  });
  assert.deepEqual(
    idPlan.items.map((item) => item.rowNumber),
    [3, 4, 5, 8],
  );
  assert.equal(idPlan.items.find((i) => i.rowNumber === 3)?.volume, 1.234);
  assert.equal(idPlan.items.find((i) => i.rowNumber === 4)?.volume, 1.234);
  assert.equal(idPlan.items.find((i) => i.rowNumber === 4)?.unitPrice, 150000);
  assert.equal(idPlan.items.find((i) => i.rowNumber === 5)?.volume, 1234);
  assert.deepEqual(
    idPlan.problems.map((p) => p.rowNumber),
    [6, 7],
  );

  // 3) Explicit "en-US": "1.234" => 1.234; "Rp 150.000,-" rejected as invalid in en-US;
  //    Excel numeric cell 1.234 still stays 1.234!
  const enPlan = classifyImportMatrix(matrix, mapping, headerIdx, {
    numberFormat: "en-US",
  });
  assert.deepEqual(
    enPlan.items.map((item) => item.rowNumber),
    [3, 5, 8],
  );
  assert.equal(enPlan.items.find((i) => i.rowNumber === 3)?.volume, 1.234);
  assert.equal(enPlan.items.find((i) => i.rowNumber === 5)?.volume, 1.234);
  assert.deepEqual(
    enPlan.problems.map((p) => p.rowNumber),
    [4, 6, 7],
  );
});

test("end-to-end workbook: offset sheet range preserves formula error cell positions", async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Offset");
  ws.getCell("B3").value = "Uraian Pekerjaan";
  ws.getCell("C3").value = "Volume";
  ws.getCell("D3").value = "Satuan";
  ws.getCell("E3").value = "Harga Satuan";
  ws.getCell("B4").value = "Item Error";
  ws.getCell("C4").value = { error: "#DIV/0!" };
  ws.getCell("D4").value = "m3";
  ws.getCell("E4").value = 100000;
  ws.getCell("B5").value = "Item Valid";
  ws.getCell("C5").value = 2.5;
  ws.getCell("D5").value = "m3";
  ws.getCell("E5").value = 100000;

  const parsed = await parseWorkbookFile(await makeMockExcelFile(wb));
  const matrix = parsed.sheets["Offset"];
  const mapping = mapColumns(resolveHeader(matrix, 0).labels);
  const plan = classifyImportMatrix(matrix, mapping, 0);

  assert.equal(matrix[1][1], "#DIV/0!");
  assert.equal(plan.items.length, 1);
  assert.equal(plan.problems.length, 1);
  assert.ok(plan.problems[0].reasons.some((r) => r.includes("#DIV/0!")));
});

test("end-to-end round-trip: workbook exported by buildRabWorkbook imports cleanly with exact total", async () => {
  const detail = {
    id: "rab-1",
    number: "RAB-2026-001",
    title: "RAB Uji",
    projectId: "proj-1",
    projectName: "Proyek Uji",
    client: "Klien Uji",
    location: "Jakarta",
    date: "2026-11-22",
    createdAt: "2026-11-22T00:00:00Z",
    total: 1234000 + 375000,
    itemCount: 2,
    items: [
      {
        id: "item-1",
        description: "Beton K-250",
        volume: 1.234,
        unit: "m3",
        unitPrice: 1000000,
        groupName: "I PEKERJAAN STRUKTUR",
        subgroupName: "A. PEKERJAAN BETON",
      },
      {
        id: "item-2",
        description: "Plesteran Dinding",
        volume: 15,
        unit: "m2",
        unitPrice: 25000,
        groupName: "I PEKERJAAN STRUKTUR",
        subgroupName: "A. PEKERJAAN BETON",
      },
    ],
  };

  const wb = await buildRabWorkbook(detail);
  const parsed = await parseWorkbookFile(await makeMockExcelFile(wb, "export.xlsx"));
  const matrix = parsed.sheets["RAB"];
  const headerIdx = detectHeaderRow(matrix);
  const mapping = mapColumns(resolveHeader(matrix, headerIdx).labels);
  const plan = classifyImportMatrix(matrix, mapping, headerIdx);

  assert.equal(plan.problems.length, 0);
  assert.equal(plan.items.length, 2);
  assert.equal(plan.items[0].volume, 1.234);
  assert.equal(plan.total, detail.total);
});

test("partial import guard enforces review access, explicit confirmation, and zero-valid block", () => {
  assert.deepEqual(evaluateImportGuard(null, false), {
    canReview: false,
    canImport: false,
    requiresPartialConfirmation: false,
    validItemCount: 0,
    problemRowCount: 0,
  });

  // Zero valid items + problem rows: user CAN review errors, CANNOT import.
  const zeroValidMatrix = [
    ["Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan"],
    ["Item Ambigu", "1,234", "m3", 100000],
    ["Item Negatif", -2, "m3", 100000],
  ];
  const zeroMapping = mapColumns(resolveHeader(zeroValidMatrix, 0).labels);
  const zeroPlan = classifyImportMatrix(zeroValidMatrix, zeroMapping, 0);

  assert.deepEqual(evaluateImportGuard(zeroPlan, false), {
    canReview: true,
    canImport: false,
    requiresPartialConfirmation: false,
    validItemCount: 0,
    problemRowCount: 2,
  });
  assert.equal(evaluateImportGuard(zeroPlan, true).canImport, false);

  // Mixed valid + problem rows: requires explicit confirmation before enabling import.
  const mixedMatrix = [
    ["Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan"],
    ["Item Valid", 2, "m3", 100000],
    ["Item Ambigu", "1,234", "m3", 100000],
  ];
  const mixedMapping = mapColumns(resolveHeader(mixedMatrix, 0).labels);
  const mixedPlan = classifyImportMatrix(mixedMatrix, mixedMapping, 0);

  assert.deepEqual(evaluateImportGuard(mixedPlan, false), {
    canReview: true,
    canImport: false,
    requiresPartialConfirmation: true,
    validItemCount: 1,
    problemRowCount: 1,
  });
  assert.deepEqual(evaluateImportGuard(mixedPlan, true), {
    canReview: true,
    canImport: true,
    requiresPartialConfirmation: true,
    validItemCount: 1,
    problemRowCount: 1,
  });

  // Clean plan (0 problems): import enabled without partial confirmation.
  const cleanPlan = classifyImportMatrix(mixedMatrix, mixedMapping, 0, {
    numberFormat: { volume: "id-ID", money: "auto" },
  });
  assert.deepEqual(evaluateImportGuard(cleanPlan, false), {
    canReview: true,
    canImport: true,
    requiresPartialConfirmation: false,
    validItemCount: 2,
    problemRowCount: 0,
  });
});

test("field-aware numeric config helpers resolve single mode and independent volume/money modes", () => {
  assert.deepEqual(resolveNumberFormatConfig(), { volume: "auto", money: "auto" });
  assert.deepEqual(resolveNumberFormatConfig("id-ID"), {
    volume: "id-ID",
    money: "id-ID",
  });
  assert.deepEqual(resolveNumberFormatConfig({ volume: "en-US", money: "id-ID" }), {
    volume: "en-US",
    money: "id-ID",
  });
  assert.deepEqual(resolveNumberFormatConfig({ volume: "en-US" }), {
    volume: "en-US",
    money: "auto",
  });

  const mixed = { volume: "en-US", money: "id-ID" };
  assert.equal(numberFormatForField("volume", mixed), "en-US");
  assert.equal(numberFormatForField("unitPrice", mixed), "id-ID");
  assert.equal(numberFormatForField("amount", mixed), "id-ID");
  assert.equal(numberFormatForField("description", mixed), "auto");
});

test("QA regression (mixed conventions): Volume TEXT '1.500' (1.5) + Unit Price TEXT '150.000' (150000) = 225000", () => {
  const matrix = [
    ["No", "Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan", "Jumlah Harga"],
    ["I", "PEKERJAAN STRUKTUR", null, null, null, null],
    [1, "Beton Campuran (mixed text)", "1.500", "m3", "150.000", "225.000"],
    [2, "Besi Native Numeric", 1.234, "kg", 10000, 12340],
    ["", "SUBTOTAL", null, null, null, "237.340"],
  ];

  const mapping = mapColumns(resolveHeader(matrix, 0).labels);

  // 1) Default auto/auto: never silently guesses either text value; native numeric row 4 stays exact.
  const autoPlan = classifyImportMatrix(matrix, mapping, 0);
  assert.deepEqual(
    autoPlan.items.map((i) => i.rowNumber),
    [4],
  );
  assert.equal(autoPlan.items[0].volume, 1.234);
  assert.equal(autoPlan.problems.length, 1);
  assert.equal(autoPlan.problems[0].rowNumber, 3);
  assert.equal(autoPlan.problems[0].hasAmbiguousVolume, true);
  assert.equal(autoPlan.problems[0].hasAmbiguousPrice, true);
  assert.equal(autoPlan.ambiguousVolumeCount, 1);
  assert.equal(autoPlan.ambiguousMoneyCount, 2); // row 3 unitPrice + row 5 subtotal
  assert.equal(autoPlan.unreadableSubtotalCount, 1);

  // 2) Global single modes cannot produce 225,000 for row 3:
  const globalId = classifyImportMatrix(matrix, mapping, 0, { numberFormat: "id-ID" });
  assert.equal(globalId.items.find((i) => i.rowNumber === 3)?.amount, 225000000);
  const globalEn = classifyImportMatrix(matrix, mapping, 0, { numberFormat: "en-US" });
  assert.equal(globalEn.items.find((i) => i.rowNumber === 3)?.amount, 225);

  // 3) Independent field-aware selection: Volume = en-US (dot decimal), Money = id-ID (dot thousands).
  const fieldAware = classifyImportMatrix(matrix, mapping, 0, {
    numberFormat: { volume: "en-US", money: "id-ID" },
  });
  assert.equal(fieldAware.problems.length, 0);
  assert.equal(fieldAware.unreadableSubtotalCount, 0);
  assert.equal(fieldAware.ambiguousNumberCount, 0);
  assert.deepEqual(
    fieldAware.items.map((i) => i.rowNumber),
    [3, 4],
  );
  const mixedRow = fieldAware.items.find((i) => i.rowNumber === 3);
  assert.equal(mixedRow?.volume, 1.5);
  assert.equal(mixedRow?.unitPrice, 150000);
  assert.equal(mixedRow?.amount, 225000);

  // Native Excel numeric cell in row 4 remains completely untouched (1.234 * 10000 = 12340).
  const nativeRow = fieldAware.items.find((i) => i.rowNumber === 4);
  assert.equal(nativeRow?.volume, 1.234);
  assert.equal(nativeRow?.amount, 12340);

  // Total and subtotal match exactly.
  assert.equal(fieldAware.total, 237340);
  assert.equal(fieldAware.subtotalChecks[0].fileValue, 237340);
  assert.equal(fieldAware.subtotalChecks[0].difference, 0);
  assert.equal(hasSubtotalWarning(fieldAware.subtotalChecks[0]), false);
  assert.equal(evaluateImportGuard(fieldAware, false).canImport, true);
});

test("field-aware reverse mixed conventions: Volume TEXT '1,500' (id-ID) + Unit Price TEXT '150,000' (en-US) = 225000", () => {
  const matrix = [
    ["No", "Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan", "Jumlah Harga"],
    [1, "Pekerjaan Campuran Balik", "1,500", "m3", "150,000", "225,000"],
    [2, "Native Numeric", 2.5, "m3", 100000, 250000],
  ];

  const mapping = mapColumns(resolveHeader(matrix, 0).labels);
  const plan = classifyImportMatrix(matrix, mapping, 0, {
    numberFormat: { volume: "id-ID", money: "en-US" },
  });

  assert.equal(plan.problems.length, 0);
  assert.equal(plan.items[0].volume, 1.5);
  assert.equal(plan.items[0].unitPrice, 150000);
  assert.equal(plan.items[0].amount, 225000);
  assert.equal(plan.items[1].volume, 2.5);
  assert.equal(plan.total, 475000);
});

test("ambiguous, invalid, negative, and formula-error subtotal/total values are never silently ignored", async () => {
  const wb = new ExcelJS.Workbook();
  const ws = addSheet(wb, "RAB", [
    ["No", "Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan", "Jumlah Harga"],
    ["I", "SEKSI 1", null, null, null, null],
    [1, "Item A", 1.5, "m3", 150000, 225000],
    ["", "SUBTOTAL SEKSI 1", 99, null, null, "225.000"],
    ["", "SUBTOTAL NEGATIF", null, null, null, "(225.000)"],
    ["", "SUBTOTAL KOSONG", null, null, null, ""],
    ["", "GRAND TOTAL", null, null, null, null],
  ]);

  // Inject formula error in GRAND TOTAL Jumlah Harga cell (F7).
  ws.getCell("F7").value = { formula: "1/0", result: { error: "#REF!" } };

  const parsed = await parseWorkbookFile(
    await makeMockExcelFile(wb, "subtotals.xlsx"),
  );
  const matrix = parsed.sheets["RAB"];
  const mapping = mapColumns(resolveHeader(matrix, 0).labels);

  // Under default auto/auto:
  const plan = classifyImportMatrix(matrix, mapping, 0);
  assert.equal(plan.items.length, 1);
  assert.equal(plan.subtotalChecks.length, 4);

  // Row 4: ambiguous "225.000" must NOT fall back to code column value 99!
  const ambiguousSub = plan.subtotalChecks.find((c) => c.rowNumber === 4);
  assert.equal(ambiguousSub?.fileStatus, "ambiguous");
  assert.equal(ambiguousSub?.fileValue, null);
  assert.equal(ambiguousSub?.fileRaw, "225.000");
  assert.equal(isUnreadableSubtotalCheck(ambiguousSub), true);
  assert.equal(hasSubtotalWarning(ambiguousSub), true);

  // Row 5: negative subtotal is flagged unreadable, not ignored.
  const negativeSub = plan.subtotalChecks.find((c) => c.rowNumber === 5);
  assert.equal(negativeSub?.fileStatus, "negative");
  assert.equal(negativeSub?.fileValue, null);
  assert.equal(isUnreadableSubtotalCheck(negativeSub), true);
  assert.equal(hasSubtotalWarning(negativeSub), true);

  // Row 6: truly blank subtotal row is empty, not falsely flagged as unreadable.
  const emptySub = plan.subtotalChecks.find((c) => c.rowNumber === 6);
  assert.equal(emptySub?.fileStatus, "empty");
  assert.equal(isUnreadableSubtotalCheck(emptySub), false);
  assert.equal(hasSubtotalWarning(emptySub), false);

  // Row 7: GRAND TOTAL formula error "#REF!" is surfaced as invalid against documentSum.
  const errorTotal = plan.subtotalChecks.find((c) => c.rowNumber === 7);
  assert.equal(errorTotal?.fileStatus, "invalid");
  assert.equal(errorTotal?.fileRaw, "#REF!");
  assert.equal(errorTotal?.scope, "document");
  assert.equal(errorTotal?.computedValue, 225000);
  assert.equal(isUnreadableSubtotalCheck(errorTotal), true);
  assert.equal(hasSubtotalWarning(errorTotal), true);

  assert.equal(plan.unreadableSubtotalCount, 3);
  assert.equal(plan.ambiguousMoneyCount, 1);

  // Switching money format to id-ID resolves row 4 subtotal cleanly to 225000 (diff 0).
  const resolvedMoney = classifyImportMatrix(matrix, mapping, 0, {
    numberFormat: { volume: "auto", money: "id-ID" },
  });
  const resolvedSub = resolvedMoney.subtotalChecks.find((c) => c.rowNumber === 4);
  assert.equal(resolvedSub?.fileStatus, "ok");
  assert.equal(resolvedSub?.fileValue, 225000);
  assert.equal(resolvedSub?.difference, 0);
  assert.equal(hasSubtotalWarning(resolvedSub), false);
  assert.equal(resolvedMoney.unreadableSubtotalCount, 2); // negative + #REF! remain visible
});

test("subtotal without mapped amount column scans monetary cells right-to-left and skips code column", () => {
  const matrix = [
    ["No", "Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan", "Keterangan"],
    [1, "Item A", 2, "m2", 100000, 200000],
    [99, "TOTAL", null, null, null, "200.000"],
  ];

  const mapping = { ...mapColumns(resolveHeader(matrix, 0).labels), amount: null };
  const autoPlan = classifyImportMatrix(matrix, mapping, 0);

  assert.equal(autoPlan.subtotalChecks.length, 1);
  assert.equal(autoPlan.subtotalChecks[0].fileStatus, "ambiguous");
  assert.equal(autoPlan.subtotalChecks[0].fileRaw, "200.000");
  assert.equal(autoPlan.unreadableSubtotalCount, 1);

  const idPlan = classifyImportMatrix(matrix, mapping, 0, {
    numberFormat: { volume: "auto", money: "id-ID" },
  });
  assert.equal(idPlan.subtotalChecks[0].fileStatus, "ok");
  assert.equal(idPlan.subtotalChecks[0].fileValue, 200000);
  assert.equal(idPlan.subtotalChecks[0].difference, 0);
});

test("P1 regression: amount-only rows become problem without corrupting hierarchy, while structural headings and subtotals remain intact", () => {
  const matrix = [
    ["No", "Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan", "Jumlah Harga"],
    ["I", "PEKERJAAN PERSIAPAN", "", "", "", 15000000],
    ["A.", "PEKERJAAN MOBILISASI", "", "", "", 5000000],
    [1, "Biaya Mobilisasi (amount-only numbered)", "", "", "", 5000000],
    [2, "Pembersihan Lahan (valid after amount-only)", 10, "m2", 50000, 500000],
    ["", "Biaya Lainnya (amount-only uncoded ambiguous)", "", "", "", "500.000"],
    ["", "Biaya Error (amount-only formula error)", "", "", "", "#DIV/0!"],
    [3, "Pek. Ring Balok RB1 (legitimate item_group with dash)", "", "", "", "-"],
    [4, "Beton RB1 (valid under item_group)", 2, "m3", 1000000, 2000000],
    ["", "SUBTOTAL", "", "", "", 2500000],
    ["", "GRAND TOTAL", "", "", "", 2500000],
    ["", "Biaya Overhead Recap", "", "", "", 250000],
  ];

  const mapping = mapColumns(resolveHeader(matrix, 0).labels);
  const plan = classifyImportMatrix(matrix, mapping, 0);

  // Structural headings with section totals remain headings.
  assert.equal(plan.rows.find((r) => r.rowNumber === 2)?.kind, "group");
  assert.equal(plan.rows.find((r) => r.rowNumber === 3)?.kind, "subgroup");
  // Legitimate item_group with bare dash in amount stays item_group.
  assert.equal(plan.rows.find((r) => r.rowNumber === 8)?.kind, "item_group");
  // Legitimate subtotal/total and post-grand-total recap remain unaffected.
  assert.equal(plan.rows.find((r) => r.rowNumber === 10)?.kind, "subtotal");
  assert.equal(plan.rows.find((r) => r.rowNumber === 11)?.kind, "total");
  assert.equal(plan.rows.find((r) => r.rowNumber === 12)?.kind, "note");

  // All 3 amount-only rows (rows 4, 6, 7) are classified as problem with clear reasons.
  assert.deepEqual(
    plan.problems.map((p) => p.rowNumber),
    [4, 6, 7],
  );
  const row4Problem = plan.problems.find((p) => p.rowNumber === 4);
  assert.ok(row4Problem?.reasons.includes("Volume kosong"));
  assert.ok(row4Problem?.reasons.includes("Harga satuan kosong"));
  assert.ok(row4Problem?.reasons.some((r) => /Jumlah harga/i.test(r)));

  const row6Problem = plan.problems.find((p) => p.rowNumber === 6);
  assert.ok(row6Problem?.reasons.some((r) => /Jumlah harga.*ambigu/i.test(r)));

  const row7Problem = plan.problems.find((p) => p.rowNumber === 7);
  assert.ok(row7Problem?.reasons.some((r) => /Jumlah harga.*#DIV\/0!/i.test(r)));

  // Valid item after row 4 must NOT inherit row 4 as item_group!
  const itemRow5 = plan.items.find((i) => i.rowNumber === 5);
  assert.equal(itemRow5?.groupName, "I PEKERJAAN PERSIAPAN");
  assert.equal(itemRow5?.subgroupName, "A. PEKERJAAN MOBILISASI");
  assert.equal(itemRow5?.itemGroupName, null);

  // Valid item under legitimate item_group (row 8) retains expected hierarchy.
  const itemRow9 = plan.items.find((i) => i.rowNumber === 9);
  assert.equal(itemRow9?.groupName, "I PEKERJAAN PERSIAPAN");
  assert.equal(itemRow9?.subgroupName, "A. PEKERJAAN MOBILISASI");
  assert.equal(itemRow9?.itemGroupName, "3 Pek. Ring Balok RB1 (legitimate item_group with dash)");
});

test("P2 regression: leading-zero decimals (0.500 and 0,500) parse unambiguously across all locale modes", () => {
  for (const mode of ["auto", "id-ID", "en-US"]) {
    assert.equal(parseSpreadsheetNumber("0.500", mode), 0.5);
    assert.equal(parseSpreadsheetNumber("0,500", mode), 0.5);
    assert.equal(parseSpreadsheetNumber("0.234", mode), 0.234);
    assert.equal(parseSpreadsheetNumber("0,234", mode), 0.234);
    assert.equal(parseSpreadsheetNumber("0.000", mode), 0);
    assert.equal(parseSpreadsheetNumber("0,000", mode), 0);
    assert.equal(inspectSpreadsheetNumber("-0.500", mode).status, "negative");
    assert.equal(inspectSpreadsheetNumber("-0,500", mode).status, "negative");
    assert.equal(inspectSpreadsheetNumber("0.123.456", mode).status, "invalid");
    assert.equal(inspectSpreadsheetNumber("0,123,456", mode).status, "invalid");
    assert.equal(inspectSpreadsheetNumber("0.12,34", mode).status, "invalid");
  }

  // Real sheet scenario: switching Volume to en-US for "1.500" does not break "0,500".
  const matrix = [
    ["Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan"],
    ["Item Setengah", "0,500", "m3", "150.000"],
    ["Item Satu Setengah", "1.500", "m3", "150.000"],
  ];
  const mapping = mapColumns(resolveHeader(matrix, 0).labels);
  const plan = classifyImportMatrix(matrix, mapping, 0, {
    numberFormat: { volume: "en-US", money: "id-ID" },
  });

  assert.equal(plan.problems.length, 0);
  assert.equal(plan.items.length, 2);
  assert.equal(plan.items[0].volume, 0.5);
  assert.equal(plan.items[0].amount, 75000);
  assert.equal(plan.items[1].volume, 1.5);
  assert.equal(plan.items[1].amount, 225000);
  assert.equal(plan.total, 300000);
});

test("fallbackMergedLabel: unit behavior scans only unmapped columns left of description", () => {
  const mapping = {
    description: 1,
    volume: 2,
    unit: 3,
    unitPrice: 4,
    amount: 5,
  };

  // Merged subtotal/total in col 0 when codeColumn is null.
  assert.equal(
    fallbackMergedLabel(["Subtotal A. BETON", "", "", "", "", 1609000], mapping, null),
    "Subtotal A. BETON",
  );
  assert.equal(
    fallbackMergedLabel(["GRAND TOTAL", "", "", "", "", 1609000], mapping, null),
    "GRAND TOTAL",
  );

  // When codeColumn is 0, col 0 is already mapped as code so fallback returns empty.
  assert.equal(
    fallbackMergedLabel(["Subtotal A. BETON", "", "", "", "", 1609000], mapping, 0),
    "",
  );

  // Unrelated trailing remarks column (right of description) is never returned.
  assert.equal(
    fallbackMergedLabel(["", "", "", "", "", 500000, "TOTAL termasuk PPN"], mapping, null),
    "",
  );
});

test("fallbackMergedLabel: merged subtotal and GRAND TOTAL with codeColumn = null classify cleanly", () => {
  const matrix = [
    ["No", "Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan", "Jumlah Harga"],
    [1, "Beton K-250", 2, "m3", 500000, 1000000],
    ["Subtotal Pekerjaan Beton", "", "", "", "", 1000000],
    ["GRAND TOTAL", "", "", "", "", 1000000],
    ["PPN 11%", "", "", "", "", 110000],
  ];

  const mapping = mapColumns(resolveHeader(matrix, 0).labels);
  const plan = classifyImportMatrix(matrix, mapping, 0);

  assert.equal(plan.codeColumn, null);
  assert.equal(plan.problems.length, 0);
  assert.equal(plan.items.length, 1);
  assert.equal(plan.rows.find((r) => r.rowNumber === 3)?.kind, "subtotal");
  assert.equal(plan.rows.find((r) => r.rowNumber === 4)?.kind, "total");
  assert.equal(plan.rows.find((r) => r.rowNumber === 5)?.kind, "note");
  assert.equal(plan.subtotalChecks.length, 2);
  assert.equal(plan.subtotalChecks[0].label, "Subtotal Pekerjaan Beton");
  assert.equal(plan.subtotalChecks[0].difference, 0);
  assert.equal(plan.subtotalChecks[1].label, "GRAND TOTAL");
  assert.equal(plan.subtotalChecks[1].fileValue, 1000000);
  assert.equal(plan.subtotalChecks[1].difference, 0);
});

test("fallbackMergedLabel: ordinary item with 'TOTAL' in unrelated/unmapped column remains an item", () => {
  const matrix = [
    ["No", "Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan", "Jumlah Harga", "Catatan"],
    [1, "Beton K-250", 2, "m3", 500000, 1000000, "TOTAL sudah termasuk ongkir"],
    ["TOTAL", "Besi Tulangan", 10, "kg", 20000, 200000, "SUBTOTAL vendor"],
    // Missing description + numeric volume/price + "TOTAL" in unmapped col 0 must be problem, not total.
    ["TOTAL", "", 3, "m2", 100000, 300000, "TOTAL"],
  ];

  const mapping = mapColumns(resolveHeader(matrix, 0).labels);
  const plan = classifyImportMatrix(matrix, mapping, 0, { codeColumn: null });

  assert.deepEqual(
    plan.items.map((item) => ({
      rowNumber: item.rowNumber,
      description: item.description,
      amount: item.amount,
    })),
    [
      { rowNumber: 2, description: "Beton K-250", amount: 1000000 },
      { rowNumber: 3, description: "Besi Tulangan", amount: 200000 },
    ],
  );
  assert.equal(plan.counts.total, 0);
  assert.equal(plan.counts.subtotal, 0);
  assert.deepEqual(
    plan.problems.map((p) => p.rowNumber),
    [4],
  );
  assert.ok(plan.problems[0].reasons.includes("Uraian pekerjaan kosong"));
});

test("fallbackMergedLabel: label-less recap-like rows never corrupt item hierarchy", () => {
  const matrix = [
    ["No", "Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan", "Jumlah Harga", "Catatan"],
    ["I", "PEKERJAAN STRUKTUR", "", "", "", "", ""],
    ["A.", "PEKERJAAN BETON", "", "", "", "", ""],
    [1, "Beton Kolom", 2, "m3", 1000000, 2000000, ""],
    // Label-less amount-only row between items: flagged as problem, does NOT become heading.
    ["", "", "", "", "", 2000000, ""],
    // Label-less row with text only in unmapped remarks column: skipped as empty.
    ["", "", "", "", "", "", "catatan internal"],
    [2, "Beton Balok", 3, "m3", 1000000, 3000000, ""],
    ["GRAND TOTAL", "", "", "", "", 5000000, ""],
    // Label-less recap amount row after GRAND TOTAL: classified as note, not problem.
    ["", "", "", "", "", 550000, ""],
  ];

  const mapping = mapColumns(resolveHeader(matrix, 0).labels);
  const plan = classifyImportMatrix(matrix, mapping, 0);

  assert.deepEqual(
    plan.items.map((i) => i.rowNumber),
    [4, 7],
  );
  for (const item of plan.items) {
    assert.equal(item.groupName, "I PEKERJAAN STRUKTUR");
    assert.equal(item.subgroupName, "A. PEKERJAAN BETON");
    assert.equal(item.itemGroupName, null);
  }
  assert.deepEqual(
    plan.problems.map((p) => p.rowNumber),
    [5],
  );
  assert.ok(plan.skipped.some((s) => s.rowNumber === 6));
  assert.equal(plan.rows.find((r) => r.rowNumber === 8)?.kind, "total");
  assert.equal(plan.rows.find((r) => r.rowNumber === 9)?.kind, "note");
});

test("buildRabWorkbook export/import round-trip with 0, 1, and 2 items", async () => {
  const baseDetail = {
    id: "rab-rt",
    number: "RAB-2026-RT",
    title: "RAB Round Trip",
    projectId: "proj-rt",
    projectName: "Proyek RT",
    client: "Klien RT",
    location: "Jakarta",
    date: "2026-11-22",
    createdAt: "2026-11-22T00:00:00Z",
  };

  const sampleItems = [
    {
      id: "rt-1",
      description: "Beton K-250",
      volume: 1.234,
      unit: "m3",
      unitPrice: 1000000,
      groupName: "I PEKERJAAN STRUKTUR",
      subgroupName: "A. PEKERJAAN BETON",
    },
    {
      id: "rt-2",
      description: "Plesteran Dinding",
      volume: 15,
      unit: "m2",
      unitPrice: 25000,
      groupName: "I PEKERJAAN STRUKTUR",
      subgroupName: "A. PEKERJAAN BETON",
    },
  ];

  for (const count of [0, 1, 2]) {
    const items = sampleItems.slice(0, count);
    const expectedTotal = items.reduce((sum, item) => sum + item.volume * item.unitPrice, 0);
    const wb = await buildRabWorkbook({
      ...baseDetail,
      items,
      itemCount: items.length,
      total: expectedTotal,
    });

    const parsed = await parseWorkbookFile(
      await makeMockExcelFile(wb, `export-${count}.xlsx`),
    );
    const matrix = parsed.sheets["RAB"];
    const headerIdx = detectHeaderRow(matrix);
    const mapping = mapColumns(resolveHeader(matrix, headerIdx).labels);
    const plan = classifyImportMatrix(matrix, mapping, headerIdx);

    assert.equal(plan.problems.length, 0, `expected 0 problems for ${count}-item round-trip`);
    assert.equal(plan.items.length, count, `expected ${count} items for ${count}-item round-trip`);
    assert.equal(plan.total, expectedTotal);
    assert.ok(plan.subtotalChecks.length >= 1, `expected GRAND TOTAL check for ${count} items`);
    for (const check of plan.subtotalChecks) {
      assert.equal(check.fileStatus, "ok");
      assert.equal(check.difference, 0);
    }

    const guard = evaluateImportGuard(plan, false);
    assert.equal(guard.canReview, true);
    assert.equal(guard.canImport, count > 0);
  }
});

test("parseWorkbookFile rejects unsupported extensions, legacy .xls, spoofed magic bytes, and excessive sheets", async () => {
  const csvBytes = new TextEncoder().encode("No,Uraian,Volume,Harga\n1,Beton,1,1000");
  const oleBytes = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  const makeRawFile = (name, bytes) => ({
    name,
    size: bytes.byteLength,
    async arrayBuffer() {
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
  });
  const legacyXlsMessage =
    "Format .xls lama tidak didukung; silakan simpan ulang file sebagai .xlsx terlebih dahulu.";

  // `.xls` tetap diterima UI agar parseWorkbookFile dapat memberi pesan khusus.
  assert.equal(excelImport.isSupportedExcelFileName("old.xls"), true);
  assert.equal(excelImport.isSupportedExcelFileName("boq.csv"), false);

  await assert.rejects(
    parseWorkbookFile(makeRawFile("boq.csv", csvBytes)),
    /Format berkas tidak didukung/,
  );

  await assert.rejects(
    parseWorkbookFile(makeRawFile("old.xls", oleBytes)),
    (error) => {
      assert.equal(error.message, legacyXlsMessage);
      return true;
    },
  );

  await assert.rejects(
    parseWorkbookFile(makeRawFile("old-renamed.xlsx", oleBytes)),
    (error) => {
      assert.equal(error.message, legacyXlsMessage);
      return true;
    },
  );

  await assert.rejects(
    parseWorkbookFile(makeRawFile("spoofed.xlsx", csvBytes)),
    /bukan format Excel/,
  );

  const manySheets = new ExcelJS.Workbook();
  for (let index = 1; index <= 26; index += 1) {
    addSheet(manySheets, `S${index}`, [["A"]]);
  }
  await assert.rejects(
    parseWorkbookFile(await makeMockExcelFile(manySheets, "many.xlsx")),
    /terlalu banyak sheet/i,
  );
});

test("sanitizeExcelText neutralizes formula injection in RAB Excel export and native sheet XML/print title", async () => {
  const { sanitizeExcelText } = rabExcel;
  const { unzipSync, strFromU8 } = rootRequire(path.join(repoRoot, "node_modules/fflate"));

  assert.equal(sanitizeExcelText("=CMD|' /C calc'!A0"), "'=CMD|' /C calc'!A0");
  assert.equal(sanitizeExcelText("+SUM(A1:A2)"), "'+SUM(A1:A2)");
  assert.equal(sanitizeExcelText("-1+1"), "'-1+1");
  assert.equal(sanitizeExcelText("@HYPERLINK()"), "'@HYPERLINK()");
  assert.equal(sanitizeExcelText("\t=1+1"), "'\t=1+1");
  assert.equal(sanitizeExcelText("—"), "—");
  assert.equal(sanitizeExcelText("Beton K-250"), "Beton K-250");

  const detail = {
    id: "rab-sec",
    number: "RAB-2026-SEC",
    title: "RAB Security",
    projectId: "proj-sec",
    projectName: "=HYPERLINK(\"https://evil.example\")",
    client: "+Klien Formula",
    location: "-Lokasi Formula",
    date: "2026-11-22",
    createdAt: "2026-11-22T00:00:00Z",
    itemCount: 1,
    total: 1000,
    items: [
      {
        id: "sec-1",
        description: "=1+1",
        volume: 1,
        unit: "@m2",
        unitPrice: 1000,
        groupName: "=GROUP",
      },
    ],
  };
  const profile = {
    name: "=PT Evil",
    address: "",
    phone: "",
    email: "",
    currency: "IDR",
  };

  const wb = await buildRabWorkbook(detail, profile);
  const worksheet = worksheetByName(wb, "RAB");
  const stringValues = [];
  worksheet.eachRow({ includeEmpty: false }, (row) => {
    row.eachCell({ includeEmpty: false }, (cell) => {
      if (typeof cell.value === "string") stringValues.push(cell.value);
    });
  });

  assert.ok(stringValues.includes("'=PT Evil"));
  assert.ok(stringValues.includes("'=HYPERLINK(\"https://evil.example\")"));
  assert.ok(stringValues.includes("'+Klien Formula"));
  assert.ok(stringValues.includes("'-Lokasi Formula"));
  assert.ok(stringValues.includes("'=GROUP"));
  assert.ok(stringValues.includes("'=1+1"));
  assert.ok(stringValues.includes("'@m2"));

  const buffer = await rabExcel.rabExcelBuffer(detail, profile);
  assert.ok(buffer instanceof ArrayBuffer);
  const unzipped = unzipSync(new Uint8Array(buffer));
  const sheetXml = strFromU8(unzipped["xl/worksheets/sheet2.xml"]);
  const header = rabExcel.buildRabExcelHeader(detail, profile);
  assert.ok(
    sheetXml.includes(
      `<pane ySplit="${header.headerRow}" topLeftCell="A${header.firstTableRow}" activePane="bottomLeft" state="frozen"/>`,
    ),
  );
  assert.ok(sheetXml.includes('paperSize="9"'));
  assert.ok(sheetXml.includes('orientation="landscape"'));
  assert.ok(sheetXml.includes('fitToWidth="1"'));
  assert.ok(sheetXml.includes('fitToHeight="0"'));
  const workbookXml = strFromU8(unzipped["xl/workbook.xml"]);
  assert.ok(
    workbookXml.includes(`&apos;RAB&apos;!$${header.headerRow}:$${header.headerRow}`),
  );
  assert.ok(workbookXml.includes('fullCalcOnLoad="1"'));

  // Nama sheet dengan karakter khusus di-escape native oleh ExcelJS.
  const specialWorkbook = new ExcelJS.Workbook();
  const specialSheet = specialWorkbook.addWorksheet("RAB & <Test>");
  specialSheet.pageSetup.printTitlesRow = "9:9";
  const specialFiles = unzipSync(
    excelOutputToBytes(await specialWorkbook.xlsx.writeBuffer()),
  );
  const specialWorkbookXml = strFromU8(specialFiles["xl/workbook.xml"]);
  assert.ok(specialWorkbookXml.includes("&apos;RAB &amp; &lt;Test&gt;&apos;!$9:$9"));
});

test("H5 regression: group -> item_group without subgroup is promoted to subgroup in import, tree, and display", () => {
  const matrix = [
    ["No", "Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan", "Jumlah Harga"],
    ["I", "PEKERJAAN STRUKTUR", null, null, null, null],
    ["1", "Pekerjaan Beton Bertulang", null, null, null, null],
    [1, "Beton Kolom", 2, "m3", 1000000, 2000000],
    [2, "Beton Balok", 1, "m3", 1000000, 1000000],
  ];

  const mapping = mapColumns(resolveHeader(matrix, 0).labels);
  const plan = classifyImportMatrix(matrix, mapping, 0);

  assert.equal(plan.codeColumn, 0);
  assert.equal(plan.rows.find((row) => row.rowNumber === 3)?.kind, "subgroup");
  assert.equal(plan.counts.subgroup, 1);
  assert.equal(plan.counts.item_group, 0);

  for (const row of plan.items) {
    assert.equal(row.groupName, "I PEKERJAAN STRUKTUR");
    assert.equal(row.subgroupName, "1 Pekerjaan Beton Bertulang");
    assert.equal(row.itemGroupName, null);
  }

  assert.deepEqual(
    excelImport.buildStructureTree(plan.items).map((node) => [
      node.level,
      node.label,
      node.itemCount,
    ]),
    [
      [1, "I PEKERJAAN STRUKTUR", 2],
      [2, "1 Pekerjaan Beton Bertulang", 2],
    ],
  );

  // Raw tree rows with only group + itemGroupName also normalize consistently.
  const rawTree = excelImport.buildStructureTree([
    { groupName: "G", subgroupName: null, itemGroupName: "IG", amount: 100 },
  ]);
  assert.deepEqual(
    rawTree.map((node) => [node.level, node.label, node.subtotal]),
    [
      [1, "G", 100],
      [2, "IG", 100],
    ],
  );

  const hierarchy = loadTsModule(path.join(repoRoot, "src/lib/rab-hierarchy.ts"));
  const displayRows = hierarchy.buildDisplayRows(plan.items);
  assert.deepEqual(
    displayRows
      .filter((row) => row.kind === "heading")
      .map((row) => [row.depth, row.label]),
    [
      [0, "I PEKERJAAN STRUKTUR"],
      [1, "1 Pekerjaan Beton Bertulang"],
    ],
  );
  assert.equal(hierarchy.hierarchyIndent(plan.items[0]), 2);
});

test("H6 regression: total/subtotal patterns match description and valid numeric rows remain items", () => {
  const matrix = [
    ["No", "Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan", "Jumlah Harga"],
    ["I", "PEKERJAAN STRUKTUR", null, null, null, null],
    [1, "TOTAL BETON STRUCTURE", 2, "m3", 1000000, 2000000],
    [2, "Item Biasa", 3, "m3", 500000, 1500000],
    ["99", "SUBTOTAL PEKERJAAN", null, null, null, 3500000],
    ["100", "GRAND TOTAL", null, null, null, 3500000],
  ];

  const mapping = mapColumns(resolveHeader(matrix, 0).labels);
  const plan = classifyImportMatrix(matrix, mapping, 0);

  // Code column exists, so old label-based match ("99 SUBTOTAL ...") failed.
  assert.equal(plan.codeColumn, 0);
  assert.equal(plan.rows.find((row) => row.rowNumber === 3)?.kind, "item");
  assert.equal(plan.rows.find((row) => row.rowNumber === 5)?.kind, "subtotal");
  assert.equal(plan.rows.find((row) => row.rowNumber === 6)?.kind, "total");
  assert.deepEqual(plan.items.map((row) => row.rowNumber), [3, 4]);
  assert.equal(plan.subtotalChecks.length, 2);
});

test("H6 regression: ignored PPN/Diskon/Pembulatan rows are recorded in plan.notes", () => {
  const matrix = [
    ["No", "Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan", "Jumlah Harga"],
    ["I", "PEKERJAAN STRUKTUR", null, null, null, null],
    [1, "Item A", 2, "m2", 100000, 200000],
    ["", "Diskon 5%", null, null, null, 10000],
    ["", "Pembulatan", null, null, null, 500],
    ["", "GRAND TOTAL", null, null, null, 200500],
    ["", "PPN 11%", null, null, null, 22055],
  ];

  const mapping = mapColumns(resolveHeader(matrix, 0).labels);
  const plan = classifyImportMatrix(matrix, mapping, 0);

  assert.equal(plan.items.length, 1);
  for (const rowNumber of [4, 5, 7]) {
    assert.equal(plan.rows.find((row) => row.rowNumber === rowNumber)?.kind, "note");
    assert.ok(
      plan.notes.some(
        (note) => note.rowNumber === rowNumber && /diabaikan/i.test(note.message),
      ),
      `expected note for admin row ${rowNumber}`,
    );
  }
  assert.ok(plan.notes.some((note) => note.rowNumber === 4 && /Diskon/i.test(note.message)));
  assert.ok(plan.notes.some((note) => note.rowNumber === 5 && /Pembulatan/i.test(note.message)));
  assert.ok(plan.notes.some((note) => note.rowNumber === 7 && /PPN/i.test(note.message)));
});

test("M9 regression: switching GROUP resets local sinceSubtotal scope", () => {
  const matrix = [
    ["No", "Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan", "Jumlah Harga"],
    ["I", "GROUP A", null, null, null, null],
    [1, "Item A", 2, "m2", 100000, 200000],
    ["II", "GROUP B", null, null, null, null],
    ["", "SUBTOTAL", null, null, null, 0],
  ];

  const mapping = mapColumns(resolveHeader(matrix, 0).labels);
  const plan = classifyImportMatrix(matrix, mapping, 0);
  assert.equal(plan.subtotalChecks.length, 1);
  assert.equal(plan.subtotalChecks[0].computedValue, 0);
  assert.equal(plan.subtotalChecks[0].difference, 0);
  assert.equal(hasSubtotalWarning(plan.subtotalChecks[0]), false);
});

test("M9 regression: parseWorkbookFile flags sheets exceeding row or column limits", async () => {
  const wideRow = Array.from({ length: 101 }, (_, index) => `C${index}`);
  const wideWorkbook = new ExcelJS.Workbook();
  addSheet(wideWorkbook, "Wide", [wideRow]);
  addSheet(wideWorkbook, "Small", [["A", "B"], [1, 2]]);

  const parsedWide = await parseWorkbookFile(
    await makeMockExcelFile(wideWorkbook, "wide.xlsx"),
  );
  assert.equal(parsedWide.sheetTruncated["Wide"], true);
  assert.equal(parsedWide.sheetTruncated["Small"], false);
  assert.ok(parsedWide.sheets["Wide"][0].length <= excelImport.MAX_SHEET_COLS);

  const tallRows = Array.from({ length: excelImport.MAX_SHEET_ROWS + 2 }, (_, index) => [
    index,
    `row-${index}`,
  ]);
  const tallWorkbook = new ExcelJS.Workbook();
  addSheet(tallWorkbook, "Tall", tallRows);
  const parsedTall = await parseWorkbookFile(
    await makeMockExcelFile(tallWorkbook, "tall.xlsx"),
  );
  assert.equal(parsedTall.sheetTruncated["Tall"], true);
  assert.ok(parsedTall.sheets["Tall"].length <= excelImport.MAX_SHEET_ROWS);
});

test("H4 regression: Excel SUM formulas chunk arguments to at most 250 per SUM", async () => {
  const ranges = Array.from({ length: 260 }, (_, index) => `F${index + 1}`).join(",");
  const formula = rabExcel.buildExcelSumFormula(ranges);
  const parts = formula.split("+");
  assert.equal(parts.length, 2);
  assert.equal(parts[0].split(",").length, 250);
  assert.equal(parts[1].split(",").length, 10);
  assert.ok(parts.every((part) => part.startsWith("SUM(") && part.endsWith(")")));
  assert.equal(rabExcel.buildExcelSumFormula(""), null);

  const items = Array.from({ length: 260 }, (_, index) => ({
    id: `item-${index}`,
    description: `Pekerjaan ${index}`,
    volume: 1,
    unit: "m2",
    unitPrice: 1000,
    groupName: `G${index}`,
  }));
  const wb = await buildRabWorkbook({
    id: "rab-big",
    number: "RAB-2026-BIG",
    title: "RAB Besar",
    projectId: "proj-big",
    projectName: "Proyek Besar",
    client: "Klien",
    location: "Jakarta",
    date: "2026-11-22",
    createdAt: "2026-11-22T00:00:00Z",
    itemCount: items.length,
    total: 260000,
    items,
  });

  const worksheet = worksheetByName(wb, "RAB");
  let grandTotalRow = null;
  worksheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    if (grandTotalRow !== null) return;
    row.eachCell({ includeEmpty: false }, (cell) => {
      if (grandTotalRow === null && cell.value === "GRAND TOTAL") {
        grandTotalRow = rowNumber;
      }
    });
  });
  assert.ok(grandTotalRow);
  const formulaCell = worksheet.getCell(`F${grandTotalRow}`);
  assert.ok(
    formulaCell.value &&
      typeof formulaCell.value === "object" &&
      typeof formulaCell.value.formula === "string",
  );
  const cellFormula = formulaCell.value.formula;
  assert.ok(cellFormula.includes("+SUM("), "expected chunked grand total formula");
  for (const call of cellFormula.match(/SUM\([^)]*\)/g) ?? []) {
    assert.ok(call.split(",").length <= 250);
  }
});

test("M11/L7 regression: Excel formats avoid dangling decimals, headers show (Rp), and C/E cells sanitize invalid values", async () => {
  const wb = await buildRabWorkbook(
    {
      id: "rab-fmt",
      number: "RAB-2026-FMT",
      title: "RAB Format",
      projectId: "proj-fmt",
      projectName: "Proyek Format",
      client: "Klien",
      location: "Jakarta",
      date: "2026-11-22",
      createdAt: "2026-11-22T00:00:00Z",
      itemCount: 3,
      total: 2053.25,
      items: [
        { id: "f1", description: "Angka Bulat", volume: 2, unit: "m2", unitPrice: 1000 },
        { id: "f2", description: "Angka Pecahan", volume: 1.5, unit: "m3", unitPrice: 35.5 },
        { id: "f3", description: "Angka Negatif", volume: -2, unit: "m2", unitPrice: -100 },
      ],
    },
    { name: "", address: "", phone: "", email: "", currency: "IDR" },
  );

  const worksheet = worksheetByName(wb, "RAB");
  const values = [];
  worksheet.eachRow({ includeEmpty: false }, (row) => {
    row.eachCell({ includeEmpty: false }, (cell) => {
      values.push(cell.value);
    });
  });
  assert.ok(values.includes("Harga Satuan (Rp)"));
  assert.ok(values.includes("Jumlah Harga (Rp)"));

  const rowOf = (description) => {
    let foundRow = null;
    worksheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
      if (foundRow !== null) return;
      row.eachCell({ includeEmpty: false }, (cell) => {
        if (foundRow === null && cell.value === description) foundRow = rowNumber;
      });
    });
    assert.ok(foundRow !== null, `row for ${description} not found`);
    return foundRow;
  };

  const integerRow = rowOf("Angka Bulat");
  const decimalRow = rowOf("Angka Pecahan");
  const invalidRow = rowOf("Angka Negatif");

  assert.equal(worksheet.getCell(`C${integerRow}`).numFmt, "#,##0");
  assert.equal(worksheet.getCell(`E${integerRow}`).numFmt, "#,##0");
  assert.equal(worksheet.getCell(`C${decimalRow}`).numFmt, "#,##0.######");
  assert.equal(worksheet.getCell(`E${decimalRow}`).numFmt, "#,##0.00");

  // Negative volume/price cells are sanitized to 0 instead of written raw.
  assert.equal(worksheet.getCell(`C${invalidRow}`).value, 0);
  assert.equal(worksheet.getCell(`E${invalidRow}`).value, 0);
  const invalidAmount = worksheet.getCell(`F${invalidRow}`).value;
  assert.equal(typeof invalidAmount, "object");
  assert.equal(invalidAmount.formula, `C${invalidRow}*E${invalidRow}`);
  // ExcelJS menyimpan cached result 0 di XML tetapi menghilangkan properti
  // `result` pada objek nilai in-memory (0 dianggap falsy oleh model baca).
  assert.equal(invalidAmount.result ?? 0, 0);
});

test("L7 regression: comparison workbook merges the Proyek metadata row label across B:E", async () => {
  const comparisonExcel = loadTsModule(
    path.join(repoRoot, "src/lib/rab-compare-excel.ts"),
  );
  const input = {
    projectName: "Proyek Perbandingan",
    baseline: { title: "Acuan", number: "RAB-2026-A" },
    comparison: { title: "Pembanding", number: "RAB-2026-B" },
    result: {
      rows: [],
      baselineItems: 0,
      comparisonItems: 0,
      itemDelta: 0,
      baselineTotal: 0,
      comparisonTotal: 0,
      difference: 0,
      percent: null,
      direction: "same",
    },
  };
  const workbook = await comparisonExcel.buildComparisonWorkbook(input);
  const worksheet = workbook.worksheets[0];
  assert.equal(worksheet.name, "Perbandingan");
  assert.ok(worksheet.model.merges.includes("B2:E2"));
  assert.ok(worksheet.model.merges.includes("A1:E1"));
  assert.ok(worksheet.model.merges.includes("B6:E6"));
  assert.equal(worksheet.getCell("B2").value, "Proyek Perbandingan");
  assert.equal(worksheet.getCell("A10").value, "Kelompok");
  assert.equal(worksheet.getCell("E10").value, "Selisih %");
  assert.equal(worksheet.getCell("B7").numFmt, "#,##0");
  assert.equal(worksheet.getCell("B8").numFmt, '"Rp" #,##0.00');
  assert.equal(worksheet.getCell("E8").value, "—");

  const buffer = await comparisonExcel.comparisonExcelBuffer(input);
  assert.ok(buffer instanceof ArrayBuffer);
  const loaded = new ExcelJS.Workbook();
  await loaded.xlsx.load(buffer);
  const loadedSheet = loaded.worksheets[0];
  assert.equal(loadedSheet.views[0].state, "frozen");
  assert.equal(loadedSheet.views[0].ySplit, 10);
  assert.equal(loadedSheet.views[0].topLeftCell, "A11");
  assert.equal(loadedSheet.pageSetup.orientation, "landscape");
  assert.equal(loadedSheet.pageSetup.printTitlesRow, "10:10");
});

function recapBaseDetail(items, overrides = {}) {
  const total = items.reduce(
    (sum, item) => sum + (Number.isFinite(item.volume) && item.volume > 0 ? item.volume : 0) * (Number.isFinite(item.unitPrice) && item.unitPrice > 0 ? item.unitPrice : 0),
    0,
  );
  return {
    id: "rab-recap",
    number: "RAB-2026-RCP",
    title: "RAB Rekap",
    projectId: "proj-rcp",
    projectName: "Proyek Rekap",
    client: "Klien Rekap",
    location: "Jakarta",
    date: "2026-11-22",
    createdAt: "2026-11-22T00:00:00Z",
    itemCount: items.length,
    total,
    items,
    ...overrides,
  };
}

function findRowByLabel(worksheet, label) {
  let found = null;
  worksheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    if (found !== null) return;
    row.eachCell({ includeEmpty: false }, (cell) => {
      if (found === null && cell.value === label) found = rowNumber;
    });
  });
  return found;
}

function collectRecapFormulaRows(worksheet) {
  const rows = [];
  worksheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    if (row.getCell(1).value === "GRAND TOTAL") return;
    const label = row.getCell(2).value;
    const amount = row.getCell(3).value;
    if (amount && typeof amount === "object" && typeof amount.formula === "string") {
      rows.push({
        rowNumber,
        label,
        formula: amount.formula,
        result: amount.result ?? 0,
      });
    }
  });
  return rows;
}

test("Batch 6A: buildRabWorkbook produces Rekapitulasi then RAB worksheets", async () => {
  const wb = await buildRabWorkbook(
    recapBaseDetail([
      { id: "r1", description: "Item", volume: 1, unit: "m2", unitPrice: 1000 },
    ]),
  );
  assert.deepEqual(
    wb.worksheets.map((worksheet) => worksheet.name),
    ["Rekapitulasi", "RAB"],
  );
  assert.equal(wb.calcProperties.fullCalcOnLoad, true);
});

test("Batch 6A: Rekapitulasi rows use cross-sheet formulas to matching level-0 subtotals including repeated group names", async () => {
  const items = [
    {
      id: "m1",
      description: "Item A1",
      volume: 1,
      unit: "m2",
      unitPrice: 1000,
      groupName: "Pekerjaan A",
      sortOrder: 1,
    },
    {
      id: "m2",
      description: "Item B1",
      volume: 2,
      unit: "m2",
      unitPrice: 500,
      groupName: "Pekerjaan B",
      sortOrder: 2,
    },
    {
      id: "m3",
      description: "Item A2",
      volume: 3,
      unit: "m2",
      unitPrice: 200,
      groupName: "Pekerjaan A",
      sortOrder: 3,
    },
  ];
  const wb = await buildRabWorkbook(recapBaseDetail(items));
  const recapSheet = worksheetByName(wb, "Rekapitulasi");
  const rabSheet = worksheetByName(wb, "RAB");

  const recapRows = collectRecapFormulaRows(recapSheet);
  assert.deepEqual(
    recapRows.map((row) => [row.label, row.result]),
    [
      ["Pekerjaan A", 1000],
      ["Pekerjaan B", 1000],
      ["Pekerjaan A", 600],
    ],
  );

  const referencedRabRows = [];
  for (const row of recapRows) {
    const match = /^'RAB'!F(\d+)$/.exec(row.formula);
    assert.ok(match, `expected cross-sheet reference, got ${row.formula}`);
    const rabRow = Number(match[1]);
    referencedRabRows.push(rabRow);
    const rabAmount = rabSheet.getCell(`F${rabRow}`).value;
    assert.equal(typeof rabAmount, "object");
    assert.equal(rabAmount.result ?? 0, row.result);
    assert.equal(rabSheet.getCell(`A${rabRow}`).value, `Total ${row.label}`);
  }
  // Repeated group names must point at their own separate occurrence subtotal.
  assert.notEqual(referencedRabRows[0], referencedRabRows[2]);

  // Verify formulas and cached results survive an xlsx write/read round-trip.
  const loaded = new ExcelJS.Workbook();
  await loaded.xlsx.load(await writeWorkbookBytes(wb));
  const loadedRecap = loaded.getWorksheet("Rekapitulasi");
  const loadedRab = loaded.getWorksheet("RAB");
  const loadedRows = collectRecapFormulaRows(loadedRecap);
  assert.deepEqual(
    loadedRows.map((row) => [row.label, row.formula, row.result]),
    recapRows.map((row) => [row.label, row.formula, row.result]),
  );
  for (const row of loadedRows) {
    const match = /^'RAB'!F(\d+)$/.exec(row.formula);
    assert.ok(match);
    const rabAmount = loadedRab.getCell(`F${Number(match[1])}`).value;
    assert.equal(rabAmount.result ?? 0, row.result);
  }
});

test("Batch 6A: Rekapitulasi GRAND TOTAL sums recap rows and matches RAB GRAND TOTAL (including chunking)", async () => {
  const items = [
    {
      id: "t1",
      description: "Item 1",
      volume: 1,
      unit: "m2",
      unitPrice: 1000,
      groupName: "G1",
    },
    {
      id: "t2",
      description: "Item 2",
      volume: 2,
      unit: "m2",
      unitPrice: 500,
      groupName: "G2",
    },
    {
      id: "t3",
      description: "Item 3",
      volume: 3,
      unit: "m2",
      unitPrice: 200,
      groupName: "G1",
    },
  ];
  const wb = await buildRabWorkbook(recapBaseDetail(items));
  const recapSheet = worksheetByName(wb, "Rekapitulasi");
  const rabSheet = worksheetByName(wb, "RAB");
  const recapRows = collectRecapFormulaRows(recapSheet);
  assert.equal(recapRows.length, 3);

  const recapGrandRow = findRowByLabel(recapSheet, "GRAND TOTAL");
  assert.ok(recapGrandRow);
  const recapGrand = recapSheet.getCell(`C${recapGrandRow}`).value;
  assert.equal(typeof recapGrand, "object");
  assert.equal(
    recapGrand.formula,
    `SUM(C${recapRows[0].rowNumber}:C${recapRows[recapRows.length - 1].rowNumber})`,
  );
  assert.equal(recapGrand.result ?? 0, 2600);

  const rabGrandRow = findRowByLabel(rabSheet, "GRAND TOTAL");
  assert.ok(rabGrandRow);
  const rabGrand = rabSheet.getCell(`F${rabGrandRow}`).value;
  assert.equal(rabGrand.result ?? 0, 2600);
  assert.equal(recapGrand.result ?? 0, rabGrand.result ?? 0);

  // More than 250 groups must chunk the GRAND TOTAL SUM arguments.
  const manyItems = Array.from({ length: 260 }, (_, index) => ({
    id: `chunk-${index}`,
    description: `Pekerjaan ${index}`,
    volume: 1,
    unit: "m2",
    unitPrice: 1000,
    groupName: `Kelompok ${index}`,
  }));
  const bigWb = await buildRabWorkbook(recapBaseDetail(manyItems));
  const bigRecap = worksheetByName(bigWb, "Rekapitulasi");
  const bigGrand = bigRecap.getCell(`C${findRowByLabel(bigRecap, "GRAND TOTAL")}`).value;
  assert.equal(typeof bigGrand, "object");
  assert.ok(bigGrand.formula.includes("+"));
  assert.equal(bigGrand.result ?? 0, 260000);
  for (const call of bigGrand.formula.match(/SUM\([^)]*\)/g) ?? []) {
    const range = /^SUM\(C(\d+):C(\d+)\)$/.exec(call);
    assert.ok(range, `unexpected SUM call ${call}`);
    assert.ok(Number(range[2]) - Number(range[1]) + 1 <= 250);
  }
});

test("Batch 6A: flat, 0-item, and mixed grouped/ungrouped RAB produce valid matching Rekapitulasi totals", async () => {
  const checkNoBrokenFormula = (worksheet) => {
    worksheet.eachRow({ includeEmpty: false }, (row) => {
      row.eachCell({ includeEmpty: false }, (cell) => {
        const value = cell.value;
        if (value && typeof value === "object" && typeof value.formula === "string") {
          assert.ok(value.formula.length > 0);
          assert.ok(!/undefined|NaN|#REF!/.test(value.formula));
        }
        if (typeof value === "string") {
          assert.ok(!/undefined|NaN|#REF!/.test(value));
        }
      });
    });
  };

  const compareWithRab = async (detail) => {
    const wb = await buildRabWorkbook(detail);
    const recapSheet = worksheetByName(wb, "Rekapitulasi");
    const rabSheet = worksheetByName(wb, "RAB");
    checkNoBrokenFormula(recapSheet);
    checkNoBrokenFormula(rabSheet);

    const recapGrandRow = findRowByLabel(recapSheet, "GRAND TOTAL");
    assert.ok(recapGrandRow);
    const recapGrand = recapSheet.getCell(`C${recapGrandRow}`).value;
    const recapResult =
      recapGrand && typeof recapGrand === "object" ? recapGrand.result ?? 0 : recapGrand;
    const rabGrandRow = findRowByLabel(rabSheet, "GRAND TOTAL");
    assert.ok(rabGrandRow);
    const rabGrand = rabSheet.getCell(`F${rabGrandRow}`).value;
    const rabResult =
      rabGrand && typeof rabGrand === "object" ? rabGrand.result ?? 0 : rabGrand;
    assert.equal(recapResult, rabResult);
    return { recapSheet, rabSheet, recapRows: collectRecapFormulaRows(recapSheet), recapResult };
  };

  // Flat / ungrouped document (no hierarchy at all).
  const flat = await compareWithRab(
    recapBaseDetail([
      { id: "f1", description: "Item 1", volume: 1, unit: "m2", unitPrice: 1200 },
      { id: "f2", description: "Item 2", volume: 1, unit: "m2", unitPrice: 800 },
    ]),
  );
  assert.equal(flat.recapResult, 2000);
  assert.equal(flat.recapRows.length, 1);
  assert.equal(flat.recapRows[0].label, "Tanpa kelompok");
  assert.match(flat.recapRows[0].formula, /^'RAB'!F\d+$/);
  assert.equal(flat.recapRows[0].result, 2000);

  // 0-item document.
  const empty = await compareWithRab(recapBaseDetail([]));
  assert.equal(empty.recapResult, 0);
  assert.equal(empty.recapRows.length, 0);
  const emptyGrandRow = findRowByLabel(empty.recapSheet, "GRAND TOTAL");
  const emptyGrand = empty.recapSheet.getCell(`C${emptyGrandRow}`).value;
  assert.equal(typeof emptyGrand, "object");
  assert.match(emptyGrand.formula, /^'RAB'!F\d+$/);
  assert.equal(emptyGrand.result ?? 0, 0);

  // Mixed named groups + ungrouped items (non-contiguous ungrouped rows).
  const mixed = await compareWithRab(
    recapBaseDetail([
      {
        id: "mx1",
        description: "Grup 1",
        volume: 1,
        unit: "m2",
        unitPrice: 1000,
        groupName: "Kelompok 1",
        sortOrder: 1,
      },
      {
        id: "mx2",
        description: "Tanpa grup 1",
        volume: 1,
        unit: "m2",
        unitPrice: 250,
        sortOrder: 2,
      },
      {
        id: "mx3",
        description: "Grup 2",
        volume: 1,
        unit: "m2",
        unitPrice: 400,
        groupName: "Kelompok 2",
        sortOrder: 3,
      },
      {
        id: "mx4",
        description: "Tanpa grup 2",
        volume: 1,
        unit: "m2",
        unitPrice: 50,
        sortOrder: 4,
      },
    ]),
  );
  assert.equal(mixed.recapResult, 1700);
  assert.deepEqual(
    mixed.recapRows.map((row) => [row.label, row.result]),
    [
      ["Kelompok 1", 1000],
      ["Kelompok 2", 400],
      ["Tanpa kelompok", 300],
    ],
  );
  const ungrouped = mixed.recapRows.find((row) => row.label === "Tanpa kelompok");
  assert.ok(ungrouped);
  assert.match(ungrouped.formula, /^SUM\('RAB'!F\d+/);
  assert.ok(ungrouped.formula.includes("'RAB'!F"));
});

test("Batch 6A: formula injection payloads are sanitized on Rekapitulasi metadata and group labels", async () => {
  const detail = recapBaseDetail(
    [
      {
        id: "sec-r1",
        description: "=1+1",
        volume: 1,
        unit: "@m2",
        unitPrice: 1000,
        groupName: "=GROUP",
      },
    ],
    {
      projectName: '=HYPERLINK("https://evil.example")',
      number: "+RAB-001",
      client: "-Klien Formula",
      location: "@Lokasi Formula",
    },
  );
  const profile = {
    name: "=PT Evil",
    address: "",
    phone: "=SUM(1,2)",
    email: "",
    currency: "IDR",
  };
  const wb = await buildRabWorkbook(detail, profile);
  const recapSheet = worksheetByName(wb, "Rekapitulasi");
  const strings = [];
  recapSheet.eachRow({ includeEmpty: false }, (row) => {
    row.eachCell({ includeEmpty: false }, (cell) => {
      if (typeof cell.value === "string") strings.push(cell.value);
    });
  });

  assert.ok(strings.includes("'=PT Evil"));
  assert.ok(strings.includes("'=SUM(1,2)"));
  assert.ok(strings.includes('\'=HYPERLINK("https://evil.example")'));
  assert.ok(strings.includes("'+RAB-001"));
  assert.ok(strings.includes("'-Klien Formula"));
  assert.ok(strings.includes("'@Lokasi Formula"));
  assert.ok(strings.includes("'=GROUP"));

  for (const value of strings) {
    assert.ok(
      !/^[\s]*[=+\-@\t\r]/.test(value),
      `unsanitized formula trigger on Rekapitulasi: ${JSON.stringify(value)}`,
    );
  }
});
