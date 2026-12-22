#!/usr/bin/env node
/**
 * Marathon Phase 1 — randomized property/fuzz suite for RAB & AHSP math.
 *
 * Membuktikan secara deterministik (PRNG ber-seed tetap):
 *  - 300+ dokumen RAB acak (termasuk 30 pohon besar 120 item lintas 12 GROUP)
 *    tanpa floating-point drift, NaN, atau Infinity;
 *  - rekonsiliasi item → subtotal kelompok → total dokumen → PPN → grand total;
 *  - presisi koefisien AHSP desimal panjang (0.0005, 0.0125, 1.375, …),
 *    overhead/profit 0–100% hingga 2 desimal, dan harga satuan miliaran rupiah;
 *  - cascade harga katalog ke seluruh analisa AHSP yang tertaut.
 *
 * Jalankan: node --test scripts/marathon-math-fuzz.test.mjs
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

function createLoader() {
  const cache = new Map();
  function resolveLocal(specifier, fromDir) {
    let base = null;
    if (specifier.startsWith("@/")) base = path.join(repoRoot, "src", specifier.slice(2));
    else if (specifier.startsWith("./") || specifier.startsWith("../")) {
      base = path.resolve(fromDir, specifier);
    }
    if (!base) return null;
    const candidates = [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")];
    return candidates.find((candidate) => existsSync(candidate) && /\.(ts|tsx)$/.test(candidate)) ?? null;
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
  return load;
}

const load = createLoader();
const calc = load(path.join(repoRoot, "src/lib/rab-calc.ts"));
const ahsp = load(path.join(repoRoot, "src/lib/ahsp.ts"));
const hierarchy = load(path.join(repoRoot, "src/lib/rab-hierarchy.ts"));
const format = load(path.join(repoRoot, "src/lib/format.ts"));

/* -------------------------------------------------------------------------- */
/*  Deterministic PRNG                                                        */
/* -------------------------------------------------------------------------- */

