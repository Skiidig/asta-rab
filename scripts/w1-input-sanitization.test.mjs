#!/usr/bin/env node
/**
 * W6 (`W6-input-sanitization`) — Wave 1 input parsing, sanitization,
 * DB-length alignment, and corrupt-import guard tests.
 *
 * Covers (read-only sources are exercised, never edited here):
 *  - `parseNumberInput` (src/lib/rab-calc.ts, READ-ONLY)
 *  - `parseSpreadsheetNumber` / `inspectSpreadsheetNumber` /
 *    `normalizeSpreadsheetUnit` / `parseWorkbookFile` (src/lib/excel-import.ts)
 *  - `asText` / `asNonNegativeNumber` / `asUnit` / `slugifyFileName`
 *    (src/lib/supabase/shared.ts)
 *  - `formatIDR*` / `formatPercent` / `formatDate` / `todayLocalISO` /
 *    `getInitials` (src/lib/format.ts)
 *  - `filterCatalogItems` / `catalogCategoryOptions` /
 *    `normalizeCatalogCategory` / `catalogItemToWorkItemPreset`
 *    (src/lib/catalog.ts)
 *  - DB string-length CHECK limits from
 *    supabase/migrations/0006_security_and_precision.sql (READ-ONLY reference)
 *
 * Assertions marked `WAVE2 FINDING` characterise current behaviour of
 * read-only/out-of-ownership code so Wave 2 can flip them when fixing.
 * Assertions marked `FIXED (W6)` pin small bug fixes made in owned files.
 *
 * Run:
 *   node --test scripts/w1-input-sanitization.test.mjs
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
const fflate = rootRequire(path.join(repoRoot, "node_modules/fflate"));

// Transpile TypeScript modules on the fly (same loader pattern as
// scripts/test-excel-import.mjs) so no build step is needed.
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

const rabCalc = loadTsModule(path.join(repoRoot, "src/lib/rab-calc.ts"));
const excelImport = loadTsModule(path.join(repoRoot, "src/lib/excel-import.ts"));
const shared = loadTsModule(path.join(repoRoot, "src/lib/supabase/shared.ts"));
const fmt = loadTsModule(path.join(repoRoot, "src/lib/format.ts"));
const catalog = loadTsModule(path.join(repoRoot, "src/lib/catalog.ts"));
const errors = loadTsModule(path.join(repoRoot, "src/lib/errors.ts"));

const { parseNumberInput } = rabCalc;
const {
  classifyImportMatrix,
  columnLetter,
  detectHeaderRow,
  detectWorkbookMetadata,
  evaluateImportGuard,
  hasValidExcelMagicBytes,
  inspectSpreadsheetNumber,
  isSupportedExcelFileName,
  mapColumns,
  normalizeHeader,
  normalizeSpreadsheetUnit,
  parseSpreadsheetNumber,
  parseWorkbookFile,
  resolveHeader,
} = excelImport;
const { asText, asNonNegativeNumber, asUnit, slugifyFileName } = shared;
const {
  formatDate,
  formatIDR,
  formatIDRMoney,
  formatIDRPrecise,
  formatPercent,
  getInitials,
  todayLocalISO,
} = fmt;
const {
  catalogCategoryOptions,
  catalogItemToWorkItemPreset,
  filterCatalogItems,
  normalizeCatalogCategory,
} = catalog;

/* -------------------------------------------------------------------------- */
/*  Mock File helpers (parseWorkbookFile only needs name/size/arrayBuffer)    */
/* -------------------------------------------------------------------------- */

function rawFile(name, bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return {
    name,
    size: u8.byteLength,
    async arrayBuffer() {
      return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
    },
  };
}

function excelOutputToBytes(output) {
  if (output instanceof ArrayBuffer) return new Uint8Array(output);
  if (ArrayBuffer.isView(output)) {
    return new Uint8Array(output.buffer, output.byteOffset, output.byteLength);
  }
  return new Uint8Array(output);
}

async function workbookFile(workbook, name = "test.xlsx") {
  return rawFile(name, excelOutputToBytes(await workbook.xlsx.writeBuffer()));
}

/* -------------------------------------------------------------------------- */
/*  1a. parseNumberInput — locale parsing, default mode (dotAsDecimal: false) */
/* -------------------------------------------------------------------------- */

test("parseNumberInput (default): comma decimal, Indonesian dot thousands, plain numbers", () => {
  // Comma is always the decimal separator.
  assert.equal(parseNumberInput("2,5"), 2.5);
  assert.equal(parseNumberInput("1.500,50"), 1500.5);
  assert.equal(parseNumberInput("1.500.000,00"), 1500000);
  assert.equal(parseNumberInput("0,500"), 0.5);

  // Indonesian thousands: multiple dots always thousands.
  assert.equal(parseNumberInput("1.500.000"), 1500000);
  assert.equal(parseNumberInput("12.345.678"), 12345678);

  // Single dot followed by 1-2 digits is a decimal separator.
  assert.equal(parseNumberInput("2.5"), 2.5);
  assert.equal(parseNumberInput("2.50"), 2.5);

  // Single dot followed by 3 digits is thousands in default mode.
  assert.equal(parseNumberInput("1.500"), 1500);
  assert.equal(parseNumberInput("12.345"), 12345);
  assert.equal(parseNumberInput("2.555"), 2555);

  // Plain integers and zero.
  assert.equal(parseNumberInput("1500"), 1500);
  assert.equal(parseNumberInput("0"), 0);
  assert.equal(parseNumberInput("0,00"), 0);
  assert.equal(parseNumberInput("0.00"), 0);

  // Surrounding whitespace (space/tab/newline/NBSP) is trimmed.
  assert.equal(parseNumberInput("  1500  "), 1500);
  assert.equal(parseNumberInput("\t\n1.500\n"), 1500);
  assert.equal(parseNumberInput("\u00a01.500\u00a0"), 1500);
});

test("parseNumberInput (dotAsDecimal: true): single dot is always decimal, multi-dot stays thousands", () => {
  assert.equal(parseNumberInput("12.345", { dotAsDecimal: true }), 12.345);
  assert.equal(parseNumberInput("0.333333", { dotAsDecimal: true }), 0.333333);
  assert.equal(parseNumberInput("169.423201", { dotAsDecimal: true }), 169.423201);
  assert.equal(parseNumberInput("1.500", { dotAsDecimal: true }), 1.5);
  assert.equal(parseNumberInput("2.555", { dotAsDecimal: true }), 2.555);
  assert.equal(parseNumberInput("0.500", { dotAsDecimal: true }), 0.5);

  // Multi-dot Indonesian thousands pattern stays thousands even here.
  assert.equal(parseNumberInput("1.500.000", { dotAsDecimal: true }), 1500000);
  assert.equal(parseNumberInput("12.345.678", { dotAsDecimal: true }), 12345678);

  // Comma decimal works the same in both modes.
  assert.equal(parseNumberInput("2,5", { dotAsDecimal: true }), 2.5);
});

test("parseNumberInput: currency prefixes, empty, and non-numeric junk", () => {
  // Non-digit/comma/dot/minus characters are stripped before parsing.
  assert.equal(parseNumberInput("Rp 1.500"), 1500);
  assert.equal(parseNumberInput("Rp1.500,00"), 1500);
  assert.equal(parseNumberInput("IDR 1500"), 1500);
  assert.equal(parseNumberInput("1500 IDR"), 1500);

  assert.equal(parseNumberInput(""), null);
  assert.equal(parseNumberInput("   "), null);
  assert.equal(parseNumberInput("\u00a0"), null);
  assert.equal(parseNumberInput("abc"), null);
  assert.equal(parseNumberInput("Rp"), null);
  assert.equal(parseNumberInput("IDR"), null);
  assert.equal(parseNumberInput("-"), null);
});

