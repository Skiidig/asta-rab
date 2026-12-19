#!/usr/bin/env node
/**
 * W2-1 (`W2-1-parsing-export-guards`) — Wave 2 hardening tests for
 * `parseNumberInput` (src/lib/rab-calc.ts), `formatDate` (src/lib/format.ts),
 * and the Excel/PDF export guards (src/lib/rab-excel.ts, src/lib/rab-pdf.ts).
 *
 * Legacy conventions pinned by scripts/calc-core.test.mjs are preserved
 * (Indonesian `1.500` / `2,5` / `1.500.000`, `dotAsDecimal` quantities such
 * as `12.345` / `0.333333`, and multi-dot `1.2.3` -> `1.23` in
 * `dotAsDecimal` mode); the malformed inputs Wave 1 characterised as
 * Wave-2 findings now return `null` / `"—"` / a neutralized cell instead.
 *
 * Run:
 *   node --test scripts/w2-parsing-export-guards.test.mjs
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

const core = createLoader();
const rabCalc = core.load("src/lib/rab-calc.ts");
const fmt = core.load("src/lib/format.ts");
const rabExcel = core.load("src/lib/rab-excel.ts");
const rabPdf = core.load("src/lib/rab-pdf.ts");

const { parseNumberInput } = rabCalc;
const MODES = [{}, { dotAsDecimal: true }, { dotAsDecimal: false }];

/** Assert `null` in every mode, so mode flags cannot resurrect bad input. */
function assertNullEverywhere(raw) {
  for (const options of MODES) {
    assert.equal(
      parseNumberInput(raw, options),
      null,
      `${JSON.stringify(raw)} (${JSON.stringify(options)})`,
    );
  }
}

/* -------------------------------------------------------------------------- */
/*  parseNumberInput — sign & notation guards                                 */
/* -------------------------------------------------------------------------- */

test("parseNumberInput W2-1: accounting negatives and Unicode minus/dashes are rejected", () => {
  for (const raw of [
    "(500)",
    "(1.500,50)",
    "(Rp 150.000,-)",
    "( 500 )",
    "((500))",
    "\u22125", // U+2212 MINUS SIGN
    "\u22121.500,50",
    "\u20135", // U+2013 EN DASH
    "\u20145", // U+2014 EM DASH
  ]) {
    assertNullEverywhere(raw);
  }
});

test("parseNumberInput W2-1: scientific notation is rejected, not stripped to digits", () => {
  // Must NOT strip the `e` and parse as 13 / 16 / 252 etc.
  for (const raw of ["1e3", "1E6", "1e6", "2.5e-2", "1.5E2", "-1e12"]) {
    assertNullEverywhere(raw);
  }
});

test("parseNumberInput W2-1: lone/repeated/leading/trailing separators return null, never 0", () => {
  for (const raw of [
    ".",
    "..",
    ",",
    ",,",
    "-",
    "--",
    "123.",
    ".5",
    ",5",
    "1500.",
    "1500,",
    "1..5",
    "1,,5",
    ".,",
    "5-",
    "1-5",
  ]) {
    assertNullEverywhere(raw);
  }
});

/* -------------------------------------------------------------------------- */
/*  parseNumberInput — accepted formats                                       */
/* -------------------------------------------------------------------------- */

test("parseNumberInput W2-1: Indonesian trailing currency dash ,- is stripped", () => {
  assert.equal(parseNumberInput("Rp 150.000,-"), 150000);
  assert.equal(parseNumberInput("150.000,-"), 150000);
  assert.equal(parseNumberInput("Rp 500,-"), 500);
  assert.equal(parseNumberInput("Rp 1.500,-"), 1500);
  assert.equal(parseNumberInput("1500,-"), 1500);
});

test("parseNumberInput W2-1: mixed separators — rightmost is decimal with valid grouping", () => {
  // en-US style (comma thousands, dot decimal).
  assert.equal(parseNumberInput("1,500.50"), 1500.5);
  assert.equal(parseNumberInput("1,234,567.89"), 1234567.89);
  assert.equal(parseNumberInput("1,500,000.00"), 1500000);
  // Indonesian style (dot thousands, comma decimal).
  assert.equal(parseNumberInput("1.500,50"), 1500.5);
  assert.equal(parseNumberInput("1.234.567,89"), 1234567.89);
  assert.equal(parseNumberInput("1.500.000,00"), 1500000);
  assert.equal(parseNumberInput("1.500.000,50", { dotAsDecimal: true }), 1500000.5);
  // Mode-independent, and a single leading zero group is a valid grouping.
  assert.equal(parseNumberInput("1,500.50", { dotAsDecimal: true }), 1500.5);
  assert.equal(parseNumberInput("0,500.50"), 500.5);
});

test("parseNumberInput W2-1: malformed/ambiguous mixed groupings return null", () => {
  for (const raw of [
    "1,50.50",
    "1.2.3,4",
    "1,23.45",
    "1.23,45",
    "1234,567.89", // first thousands group wider than 3 digits
    "1.2345,67", // trailing thousands group wider than 3 digits
    "1,500,500", // comma-only multi-group: comma stays the decimal mark
    "1,500,000",
    "1,2,3",
    "1.500,50.25", // decimal separator repeated inside the integer part
  ]) {
    assertNullEverywhere(raw);
  }
  assert.equal(parseNumberInput("2,5,5", { dotAsDecimal: true }), null);
});