function mulberry32(seed) {
  let state = seed >>> 0;
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rng = mulberry32(0xa57a4ab);
const randInt = (min, max) => min + Math.floor(rng() * (max - min + 1));
const pick = (values) => values[Math.floor(rng() * values.length)];

/* -------------------------------------------------------------------------- */
/*  Independent exact-decimal reference (BigInt, skala 12)                    */
/* -------------------------------------------------------------------------- */

const SCALE = 12;
const SCALE_FACTOR = 10n ** BigInt(SCALE);
const PPN_DENOM = 100n * SCALE_FACTOR;

function scaledToDecimalString(ticks) {
  const negative = ticks < 0n;
  const magnitude = negative ? -ticks : ticks;
  const digits = magnitude.toString().padStart(SCALE + 1, "0");
  const integerPart = digits.slice(0, digits.length - SCALE);
  const fraction = digits.slice(-SCALE).replace(/0+$/, "");
  return `${negative ? "-" : ""}${integerPart}${fraction ? `.${fraction}` : ""}`;
}

function ticksToNumber(ticks) {
  return Number(scaledToDecimalString(ticks));
}

/** Konversi bilangan bulat sen (skala 2) ke Number lewat string desimal. */
function centsToNumber(cents) {
  const negative = cents < 0n;
  const magnitude = negative ? -cents : cents;
  const digits = magnitude.toString().padStart(3, "0");
  const integerPart = digits.slice(0, digits.length - 2);
  const fraction = digits.slice(-2);
  return Number(`${negative ? "-" : ""}${integerPart}.${fraction}`);
}

/** volumeMicro = volume × 1e6, priceCents = price × 100. */
function referenceLineTicks(volumeMicro, priceCents) {
  return BigInt(volumeMicro) * BigInt(priceCents) * 10_000n;
}

function referenceFormatted(ticks) {
  return format.formatIDRMoney(ticksToNumber(ticks));
}

function assertFiniteAmount(value, label) {
  assert.ok(Number.isFinite(value), `${label} must be finite, got ${value}`);
  assert.ok(value >= 0, `${label} must be non-negative, got ${value}`);
}

/* -------------------------------------------------------------------------- */
/*  Generators                                                                */
/* -------------------------------------------------------------------------- */

const SPECIAL_VOLUMES = [
  0,
  1,
  0.1,
  0.2,
  0.5,
  0.9375,
  0.0005,
  0.0125,
  1.375,
  0.333333,
  0.000001,
  12.345678,
  312.0625,
  169.423201,
];
const SPECIAL_PRICES = [
  0,
  1,
  1000,
  150000,
  999_999.99,
  1_000_000,
  123_456_789.5,
  1_000_000_000,
  9_876_543_210.75,
];
const PPN_RATES = [0, 11, 12, 11.5, 10, 15, 0.5, 1.25, 99.99, 100];
const OVERHEAD_RATES = [0, 10, 15, 7.5, 12.25, 0.01, 2.5, 33.33, 75, 100];
const LONG_COEFFICIENTS = [0.0005, 0.0125, 1.375, 0.333333, 0.000001, 0.999999, 12.5, 169.423201];

function randomItem(index, groupCount = 12) {
  const id = `it-${index}-${randInt(1000, 9999)}`;
  const mode = rng();
  let volume;
  let price;
  if (mode < 0.18) volume = pick(SPECIAL_VOLUMES);
  else if (mode < 0.28) volume = 0;
  else volume = randInt(0, 100_000_000) / 1e6; // 0 .. 100,000000 dengan 6 desimal

  const priceMode = rng();
  if (priceMode < 0.18) price = pick(SPECIAL_PRICES);
  else if (priceMode < 0.25) price = randInt(0, 1_000_000) / 100;
  else price = randInt(0, 100_000_000_000) / 100; // up to Rp 1.000.000.000,00

  const item = {
    id,
    description: `Pekerjaan uji ${index}`,
    volume,
    unitPrice: price,
    unit: "m2",
    sortOrder: index + 1,
  };

  const placement = rng();
  if (placement < 0.08) {
    // Ungrouped (some with whitespace-only group labels).
    if (rng() < 0.4) item.groupName = "   ";
    if (rng() < 0.4) item.subgroupName = "";
  } else if (placement < 0.18) {
    // Legacy promoted: itemGroupName without subgroupName.
    item.groupName = `GROUP ${randInt(0, groupCount - 1)}`;
    item.itemGroupName = `ITEM ${randInt(0, 3)}`;
  } else {
    const groupIndex = randInt(0, groupCount - 1);
    item.groupName = rng() < 0.1 ? ` GROUP ${groupIndex} ` : `GROUP ${groupIndex}`;
    if (rng() < 0.75) item.subgroupName = `SUB ${randInt(0, 2)}`;
    if (rng() < 0.55) item.itemGroupName = `ITEM ${randInt(0, 2)}`;
  }

  if (rng() < 0.2) item.volume = 0; // explicit zero-volume lines
  return item;
}

function generateRabDocument(itemCount, groupCount = 12) {
  const items = Array.from({ length: itemCount }, (_, index) => randomItem(index, groupCount));
  // Sometimes shuffle sortOrder to exercise ordering-independent totals.
  if (rng() < 0.35) {
    for (const item of items) item.sortOrder = randInt(1, itemCount * 2);
  }
  return items;
}

function generateAhspComponents(count) {
  return Array.from({ length: count }, (_, index) => {
    const coefficient =
      rng() < 0.4
        ? pick(LONG_COEFFICIENTS)
        : randInt(0, 999_999_999_999) / 1e6; // numeric(18,6)
    const unitPrice =
      rng() < 0.4
        ? pick(SPECIAL_PRICES)
        : randInt(0, 999_999_999_999) / 100; // up to Rp 9.999.999.999,99
    const category =
      rng() < 0.33
        ? "Material"
        : rng() < 0.5
          ? "Tenaga kerja"
          : "Peralatan";
    return {
      id: `comp-${index}`,
      analysisId: "analysis-1",
      catalogItemId: null,
      resourceName: `Komponen ${index}`,
      resourceCategory: category,
      unit: "m2",
      coefficient: rng() < 0.05 ? 0 : coefficient,
      unitPrice,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    };
  });
}

/* -------------------------------------------------------------------------- */
/*  Targeted math cases (coefficients, overhead, PPN)                         */
/* -------------------------------------------------------------------------- */

test("AHSP: long-decimal coefficients 0.0005 / 0.0125 / 1.375 stay exact", () => {
  assert.equal(ahsp.coefficientToMicro(0.0005), 500n);
  assert.equal(ahsp.coefficientToMicro(0.0125), 12_500n);
  assert.equal(ahsp.coefficientToMicro(1.375), 1_375_000n);
  assert.equal(ahsp.componentCostCents(0.0005, 1_000_000), 50_000n); // Rp 500
  assert.equal(ahsp.componentCostCents(0.0125, 240_000), 300_000n); // Rp 3.000
  assert.equal(ahsp.componentCostCents(1.375, 80_000), 11_000_000n); // Rp 110.000
  assert.equal(ahsp.componentCost(0.0005, 1_000_000), 500);
  assert.equal(ahsp.componentCost(0.0125, 240_000), 3000);
  assert.equal(ahsp.componentCost(1.375, 80_000), 110_000);
});

test("AHSP: overhead 0% / 10% / 15% / decimal rates and PPN 0% / 11% / 12%", () => {
  const components = [
    { coefficient: 1.375, unitPrice: 80_000 }, // 110.000
    { coefficient: 0.0125, unitPrice: 240_000 }, // 3.000
    { coefficient: 0.0005, unitPrice: 1_000_000 }, // 500
  ];
  const subtotal = 113_500; // Rp
  assert.equal(ahsp.analysisSubtotal({ components }), subtotal);
  for (const [rate, expected] of [
    [0, 0],
    [10, 11_350],
    [15, 17_025],
    [7.5, 8_512.5],
    [12.25, 13_903.75],
  ]) {
    const analysis = { components, overheadProfitPercent: rate };
    assert.equal(ahsp.analysisOverhead(analysis), expected, `overhead ${rate}%`);
    assert.equal(ahsp.analysisTotal(analysis), subtotal + expected, `total ${rate}%`);
    assert.equal(
      ahsp.analysisTotalCents(analysis),
      BigInt(Math.round((subtotal + expected) * 100)),
    );
  }

  // Billions-scale base price.
  const big = [{ coefficient: 1.375, unitPrice: 9_876_543_210.75 }];
  const bigAnalysis = { components: big, overheadProfitPercent: 15 };
  const bigSubtotalCents = ahsp.analysisSubtotalCents(bigAnalysis);
  assert.equal(bigSubtotalCents, 1_358_024_691_478n);
  assert.equal(
    ahsp.analysisOverheadCents(bigAnalysis),
    (bigSubtotalCents * 1500n + 5000n) / 10000n,
  );
  assert.equal(
    ahsp.analysisTotalCents(bigAnalysis),
    bigSubtotalCents + ahsp.analysisOverheadCents(bigAnalysis),
  );

  for (const [rate, expectedPpn] of [
    [0, 0],
    [11, 12_485],
    [12, 13_620],
  ]) {
    const totals = calc.calculateRabTotals([{ volume: 1, unitPrice: 113_500 }], {
      ppnEnabled: true,
      ppnRate: rate,
    });
    assert.equal(totals.subtotal, 113_500);
    assert.equal(totals.ppnAmount, expectedPpn, `PPN ${rate}%`);
    assert.equal(totals.grandTotal, 113_500 + expectedPpn);
  }
});

test("RAB: zero volume, fractional volume, huge price, PPN toggle consistency", () => {
  const items = [
    { volume: 0, unitPrice: 9_876_543_210.75 },
    { volume: 0.0005, unitPrice: 1_000_000_000 },
    { volume: 1.375, unitPrice: 1_000_000_000 },
    { volume: 0.333333, unitPrice: 123_456_789.5 },
  ];
  const totalsFor = (ppnEnabled, ppnRate) =>
    calc.calculateRabTotals(items, { ppnEnabled, ppnRate });

  const disabled = totalsFor(false, 11);
  assert.equal(disabled.ppnAmount, 0);
  assert.equal(disabled.grandTotal, disabled.subtotal);
  assert.equal(disabled.subtotal, calc.calculateRabTotal(items));

  for (const rate of [0, 11, 12]) {
    const enabled = totalsFor(true, rate);
    assert.equal(enabled.subtotal, disabled.subtotal);
    // Identitas tingkat sen: grand total = subtotal exact + PPN (dibulatkan sen).
    assert.equal(
      Math.round(enabled.grandTotal * 100),
      Math.round(enabled.subtotal * 100) + Math.round(enabled.ppnAmount * 100),
      "grandTotal reconciles with subtotal + ppn at cent scale",
    );
    // 0% PPN behaves like disabled.
    if (rate === 0) {
      assert.equal(enabled.ppnAmount, 0);
      assert.equal(enabled.grandTotal, enabled.subtotal);
    }
  }

  // Invalid inputs never produce NaN/Infinity.
  const invalid = calc.calculateRabTotals(
    [
      { volume: Number.NaN, unitPrice: 1000 },
      { volume: -5, unitPrice: 1000 },
      { volume: 1, unitPrice: Number.POSITIVE_INFINITY },
    ],
    { ppnEnabled: true, ppnRate: 11 },
  );
  assert.deepEqual(invalid, { subtotal: 0, ppnAmount: 0, grandTotal: 0 });
});

/* -------------------------------------------------------------------------- */
/*  Randomized property tests                                                 */
/* -------------------------------------------------------------------------- */

test("fuzz RAB: 300+ random documents prove zero drift and exact reconciliation", () => {
  let cases = 0;

  for (let caseIndex = 0; caseIndex < 300; caseIndex += 1) {
    const isLarge = caseIndex < 30;
    const itemCount = isLarge ? 120 : randInt(1, 32);
    const groupCount = isLarge ? 12 : randInt(2, 6);
    const items = generateRabDocument(itemCount, groupCount);
    cases += 1;

    // Reference ticks per item.
    const itemTicks = items.map((item) => {
      const volumeMicro = Math.round(item.volume * 1e6);
      const priceCents = Math.round(item.unitPrice * 100);
      return {
        volumeMicro,
        priceCents,
        ticks: referenceLineTicks(volumeMicro, priceCents),
      };
    });

    // 1. Per-line amounts: exact strict equality + scaled ticks.
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      const expectedTicks = itemTicks[i].ticks;
      const actualAmount = calc.calculateItemAmount(item);
      const actualTicks = calc.itemAmountScaled(item);
      assert.equal(actualTicks, expectedTicks, `case ${caseIndex} item ${i} ticks`);
      assert.equal(actualAmount, ticksToNumber(expectedTicks), `case ${caseIndex} item ${i} amount`);
      assert.equal(
        format.formatIDRMoney(actualAmount),
        referenceFormatted(expectedTicks),
        `case ${caseIndex} item ${i} display`,
      );
      assertFiniteAmount(actualAmount, `case ${caseIndex} item ${i}`);
    }

    // 2. Document total: exact strict equality with independent reference.
    const totalTicks = itemTicks.reduce((sum, entry) => sum + entry.ticks, 0n);
    const expectedTotal = ticksToNumber(totalTicks);
    const total = calc.calculateRabTotal(items);
    assert.equal(total, expectedTotal, `case ${caseIndex} total`);
    assert.equal(calc.calculateRabTotalScaled(items), totalTicks, `case ${caseIndex} total ticks`);
    assert.equal(format.formatIDRMoney(total), referenceFormatted(totalTicks));

    // 3. PPN configs (0/11/12 + random 2-dec) must be exact half-up to cents.
    const rateChoices = [
      pick(PPN_RATES),
      11,
      12,
      0,
      randInt(0, 10_000) / 100,
    ];
    for (const rate of rateChoices) {
      const enabled = rng() < 0.85;
      const totals = calc.calculateRabTotals(items, { ppnEnabled: enabled, ppnRate: rate });
      assert.equal(totals.subtotal, expectedTotal, `case ${caseIndex} subtotal`);
      assertFiniteAmount(totals.ppnAmount, `case ${caseIndex} ppn`);
      assertFiniteAmount(totals.grandTotal, `case ${caseIndex} grand`);

      const normalizedRate = BigInt(Math.round(Math.min(100, Math.max(0, rate)) * 100));
      if (!enabled || totalTicks === 0n || normalizedRate === 0n) {
        assert.equal(totals.ppnAmount, 0);
        assert.equal(totals.grandTotal, expectedTotal);
      } else {
        const ppnCents = (totalTicks * normalizedRate + PPN_DENOM / 2n) / PPN_DENOM;
        assert.equal(
          totals.ppnAmount,
          centsToNumber(ppnCents),
          `case ${caseIndex} ppn amount rate ${rate}`,
        );
        const grandTicks = totalTicks + ppnCents * 10n ** 10n;
        assert.equal(totals.grandTotal, ticksToNumber(grandTicks), `case ${caseIndex} grand rate ${rate}`);
      }
    }

    // 4. Hierarchy: every item appears once; every subtotal equals exact block sum.
    const rows = hierarchy.buildDisplayRows(items);
    const itemRows = rows.filter((row) => row.kind === "item");
    assert.equal(itemRows.length, items.length, `case ${caseIndex} item rows`);
    assert.deepEqual(
      new Set(itemRows.map((row) => row.item.id)),
      new Set(items.map((item) => item.id)),
    );
    const ticksById = new Map(items.map((item, index) => [item.id, itemTicks[index].ticks]));

    const stack = [];
    let ungroupedTicks = 0n;
    let depthZeroTicks = 0n;
    for (const row of rows) {
      if (row.kind === "heading") {
        stack.length = row.depth;
        stack.push({ depth: row.depth, ticks: 0n });
        continue;
      }
      if (row.kind === "item") {
        const ticks = ticksById.get(row.item.id);
        assert.ok(ticks !== undefined);
        for (const node of stack) node.ticks += ticks;
        if (stack.length === 0) ungroupedTicks += ticks;
        continue;
      }
      // subtotal row closes the innermost heading of this depth
      while (stack.length > 0 && stack[stack.length - 1].depth >= row.depth) {
        const node = stack.pop();
        assert.equal(
          row.amount,
          ticksToNumber(node.ticks),
          `case ${caseIndex} subtotal "${row.label}"`,
        );
        if (node.depth === 0) depthZeroTicks += node.ticks;
      }
    }
    assert.equal(depthZeroTicks + ungroupedTicks, totalTicks, `case ${caseIndex} depth0 + ungrouped`);

    // 5. Group summaries: same numbers through summarizeGroups & summarizeDisplayRows.
    const summary = hierarchy.summarizeGroups(items);
    const fromRows = hierarchy.summarizeDisplayRows(rows);
    assert.equal(summary.itemCount, items.length);
    assert.equal(summary.total, expectedTotal);
    assert.deepEqual(fromRows, summary);
    assert.equal(
      summary.rows.reduce((count, row) => count + row.itemCount, 0),
      items.length,
    );
    // Independent bucket reconciliation in exact integer space (no Number round-trip).
    const groupBuckets = [];
    let currentBucket = null;
    let ungroupedTicksSummary = 0n;
    let ungroupedCount = 0;
    for (const row of rows) {
      if (row.kind === "heading") {
        if (row.depth === 0) {
          currentBucket = { label: row.label, ticks: 0n, itemCount: 0 };
          groupBuckets.push(currentBucket);
        }
        continue;
      }
      if (row.kind !== "item") continue;
      const ticks = ticksById.get(row.item.id);
      if (hierarchy.effectiveHierarchyPath(row.item).groupName && currentBucket) {
        currentBucket.ticks += ticks;
        currentBucket.itemCount += 1;
      } else {
        ungroupedTicksSummary += ticks;
        ungroupedCount += 1;
      }
    }
    const expectedRows = groupBuckets.map((bucket) => ({
      label: bucket.label,
      itemCount: bucket.itemCount,
      amount: ticksToNumber(bucket.ticks),
    }));
    if (ungroupedCount > 0) {
      expectedRows.push({
        label: "Tanpa kelompok",
        itemCount: ungroupedCount,
        amount: ticksToNumber(ungroupedTicksSummary),
      });
    }
    assert.deepEqual(
      summary.rows.map((row) => ({
        label: row.label,
        itemCount: row.itemCount,
        amount: row.amount,
      })),
      expectedRows,
      `case ${caseIndex} group rows match exact bucket sums`,
    );
    const bucketTickSum =
      groupBuckets.reduce((sum, bucket) => sum + bucket.ticks, 0n) +
      ungroupedTicksSummary;
    assert.equal(bucketTickSum, totalTicks, `case ${caseIndex} category subtotals sum to RAB subtotal`);
    for (const row of summary.rows) {
      assert.ok(Number.isFinite(row.amount) && row.amount >= 0);
    }
  }

  assert.ok(cases >= 300, `expected 300 RAB fuzz cases, ran ${cases}`);
});