test("parseNumberInput: negatives and embedded/double minus signs are rejected", () => {
  assert.equal(parseNumberInput("-5"), null);
  assert.equal(parseNumberInput("-1.500,50"), null);
  assert.equal(parseNumberInput("Rp -5"), null);
  assert.equal(parseNumberInput("-0"), null);
  assert.equal(parseNumberInput("--5"), null);
  assert.equal(parseNumberInput("5-"), null);
  assert.equal(parseNumberInput("1-5"), null);
});

test("parseNumberInput WAVE2 FINDINGS (read-only rab-calc.ts, characterise current behaviour)", () => {
  // WAVE2: international thousands with commas are NOT supported (only the
  // first comma becomes a decimal point, the rest makes Number() fail).
  assert.equal(parseNumberInput("1,500,000"), null);
  assert.equal(parseNumberInput("1,500,000.00"), null);

  // WAVE2: en-US "1,500.50" silently parses as 1.5005 (dots stripped, first
  // comma becomes decimal) instead of 1500.5 or null.
  assert.equal(parseNumberInput("1,500.50"), 1.5005);

  // WAVE2: Indonesian trailing currency dash ",-" is rejected here (the
  // spreadsheet parser accepts it), because ",-" becomes ".-".
  assert.equal(parseNumberInput("Rp 150.000,-"), null);

  // WAVE2: accounting parentheses are stripped, so "(500)" loses its sign
  // and parses as positive 500 (spreadsheet parser treats it as negative).
  assert.equal(parseNumberInput("(500)"), 500);

  // WAVE2: Unicode minus/en-dash are stripped as junk, turning "-5" positive.
  assert.equal(parseNumberInput("\u22125"), 5);
  assert.equal(parseNumberInput("\u20135"), 5);

  // WAVE2: letters are stripped too, so "1e3" parses as 13, not null/1000.
  assert.equal(parseNumberInput("1e3"), 13);

  // WAVE2: internal spaces are stripped ("1 500" -> 1500); the spreadsheet
  // parser rejects the same input as invalid.
  assert.equal(parseNumberInput("1 500"), 1500);
  assert.equal(parseNumberInput("1\u00a0500"), 1500);

  // WAVE2:bare separator-only input returns 0 in default mode (Number("")
  // after removing dots) while dotAsDecimal mode returns null.
  assert.equal(parseNumberInput("."), 0);
  assert.equal(parseNumberInput(".."), 0);
  assert.equal(parseNumberInput(".", { dotAsDecimal: true }), null);
  assert.equal(parseNumberInput(","), null);

  // WAVE2: malformed multi-dot "1.2.3" is mode-dependent: thousands-stripped
  // to 123 by default, but 1.23 with dotAsDecimal.
  assert.equal(parseNumberInput("1.2.3"), 123);
  assert.equal(parseNumberInput("1.2.3", { dotAsDecimal: true }), 1.23);
  assert.equal(parseNumberInput("1..5"), 15);
  assert.equal(parseNumberInput("1..5", { dotAsDecimal: true }), 1.5);

  // Multiple commas never parse in either mode.
  assert.equal(parseNumberInput("1,2,3"), null);
  assert.equal(parseNumberInput("1,,5"), null);

  // Trailing separators are tolerated here (spreadsheet parser rejects them).
  assert.equal(parseNumberInput("1500."), 1500);
  assert.equal(parseNumberInput("1500,"), 1500);
  assert.equal(parseNumberInput(".5"), 0.5);
  assert.equal(parseNumberInput(",5"), 0.5);
});

/* -------------------------------------------------------------------------- */
/*  1b. inspectSpreadsheetNumber / parseSpreadsheetNumber (excel-import.ts)   */
/* -------------------------------------------------------------------------- */

test("inspectSpreadsheetNumber: numeric cells are locale-independent, non-finite/negative classified", () => {
  for (const mode of ["auto", "id-ID", "en-US"]) {
    assert.deepEqual(inspectSpreadsheetNumber(1.234, mode), {
      status: "ok",
      value: 1.234,
      raw: "1.234",
    });
    assert.equal(parseSpreadsheetNumber(0, mode), 0);
    assert.equal(parseSpreadsheetNumber(-0, mode), 0);
    assert.equal(inspectSpreadsheetNumber(-5, mode).status, "negative");
    assert.equal(inspectSpreadsheetNumber(Number.NaN, mode).status, "invalid");
    assert.equal(inspectSpreadsheetNumber(Number.POSITIVE_INFINITY, mode).status, "invalid");
    assert.equal(inspectSpreadsheetNumber(Number.NEGATIVE_INFINITY, mode).status, "invalid");
  }
});

test("inspectSpreadsheetNumber: auto mode never guesses single 3-digit separators", () => {
  for (const ambiguous of ["1,500", "1.500", "150.000", "150,000", "Rp 1.500"]) {
    assert.equal(inspectSpreadsheetNumber(ambiguous, "auto").status, "ambiguous", ambiguous);
    assert.equal(parseSpreadsheetNumber(ambiguous, "auto"), null, ambiguous);
  }

  // Explicit locales resolve the same tokens deterministically.
  assert.equal(parseSpreadsheetNumber("1.500", "id-ID"), 1500);
  assert.equal(parseSpreadsheetNumber("1,500", "id-ID"), 1.5);
  assert.equal(parseSpreadsheetNumber("1.500", "en-US"), 1.5);
  assert.equal(parseSpreadsheetNumber("1,500", "en-US"), 1500);
});

test("inspectSpreadsheetNumber: thousands, decimals, mixed formats, and trailing currency dash", () => {
  // Multi-group thousands are unambiguous in auto mode.
  assert.equal(parseSpreadsheetNumber("1.500.000", "auto"), 1500000);
  assert.equal(parseSpreadsheetNumber("1.500.000", "id-ID"), 1500000);
  assert.equal(inspectSpreadsheetNumber("1.500.000", "en-US").status, "invalid");
  assert.equal(parseSpreadsheetNumber("1,500,000", "auto"), 1500000);
  assert.equal(parseSpreadsheetNumber("1,500,000", "en-US"), 1500000);
  assert.equal(inspectSpreadsheetNumber("1,500,000", "id-ID").status, "invalid");

  // Mixed thousands + decimal.
  assert.equal(parseSpreadsheetNumber("1.500,50", "auto"), 1500.5);
  assert.equal(parseSpreadsheetNumber("1,500.50", "auto"), 1500.5);
  assert.equal(parseSpreadsheetNumber("1.500.000,00", "auto"), 1500000);
  assert.equal(parseSpreadsheetNumber("1,500,000.00", "auto"), 1500000);

  // Unambiguous decimals (leading zero, non-3 fraction digits, 4+ integer digits).
  assert.equal(parseSpreadsheetNumber("0,500", "auto"), 0.5);
  assert.equal(parseSpreadsheetNumber("0.500", "auto"), 0.5);
  assert.equal(parseSpreadsheetNumber("2,5", "auto"), 2.5);
  assert.equal(inspectSpreadsheetNumber("2,5", "en-US").status, "invalid");
  assert.equal(parseSpreadsheetNumber("1000,234", "auto"), 1000.234);
  assert.equal(parseSpreadsheetNumber("1,2345", "auto"), 1.2345);

  // Indonesian trailing ",-" notation.
  assert.equal(parseSpreadsheetNumber("Rp 150.000,-", "auto"), 150000);
  assert.equal(parseSpreadsheetNumber("Rp 150.000,-", "id-ID"), 150000);
  assert.equal(inspectSpreadsheetNumber("Rp 150.000,-", "en-US").status, "invalid");
  assert.equal(parseSpreadsheetNumber("Rp1500,-", "auto"), 1500);
});

