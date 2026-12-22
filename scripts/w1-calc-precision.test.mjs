#!/usr/bin/env node
/**
 * W1 hardening tests for calculation and numeric precision:
 * `rab-calc.ts`, `ahsp.ts`, `volume-format.ts`, plus subtotal consistency
 * against `rab-hierarchy.ts` (read-only here).
 *
 * Complements `calc-core.test.mjs` (not modified) with boundary coverage:
 * 6-decimal volumes (`numeric(18, 6)`), floating-point drift over many
 * items, invalid/extreme values (`-0`, negatives, `NaN`, `Infinity`,
 * subnormals, DB numeric maxima), AHSP BigInt half-up cent boundaries and
 * clamping, and volume display/edit round-trips.
 *
 * Tests labelled CHARACTERIZATION pin current behaviour that looks
 * questionable; they are Wave-2 candidates, documented in the W1 summary.
 *
 * Run:
 *   node --test scripts/w1-calc-precision.test.mjs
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
const ahsp = core.load("src/lib/ahsp.ts");
const volumeFormat = core.load("src/lib/volume-format.ts");
const hierarchy = core.load("src/lib/rab-hierarchy.ts");

/** Assert |actual - expected| <= tolerance, with both values finite. */
function assertClose(actual, expected, tolerance, message) {
  assert.ok(Number.isFinite(actual), `${message}: expected finite, got ${actual}`);
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${message}: |${actual} - ${expected}| > ${tolerance}`,
  );
}

function rabItem(id, overrides = {}) {
  return {
    id,
    description: `Item ${id}`,
    volume: 1,
    unit: "m2",
    unitPrice: 1000,
    ...overrides,
  };
}

function ahspComponent(id, resourceCategory, coefficient = 1, unitPrice = 100) {
  return {
    id,
    analysisId: "analysis-1",
    catalogItemId: null,
    resourceName: `Res ${id}`,
    resourceCategory,
    unit: "m2",
    coefficient,
    unitPrice,
    createdAt: "",
    updatedAt: "",
  };
}

/* -------------------------------------------------------------------------- */
/*  rab-calc.ts — sanitizeNumber                                              */
/* -------------------------------------------------------------------------- */

test("rab-calc sanitizeNumber: -0, negatives, NaN/Infinity become 0; tiny/huge finite pass through", () => {
  // -0 must normalize to +0 so amounts and displays never show "-0".
  assert.ok(Object.is(rabCalc.sanitizeNumber(-0), 0));
  assert.ok(Object.is(rabCalc.sanitizeNumber(0), 0));

  for (const value of [-0.0001, -1, -1e12, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.equal(rabCalc.sanitizeNumber(value), 0, `sanitizeNumber(${value})`);
  }

  assert.equal(rabCalc.sanitizeNumber(1e-12), 1e-12);
  assert.equal(rabCalc.sanitizeNumber(5e-324), 5e-324, "smallest subnormal is finite and kept");
  assert.equal(rabCalc.sanitizeNumber(0.000001), 0.000001);
  assert.equal(rabCalc.sanitizeNumber(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER);
  assert.equal(rabCalc.sanitizeNumber(Number.MAX_VALUE), Number.MAX_VALUE);
});

/* -------------------------------------------------------------------------- */
/*  rab-calc.ts — calculateItemAmount                                         */
/* -------------------------------------------------------------------------- */

test("rab-calc calculateItemAmount: 6-decimal volumes and DB-bound maxima stay exact/finite", () => {
  assert.equal(rabCalc.calculateItemAmount({ volume: 0.000001, unitPrice: 1000000 }), 1);
  assert.equal(rabCalc.calculateItemAmount({ volume: 0.333333, unitPrice: 150000 }), 49999.95);
  assert.equal(rabCalc.calculateItemAmount({ volume: 0.9375, unitPrice: 1000000 }), 937500);
  assert.equal(rabCalc.calculateItemAmount({ volume: 312.0625, unitPrice: 21000 }), 6553312.5);
  assert.equal(rabCalc.calculateItemAmount({ volume: 169.423201, unitPrice: 1000 }), 169423.201);

  // Zero on either side is a real +0 (also for -0 volume).
  assert.ok(Object.is(rabCalc.calculateItemAmount({ volume: 0, unitPrice: 999999 }), 0));
  assert.ok(Object.is(rabCalc.calculateItemAmount({ volume: -0, unitPrice: 1000 }), 0));
  assert.equal(rabCalc.calculateItemAmount({ volume: 5, unitPrice: 0 }), 0);

  // Tiny volume is preserved, not rounded away (amount granularity is
  // the caller's/display's concern, not sanitizeNumber's).
  assert.equal(rabCalc.calculateItemAmount({ volume: 1e-12, unitPrice: 1000 }), 1e-9);

  // Within Postgres bounds (volume numeric(18,6) ~1e12, price
  // numeric(16,2) ~1e14) the product stays well inside double range.
  assert.equal(rabCalc.calculateItemAmount({ volume: 999999999999, unitPrice: 99 }), 98999999999901);
  assert.equal(rabCalc.calculateItemAmount({ volume: 1, unitPrice: 99999999999999 }), 99999999999999);
  const maxProduct = rabCalc.calculateItemAmount({ volume: 999999999999, unitPrice: 99999999999999 });
  assert.ok(Number.isFinite(maxProduct));
  assert.ok(maxProduct > 9e25 && maxProduct < 1e26, `max DB-bound product ~1e26, got ${maxProduct}`);

  // CHARACTERIZATION: two finite sanitized inputs can still overflow to
  // Infinity (no product clamping in this plain-number module). Real
  // data cannot reach this through the DB bounds above.
  assert.equal(
    rabCalc.calculateItemAmount({ volume: Number.MAX_VALUE, unitPrice: 2 }),
    Number.POSITIVE_INFINITY,
  );
});

test("rab-calc calculateItemAmount: invalid/negative operands are treated as zero", () => {
  const zeroCases = [
    { volume: Number.NaN, unitPrice: 1000 },
    { volume: 1, unitPrice: Number.NaN },
    { volume: Number.POSITIVE_INFINITY, unitPrice: 1000 },
    { volume: 1, unitPrice: Number.POSITIVE_INFINITY },
    { volume: Number.NEGATIVE_INFINITY, unitPrice: 1000 },
    { volume: 1, unitPrice: Number.NEGATIVE_INFINITY },
    { volume: -0.0001, unitPrice: 1000 },
    { volume: 1, unitPrice: -1e12 },
    { volume: -3, unitPrice: -7 },
  ];
  for (const item of zeroCases) {
    assert.equal(rabCalc.calculateItemAmount(item), 0, JSON.stringify(item));
  }
});

/* -------------------------------------------------------------------------- */
/*  rab-calc.ts — calculateRabTotal & floating-point drift                    */
/* -------------------------------------------------------------------------- */

test("rab-calc calculateRabTotal: empty and invalid-only documents total zero", () => {
  assert.equal(rabCalc.calculateRabTotal([]), 0);
  assert.equal(
    rabCalc.calculateRabTotal([
      { volume: Number.NaN, unitPrice: 100 },
      { volume: -1, unitPrice: 100 },
      { volume: 1, unitPrice: Number.POSITIVE_INFINITY },
    ]),
    0,
  );
});

test("rab-calc exact decimals: 0.1/0.2/19.99 never drift and totals match decimal truth", () => {
  // Single products are computed on integer-scaled decimals, so binary float
  // artifacts never leak into amounts (`0.1 × 3` is 0.3, not 0.30000000000000004).
  assert.equal(rabCalc.calculateItemAmount({ volume: 0.1, unitPrice: 3 }), 0.3);
  assert.equal(rabCalc.calculateItemAmount({ volume: 19.99, unitPrice: 3 }), 59.97);
  assert.equal(rabCalc.calculateItemAmount({ volume: 3, unitPrice: 19.99 }), 59.97);

  // Exact decimal totals — zero accumulation drift regardless of item count.
  const threeTenths = rabCalc.calculateRabTotal([
    { volume: 0.1, unitPrice: 1 },
    { volume: 0.2, unitPrice: 1 },
  ]);
  assert.equal(threeTenths, 0.3);
  assertClose(threeTenths, 0.3, 1e-15, "0.1 + 0.2");

  const threeByThree = rabCalc.calculateRabTotal(
    Array.from({ length: 3 }, () => ({ volume: 0.1, unitPrice: 3 })),
  );
  assert.equal(threeByThree, 0.9);
  assertClose(threeByThree, 0.9, 1e-15, "3 x (0.1 x 3)");

  const hundredTenths = rabCalc.calculateRabTotal(
    Array.from({ length: 100 }, () => ({ volume: 0.1, unitPrice: 1 })),
  );
  assert.equal(hundredTenths, 10);
  assertClose(hundredTenths, 10, 1e-9, "100 x 0.1");

  const thousandTenths = rabCalc.calculateRabTotal(
    Array.from({ length: 1000 }, () => ({ volume: 0.1, unitPrice: 1 })),
  );
  assert.equal(thousandTenths, 100);
  assertClose(thousandTenths, 100, 1e-7, "1000 x 0.1");

  const hundred1999 = rabCalc.calculateRabTotal(
    Array.from({ length: 100 }, () => ({ volume: 19.99, unitPrice: 1 })),
  );
  assert.equal(hundred1999, 1999);
  assertClose(hundred1999, 1999, 1e-9, "100 x 19.99");

  const hundredThirds = rabCalc.calculateRabTotal(
    Array.from({ length: 100 }, () => ({ volume: 0.333333, unitPrice: 3 })),
  );
  assert.equal(hundredThirds, 99.9999);
  assertClose(hundredThirds, 99.9999, 1e-9, "100 x (0.333333 x 3)");
});

/* -------------------------------------------------------------------------- */
/*  rab-calc.ts — parseNumberInput                                            */
/* -------------------------------------------------------------------------- */

test("rab-calc parseNumberInput dotAsDecimal: 6-decimal quantities keep full precision", () => {
  const dot = { dotAsDecimal: true };
  assert.equal(rabCalc.parseNumberInput("0.000001", dot), 0.000001);
  assert.equal(rabCalc.parseNumberInput("0,000001", dot), 0.000001);
  assert.equal(rabCalc.parseNumberInput("0.333333", dot), 0.333333);
  assert.equal(rabCalc.parseNumberInput("169.423201", dot), 169.423201);
  assert.equal(rabCalc.parseNumberInput("0.9375", dot), 0.9375);
  assert.equal(rabCalc.parseNumberInput("312.0625", dot), 312.0625);
  assert.equal(rabCalc.parseNumberInput("12.345", dot), 12.345);
  assert.equal(rabCalc.parseNumberInput("2,5", dot), 2.5);
  assert.equal(rabCalc.parseNumberInput("1.500.000,50", dot), 1500000.5);
  assert.equal(rabCalc.parseNumberInput("1.500.000", dot), 1500000);
  assert.equal(rabCalc.parseNumberInput("0.500", dot), 0.5);
  // FIXED (W2-1): leading/trailing separators are rejected, never parsed.
  assert.equal(rabCalc.parseNumberInput(".5", dot), null);
  assert.equal(rabCalc.parseNumberInput("12.", dot), null);
  assert.equal(rabCalc.parseNumberInput("00012.500", dot), 12.5);
  assert.equal(rabCalc.parseNumberInput("0", dot), 0);
  assert.equal(rabCalc.parseNumberInput(" 12.5 ", dot), 12.5);
});

test("rab-calc parseNumberInput default mode: dot only decimal with 1-2 trailing digits", () => {
  assert.equal(rabCalc.parseNumberInput("1.005", {}), 1005, "3 digits after dot read as thousands");
  assert.equal(rabCalc.parseNumberInput("1.05", {}), 1.05);
  assert.equal(rabCalc.parseNumberInput("1.5", {}), 1.5);
  assert.equal(rabCalc.parseNumberInput("1234.567", {}), 1234567);
  assert.equal(rabCalc.parseNumberInput("1234.567", { dotAsDecimal: true }), 1234.567);
  assert.equal(rabCalc.parseNumberInput("2,5", {}), 2.5);
  assert.equal(rabCalc.parseNumberInput("Rp 1.000", {}), 1000);
  assert.equal(rabCalc.parseNumberInput("1 500", {}), 1500);
});

test("rab-calc parseNumberInput: negatives and garbage are rejected (null), extremes saturate predictably", () => {
  const dot = { dotAsDecimal: true };
  for (const raw of ["-0", "-0.0001", "-1e12", "-5", "-", "", "   ", "abc", ".,", ".", ",", "2,5,5", "5-"]) {
    assert.equal(rabCalc.parseNumberInput(raw, dot), null, JSON.stringify(raw));
  }
  assert.equal(rabCalc.parseNumberInput("9".repeat(400), dot), null, "overflow to Infinity is rejected");

  // Beyond 2^53 the double cannot hold every digit; these pins document
  // the exact double the parser lands on (DB numeric(18,6) maxima are
  // affected the same way when read back as JS numbers).
  assert.equal(rabCalc.parseNumberInput("999999999999.999999", dot), 1000000000000);
  assert.equal(rabCalc.parseNumberInput("9223372036854775807", dot), 9223372036854776000);

  // FIXED (W2-1): scientific notation is rejected instead of stripping the
  // exponent letter (which used to parse "1e6" silently as 16).
  assert.equal(rabCalc.parseNumberInput("1e6", dot), null);
  assert.equal(rabCalc.parseNumberInput("1E6", {}), null);
});

/* -------------------------------------------------------------------------- */
/*  rab-calc.ts — countFilledItems & formatNumberInput                        */
/* -------------------------------------------------------------------------- */

test("rab-calc countFilledItems: only non-blank descriptions count, regardless of numbers", () => {
  assert.equal(rabCalc.countFilledItems([]), 0);
  assert.equal(
    rabCalc.countFilledItems([
      rabItem("a", { description: "Pekerjaan A", volume: 0, unitPrice: 0 }),
      rabItem("b", { description: "   ", volume: 5, unitPrice: 5 }),
      rabItem("c", { description: "\tB\n", volume: 0, unitPrice: 0 }),
      rabItem("d", { description: "", volume: 1, unitPrice: 1 }),
      rabItem("e", { description: "0", volume: 0, unitPrice: 0 }),
    ]),
    3,
  );

  // Runtime-missing description (typed API requires a string) counts as
  // unfilled instead of throwing on `.trim()`.
  assert.equal(rabCalc.countFilledItems([{ volume: 1, unitPrice: 1 }]), 0);
  assert.equal(
    rabCalc.countFilledItems([rabItem("x", { description: null }), rabItem("y")]),
    1,
  );
});

test("rab-calc formatNumberInput: id-ID grouping, 2-decimal rounding, -0/invalid handling", () => {
  assert.equal(rabCalc.formatNumberInput(1500.5), "1.500,5");
  assert.equal(rabCalc.formatNumberInput(0), "0");
  assert.equal(rabCalc.formatNumberInput(-0), "0", "-0 must not display as -0");
  assert.equal(rabCalc.formatNumberInput(-5), "-5");
  assert.equal(rabCalc.formatNumberInput(-0.004999), "0", "negative value rounding to zero shows 0");
  assert.equal(rabCalc.formatNumberInput(Number.NaN), "");
  assert.equal(rabCalc.formatNumberInput(Number.POSITIVE_INFINITY), "");
  assert.equal(rabCalc.formatNumberInput(Number.NEGATIVE_INFINITY), "");

  assert.equal(rabCalc.formatNumberInput(0.005), "0,01");
  assert.equal(rabCalc.formatNumberInput(0.004999), "0");
  assert.equal(rabCalc.formatNumberInput(0.125), "0,13");
  assert.equal(rabCalc.formatNumberInput(999.999), "1.000");
  assert.equal(rabCalc.formatNumberInput(1234567.891), "1.234.567,89");
  assert.equal(rabCalc.formatNumberInput(1000000000000), "1.000.000.000.000");
});

/* -------------------------------------------------------------------------- */
/*  rab-hierarchy consistency with calculateRabTotal                          */
/* -------------------------------------------------------------------------- */

test("rab-hierarchy consistency: depth-0 subtotals + ungrouped items reconcile exactly with calculateRabTotal (no double counting)", () => {
  const items = [
    rabItem("a", { groupName: "G", subgroupName: "S", volume: 0.9375, unitPrice: 1000000, sortOrder: 1 }),
    rabItem("b", { groupName: "G", subgroupName: "S", volume: 0.5, unitPrice: 1000, sortOrder: 2 }),
    rabItem("c", { groupName: "H", volume: 2.5, unitPrice: 400, sortOrder: 3 }),
    rabItem("e", { volume: 1, unitPrice: 7, sortOrder: 4 }),
  ];

  const total = rabCalc.calculateRabTotal(items);
  assert.equal(total, 939007);

  const rows = hierarchy.buildDisplayRows(items);
  const subtotals = rows.filter((row) => row.kind === "subtotal");
  assert.deepEqual(
    subtotals.map((row) => `${row.label}:${row.amount}`),
    ["Subtotal S:938000", "Total G:938000", "Total H:1000"],
  );

  // Depth-0 subtotals cover grouped items only; the ungrouped item has
  // no subtotal row. Depth-0 sum + ungrouped bucket == grand total.
  const depth0Sum = subtotals
    .filter((row) => row.depth === 0)
    .reduce((sum, row) => sum + row.amount, 0);
  assert.equal(depth0Sum, 939000);

  // Summing ALL subtotal rows would double-count (S is inside G);
  // consumers must use depth-0 rows only.
  const allSubtotalSum = subtotals.reduce((sum, row) => sum + row.amount, 0);
  assert.ok(allSubtotalSum > total, "all-depth sum double-counts by design and must not be used");

  const summary = hierarchy.summarizeGroups(items);
  assert.deepEqual(
    summary.rows.map((row) => [row.label, row.itemCount, row.amount]),
    [
      ["G", 2, 938000],
      ["H", 1, 1000],
      ["Tanpa kelompok", 1, 7],
    ],
  );
  assert.equal(summary.itemCount, 4);
  assert.equal(summary.total, total);
  assert.equal(
    summary.rows.reduce((sum, row) => sum + row.amount, 0),
    total,
  );
  assert.equal(depth0Sum + 7, total, "depth-0 subtotals + ungrouped amount reconcile to the grand total");
});

test("rab-hierarchy consistency: grouped-only documents reconcile at depth 0 alone; repeated group labels stay separate occurrences", () => {
  const groupedOnly = [
    rabItem("a", { groupName: "G", subgroupName: "S", volume: 0.9375, unitPrice: 1000000, sortOrder: 1 }),
    rabItem("b", { groupName: "G", subgroupName: "S", volume: 0.5, unitPrice: 1000, sortOrder: 2 }),
    rabItem("c", { groupName: "H", volume: 2.5, unitPrice: 400, sortOrder: 3 }),
  ];
  const total = rabCalc.calculateRabTotal(groupedOnly);
  assert.equal(total, 939000);
  const depth0Sum = hierarchy
    .buildDisplayRows(groupedOnly)
    .filter((row) => row.kind === "subtotal" && row.depth === 0)
    .reduce((sum, row) => sum + row.amount, 0);
  assert.equal(depth0Sum, total);
  assert.equal(hierarchy.summarizeGroups(groupedOnly).total, total);

  const repeated = [
    rabItem("a", { groupName: "G", volume: 0.5, unitPrice: 1000, sortOrder: 1 }),
    rabItem("h", { groupName: "H", volume: 1, unitPrice: 100, sortOrder: 2 }),
    rabItem("c", { groupName: "G", volume: 2, unitPrice: 100, sortOrder: 3 }),
  ];
  const repeatedTotal = rabCalc.calculateRabTotal(repeated);
  assert.equal(repeatedTotal, 800);
  const repeatedSummary = hierarchy.summarizeGroups(repeated);
  assert.deepEqual(
    repeatedSummary.rows.map((row) => [row.label, row.amount]),
    [
      ["G", 500],
      ["H", 100],
      ["G", 200],
    ],
    "each contiguous GROUP occurrence gets its own summary row",
  );
  const repeatedDepth0 = hierarchy
    .buildDisplayRows(repeated)
    .filter((row) => row.kind === "subtotal" && row.depth === 0)
    .map((row) => row.amount);
  assert.deepEqual(repeatedDepth0, [500, 100, 200]);
  assert.equal(repeatedDepth0.reduce((sum, row) => sum + row, 0), repeatedTotal);
});

test("rab-hierarchy consistency: flat documents and 100 fractional items reconcile within float error", () => {
  const flat = [
    rabItem("x", { volume: 0.1, unitPrice: 3 }),
    rabItem("y", { volume: 0.2, unitPrice: 1 }),
  ];
  const flatRows = hierarchy.buildDisplayRows(flat);
  assert.deepEqual(flatRows.map((row) => row.kind), ["item", "item"]);
  const flatSummary = hierarchy.summarizeGroups(flat);
  assert.deepEqual(
    flatSummary.rows.map((row) => [row.label, row.itemCount]),
    [["Tanpa kelompok", 2]],
  );
  assert.equal(flatSummary.rows[0].amount, rabCalc.calculateRabTotal(flat));
  assert.equal(flatSummary.total, rabCalc.calculateRabTotal(flat));

  // 100 fractional items: summarizeGroups accumulates in display order,
  // so its total matches calculateRabTotal bit-for-bit here, while the
  // re-summed group rows differ by float associativity (~1e-14) — far
  // below the half-cent display tolerance.
  const many = Array.from({ length: 100 }, (_, index) =>
    rabItem(`m${index}`, {
      groupName: index < 50 ? "G" : "H",
      subgroupName: "S",
      volume: 0.1,
      unitPrice: 3,
      sortOrder: index + 1,
    }),
  );
  const manyTotal = rabCalc.calculateRabTotal(many);
  const manySummary = hierarchy.summarizeGroups(many);
  assert.equal(manySummary.total, manyTotal);
  assert.equal(manySummary.itemCount, 100);
  assertClose(manyTotal, 30, 1e-9, "100 x (0.1 x 3) total");
  for (const row of manySummary.rows) {
    assertClose(row.amount, 15, 1e-9, `group ${row.label} subtotal`);
    assert.equal(row.itemCount, 50);
  }
  const manyRowSum = manySummary.rows.reduce((sum, row) => sum + row.amount, 0);
  assertClose(manyRowSum, manyTotal, 1e-9, "sum of group rows vs grand total");
});

/* -------------------------------------------------------------------------- */
/*  ahsp.ts — normalizeNonNegative & clamps                                   */
/* -------------------------------------------------------------------------- */

test("ahsp normalizeNonNegative/clamps: coercion table, -0, Infinity->0, and DB-bound clamping", () => {
  assert.ok(Object.is(ahsp.normalizeNonNegative(-0), 0), "-0 normalizes to +0");
  assert.equal(ahsp.normalizeNonNegative(-3), 0);
  assert.equal(ahsp.normalizeNonNegative("-3"), 0);
  assert.equal(ahsp.normalizeNonNegative("12.5"), 12.5);
  assert.equal(ahsp.normalizeNonNegative(" 12.5 "), 12.5);
  assert.equal(ahsp.normalizeNonNegative("1e3"), 1000);
  assert.equal(ahsp.normalizeNonNegative("0x10"), 16, "CHARACTERIZATION: Number() hex coercion passes through");
  assert.equal(ahsp.normalizeNonNegative("abc"), 0);
  assert.equal(ahsp.normalizeNonNegative(""), 0);
  assert.equal(ahsp.normalizeNonNegative(null), 0);
  assert.equal(ahsp.normalizeNonNegative(undefined), 0);
  assert.equal(ahsp.normalizeNonNegative(true), 1, "CHARACTERIZATION: Number(true) coercion passes through");
  assert.equal(ahsp.normalizeNonNegative(false), 0);
  assert.equal(ahsp.normalizeNonNegative([]), 0);
  assert.equal(ahsp.normalizeNonNegative([5]), 5);
  assert.equal(ahsp.normalizeNonNegative({}), 0);
  assert.equal(ahsp.normalizeNonNegative(Number.NaN), 0);
  assert.equal(ahsp.normalizeNonNegative(Number.POSITIVE_INFINITY), 0);
  assert.equal(ahsp.normalizeNonNegative(Number.NEGATIVE_INFINITY), 0);

  assert.equal(ahsp.MAX_AHSP_COEFFICIENT, 999999999999);
  assert.equal(ahsp.MAX_AHSP_UNIT_PRICE, 99999999999999);

  assert.ok(Object.is(ahsp.clampCoefficient(-0), 0));
  assert.equal(ahsp.clampCoefficient("12.5"), 12.5);
  assert.equal(ahsp.clampCoefficient(-5), 0);
  assert.equal(ahsp.clampCoefficient(Number.NaN), 0);
  assert.equal(
    ahsp.clampCoefficient(Number.POSITIVE_INFINITY),
    0,
    "non-finite normalizes to 0 before clamping (not to MAX)",
  );
  assert.equal(ahsp.clampCoefficient(1e20), ahsp.MAX_AHSP_COEFFICIENT);
  assert.equal(ahsp.clampCoefficient(Number.MAX_VALUE), ahsp.MAX_AHSP_COEFFICIENT);
  assert.equal(ahsp.clampCoefficient(ahsp.MAX_AHSP_COEFFICIENT), ahsp.MAX_AHSP_COEFFICIENT);

  assert.equal(ahsp.clampUnitPrice(1e20), ahsp.MAX_AHSP_UNIT_PRICE);
  assert.equal(ahsp.clampUnitPrice(Number.MAX_VALUE), ahsp.MAX_AHSP_UNIT_PRICE);
  assert.equal(ahsp.clampUnitPrice(-1), 0);
});

/* -------------------------------------------------------------------------- */
/*  ahsp.ts — coefficientToMicro / priceToCents                               */
/* -------------------------------------------------------------------------- */

test("ahsp coefficientToMicro: micro scaling, half-micro boundary, 6-decimal and clamped extremes", () => {
  assert.equal(ahsp.coefficientToMicro(0), 0n);
  assert.equal(ahsp.coefficientToMicro(-0), 0n);
  assert.equal(ahsp.coefficientToMicro(1.5), 1500000n);
  assert.equal(ahsp.coefficientToMicro(0.000001), 1n);
  assert.equal(ahsp.coefficientToMicro(0.0000005), 1n, "exact half-micro rounds half-up");
  assert.equal(ahsp.coefficientToMicro(0.0000004), 0n);
  assert.equal(ahsp.coefficientToMicro(0.0000014), 1n);
  assert.equal(ahsp.coefficientToMicro(1.0000005), 1000001n);
  assert.equal(ahsp.coefficientToMicro(0.3333335), 333334n);
  assert.equal(ahsp.coefficientToMicro(169.423201), 169423201n);
  assert.equal(ahsp.coefficientToMicro(0.9375), 937500n);
  assert.equal(ahsp.coefficientToMicro(312.0625), 312062500n);
  assert.equal(ahsp.coefficientToMicro(1e-12), 0n);
  assert.equal(ahsp.coefficientToMicro(5e-324), 0n, "subnormal does not throw in BigInt conversion");

  assert.equal(ahsp.coefficientToMicro(999999999998.5), 999999999998500000n);
  assert.equal(ahsp.coefficientToMicro(ahsp.MAX_AHSP_COEFFICIENT), 999999999999000000n);
  assert.equal(ahsp.coefficientToMicro(1e20), 999999999999000000n, "above MAX clamps to exact MAX micro");
  assert.equal(ahsp.coefficientToMicro(Number.MAX_VALUE), 999999999999000000n);

  for (const value of [-1, -0.0001, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.equal(ahsp.coefficientToMicro(value), 0n, `coefficientToMicro(${value})`);
  }
});

test("ahsp priceToCents: decimal half-cent prices round half-up (binary float must not steal the cent)", () => {
  // Each of these is x.xx5 in decimal; in binary, value*100 lands just
  // below the .5 tie for several of them (e.g. 1.005*100 ===
  // 100.49999999999999), so float Math.round would steal a cent.
  const halfCentCases = [
    [1.005, 101n],
    [1.015, 102n],
    [2.675, 268n],
    [2.345, 235n],
    [35.855, 3586n],
    [10.075, 1008n],
    [1.255, 126n],
    [4.015, 402n],
    [0.005, 1n],
    [0.015, 2n],
    [0.125, 13n],
  ];
  for (const [price, cents] of halfCentCases) {
    assert.equal(ahsp.priceToCents(price), cents, `priceToCents(${price})`);
  }

  assert.equal(ahsp.priceToCents(0.004999), 0n, "just below half a cent rounds down");
  assert.equal(ahsp.priceToCents(0.005001), 1n, "just above half a cent rounds up");
  assert.equal(ahsp.priceToCents(0), 0n);
  assert.equal(ahsp.priceToCents(12.34), 1234n);
  assert.equal(ahsp.priceToCents(19.99), 1999n);
  assert.equal(ahsp.priceToCents(0.30000000000000004), 30n, "float artifact input still lands on 30 cents");
  assert.equal(ahsp.priceToCents(1e-12), 0n);

  assert.equal(ahsp.priceToCents(ahsp.MAX_AHSP_UNIT_PRICE), 9999999999999900n);
  assert.equal(ahsp.priceToCents(1e20), 9999999999999900n, "above MAX clamps to exact MAX cents");
  assert.equal(ahsp.priceToCents(Number.MAX_VALUE), 9999999999999900n);

  for (const value of [-1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.equal(ahsp.priceToCents(value), 0n, `priceToCents(${value})`);
  }
});

/* -------------------------------------------------------------------------- */
/*  ahsp.ts — componentCostCents / componentCost (half-up boundaries)         */
/* -------------------------------------------------------------------------- */

test("ahsp componentCostCents: exact .005 / .004999 / .005001 boundaries round half-up to the cent", () => {
  // Via the price side.
  assert.equal(ahsp.componentCostCents(1, 0.005), 1n, "exact half cent rounds up");
  assert.equal(ahsp.componentCostCents(1, 0.004999), 0n, "below half a cent rounds down");
  assert.equal(ahsp.componentCostCents(1, 0.005001), 1n, "above half a cent rounds up");
  // Via the coefficient side.
  assert.equal(ahsp.componentCostCents(0.005, 1), 1n);
  assert.equal(ahsp.componentCostCents(0.004999, 1), 0n);
  assert.equal(ahsp.componentCostCents(0.005001, 1), 1n);
  // Other exact ties/near-ties.
  assert.equal(ahsp.componentCostCents(0.5, 0.01), 1n, "0.005 exact tie rounds up");
  assert.equal(ahsp.componentCostCents(0.49, 0.01), 0n, "0.0049 rounds down");
  assert.equal(ahsp.componentCostCents(0.51, 0.01), 1n, "0.0051 rounds up");
  assert.equal(ahsp.componentCostCents(2.5, 0.01), 3n, "0.025 tie rounds up to 0.03");
  assert.equal(ahsp.componentCostCents(0.15, 0.1), 2n, "0.015 tie rounds up to 0.02");

  // Decimal half-cent prices keep their cent end-to-end.
  assert.equal(ahsp.componentCostCents(1, 1.005), 101n);
  assert.equal(ahsp.componentCostCents(1, 2.675), 268n);
  assert.equal(ahsp.componentCost(1, 1.005), 1.01);
});

test("ahsp componentCostCents/componentCost: exact integer arithmetic, zero/invalid sides, and MAX extremes", () => {
  assert.equal(ahsp.componentCostCents(0.1, 3), 30n);
  assert.equal(ahsp.componentCost(0.1, 3), 0.3, "exactly 0.3, no 0.30000000000000004");
  assert.equal(ahsp.componentCostCents(0.333333, 150000), 4999995n);
  assert.equal(ahsp.componentCost(0.333333, 150000), 49999.95);
  assert.equal(ahsp.componentCostCents(0.9375, 1000000), 93750000n);
  assert.equal(ahsp.componentCostCents(0.000001, 1000000), 100n);
  assert.equal(ahsp.componentCostCents(1e-12, 1000), 0n, "sub-micro coefficient contributes zero");

  for (const [coefficient, unitPrice] of [
    [0, 1000],
    [1, 0],
    [-0, 1000],
    [1, -0],
    [-5, 1000],
    [1, -5],
    [Number.NaN, 1000],
    [1, Number.NaN],
    [Number.POSITIVE_INFINITY, 1000],
    [1, Number.NEGATIVE_INFINITY],
  ]) {
    assert.equal(
      ahsp.componentCostCents(coefficient, unitPrice),
      0n,
      `componentCostCents(${coefficient}, ${unitPrice})`,
    );
    assert.equal(ahsp.componentCost(coefficient, unitPrice), 0);
  }

  // Both inputs clamp at their DB maxima before multiplying (exact
  // BigInt product, then /1e6 half-up). Number.MAX_VALUE inputs clamp
  // to the same maxima instead of throwing or overflowing to Infinity.
  const maxCents = 9999999999989900000000000100n;
  assert.equal(
    ahsp.componentCostCents(ahsp.MAX_AHSP_COEFFICIENT, ahsp.MAX_AHSP_UNIT_PRICE),
    maxCents,
  );
  assert.equal(ahsp.componentCostCents(Number.MAX_VALUE, Number.MAX_VALUE), maxCents);
  const maxCost = ahsp.componentCost(Number.MAX_VALUE, Number.MAX_VALUE);
  assert.ok(Number.isFinite(maxCost));
  assert.ok(maxCost > 9e25 && maxCost < 1e26, `clamped max cost ~1e26, got ${maxCost}`);
});

/* -------------------------------------------------------------------------- */
/*  ahsp.ts — totalCostCents / totalCost                                      */
/* -------------------------------------------------------------------------- */

test("ahsp totalCostCents/totalCost: integer-cent sums never drift, even over 1000 components", () => {
  assert.equal(ahsp.totalCostCents([]), 0n);
  assert.equal(ahsp.totalCost([]), 0);

  const components = [
    { coefficient: 1, unitPrice: 100000 },
    { coefficient: 0.333333, unitPrice: 150000 },
    { coefficient: 2, unitPrice: 25000.5 },
    { coefficient: 0.1, unitPrice: 3 },
  ];
  // Independently computed: 10000000 + 4999995 + 5000100 + 30 cents.
  assert.equal(ahsp.totalCostCents(components), 20000125n);
  assert.equal(ahsp.totalCost(components), 200001.25);

  // Contrast with the plain-float RAB total: 1000 x (0.1 x 3) is exact.
  const thousand = Array.from({ length: 1000 }, () => ({ coefficient: 0.1, unitPrice: 3 }));
  assert.equal(ahsp.totalCostCents(thousand), 30000n);
  assert.equal(ahsp.totalCost(thousand), 300);

  // Rounding is per component, then summed: each 0.333333 x 3 = 0.999999
  // rounds to 1.00, so 1000 components total exactly 1000.
  const thousandThirds = Array.from({ length: 1000 }, () => ({
    coefficient: 0.333333,
    unitPrice: 3,
  }));
  assert.equal(ahsp.componentCostCents(0.333333, 3), 100n);
  assert.equal(ahsp.totalCostCents(thousandThirds), 100000n);
  assert.equal(ahsp.totalCost(thousandThirds), 1000);

  // Invalid components contribute zero and never poison the total.
  assert.equal(
    ahsp.totalCostCents([
      { coefficient: 1, unitPrice: 10 },
      { coefficient: Number.NaN, unitPrice: 999 },
      { coefficient: -2, unitPrice: 999 },
      { coefficient: 1, unitPrice: Number.POSITIVE_INFINITY },
    ]),
    1000n,
  );
});

/* -------------------------------------------------------------------------- */
/*  ahsp.ts — groupComponents                                                 */
/* -------------------------------------------------------------------------- */

test("ahsp groupComponents: fixed category order, per-group cent subtotals reconcile with the total", () => {
  assert.deepEqual(ahsp.groupComponents([]), []);

  const material1 = ahspComponent("1", "Peralatan", 2, 50);
  const material2 = ahspComponent("2", "Material", 1, 10);
  const labour = ahspComponent("3", "Tenaga kerja", 3, 7);
  const material3 = ahspComponent("4", "Material", 0.1, 3);
  const components = [material1, material2, labour, material3];

  const groups = ahsp.groupComponents(components);
  assert.deepEqual(
    groups.map((group) => group.category),
    ["Material", "Tenaga kerja", "Peralatan"],
    "fixed AHSP_RESOURCE_CATEGORIES order regardless of input order",
  );
  assert.deepEqual(groups[0].components.map((c) => c.id), ["2", "4"], "input order preserved within a group");
  assert.equal(groups[0].components[0], material2, "component objects are passed through by reference");
  assert.equal(groups[0].subtotalCents, 1030n);
  assert.equal(groups[0].subtotal, 10.3);
  assert.equal(groups[1].subtotalCents, 2100n);
  assert.equal(groups[2].subtotalCents, 10000n);

  const groupCents = groups.reduce((sum, group) => sum + group.subtotalCents, 0n);
  assert.equal(groupCents, ahsp.totalCostCents(components), "group subtotals sum to the analysis total (cents)");
  assert.equal(
    groups.reduce((sum, group) => sum + group.subtotal, 0),
    ahsp.totalCost(components),
  );
  for (const group of groups) {
    assert.equal(group.subtotal, Number(group.subtotalCents) / 100);
  }

  // Empty categories are omitted entirely.
  const onlyMaterial = ahsp.groupComponents([material2]);
  assert.deepEqual(onlyMaterial.map((g) => g.category), ["Material"]);

  // CHARACTERIZATION (Wave-2 candidate): a runtime-invalid category is
  // dropped from every group (the AhspComponent type prevents this in
  // typed code, but raw data would silently lose the component here).
  assert.deepEqual(ahsp.groupComponents([ahspComponent("9", "Lainnya")]), []);
});

/* -------------------------------------------------------------------------- */
/*  ahsp.ts — filterAhspAnalyses & ahspCategoryOptions                        */
/* -------------------------------------------------------------------------- */

test("ahsp filterAhspAnalyses: query matches name only (case-insensitive, trimmed); category is exact and case-sensitive", () => {
  const analyses = [
    { id: "1", name: "Beton Pondasi", category: "Pondasi" },
    { id: "2", name: "beton lantai", category: "Lantai" },
    { id: "3", name: "Cat Dinding", category: "Finishing" },
    { id: "4", name: "Pondasi Batu", category: "pondasi" },
    { id: "5", name: "Pekerjaan X", category: "Beton" },
  ];
  const ids = (list) => list.map((a) => a.id);

  assert.deepEqual(ids(ahsp.filterAhspAnalyses(analyses)), ["1", "2", "3", "4", "5"], "no filter arg");
  assert.deepEqual(ids(ahsp.filterAhspAnalyses(analyses, {})), ["1", "2", "3", "4", "5"]);
  assert.deepEqual(
    ids(ahsp.filterAhspAnalyses(analyses, { query: undefined, category: undefined })),
    ["1", "2", "3", "4", "5"],
  );
  assert.deepEqual(ids(ahsp.filterAhspAnalyses(analyses, { query: "BETON" })), ["1", "2"], "case-insensitive");
  assert.deepEqual(
    ids(ahsp.filterAhspAnalyses(analyses, { query: "  beton " })),
    ["1", "2"],
    "query is trimmed; category 'Beton' (id 5) does not match a name query",
  );
  assert.deepEqual(ids(ahsp.filterAhspAnalyses(analyses, { query: "pondasi" })), ["1", "4"]);
  assert.deepEqual(ids(ahsp.filterAhspAnalyses(analyses, { query: "   " })), ["1", "2", "3", "4", "5"]);

  assert.deepEqual(ids(ahsp.filterAhspAnalyses(analyses, { category: "Pondasi" })), ["1"]);
  assert.deepEqual(
    ids(ahsp.filterAhspAnalyses(analyses, { category: "pondasi" })),
    ["4"],
    "category match is case-sensitive",
  );
  assert.deepEqual(ids(ahsp.filterAhspAnalyses(analyses, { category: "all" })), ["1", "2", "3", "4", "5"]);
  assert.deepEqual(ids(ahsp.filterAhspAnalyses(analyses, { category: "  " })), ["1", "2", "3", "4", "5"]);
  assert.deepEqual(
    ids(ahsp.filterAhspAnalyses(analyses, { category: " Pondasi " })),
    ["1"],
    "category filter value is trimmed before matching",
  );

  assert.deepEqual(ids(ahsp.filterAhspAnalyses(analyses, { query: "cat", category: "Finishing" })), ["3"]);
  assert.deepEqual(ids(ahsp.filterAhspAnalyses(analyses, { query: "cat", category: "Lantai" })), []);
  assert.deepEqual(ahsp.filterAhspAnalyses([], { query: "x" }), []);

  const before = analyses.map((a) => a.id);
  const result = ahsp.filterAhspAnalyses(analyses, {});
  assert.deepEqual(analyses.map((a) => a.id), before, "input array is not mutated");
  assert.notEqual(result, analyses, "a new array is returned");
});

test("ahsp ahspCategoryOptions: defaults first, custom categories appended trimmed/deduped in encounter order", () => {
  const defaults = ahsp.ahspCategoryOptions();
  assert.deepEqual(defaults, [...ahsp.AHSP_CATEGORIES]);
  assert.notEqual(defaults, ahsp.AHSP_CATEGORIES, "returns a copy, not the constant");
  assert.equal(defaults.length, 11);
  assert.equal(ahsp.DEFAULT_AHSP_CATEGORY, "Lainnya");

  const withCustom = ahsp.ahspCategoryOptions([
    { category: " Pondasi " },
    { category: "Custom" },
    { category: " " },
    { category: "" },
    { category: "Custom" },
    { category: "pondasi" },
  ]);
  assert.deepEqual(withCustom, [...ahsp.AHSP_CATEGORIES, "Custom", "pondasi"]);
  assert.equal(ahsp.AHSP_CATEGORIES.length, 11, "constant is not mutated");
});

/* -------------------------------------------------------------------------- */
/*  ahsp.ts — category normalizers & catalog mapping                          */
/* -------------------------------------------------------------------------- */

test("ahsp normalizeAhspCategory/normalizeResourceCategory: trimming, defaults, and exact-match semantics", () => {
  assert.equal(ahsp.normalizeAhspCategory("  Pondasi "), "Pondasi");
  assert.equal(ahsp.normalizeAhspCategory("Pondasi"), "Pondasi");
  assert.equal(ahsp.normalizeAhspCategory(""), "Lainnya");
  assert.equal(ahsp.normalizeAhspCategory("   "), "Lainnya");
  assert.equal(ahsp.normalizeAhspCategory(null), "Lainnya");
  assert.equal(ahsp.normalizeAhspCategory(undefined), "Lainnya");
  assert.equal(ahsp.normalizeAhspCategory(42), "Lainnya", "non-strings fall back to Lainnya");
  assert.equal(ahsp.normalizeAhspCategory({}), "Lainnya");

  assert.deepEqual(ahsp.AHSP_RESOURCE_CATEGORIES, ["Material", "Tenaga kerja", "Peralatan"]);
  assert.equal(ahsp.DEFAULT_AHSP_RESOURCE_CATEGORY, "Material");
  assert.equal(ahsp.normalizeResourceCategory("Material"), "Material");
  assert.equal(ahsp.normalizeResourceCategory("Tenaga kerja"), "Tenaga kerja");
  assert.equal(ahsp.normalizeResourceCategory("Peralatan"), "Peralatan");
  // Exact-match only: casing/whitespace variants fall back to Material.
  assert.equal(ahsp.normalizeResourceCategory("tenaga kerja"), "Material");
  assert.equal(ahsp.normalizeResourceCategory(" Tenaga kerja "), "Material");
  assert.equal(ahsp.normalizeResourceCategory("Peralatan "), "Material");
  assert.equal(ahsp.normalizeResourceCategory("material"), "Material", "falls back to the Material default");
  assert.equal(ahsp.normalizeResourceCategory(""), "Material");
  assert.equal(ahsp.normalizeResourceCategory(null), "Material");
  assert.equal(ahsp.normalizeResourceCategory(undefined), "Material");
  assert.equal(ahsp.normalizeResourceCategory(42), "Material");
});

test("ahsp resourceCategoryFromCatalogCategory: upah/tenaga/buruh -> Tenaga kerja, peralatan/mesin -> Peralatan, else Material", () => {
  for (const value of ["Upah", "UPAH", " upah ", "Tenaga harian", "buruh bangun", "tenaga"]) {
    assert.equal(ahsp.resourceCategoryFromCatalogCategory(value), "Tenaga kerja", JSON.stringify(value));
  }
  for (const value of ["Alat", "Peralatan", "peralatan kerja", "sewa mesin", "Mesin bor"]) {
    assert.equal(ahsp.resourceCategoryFromCatalogCategory(value), "Peralatan", JSON.stringify(value));
  }
  for (const value of ["Material", "Pekerjaan", "", "  "]) {
    assert.equal(ahsp.resourceCategoryFromCatalogCategory(value), "Material", JSON.stringify(value));
  }

  // Tenaga checks run before equipment checks.
  assert.equal(ahsp.resourceCategoryFromCatalogCategory("tenaga mesin"), "Tenaga kerja");

  // CHARACTERIZATION (Wave-2 candidate): "alat berat" is neither exact
  // "alat" nor containing peralatan/mesin, so it falls through to
  // Material despite meaning equipment.
  assert.equal(ahsp.resourceCategoryFromCatalogCategory("alat berat"), "Material");
});

/* -------------------------------------------------------------------------- */
/*  ahsp.ts — ahspAnalysisToWorkItemPreset & analysisTotal                    */
/* -------------------------------------------------------------------------- */

test("ahsp preset/analysisTotal: snapshot of the exact total, independent of later component edits", () => {
  const detail = {
    id: "a1",
    name: "Beton Mutu K-225",
    category: "Struktur",
    unit: "m3",
    description: "Beton ready mix",
    components: [
      ahspComponent("1", "Material", 2, 1000),
      ahspComponent("2", "Tenaga kerja", 0.5, 300),
    ],
  };

  assert.equal(ahsp.analysisTotal(detail), 2150);
  assert.equal(ahsp.analysisTotal(detail), ahsp.totalCost(detail.components));

  const preset = ahsp.ahspAnalysisToWorkItemPreset(detail);
  assert.deepEqual(preset, {
    description: "Beton Mutu K-225",
    unit: "m3",
    unitPrice: 2150,
  });

  // Snapshot semantics: editing the analysis afterwards must not move
  // the already-copied RAB preset price.
  detail.components.push(ahspComponent("3", "Peralatan", 1, 850));
  detail.components[0].coefficient = 999;
  assert.equal(preset.unitPrice, 2150);

  assert.equal(ahsp.analysisTotal({ ...detail, components: [] }), 0);
  assert.deepEqual(ahsp.ahspAnalysisToWorkItemPreset({ ...detail, components: [] }), {
    description: "Beton Mutu K-225",
    unit: "m3",
    unitPrice: 0,
  });

  // Invalid components contribute zero; half-cent prices keep their cent.
  const withInvalid = {
    ...detail,
    components: [
      ahspComponent("1", "Material", -3, 1000),
      ahspComponent("2", "Material", 1, 1.005),
    ],
  };
  assert.equal(ahsp.analysisTotal(withInvalid), 1.01);

  // Group subtotals reconcile with analysisTotal for valid categories
  // (fresh components, independent of the mutations above).
  const groupedSum = ahsp
    .groupComponents([
      ahspComponent("1", "Material", 2, 1000),
      ahspComponent("2", "Tenaga kerja", 0.5, 300),
    ])
    .reduce((sum, group) => sum + group.subtotal, 0);
  assert.equal(groupedSum, 2150);
});

/* -------------------------------------------------------------------------- */
/*  volume-format.ts — cleanNumber                                            */
/* -------------------------------------------------------------------------- */

test("volume-format cleanNumber: 6-decimal default, float-artifact cleanup, signed zero, digit range", () => {
  assert.equal(volumeFormat.cleanNumber(2.7916000000000007), 2.7916);
  assert.equal(volumeFormat.cleanNumber(169.42320105820107), 169.423201);
  assert.equal(volumeFormat.cleanNumber(0.000001), 0.000001);
  assert.equal(volumeFormat.cleanNumber(1e-12), 0, "below 6-decimal display precision cleans to 0");
  assert.equal(volumeFormat.cleanNumber(-2.5), -2.5, "sign is preserved");
  assert.ok(Object.is(volumeFormat.cleanNumber(-1e-7), 0), "negative tiny cleans to +0, not -0");
  assert.ok(Object.is(volumeFormat.cleanNumber(-0), 0));

  assert.equal(volumeFormat.cleanNumber(Number.NaN), 0);
  assert.equal(volumeFormat.cleanNumber(Number.POSITIVE_INFINITY), 0);
  assert.equal(volumeFormat.cleanNumber(Number.NEGATIVE_INFINITY), 0);

  assert.equal(volumeFormat.cleanNumber(1.23456789, 2), 1.23);
  assert.equal(volumeFormat.cleanNumber(1.5, 0), 2);
  assert.equal(volumeFormat.cleanNumber(2.5, 0), 3);

  // CHARACTERIZATION: digits outside toFixed's 0..100 range propagates
  // RangeError. In-repo callers only use the default (6).
  assert.throws(() => volumeFormat.cleanNumber(1.5, 101), RangeError);
  assert.throws(() => volumeFormat.cleanNumber(1.5, -1), RangeError);
});

/* -------------------------------------------------------------------------- */
/*  volume-format.ts — editing formats                                        */
/* -------------------------------------------------------------------------- */

test("volume-format formatNumberForEditing: grouped id-ID text, full round-trip precision, exponent expansion", () => {
  assert.equal(volumeFormat.formatNumberForEditing(1000), "1.000");
  assert.equal(volumeFormat.formatNumberForEditing(1500.5), "1.500,5");
  assert.equal(volumeFormat.formatNumberForEditing(-1500.5), "-1.500,5");
  assert.equal(volumeFormat.formatNumberForEditing(0), "0");
  assert.equal(volumeFormat.formatNumberForEditing(-0), "0");
  assert.equal(volumeFormat.formatNumberForEditing(Number.NaN), "0");
  assert.equal(volumeFormat.formatNumberForEditing(Number.POSITIVE_INFINITY), "0");
  assert.equal(volumeFormat.formatNumberForEditing(Number.NEGATIVE_INFINITY), "0");

  assert.equal(volumeFormat.formatNumberForEditing(169.42320105820107), "169,42320105820107");
  assert.equal(volumeFormat.formatNumberForEditing(123456789), "123.456.789");
  assert.equal(volumeFormat.formatNumberForEditing(0.000001), "0,000001");
  assert.equal(volumeFormat.formatNumberForEditing(1e-7), "0,0000001");
  assert.equal(volumeFormat.formatNumberForEditing(1e-12), "0,000000000001");

  // Exponent notation must expand to plain decimal (1e21 and the
  // smallest subnormal both round-trip instead of collapsing).
  assert.equal(volumeFormat.formatNumberForEditing(1e21), `1${".000".repeat(7)}`);
  const subnormal = volumeFormat.formatNumberForEditing(5e-324);
  assert.ok(subnormal.startsWith("0,"));
  assert.ok(subnormal.endsWith("5"));
  assert.equal(
    rabCalc.parseNumberInput(subnormal, { dotAsDecimal: true }),
    5e-324,
    "subnormal editing text parses back to the same double",
  );
});

test("volume-format formatQuantityForEditing/Comma: ungrouped decimal text for volume input", () => {
  assert.equal(volumeFormat.formatQuantityForEditing(1500), "1500", "no thousands separator (dot is decimal here)");
  assert.equal(volumeFormat.formatQuantityForEditing(12.345), "12.345");
  assert.equal(volumeFormat.formatQuantityForEditing(1500.25), "1500.25");
  assert.equal(volumeFormat.formatQuantityForEditing(0.000001), "0.000001");
  assert.equal(volumeFormat.formatQuantityForEditing(1e-7), "0.0000001");
  assert.equal(volumeFormat.formatQuantityForEditing(1e-12), "0.000000000001");
  assert.equal(volumeFormat.formatQuantityForEditing(1e21), `1${"0".repeat(21)}`);
  assert.equal(volumeFormat.formatQuantityForEditing(169.42320105820107), "169.42320105820107");
  assert.equal(volumeFormat.formatQuantityForEditing(0.1), "0.1");
  assert.equal(volumeFormat.formatQuantityForEditing(-2.5), "-2.5", "sign preserved");
  assert.equal(volumeFormat.formatQuantityForEditing(Number.NaN), "0");
  assert.equal(volumeFormat.formatQuantityForEditing(Number.POSITIVE_INFINITY), "0");

  assert.equal(volumeFormat.formatQuantityForEditingComma(1500.25), "1500,25");
  assert.equal(volumeFormat.formatQuantityForEditingComma(12.345), "12,345");
  assert.equal(volumeFormat.formatQuantityForEditingComma(1000), "1000");
  assert.equal(volumeFormat.formatQuantityForEditingComma(1e-7), "0,0000001");
  assert.equal(volumeFormat.formatQuantityForEditingComma(1e21), `1${"0".repeat(21)}`);
  assert.equal(volumeFormat.formatQuantityForEditingComma(-2.5), "-2,5");
  assert.equal(volumeFormat.formatQuantityForEditingComma(Number.NaN), "0");
});

test("volume-format editing round-trips: format -> parseNumberInput returns the identical double", () => {
  const values = [0, 1, 1500, 1500.25, 12.345, 0.000001, 1e-7, 0.9375, 312.0625, 169.42320105820107, 1e21];
  for (const value of values) {
    assert.equal(
      rabCalc.parseNumberInput(volumeFormat.formatQuantityForEditing(value), { dotAsDecimal: true }),
      value,
      `quantity dot round-trip ${value}`,
    );
    assert.equal(
      rabCalc.parseNumberInput(volumeFormat.formatQuantityForEditingComma(value), { dotAsDecimal: true }),
      value,
      `quantity comma round-trip ${value}`,
    );
  }

  // The grouped money editing format round-trips through the parser's
  // default mode (quantity fields use the ungrouped formats above, whose
  // dot is decimal; the grouped "1.000" would mean 1 there).
  for (const value of [1000, 1500.5, 2.5, 1234567.891]) {
    assert.equal(
      rabCalc.parseNumberInput(volumeFormat.formatNumberForEditing(value), {}),
      value,
      `grouped editing round-trip ${value}`,
    );
  }

  // Asymmetry pin: editing formats preserve a negative sign, but the
  // parser rejects negatives — negative stored values cannot round-trip
  // through text input (by design: quantities/prices are non-negative).
  assert.equal(volumeFormat.formatQuantityForEditing(-2.5), "-2.5");
  assert.equal(rabCalc.parseNumberInput(volumeFormat.formatQuantityForEditing(-2.5), { dotAsDecimal: true }), null);
});

/* -------------------------------------------------------------------------- */
/*  volume-format.ts — formatVolumeForDisplay                                 */
/* -------------------------------------------------------------------------- */

test("volume-format formatVolumeForDisplay: integers, amount-consistent precision, and 6-decimal fallback", () => {
  // Integer branch.
  assert.equal(volumeFormat.formatVolumeForDisplay(15, 1000, 15000), "15");
  assert.equal(volumeFormat.formatVolumeForDisplay(1234567, 10, 12345670), "1.234.567");
  assert.equal(volumeFormat.formatVolumeForDisplay(0, 1000, 0), "0");
  assert.equal(volumeFormat.formatVolumeForDisplay(-0, 1000, 0), "0", "-0 displays as 0");
  assert.equal(volumeFormat.formatVolumeForDisplay(-5, 1000, -5000), "-5");

  // Amount-consistent precision (within half a cent at 2 decimals).
  assert.equal(volumeFormat.formatVolumeForDisplay(0.9375, 1000000, 937500), "0,9375");
  assert.equal(volumeFormat.formatVolumeForDisplay(312.0625, 21000, 312.0625 * 21000), "312,0625");
  assert.equal(volumeFormat.formatVolumeForDisplay(0.333333, 150000, 0.333333 * 150000), "0,333333");
  assert.equal(volumeFormat.formatVolumeForDisplay(0.000001, 1000000, 1), "0,000001");
  assert.equal(volumeFormat.formatVolumeForDisplay(2.7916000000000007, 1000, 2791.6), "2,7916");
  assert.equal(
    volumeFormat.formatVolumeForDisplay(169.423201, 1000, 169423.201),
    "169,4232",
    "4 decimals already agree with the amount to half a cent (diff 0.001)",
  );
  assert.equal(volumeFormat.formatVolumeForDisplay(1.23456789, 100, 123.456789), "1,2346");
  assert.equal(volumeFormat.formatVolumeForDisplay(0.1234567, 100, 12.34567), "0,1235");
  assert.equal(volumeFormat.formatVolumeForDisplay(1000000.5, 2, 2000001), "1.000.000,5");
  assert.equal(volumeFormat.formatVolumeForDisplay(-2.5, 1000, -2500), "-2,5");

  // Fallback to clean 6-decimal display when the amount cannot be
  // matched within half a cent at 1..6 digits (price 0/negative/NaN,
  // mismatched amount, or >6-decimal volume at a large price).
  assert.equal(volumeFormat.formatVolumeForDisplay(0.9375, 0, 0), "0,9375");
  assert.equal(volumeFormat.formatVolumeForDisplay(0.123456789, 0, 0), "0,123457");
  assert.equal(volumeFormat.formatVolumeForDisplay(1.5, -100, -150), "1,5");
  assert.equal(volumeFormat.formatVolumeForDisplay(1.5, Number.NaN, Number.NaN), "1,5");
  assert.equal(volumeFormat.formatVolumeForDisplay(0.9375, 999, 12345), "0,9375", "mismatched amount falls back");

  // Invalid volumes display as 0.
  assert.equal(volumeFormat.formatVolumeForDisplay(Number.NaN, 1000, 0), "0");
  assert.equal(volumeFormat.formatVolumeForDisplay(Number.POSITIVE_INFINITY, 1000, 0), "0");
  assert.equal(volumeFormat.formatVolumeForDisplay(Number.NEGATIVE_INFINITY, 1000, 0), "0");

  // CHARACTERIZATION: a volume below 1e-6 cannot be represented at
  // 6 display decimals and shows 0 even though the amount is non-zero.
  assert.equal(volumeFormat.formatVolumeForDisplay(1e-7, 1000000, 0.1), "0");
  assert.equal(volumeFormat.formatVolumeForDisplay(-1e-7, 1000000, -0.1), "0");
});

test("volume-format formatVolumeForDisplay: displayed volume x price stays within half a cent of the RAB amount", () => {
  // Volumes with at most 6 decimals (the DB precision) and a positive
  // price: parsing the display back must reproduce the amount to
  // within the half-cent tolerance the formatter is built around.
  const cases = [
    [0.9375, 1000000],
    [312.0625, 21000],
    [0.333333, 150000],
    [169.423201, 1000],
    [0.000001, 1000000],
    [2.7916, 1000],
    [12.345, 99999.99],
    [0.1, 3],
    [19.99, 3],
    [1500, 250000],
    [0.5, 199999.5],
  ];
  for (const [volume, unitPrice] of cases) {
    const amount = rabCalc.calculateItemAmount({ volume, unitPrice });
    const displayed = volumeFormat.formatVolumeForDisplay(volume, unitPrice, amount);
    // Display text is id-ID formatted (grouped integers, comma decimal),
    // so it parses back in the parser's default mode.
    const parsed = rabCalc.parseNumberInput(displayed, {});
    assert.notEqual(parsed, null, `display "${displayed}" must parse`);
    assertClose(parsed * unitPrice, amount, 0.005, `half-cent agreement for ${volume} x ${unitPrice} (display ${displayed})`);
  }
});