test("fuzz AHSP: 250 random analyses prove exact component, overhead, and total cents", () => {
  let cases = 0;
  for (let caseIndex = 0; caseIndex < 250; caseIndex += 1) {
    const componentCount = randInt(0, 14);
    const components = generateAhspComponents(componentCount).map((component) => ({
      ...component,
      analysisId: `analysis-${caseIndex}`,
    }));

    const overheadRate = pick(OVERHEAD_RATES);
    const analysis = {
      ...components[0],
      components,
      overheadProfitPercent: overheadRate,
    };

    let subtotalCents = 0n;
    for (const component of components) {
      const micro = BigInt(Math.round(component.coefficient * 1e6));
      const cents = BigInt(Math.round(component.unitPrice * 100));
      const expectedCents = (micro * cents + 500_000n) / 1_000_000n;
      assert.equal(
        ahsp.componentCostCents(component.coefficient, component.unitPrice),
        expectedCents,
        `case ${caseIndex} component cents`,
      );
      assert.equal(
        ahsp.componentCost(component.coefficient, component.unitPrice),
        centsToNumber(expectedCents),
        `case ${caseIndex} component cost`,
      );
      subtotalCents += expectedCents;
      cases += 1;
    }

    assert.equal(ahsp.analysisSubtotalCents(analysis), subtotalCents, `case ${caseIndex} subtotal cents`);
    assert.equal(ahsp.analysisSubtotal(analysis), centsToNumber(subtotalCents));
    assert.equal(ahsp.totalCostCents(components), subtotalCents);

    const basisPoints = BigInt(Math.round(overheadRate * 100));
    const expectedOverheadCents =
      subtotalCents === 0n || basisPoints === 0n
        ? 0n
        : (subtotalCents * basisPoints + 5_000n) / 10_000n;
    assert.equal(
      ahsp.analysisOverheadCents(analysis),
      expectedOverheadCents,
      `case ${caseIndex} overhead cents (${overheadRate}%)`,
    );
    assert.equal(ahsp.analysisOverhead(analysis), centsToNumber(expectedOverheadCents));
    const expectedTotalCents = subtotalCents + expectedOverheadCents;
    assert.equal(ahsp.analysisTotalCents(analysis), expectedTotalCents, `case ${caseIndex} total cents`);
    assert.equal(ahsp.analysisTotal(analysis), centsToNumber(expectedTotalCents));
    assertFiniteAmount(ahsp.analysisTotal(analysis), `case ${caseIndex} analysis total`);

    // Group subtotals partition the components exactly.
    const groups = ahsp.groupComponents(components);
    const groupCents = groups.reduce((sum, group) => sum + group.subtotalCents, 0n);
    assert.equal(groupCents, subtotalCents, `case ${caseIndex} group partition`);
    assert.equal(
      groups.reduce((sum, group) => sum + group.components.length, 0),
      components.length,
    );
  }
  assert.ok(cases >= 250, `expected at least 250 AHSP component cases, ran ${cases}`);
});