test("inspectSpreadsheetNumber: currency prefixes/suffixes, NBSP, tabs, and newlines", () => {
  assert.equal(parseSpreadsheetNumber("Rp 1500", "auto"), 1500);
  assert.equal(parseSpreadsheetNumber("Rp. 1500", "auto"), 1500);
  assert.equal(parseSpreadsheetNumber("rp1500", "auto"), 1500);
  assert.equal(parseSpreadsheetNumber("RP 1500", "auto"), 1500);
  assert.equal(parseSpreadsheetNumber("IDR 1500", "auto"), 1500);
  assert.equal(parseSpreadsheetNumber("idr1500", "auto"), 1500);
  assert.equal(parseSpreadsheetNumber("1500 IDR", "auto"), 1500);
  assert.equal(parseSpreadsheetNumber("  Rp  1500  ", "auto"), 1500);
  assert.equal(parseSpreadsheetNumber("+Rp 1500", "auto"), 1500);
  assert.equal(parseSpreadsheetNumber("Rp +1500", "auto"), 1500);

  // NBSP / tab / newline at the edges are normalised away.
  assert.deepEqual(inspectSpreadsheetNumber("\u00a0\u00a0123\u00a0", "auto").value, 123);
  assert.equal(parseSpreadsheetNumber("\t\n1500\n", "auto"), 1500);
  assert.equal(parseSpreadsheetNumber("1500\r\n", "auto"), 1500);

  // ...but separators *inside* the token are rejected (unlike parseNumberInput).
  assert.equal(inspectSpreadsheetNumber("1 500", "auto").status, "invalid");
  assert.equal(inspectSpreadsheetNumber("1\u00a0500", "auto").status, "invalid");
  assert.equal(inspectSpreadsheetNumber("1\t500", "auto").status, "invalid");
});

test("inspectSpreadsheetNumber: empty, negative, and invalid classification", () => {
  for (const empty of [null, undefined, "", "   ", "\u00a0", "\t\n", " ".repeat(1000)]) {
    assert.equal(inspectSpreadsheetNumber(empty, "auto").status, "empty", JSON.stringify(empty)?.slice(0, 30));
    assert.equal(parseSpreadsheetNumber(empty, "auto"), null);
  }

  for (const negative of [-1, "-5", "-1.500,50", "Rp -1500", "-Rp 1500", "(500)", "(1.500,50)", "( 500 )", "-0"]) {
    assert.equal(inspectSpreadsheetNumber(negative, "auto").status, "negative", String(negative));
    assert.equal(parseSpreadsheetNumber(negative, "auto"), null, String(negative));
  }

  for (const invalid of [
    true,
    false,
    {},
    [],
    new Date(0),
    "abc",
    "10 m2",
    "#DIV/0!",
    "#REF!",
    "1e3",
    "-",
    "--",
    "--5",
    "5-",
    "1-5",
    "(-500)",
    "((500))",
    "1.2.3",
    "1,2,3",
    "1..5",
    "1,,5",
    "1500.",
    "1500,",
    ".5",
    ",5",
    ".",
    ",",
    "Rp",
    "IDR",
    "1500idr",
    "Supply by owner",
    "\u22125",
  ]) {
    assert.equal(inspectSpreadsheetNumber(invalid, "auto").status, "invalid", String(invalid));
    assert.equal(parseSpreadsheetNumber(invalid, "auto"), null, String(invalid));
  }

  // Huge digit strings degrade to invalid/ok numbers, never throw.
  assert.equal(inspectSpreadsheetNumber("9".repeat(400), "auto").status, "invalid");
  assert.equal(parseSpreadsheetNumber("9".repeat(30), "auto"), 1e30);
});

test("normalizeSpreadsheetUnit: recognised variants, custom units preserved and capped", () => {
  assert.deepEqual(normalizeSpreadsheetUnit("m2"), { unit: "m2", raw: "m2", recognized: true });
  assert.deepEqual(normalizeSpreadsheetUnit("M2"), { unit: "m2", raw: "M2", recognized: true });
  assert.deepEqual(normalizeSpreadsheetUnit("m\u00b2"), { unit: "m2", raw: "m\u00b2", recognized: true });
  assert.deepEqual(normalizeSpreadsheetUnit("m3 "), { unit: "m3", raw: "m3", recognized: true });
  assert.equal(normalizeSpreadsheetUnit("TITIK").unit, "titik");
  assert.equal(normalizeSpreadsheetUnit("TITIK").recognized, true);

  // Custom units are preserved verbatim (case included), flagged unrecognised.
  assert.deepEqual(normalizeSpreadsheetUnit("m'"), { unit: "m'", raw: "m'", recognized: false });
  assert.deepEqual(normalizeSpreadsheetUnit("Point"), { unit: "Point", raw: "Point", recognized: false });
  assert.deepEqual(normalizeSpreadsheetUnit("Nos"), { unit: "Nos", raw: "Nos", recognized: false });

  // Empty / whitespace / nullish fall back to "unit".
  for (const empty of [null, undefined, "", "   "]) {
    assert.deepEqual(normalizeSpreadsheetUnit(empty), { unit: "unit", raw: "", recognized: false });
  }

  // Non-string cells are stringified, then treated as custom units.
  assert.equal(normalizeSpreadsheetUnit(5).unit, "5");
  assert.equal(normalizeSpreadsheetUnit(true).unit, "true");

  // Custom unit text is capped at 24 chars (well under the 64-char DB limit).
  const long = normalizeSpreadsheetUnit("x".repeat(80));
  assert.equal(long.unit.length, 24);
  assert.equal(long.raw.length, 80);
});

/* -------------------------------------------------------------------------- */
/*  2. DB string-length constraints (0006) vs client-side handling            */
/* -------------------------------------------------------------------------- */

test("DB length reference: 0006 CHECK limits are exactly as documented", () => {
  const sql = readFileSync(
    path.join(repoRoot, "supabase/migrations/0006_security_and_precision.sql"),
    "utf8",
  );
  const limitFor = (constraint) => {
    const match = sql.match(
      new RegExp(`${constraint}[^;]*?char_length\\((\\w+)\\) <= (\\d+)\\) not valid`),
    );
    assert.ok(match, `constraint ${constraint} not found in 0006 migration`);
    return [match[1], Number(match[2])];
  };

  assert.deepEqual(limitFor("projects_name_length_chk"), ["name", 200]);
  assert.deepEqual(limitFor("projects_client_length_chk"), ["client", 200]);
  assert.deepEqual(limitFor("projects_location_length_chk"), ["location", 300]);
  assert.deepEqual(limitFor("rab_documents_title_length_chk"), ["title", 200]);
  assert.deepEqual(limitFor("rab_items_description_length_chk"), ["description", 2000]);
  assert.deepEqual(limitFor("rab_items_unit_length_chk"), ["unit", 64]);
  assert.deepEqual(limitFor("rab_items_group_name_length_chk"), ["group_name", 250]);
  assert.deepEqual(limitFor("rab_items_subgroup_name_length_chk"), ["subgroup_name", 250]);
  assert.deepEqual(limitFor("rab_items_item_group_name_length_chk"), ["item_group_name", 250]);
  assert.deepEqual(limitFor("price_catalog_name_length_chk"), ["name", 200]);
  assert.deepEqual(limitFor("price_catalog_category_length_chk"), ["category", 100]);
  assert.deepEqual(limitFor("price_catalog_unit_length_chk"), ["unit", 64]);
  assert.deepEqual(limitFor("price_catalog_description_length_chk"), ["description", 2000]);
  assert.deepEqual(limitFor("ahsp_analyses_name_length_chk"), ["name", 200]);
  assert.deepEqual(limitFor("ahsp_analyses_category_length_chk"), ["category", 100]);
  assert.deepEqual(limitFor("ahsp_analyses_unit_length_chk"), ["unit", 64]);
  assert.deepEqual(limitFor("ahsp_analyses_description_length_chk"), ["description", 2000]);
  assert.deepEqual(limitFor("ahsp_components_resource_name_length_chk"), ["resource_name", 200]);
  assert.deepEqual(limitFor("ahsp_components_resource_category_length_chk"), ["resource_category", 100]);
  assert.deepEqual(limitFor("ahsp_components_unit_length_chk"), ["unit", 64]);
});