test("parseNumberInput W2-1: legacy Indonesian/quantity conventions still parse (calc-core pins)", () => {
  // Default mode.
  assert.equal(parseNumberInput("1.500"), 1500);
  assert.equal(parseNumberInput("1.500.000"), 1500000);
  assert.equal(parseNumberInput("12.345"), 12345);
  assert.equal(parseNumberInput("2,5"), 2.5);
  assert.equal(parseNumberInput("Rp 1.000"), 1000);
  assert.equal(parseNumberInput("0,500"), 0.5);
  assert.equal(parseNumberInput("2.5"), 2.5);

  // dotAsDecimal mode (volumes/coefficients).
  const dot = { dotAsDecimal: true };
  assert.equal(parseNumberInput("12.345", dot), 12.345);
  assert.equal(parseNumberInput("0.333333", dot), 0.333333);
  assert.equal(parseNumberInput("169.423201", dot), 169.423201);
  assert.equal(parseNumberInput("1.500.000", dot), 1500000);
  assert.equal(parseNumberInput("2,5", dot), 2.5);
  // Pinned by calc-core: extra dots after the first decimal dot are dropped.
  assert.equal(parseNumberInput("1.2.3", dot), 1.23);
});

/* -------------------------------------------------------------------------- */
/*  formatDate guard                                                          */
/* -------------------------------------------------------------------------- */

test("formatDate W2-1: empty/corrupt input renders em dash instead of throwing", () => {
  // Valid dates are unchanged.
  assert.equal(fmt.formatDate("2026-11-14"), "14 Nov 2026");
  assert.equal(fmt.formatDate(new Date(Date.UTC(2026, 0, 5, 12))), "5 Jan 2026");

  for (const bad of [
    "",
    "   ",
    "\t\n",
    "not-a-date",
    "invalid",
    "2026-13-45",
    new Date(Number.NaN),
    new Date("invalid"),
  ]) {
    assert.equal(fmt.formatDate(bad), "—", JSON.stringify(String(bad)));
  }
});

/* -------------------------------------------------------------------------- */
/*  Excel export guards                                                       */
/* -------------------------------------------------------------------------- */

test("sanitizeExcelText W2-1: leading | and % are neutralized like = + - @", () => {
  for (const payload of [
    "|5+5",
    "%SUM(A1)",
    " |evil",
    "\t%1+1",
    "=SUM(A1:A2)",
    "+1+1",
    "-1+1",
    "@HYPERLINK(\"https://evil.example\")",
  ]) {
    assert.equal(rabExcel.sanitizeExcelText(payload), `'${payload}`, JSON.stringify(payload));
  }

  // `|` / `%` away from the start stay untouched, as does safe text.
  for (const safe of ["", " ", "Beton K-250", "a|b", "100% selesai", "Total =GRUP"]) {
    assert.equal(rabExcel.sanitizeExcelText(safe), safe, JSON.stringify(safe));
  }
});

/* -------------------------------------------------------------------------- */
/*  Filename year fallback (Excel + PDF)                                      */
/* -------------------------------------------------------------------------- */

function fileDetail(overrides = {}) {
  return {
    id: "rab-w2-1",
    number: "RAB-2026-W2",
    title: "RAB W2-1",
    projectId: "proj-w2-1",
    projectName: "Proyek",
    client: "",
    location: "",
    date: "2026-01-01",
    createdAt: "2026-01-01T00:00:00Z",
    total: 0,
    itemCount: 0,
    items: [],
    ...overrides,
  };
}

test("export filenames W2-1: garbage date falls back to createdAt year, then current year", () => {
  const currentYear = String(new Date().getFullYear());
  const cases = [
    // [overrides, expectedYear]
    [{ date: "2026-01-01", createdAt: "2025-01-01T00:00:00Z" }, "2026"], // valid date wins
    [{ date: "2026-13-45", createdAt: "" }, "2026"], // 4-digit prefix still passes
    [{ date: "bad-date", createdAt: "2023-01-01T00:00:00Z" }, "2023"], // garbage -> createdAt
    [{ date: "invalid", createdAt: "2024-06-01T00:00:00Z" }, "2024"],
    [{ date: "not-a-date", createdAt: "2025-03-04T00:00:00Z" }, "2025"],
    [{ date: "", createdAt: "2023-05-05T00:00:00Z" }, "2023"], // empty -> createdAt (legacy)
    [{ date: "bad-date", createdAt: "garbage" }, currentYear], // both garbage -> current
    [{ date: "bad-date", createdAt: "" }, currentYear],
    [{ date: "", createdAt: "" }, currentYear],
  ];

  for (const [overrides, year] of cases) {
    const detail = fileDetail(overrides);
    assert.equal(
      rabExcel.rabExcelFileName(detail),
      `RAB_Proyek_${year}.xlsx`,
      `excel ${JSON.stringify(overrides)}`,
    );
    assert.equal(
      rabPdf.rabPdfFileName(detail),
      `RAB_Proyek_${year}.pdf`,
      `pdf ${JSON.stringify(overrides)}`,
    );
  }
});

test("buildRabExcelHeader W2-1: corrupt/empty dates render em dash instead of throwing", () => {
  const emptyProfile = { name: "", address: "", phone: "", email: "", currency: "IDR" };
  const dateCell = (overrides) => {
    const header = rabExcel.buildRabExcelHeader(fileDetail(overrides), emptyProfile);
    return header.rows[header.clientRow - 1][4];
  };

  assert.equal(dateCell({ date: "2026-01-01", createdAt: "" }), "1 Jan 2026");
  assert.equal(dateCell({ date: "invalid", createdAt: "" }), "—");
  assert.equal(dateCell({ date: "", createdAt: "" }), "—");
});