test("fuzz cascade: catalog price update propagates to linked AHSP components only", () => {
  const catalogId = "cat-semen";
  const otherCatalogId = "cat-pasir";
  for (let caseIndex = 0; caseIndex < 25; caseIndex += 1) {
    const analyses = Array.from({ length: randInt(1, 4) }, (_, analysisIndex) => ({
      id: `a-${analysisIndex}`,
      name: `Analisa ${analysisIndex}`,
      category: "Struktur",
      unit: "m3",
      description: "",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      overheadProfitPercent: pick(OVERHEAD_RATES),
      components: generateAhspComponents(randInt(1, 6)).map((component, componentIndex) => ({
        ...component,
        analysisId: `a-${analysisIndex}`,
        catalogItemId:
          componentIndex === 0
            ? catalogId
            : componentIndex === 1
              ? otherCatalogId
              : null,
      })),
    }));
    const before = JSON.parse(JSON.stringify(analyses));
    const nextPrice = pick([8500, 9_999.5, 1_250_000, 0]);
    const next = ahsp.applyCatalogPriceToAnalyses(analyses, catalogId, nextPrice);

    // Input never mutated.
    assert.deepEqual(analyses, before);

    let changedComponents = 0;
    for (let i = 0; i < analyses.length; i += 1) {
      const previous = before[i];
      const updated = next[i];
      for (let j = 0; j < previous.components.length; j += 1) {
        const prevComp = previous.components[j];
        const nextComp = updated.components[j];
        if (prevComp.catalogItemId === catalogId) {
          assert.equal(nextComp.unitPrice, nextPrice);
          if (prevComp.unitPrice !== nextPrice) changedComponents += 1;
        } else {
          assert.deepEqual(nextComp, prevComp, "unlinked component untouched");
        }
      }
      // Recomputed total follows new price exactly.
      const totals = ahsp.analysisTotalCents(updated);
      const expected = ahsp.analysisSubtotalCents(updated) + ahsp.analysisOverheadCents(updated);
      assert.equal(totals, expected);
    }
    // No-change update returns the exact same array reference.
    if (changedComponents === 0) {
      assert.strictEqual(ahsp.applyCatalogPriceToAnalyses(next, catalogId, nextPrice), next);
    }
  }
});