test("DB length alignment (safe guards): import unit cap, workbook metadata cap, filename slug cap", () => {
  // rab_items.unit <= 64: spreadsheet custom units are capped at 24 chars.
  assert.ok(normalizeSpreadsheetUnit("U".repeat(200)).unit.length <= 64);

  // Workbook metadata values are sliced to 160 chars: inside both the
  // projects.name (200) and projects.location (300) limits.
  const meta = detectWorkbookMetadata(
    [
      ["Project", "P".repeat(300)],
      ["Owner", "O".repeat(300)],
      ["Location", "L".repeat(300)],
    ],
    3,
  );
  assert.equal(meta.project.length, 160);
  assert.equal(meta.location.length, 160);
  assert.ok(meta.project.length <= 200);
  assert.ok(meta.location.length <= 300);

  // File-name slugs default to 60 chars: inside the 200-char name limits.
  assert.equal(slugifyFileName("a".repeat(200), "fb").length, 60);
});

test("DB length alignment WAVE2 FINDINGS: import/catalog/shared pass over-limit strings through untruncated", () => {
  // WAVE2: classifyImportMatrix preserves descriptions longer than the
  // rab_items.description limit (2000) and group labels longer than the
  // group_name/subgroup_name/item_group_name limit (250). Such imports would
  // fail the DB CHECK on insert unless a later layer truncates/validates.
  const matrix = [
    ["No", "Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan"],
    ["I", "G".repeat(300), null, null, null],
    [1, "D".repeat(2500), 1, "U".repeat(80), 1000],
  ];
  const mapping = mapColumns(resolveHeader(matrix, 0).labels);
  const plan = classifyImportMatrix(matrix, mapping, 0);
  assert.equal(plan.items.length, 1);
  assert.equal(plan.problems.length, 0);
  assert.equal(plan.items[0].description.length, 2500);
  assert.ok(plan.items[0].description.length > 2000);
  assert.equal(plan.items[0].groupName.length, 302); // "I " + 300 chars
  assert.ok(plan.items[0].groupName.length > 250);
  // ...but the unit IS capped at 24 by normalizeSpreadsheetUnit (<= 64).
  assert.equal(plan.items[0].unit.length, 24);

  // WAVE2: catalog category is not capped at the 100-char DB limit.
  assert.equal(normalizeCatalogCategory("C".repeat(150)).length, 150);

  // WAVE2: catalog preset copies name/unit verbatim past the 200/64 limits.
  const preset = catalogItemToWorkItemPreset({
    id: "x",
    name: "N".repeat(250),
    category: "Material",
    unit: "U".repeat(80),
    unitPrice: 5,
    description: "",
  });
  assert.equal(preset.description.length, 250);
  assert.equal(preset.unit.length, 80);

  // WAVE2: asUnit (DB read path) does not cap custom units at 64 chars.
  assert.equal(asUnit("U".repeat(100)).length, 100);

  // WAVE2: asText does not trim, so whitespace-only DB text survives as-is.
  assert.equal(asText("   "), "   ");
});

test("whitespace-only inputs: blank import rows skipped, catalog/unit fallbacks apply", () => {
  const matrix = [
    ["Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan"],
    ["   ", "   ", "   ", "   "],
    ["\t", "", "", ""],
    ["Item Valid", 1, "m2", 1000],
  ];
  const mapping = mapColumns(resolveHeader(matrix, 0).labels);
  const plan = classifyImportMatrix(matrix, mapping, 0);
  assert.deepEqual(
    plan.skipped.map((row) => row.rowNumber),
    [2, 3],
  );
  assert.equal(plan.items.length, 1);
  assert.equal(plan.problems.length, 0);

  assert.equal(normalizeCatalogCategory("   "), "Lainnya");
  assert.equal(asUnit("   "), "unit");
  assert.equal(normalizeSpreadsheetUnit("   ").unit, "unit");
});

/* -------------------------------------------------------------------------- */
/*  3. Corrupt import files & malformed state guards                          */
/* -------------------------------------------------------------------------- */

test("parseWorkbookFile: empty, truncated, and spoofed-magic-byte files are rejected", async () => {
  // 0-byte .xlsx
  await assert.rejects(parseWorkbookFile(rawFile("empty.xlsx", new Uint8Array([]))), /bukan format Excel/);

  // Truncated ZIP header only (valid magic, corrupt payload)
  await assert.rejects(
    parseWorkbookFile(rawFile("trunc.xlsx", new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]))),
    /tidak dapat dibaca/,
  );

  // PNG and PDF magic bytes spoofed as .xlsx
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  await assert.rejects(parseWorkbookFile(rawFile("spoofed.xlsx", png)), /bukan format Excel/);
  await assert.rejects(
    parseWorkbookFile(rawFile("spoofed.xlsx", fflate.strToU8("%PDF-1.7 not a spreadsheet"))),
    /bukan format Excel/,
  );

  // Plain text renamed to .xlsx
  await assert.rejects(
    parseWorkbookFile(rawFile("notes.xlsx", fflate.strToU8("No,Uraian,Volume\n1,Beton,2"))),
    /bukan format Excel/,
  );
});

test("parseWorkbookFile: unsupported extensions and legacy .xls handling", async () => {
  const validZip = fflate.zipSync({ "hello.txt": fflate.strToU8("hi") });
  const ole = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

  // Extension is checked before content: even a real ZIP named .csv/.txt fails.
  await assert.rejects(parseWorkbookFile(rawFile("boq.csv", validZip)), /Format berkas tidak didukung/);
  await assert.rejects(parseWorkbookFile(rawFile("boq.txt", validZip)), /Format berkas tidak didukung/);
  await assert.rejects(parseWorkbookFile(rawFile("boq", validZip)), /Format berkas tidak didukung/);
  await assert.rejects(parseWorkbookFile(rawFile("boq.xlsx.pdf", validZip)), /Format berkas tidak didukung/);

  // .xls is recognised so the user gets the legacy-format message...
  await assert.rejects(parseWorkbookFile(rawFile("old.xls", ole)), /tidak didukung; silakan simpan ulang/);
  // ...even if legacy bytes are renamed to .xlsx (OLE magic check)...
  await assert.rejects(parseWorkbookFile(rawFile("old-renamed.xlsx", ole)), /tidak didukung; silakan simpan ulang/);
  // ...and even if a ZIP archive is named .xls (extension checked first).
  await assert.rejects(parseWorkbookFile(rawFile("old.xls", validZip)), /tidak didukung; silakan simpan ulang/);

  // Oversize is checked after extension, before reading bytes off the file.
  const bigCsv = { name: "big.csv", size: 6 * 1024 * 1024, async arrayBuffer() { return new ArrayBuffer(0); } };
  await assert.rejects(parseWorkbookFile(bigCsv), /Format berkas tidak didukung/);
  const bigXlsx = { name: "big.xlsx", size: 6 * 1024 * 1024, async arrayBuffer() { return new ArrayBuffer(0); } };
  await assert.rejects(parseWorkbookFile(bigXlsx), /terlalu besar/);
  const atLimit = { name: "limit.xlsx", size: excelImport.MAX_FILE_BYTES, async arrayBuffer() { return new ArrayBuffer(0); } };
  await assert.rejects(parseWorkbookFile(atLimit), /bukan format Excel/);
});

test("parseWorkbookFile: valid ZIPs without a readable workbook, zero-sheet, and blank workbooks", async () => {
  // Valid ZIP with no workbook parts at all -> ExcelJS loads 0 worksheets.
  const dummyZip = fflate.zipSync({ "hello.txt": fflate.strToU8("hi") });
  await assert.rejects(parseWorkbookFile(rawFile("dummy.xlsx", dummyZip)), /tidak memiliki sheet data/);

  // ZIP whose xl/workbook.xml is garbage -> unreadable.
  const badWorkbookZip = fflate.zipSync({ "xl/workbook.xml": fflate.strToU8("<not valid xml") });
  await assert.rejects(parseWorkbookFile(rawFile("bad.xlsx", badWorkbookZip)), /tidak dapat dibaca/);

  // Workbook with zero worksheets.
  await assert.rejects(
    parseWorkbookFile(await workbookFile(new ExcelJS.Workbook(), "zero.xlsx")),
    /tidak memiliki sheet data/,
  );

  // Workbook with a single blank sheet.
  const blank = new ExcelJS.Workbook();
  blank.addWorksheet("Blank");
  await assert.rejects(parseWorkbookFile(await workbookFile(blank)), /tidak berisi data/);

  // Workbook whose only cells are whitespace strings.
  const whitespace = new ExcelJS.Workbook();
  const ws = whitespace.addWorksheet("WS");
  ws.getCell("A1").value = "   ";
  ws.getCell("B2").value = "\t ";
  await assert.rejects(parseWorkbookFile(await workbookFile(whitespace)), /tidak berisi data/);
});

test("isSupportedExcelFileName and hasValidExcelMagicBytes tables", () => {
  for (const ok of ["a.xlsx", "a.XLSX", "a.Xlsx", "a.xls", "a.XLS", "a.xlsx "]) {
    assert.equal(isSupportedExcelFileName(ok), true, ok);
  }
  for (const bad of ["a.csv", "a.txt", "a.xlsx.pdf", "noext", "a.xlsm", ""]) {
    assert.equal(isSupportedExcelFileName(bad), false, bad);
  }

  assert.equal(hasValidExcelMagicBytes(new Uint8Array([0x50, 0x4b, 0x03, 0x04])), true);
  assert.equal(hasValidExcelMagicBytes(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 99])), true);
  assert.equal(hasValidExcelMagicBytes(new Uint8Array([0x89, 0x50, 0x4e, 0x47])), false);
  assert.equal(hasValidExcelMagicBytes(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0])), false);
  assert.equal(hasValidExcelMagicBytes(new Uint8Array([])), false);
  assert.equal(hasValidExcelMagicBytes(new Uint8Array([0x50, 0x4b, 0x03])), false);
});

test("parseWorkbookFile: RichText, Date, Boolean, hyperlink, formula, and error cells normalise safely", async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("RAB");
  ws.getCell("A1").value = "Uraian Pekerjaan";
  ws.getCell("B1").value = "Volume";
  ws.getCell("C1").value = "Satuan";
  ws.getCell("D1").value = "Harga Satuan";

  // RichText description is flattened to plain text.
  ws.getCell("A2").value = { richText: [{ text: "Beton " }, { text: "K-250", font: { bold: true } }] };
  ws.getCell("B2").value = 2;
  ws.getCell("C2").value = "m3";
  ws.getCell("D2").value = 500000;

  // Date volume cell, boolean unit cell, formula price cell.
  ws.getCell("A3").value = "Item Aneh";
  ws.getCell("B3").value = new Date("2026-11-14T00:00:00.000Z");
  ws.getCell("C3").value = true;
  ws.getCell("D3").value = { formula: "100000*2", result: 200000 };

  // Formula result 0 must survive (ExcelJS drops result:0 from cell.value).
  ws.getCell("A4").value = "Formula Nol";
  ws.getCell("B4").value = { formula: "0", result: 0 };
  ws.getCell("C4").value = "m2";
  ws.getCell("D4").value = { formula: "1/0", result: { error: "#DIV/0!" } };

  // Hyperlink cell keeps its display text.
  ws.getCell("A5").value = { text: "Item Link", hyperlink: "https://example.com" };
  ws.getCell("B5").value = 1;
  ws.getCell("C5").value = "ls";
  ws.getCell("D5").value = 1000;

  // Bare error cell is preserved as its error text.
  ws.getCell("A6").value = "Item Error";
  ws.getCell("B6").value = { error: "#DIV/0!" };
  ws.getCell("C6").value = "m2";
  ws.getCell("D6").value = 1000;

  const parsed = await parseWorkbookFile(await workbookFile(wb));
  const matrix = parsed.sheets.RAB;

  assert.equal(matrix[1][0], "Beton K-250");
  assert.equal(matrix[2][1], "2026-11-14T00:00:00.000Z");
  assert.equal(matrix[2][2], true);
  assert.equal(matrix[2][3], 200000);
  assert.equal(matrix[3][1], 0);
  assert.equal(matrix[3][3], "#DIV/0!");
  assert.equal(matrix[4][0], "Item Link");
  assert.equal(matrix[5][1], "#DIV/0!");

  const mapping = mapColumns(resolveHeader(matrix, 0).labels);
  const plan = classifyImportMatrix(matrix, mapping, 0);

  // RichText and hyperlink items import cleanly...
  assert.deepEqual(
    plan.items.map((item) => item.rowNumber),
    [2, 5],
  );
  assert.equal(plan.items[0].amount, 1000000);

  // ...while the Date-volume, formula-error, and error-cell rows surface as
  // problems with the offending value in the reason (never silently dropped).
  assert.deepEqual(
    plan.problems.map((problem) => problem.rowNumber),
    [3, 4, 6],
  );
  assert.ok(plan.problems[0].reasons.some((reason) => reason.includes("2026-11-14")));
  assert.ok(plan.problems[1].reasons.some((reason) => reason.includes("#DIV/0!")));
  assert.ok(plan.problems[2].reasons.some((reason) => reason.includes("#DIV/0!")));
});

test("headerless sheet: no columns map, no items import, guard blocks import", async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Data");
  ws.getCell("A1").value = "foo";
  ws.getCell("B1").value = "bar";
  ws.getCell("A2").value = "baz";
  ws.getCell("B2").value = 1;

  // The file itself parses (it has data)...
  const parsed = await parseWorkbookFile(await workbookFile(wb));
  const matrix = parsed.sheets.Data;

  // ...but no header row is recognised and nothing maps.
  assert.equal(detectHeaderRow(matrix), 0);
  const mapping = mapColumns(resolveHeader(matrix, 0).labels);
  assert.deepEqual(mapping, {
    description: null,
    volume: null,
    unit: null,
    unitPrice: null,
    amount: null,
  });

  const plan = classifyImportMatrix(matrix, mapping, 0);
  assert.equal(plan.items.length, 0);
  assert.equal(plan.problems.length, 0);
  assert.deepEqual(evaluateImportGuard(plan, false), {
    canReview: true,
    canImport: false,
    requiresPartialConfirmation: false,
    validItemCount: 0,
    problemRowCount: 0,
  });
  // Even explicit confirmation cannot import zero valid items.
  assert.equal(evaluateImportGuard(plan, true).canImport, false);
  assert.deepEqual(evaluateImportGuard(null, true), {
    canReview: false,
    canImport: false,
    requiresPartialConfirmation: false,
    validItemCount: 0,
    problemRowCount: 0,
  });
});