test("schema + migration 0010 declare the catalog→AHSP cascade trigger safely", () => {
  const migration = readFileSync(
    path.join(repoRoot, "supabase/migrations/0010_catalog_price_cascade.sql"),
    "utf8",
  );
  const schema = readFileSync(path.join(repoRoot, "supabase/schema.sql"), "utf8");
  for (const sql of [migration, schema]) {
    assert.match(sql, /create or replace function public\.sync_ahsp_component_prices_on_catalog_update/i);
    assert.match(sql, /security definer/i);
    assert.match(sql, /set search_path = ''/i);
    assert.match(sql, /a\.user_id = new\.user_id/i);
    assert.match(sql, /ac\.catalog_item_id = new\.id/i);
    assert.match(sql, /after update of unit_price on public\.price_catalog/i);
    assert.match(sql, /revoke all on function public\.sync_ahsp_component_prices_on_catalog_update/i);
  }
});

test("RAB numeric normalization: negative/NaN, DB decimal rounding, and safe upper bounds", () => {
  // Volume: 6 desimal half-up, non-negatif, clamp di bawah numeric(18,6).
  assert.equal(calc.quantizeRabVolume(0.1234564), 0.123456);
  assert.equal(calc.quantizeRabVolume(0.1234565), 0.123457);
  assert.equal(calc.quantizeRabVolume(2.5), 2.5);
  assert.equal(calc.quantizeRabVolume(-0.5), 0);
  assert.equal(calc.quantizeRabVolume(Number.NaN), 0);
  assert.equal(calc.quantizeRabVolume(Number.POSITIVE_INFINITY), 0);
  assert.equal(calc.quantizeRabVolume("1.375"), 1.375);
  assert.equal(calc.quantizeRabVolume(1e20), calc.RAB_VOLUME_MAX);
  assert.ok(calc.RAB_VOLUME_MAX < 1_000_000_000_000);

  // Harga satuan: 2 desimal half-up, clamp di bawah numeric(16,2).
  assert.equal(calc.quantizeRabUnitPrice(1.005), 1.01);
  assert.equal(calc.quantizeRabUnitPrice(1234.564), 1234.56);
  assert.equal(calc.quantizeRabUnitPrice(1234.565), 1234.57);
  assert.equal(calc.quantizeRabUnitPrice(-1), 0);
  assert.equal(calc.quantizeRabUnitPrice(Number.NaN), 0);
  assert.equal(calc.quantizeRabUnitPrice(1e20), calc.RAB_UNIT_PRICE_MAX);
  assert.ok(calc.RAB_UNIT_PRICE_MAX < 100_000_000_000_000);

  // Percent 0..100, 2 desimal, menolak sampah/negatif/>100.
  assert.equal(calc.normalizePercent(150), 100);
  assert.equal(calc.normalizePercent(-10), 0);
  assert.equal(calc.normalizePercent("12,5"), 0);
  assert.equal(calc.normalizePercent(11.255), 11.26);
  assert.equal(calc.normalizePercent(Number.NaN, 11), 11);
});

test("migration 0011 reconciles rab_items constraints, defaults, and project index", () => {
  const migration = readFileSync(
    path.join(repoRoot, "supabase/migrations/0011_rab_items_constraints_and_indexes.sql"),
    "utf8",
  );
  assert.match(migration, /alter column volume set default 1/i);
  assert.match(migration, /alter column volume set not null/i);
  assert.match(migration, /alter column unit_price set default 0/i);
  assert.match(migration, /alter column unit_price set not null/i);
  assert.match(migration, /rab_items_volume_check[\s\S]*check \(volume >= 0\) not valid/i);
  assert.match(migration, /rab_items_unit_price_check[\s\S]*check \(unit_price >= 0\) not valid/i);
  assert.match(migration, /create index if not exists rab_documents_project_id_idx/i);
  assert.match(migration, /where volume is null/i);
  assert.match(migration, /where unit_price is null/i);
});