test("column mapping: swapped columns classify correctly, duplicate headers keep the first", () => {
  // Swapped order (price before description) still maps by header label.
  const swapped = [
    ["Harga Satuan", "Volume", "Satuan", "Uraian Pekerjaan"],
    ["100000", "2", "m2", "Item Swapped"],
  ];
  const swappedMapping = mapColumns(resolveHeader(swapped, 0).labels);
  assert.deepEqual(swappedMapping, { description: 3, volume: 1, unit: 2, unitPrice: 0, amount: null });
  const swappedPlan = classifyImportMatrix(swapped, swappedMapping, 0);
  assert.equal(swappedPlan.problems.length, 0);
  assert.equal(swappedPlan.items[0].description, "Item Swapped");
  assert.equal(swappedPlan.items[0].volume, 2);
  assert.equal(swappedPlan.items[0].unitPrice, 100000);

  // Duplicate "Uraian" headers: the first column wins, the second is ignored.
  const duplicate = [
    ["Uraian Pekerjaan", "Uraian", "Volume", "Harga Satuan"],
    ["Item Utama", "Item Cadangan", 3, 50000],
  ];
  const duplicateMapping = mapColumns(resolveHeader(duplicate, 0).labels);
  assert.equal(duplicateMapping.description, 0);
  const duplicatePlan = classifyImportMatrix(duplicate, duplicateMapping, 0);
  assert.equal(duplicatePlan.items[0].description, "Item Utama");

  // Missing required columns stay null rather than guessing.
  const partial = mapColumns(["Uraian Pekerjaan", "Volume"]);
  assert.equal(partial.unitPrice, null);
  assert.equal(partial.unit, null);
  assert.deepEqual(mapColumns([]), {
    description: null,
    volume: null,
    unit: null,
    unitPrice: null,
    amount: null,
  });
  assert.deepEqual(mapColumns(["", "", ""]), {
    description: null,
    volume: null,
    unit: null,
    unitPrice: null,
    amount: null,
  });
});

test("header helpers: columnLetter, normalizeHeader, detectHeaderRow edge cases", () => {
  assert.equal(columnLetter(0), "A");
  assert.equal(columnLetter(25), "Z");
  assert.equal(columnLetter(26), "AA");
  assert.equal(columnLetter(27), "AB");
  assert.equal(columnLetter(51), "AZ");
  assert.equal(columnLetter(52), "BA");
  assert.equal(columnLetter(701), "ZZ");
  assert.equal(columnLetter(702), "AAA");

  assert.equal(normalizeHeader("Harga Satuan (Rp)"), "harga satuan");
  assert.equal(normalizeHeader("Rp Harga"), "harga");
  assert.equal(normalizeHeader(null), "");
  assert.equal(normalizeHeader(undefined), "");
  assert.equal(normalizeHeader(123), "123");

  assert.equal(detectHeaderRow([]), 0);
  assert.equal(detectHeaderRow([[]]), 0);
  assert.equal(detectHeaderRow([["foo", "bar"], ["baz", 1]]), 0);

  // Out-of-range header index resolves to an empty label set, never throws.
  assert.deepEqual(resolveHeader([], 5), { labels: [], usesSecondRow: false });
});

test("classifyImportMatrix WAVE2 FINDING: short first data row can be swallowed as header continuation", () => {
  // WAVE2: when the row right after the header consists only of short tokens
  // (<= 8 chars, <= 4 filled cells), resolveHeader treats it as a second
  // header row — so a legitimate first data row with an empty description
  // disappears from the plan entirely instead of surfacing as a problem.
  const swallowed = [
    ["Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan"],
    ["", 1, "m2", 1000],
    ["Item Valid", 1, "m2", 1000],
  ];
  const resolved = resolveHeader(swallowed, 0);
  assert.equal(resolved.usesSecondRow, true);

  // With a long numeric token the same shape is NOT a header continuation,
  // and the empty-description row correctly surfaces as a problem.
  const surfaced = [
    ["Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan"],
    ["", 123456789, "m2", 1000],
    ["Item Valid", 123456789, "m2", 1000],
  ];
  assert.equal(resolveHeader(surfaced, 0).usesSecondRow, false);
  const mapping = mapColumns(resolveHeader(surfaced, 0).labels);
  const plan = classifyImportMatrix(surfaced, mapping, 0);
  assert.deepEqual(
    plan.problems.map((problem) => problem.rowNumber),
    [2],
  );
  assert.ok(plan.problems[0].reasons.includes("Uraian pekerjaan kosong"));
  assert.equal(plan.items.length, 1);
});

/* -------------------------------------------------------------------------- */
/*  4a. shared.ts — asText / asNonNegativeNumber / asUnit / slugifyFileName    */
/* -------------------------------------------------------------------------- */

test("asText: nullish becomes empty string, everything else preserved verbatim", () => {
  assert.equal(asText(null), "");
  assert.equal(asText(undefined), "");
  assert.equal(asText(""), "");
  assert.equal(asText("Proyek A"), "Proyek A");
  assert.equal(asText("  spasi  "), "  spasi  ");
});

test("asNonNegativeNumber: invalid, negative, and non-finite become 0; plain numbers pass through", () => {
  assert.equal(asNonNegativeNumber(0), 0);
  assert.equal(asNonNegativeNumber(12.5), 12.5);
  assert.equal(asNonNegativeNumber(150000), 150000);
  assert.equal(asNonNegativeNumber("12.5"), 12.5);
  assert.equal(asNonNegativeNumber("1500"), 1500);
  assert.equal(asNonNegativeNumber("  42  "), 42);
  assert.equal(asNonNegativeNumber("1e3"), 1000);

  assert.equal(asNonNegativeNumber(""), 0);
  assert.equal(asNonNegativeNumber("   "), 0);
  assert.equal(asNonNegativeNumber(null), 0);
  assert.equal(asNonNegativeNumber(undefined), 0);
  assert.equal(asNonNegativeNumber("abc"), 0);
  assert.equal(asNonNegativeNumber(-1), 0);
  assert.equal(asNonNegativeNumber("-5"), 0);
  assert.equal(asNonNegativeNumber(Number.NaN), 0);
  assert.equal(asNonNegativeNumber(Number.POSITIVE_INFINITY), 0);
  assert.equal(asNonNegativeNumber(Number.NEGATIVE_INFINITY), 0);
  assert.equal(asNonNegativeNumber("Infinity"), 0);

  // WAVE2: comma-decimal DB strings are not parsed ("1,5" -> NaN -> 0) and
  // dot-thousands strings use JS semantics ("1.500" -> 1.5). DB numeric
  // columns should already be numbers; string inputs must be dot-decimal.
  assert.equal(asNonNegativeNumber("1,5"), 0);
  assert.equal(asNonNegativeNumber("1.500"), 1.5);
});

test("asUnit: custom units preserved (trimmed), blank falls back to 'unit'", () => {
  assert.equal(asUnit(null), "unit");
  assert.equal(asUnit(undefined), "unit");
  assert.equal(asUnit(""), "unit");
  assert.equal(asUnit("   "), "unit");
  assert.equal(asUnit("m2"), "m2");
  assert.equal(asUnit("m'"), "m'");
  assert.equal(asUnit("Point"), "Point");
  assert.equal(asUnit("  Point  "), "Point");
  assert.equal(asUnit("titik"), "titik");
});

test("slugifyFileName: accents stripped, illegal filename chars replaced, symbols-only falls back", () => {
  assert.equal(slugifyFileName("RAB Proyek Café — 2026!", "fb"), "RAB_Proyek_Cafe_2026");
  assert.equal(slugifyFileName("Résumé Ñoño", "fb"), "Resume_Nono");
  assert.equal(slugifyFileName("e\u0301clair", "fb"), "eclair");
  assert.equal(slugifyFileName("STRASSE ß", "fb"), "STRASSE");

  // Every Windows/POSIX illegal character becomes an underscore separator.
  assert.equal(slugifyFileName('a/b\\c:d*e?f"g<h>i|j', "fb"), "a_b_c_d_e_f_g_h_i_j");
  assert.equal(slugifyFileName('/\\:*?"<>|', "fb"), "fb");

  // Symbols-only / empty / underscore-only sources fall back.
  assert.equal(slugifyFileName("!!!", "fallback-name"), "fallback-name");
  assert.equal(slugifyFileName("", "fb"), "fb");
  assert.equal(slugifyFileName("___", "fb"), "fb");
  assert.equal(slugifyFileName("日本語", "fb"), "fb");

  // Leading/trailing separators are stripped; runs collapse to one underscore.
  assert.equal(slugifyFileName("  hello   world  ", "fb"), "hello_world");
  assert.equal(slugifyFileName("__hello__world__", "fb"), "hello_world");
});

test("slugifyFileName FIXED (W6): truncation never leaves a trailing underscore; WAVE2 fallback passthrough", () => {
  // Default cap is 60.
  assert.equal(slugifyFileName("a".repeat(100), "fb").length, 60);
  assert.equal(slugifyFileName("abc", "fb", 2), "ab");
  assert.equal(slugifyFileName("abc", "fb", 0), "fb");

  // FIXED (W6): when the cut lands exactly on a separator, the trailing
  // underscore is stripped again instead of leaking into the file name.
  assert.equal(slugifyFileName("abc_def_ghi", "fb", 4), "abc");
  assert.equal(slugifyFileName(`${"a".repeat(16)}_bbbb`, "fb", 17), "a".repeat(16));

  // WAVE2: the fallback itself is returned verbatim, even when it contains
  // characters that are illegal in file names. Callers pass safe literals
  // ("Dokumen") today; slugifyFileName should sanitise the fallback too.
  assert.equal(slugifyFileName("", "fb/with|illegal"), "fb/with|illegal");
});

/* -------------------------------------------------------------------------- */
/*  4b. format.ts — IDR / percent / date / initials                            */
/* -------------------------------------------------------------------------- */

test("formatIDR: rounds to whole rupiah, id-ID grouping, negatives keep their sign", () => {
  assert.equal(formatIDR(0), "Rp 0");
  assert.equal(formatIDR(150000), "Rp 150.000");
  assert.equal(formatIDR(1250000000), "Rp 1.250.000.000");
  assert.equal(formatIDR(1234.56), "Rp 1.235");
  assert.equal(formatIDR(-1500), "-Rp 1.500");
});

test("formatIDRPrecise always shows 2 decimals; formatIDRMoney strips only integer ,00", () => {
  assert.equal(formatIDRPrecise(0), "Rp 0,00");
  assert.equal(formatIDRPrecise(150000), "Rp 150.000,00");
  assert.equal(formatIDRPrecise(1234.56), "Rp 1.234,56");
  assert.equal(formatIDRPrecise(1234.5), "Rp 1.234,50");
  assert.equal(formatIDRPrecise(1234.567), "Rp 1.234,57");

  // Integer values drop the ",00" suffix...
  assert.equal(formatIDRMoney(0), "Rp 0");
  assert.equal(formatIDRMoney(150000), "Rp 150.000");
  // ...fractional values keep exactly two decimals.
  assert.equal(formatIDRMoney(1234.56), "Rp 1.234,56");
  assert.equal(formatIDRMoney(1234.5), "Rp 1.234,50");
  // Values that round to a whole rupiah at 2dp also strip cleanly.
  assert.equal(formatIDRMoney(0.004), "Rp 0");
  assert.equal(formatIDRMoney(0.005), "Rp 0,01");
});

test("formatIDR/formatIDRPrecise/formatIDRMoney FIXED (W6): non-finite values render as Rp 0", () => {
  // FIXED (W6): Intl renders NaN/Infinity as "RpNaN" / "Rp∞". Non-finite
  // inputs now sanitise to 0, matching formatPercent's existing behaviour.
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.equal(formatIDR(bad), "Rp 0");
    assert.equal(formatIDRPrecise(bad), "Rp 0,00");
    assert.equal(formatIDRMoney(bad), "Rp 0");
  }
});

test("formatPercent: two decimals; NaN/Infinity sanitise to 0,00%", () => {
  assert.equal(formatPercent(0), "0,00%");
  assert.equal(formatPercent(43.75), "43,75%");
  assert.equal(formatPercent(100), "100,00%");
  assert.equal(formatPercent(-20), "-20,00%");
  assert.equal(formatPercent(Number.NaN), "0,00%");
  assert.equal(formatPercent(Number.POSITIVE_INFINITY), "0,00%");
  assert.equal(formatPercent(Number.NEGATIVE_INFINITY), "0,00%");
});

test("formatDate: id-ID short dates; WAVE2 invalid input throws RangeError", () => {
  assert.equal(formatDate("2026-11-14"), "14 Nov 2026");
  // UTC noon keeps the Jakarta calendar day stable in every local timezone.
  assert.equal(formatDate(new Date(Date.UTC(2026, 0, 5, 12))), "5 Jan 2026");

  // WAVE2: invalid dates throw RangeError from Intl instead of degrading.
  // Callers guard with `value ? formatDate(value) : "…"` but a non-empty
  // corrupt DB date string would still crash the render. Wave 2 should
  // decide on a safe fallback (e.g. "") inside formatDate.
  assert.throws(() => formatDate(""), RangeError);
  assert.throws(() => formatDate("invalid"), RangeError);
  assert.throws(() => formatDate("2026-13-45"), RangeError);
  assert.throws(() => formatDate(new Date("invalid")), RangeError);
});

test("todayLocalISO: zero-padded local calendar date, not UTC", () => {
  assert.equal(todayLocalISO(new Date(2026, 0, 5)), "2026-01-05");
  assert.equal(todayLocalISO(new Date(2026, 11, 31, 23, 59)), "2026-12-31");
  assert.equal(todayLocalISO(new Date(2026, 6, 9, 0, 1)), "2026-07-09");
  assert.match(todayLocalISO(), /^\d{4}-\d{2}-\d{2}$/);
});

test("getInitials: empty, single-word, extra-space, and multi-word names", () => {
  assert.equal(getInitials(""), "");
  assert.equal(getInitials("   "), "");
  assert.equal(getInitials("Astaworks"), "A");
  assert.equal(getInitials("x"), "X");
  assert.equal(getInitials("Astaworks Nusantara"), "AN");
  assert.equal(getInitials("  astaworks   nusantara  corp "), "AN");
  assert.equal(getInitials("a b c d"), "AB");
  assert.equal(getInitials("\u00e9clair test"), "\u00c9T");
});

/* -------------------------------------------------------------------------- */
/*  4c. catalog.ts — filtering, categories, presets                            */
/* -------------------------------------------------------------------------- */

function catalogFixture() {
  return [
    { id: "1", name: "Semen Portland", category: "Material", unit: "zak", unitPrice: 68000, description: "" },
    { id: "2", name: "Bata Merah", category: "Material", unit: "bh", unitPrice: 1200, description: "" },
    { id: "3", name: "Tukang Batu", category: "Upah", unit: "hari", unitPrice: 200000, description: "" },
    { id: "4", name: "Cat Custom", category: "Finishing", unit: "liter", unitPrice: 1, description: "" },
    { id: "5", name: "Tanpa Kategori", category: "  ", unit: "m2", unitPrice: 1, description: "" },
  ];
}

test("filterCatalogItems: name query is trimmed/case-insensitive, category filter composes", () => {
  const items = catalogFixture();

  assert.deepEqual(filterCatalogItems(items).map((i) => i.id), ["1", "2", "3", "4", "5"]);
  assert.deepEqual(filterCatalogItems(items, {}).map((i) => i.id), ["1", "2", "3", "4", "5"]);
  assert.deepEqual(filterCatalogItems(items, { query: " SEMEN " }).map((i) => i.id), ["1"]);
  assert.deepEqual(filterCatalogItems(items, { query: "bata" }).map((i) => i.id), ["2"]);
  assert.deepEqual(filterCatalogItems(items, { query: "tidak-ada" }).map((i) => i.id), []);

  assert.deepEqual(filterCatalogItems(items, { category: "Material" }).map((i) => i.id), ["1", "2"]);
  assert.deepEqual(filterCatalogItems(items, { category: " Material " }).map((i) => i.id), ["1", "2"]);
  assert.deepEqual(filterCatalogItems(items, { category: "all" }).map((i) => i.id), ["1", "2", "3", "4", "5"]);
  assert.deepEqual(filterCatalogItems(items, { query: "  ", category: "Upah" }).map((i) => i.id), ["3"]);
  assert.deepEqual(filterCatalogItems(items, { query: "semen", category: "Upah" }).map((i) => i.id), []);
});

test("filterCatalogItems WAVE2 FINDINGS: category match is case-sensitive ('All'/'material' match nothing)", () => {
  const items = catalogFixture();
  // WAVE2: only the exact lowercase "all" means "every category"; "All" or
  // "ALL" filter by a literal category named "All" and match nothing.
  assert.deepEqual(filterCatalogItems(items, { category: "All" }).map((i) => i.id), []);
  // WAVE2: category comparison is case-sensitive, unlike the name query.
  assert.deepEqual(filterCatalogItems(items, { category: "material" }).map((i) => i.id), []);
});

test("filterCatalogItems/catalogCategoryOptions FIXED (W6): malformed rows no longer crash the picker", () => {
  // FIXED (W6): a malformed row with a null name previously threw
  // "Cannot read properties of null" as soon as a query was typed; a null
  // category previously threw inside catalogCategoryOptions. Both helpers
  // now tolerate nullish fields from corrupt/legacy rows.
  const malformed = [
    { id: "ok", name: "Semen", category: "Material", unit: "zak", unitPrice: 1, description: "" },
    { id: "null-name", name: null, category: "Material", unit: "zak", unitPrice: 1, description: "" },
    { id: "null-category", name: "Bata", category: null, unit: "bh", unitPrice: 1, description: "" },
  ];

  assert.deepEqual(filterCatalogItems(malformed, { query: "semen" }).map((i) => i.id), ["ok"]);
  assert.deepEqual(filterCatalogItems(malformed, { query: "bata" }).map((i) => i.id), ["null-category"]);
  assert.deepEqual(catalogCategoryOptions(malformed), [
    "Material",
    "Pekerjaan",
    "Upah",
    "Alat",
    "Lainnya",
  ]);
});

test("catalogCategoryOptions: built-ins first, custom categories appended once, blanks skipped", () => {
  assert.deepEqual(catalogCategoryOptions(), ["Material", "Pekerjaan", "Upah", "Alat", "Lainnya"]);
  assert.deepEqual(catalogCategoryOptions([]), ["Material", "Pekerjaan", "Upah", "Alat", "Lainnya"]);

  const items = catalogFixture();
  assert.deepEqual(catalogCategoryOptions(items), [
    "Material",
    "Pekerjaan",
    "Upah",
    "Alat",
    "Lainnya",
    "Finishing",
  ]);

  // Trailing-space variants of an existing category are trimmed/deduped, and
  // whitespace-only categories are skipped entirely.
  const dupes = [
    { id: "a", name: "A", category: " Material ", unit: "m2", unitPrice: 1, description: "" },
    { id: "b", name: "B", category: "Finishing ", unit: "m2", unitPrice: 1, description: "" },
    { id: "c", name: "C", category: "Finishing", unit: "m2", unitPrice: 1, description: "" },
  ];
  assert.deepEqual(catalogCategoryOptions(dupes), [
    "Material",
    "Pekerjaan",
    "Upah",
    "Alat",
    "Lainnya",
    "Finishing",
  ]);

  // WAVE2: dedupe is case-sensitive, so a stored "material" category appears
  // alongside the built-in "Material" in the picker.
  const lower = [{ id: "a", name: "A", category: "material", unit: "m2", unitPrice: 1, description: "" }];
  assert.ok(catalogCategoryOptions(lower).includes("material"));
  assert.ok(catalogCategoryOptions(lower).includes("Material"));
});

test("normalizeCatalogCategory: trims valid values, falls back to 'Lainnya' for blank/non-string input", () => {
  assert.equal(normalizeCatalogCategory("Material"), "Material");
  assert.equal(normalizeCatalogCategory("  Upah\t"), "Upah");
  assert.equal(normalizeCatalogCategory(""), "Lainnya");
  assert.equal(normalizeCatalogCategory("   "), "Lainnya");
  assert.equal(normalizeCatalogCategory(null), "Lainnya");
  assert.equal(normalizeCatalogCategory(undefined), "Lainnya");
  assert.equal(normalizeCatalogCategory(42), "Lainnya");
  assert.equal(normalizeCatalogCategory({}), "Lainnya");
  assert.equal(normalizeCatalogCategory(true), "Lainnya");
});

test("catalogItemToWorkItemPreset: snapshot of exactly description/unit/unitPrice", () => {
  const item = {
    id: "1",
    name: "Semen Portland 50kg",
    category: "Material",
    unit: "zak",
    unitPrice: 68000,
    description: "Deskripsi katalog yang tidak ikut",
  };

  const preset = catalogItemToWorkItemPreset(item);
  assert.deepEqual(preset, { description: "Semen Portland 50kg", unit: "zak", unitPrice: 68000 });
  assert.deepEqual(Object.keys(preset).sort(), ["description", "unit", "unitPrice"]);

  // Snapshot semantics: later mutations of the catalog row do not leak in.
  item.unitPrice = 1;
  item.name = "Berubah";
  assert.equal(preset.unitPrice, 68000);
  assert.equal(preset.description, "Semen Portland 50kg");
});

/* -------------------------------------------------------------------------- */
/*  4d. errors.ts — toErrorMessage (read-only context)                         */
/* -------------------------------------------------------------------------- */

test("toErrorMessage: Error/string/object messages surface, everything else falls back", () => {
  assert.equal(errors.toErrorMessage(new Error("Gagal simpan")), "Gagal simpan");
  assert.equal(errors.toErrorMessage(new Error("   ")), "Terjadi kesalahan yang tidak diketahui.");
  assert.equal(errors.toErrorMessage("teks error"), "teks error");
  assert.equal(errors.toErrorMessage("   "), "Terjadi kesalahan yang tidak diketahui.");
  assert.equal(errors.toErrorMessage({ message: "dari objek" }), "dari objek");
  assert.equal(errors.toErrorMessage({ message: 42 }), "Terjadi kesalahan yang tidak diketahui.");
  assert.equal(errors.toErrorMessage(null), "Terjadi kesalahan yang tidak diketahui.");
  assert.equal(errors.toErrorMessage(undefined), "Terjadi kesalahan yang tidak diketahui.");
  assert.equal(errors.toErrorMessage(42), "Terjadi kesalahan yang tidak diketahui.");
  assert.equal(errors.toErrorMessage(new Error(""), "Fallback kustom"), "Fallback kustom");
  assert.equal(errors.toErrorMessage(null, "Fallback kustom"), "Fallback kustom");
});
