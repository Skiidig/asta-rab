#!/usr/bin/env node
/**
 * Wave 1 marathon suite — deterministic seeded financial fuzzing.
 *
 * Covers `rab-calc.ts` and `ahsp.ts` with 10,000+ generated cases:
 *  - exact 8-decimal PPN parity (item volumes 6dp × prices 2dp, half-up cents)
 *  - hidden BigInt reference implementation independent of production helpers
 *  - extreme magnitudes (tiny fractions, trillions IDR, DB bounds), zero/negative,
 *    empty documents, and non-finite inputs
 *  - order independence, add/remove round-trips, overhead/profit toggles
 *    (0%, 10%, 15%, 12.5%, fractional), and empty-project/category totals
 *
 * Fast default: 10,000 RAB documents + 2,500 AHSP analyses.
 * Opt-in heavy tier: `FUZZ_CASES=100000` runs 100,000 RAB documents and
 * 25,000 AHSP analyses (override AHSP count with `FUZZ_AHSP_CASES`).
 *
 * Run: node --test scripts/marathon-financial-fuzz.test.mjs
 * Heavy: FUZZ_CASES=100000 node --test scripts/marathon-financial-fuzz.test.mjs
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

function positiveIntEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} harus bilangan bulat positif, diterima: ${raw}`);
  }
  return parsed;
}

/** Jumlah dokumen RAB; default 10.000, heavy tier lewat `FUZZ_CASES=100000`. */
const RAB_DOCS = positiveIntEnv("FUZZ_CASES", 10_000);
/** Jumlah analisis AHSP; default 2.500, heavy tier 25.000 (atau `FUZZ_AHSP_CASES`). */
const AHSP_CASES = positiveIntEnv(
  "FUZZ_AHSP_CASES",
  RAB_DOCS >= 50_000 ? Math.max(2_500, Math.floor(RAB_DOCS / 4)) : 2_500,
);
const FUZZ_LABEL = `${RAB_DOCS.toLocaleString("en-US")} RAB + ${AHSP_CASES.toLocaleString("en-US")} AHSP`;

function createLoader() {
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
const calc = load("lib/rab-calc.ts");
const ahsp = load("lib/ahsp.ts");
const hierarchy = load("lib/rab-hierarchy.ts");

/* -------------------------------------------------------------------------- */
/*  Deterministic PRNG (mulberry32) — zero deps, reproducible every run        */
/* -------------------------------------------------------------------------- */

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* -------------------------------------------------------------------------- */
/*  Independent exact-decimal reference (BigInt strings, no prod helpers)     */
/* -------------------------------------------------------------------------- */

function decimalString(big, scale) {
  const negative = big < 0n;
  const magnitude = negative ? -big : big;
  const digits = magnitude.toString().padStart(scale + 1, "0");
  const integerPart = digits.slice(0, digits.length - scale);
  const fractionPart = digits.slice(-scale).replace(/0+$/, "");
  return `${negative && magnitude !== 0n ? "-" : ""}${integerPart}${fractionPart ? `.${fractionPart}` : ""}`;
}

function decimalNumber(big, scale) {
  return Number(decimalString(big, scale));
}

function pow10Big(exponent) {
  let value = 1n;
  for (let index = 0; index < exponent; index += 1) value *= 10n;
  return value;
}

const SCALE12 = pow10Big(12);
const PPN_DENOMINATOR = 100n * SCALE12;
const CENT_TO_SCALE12 = pow10Big(10);

/** Exact half-up cents of `subtotal12 * rateBp / 10000`. */
function referencePpnCents(subtotal12, rateBp) {
  const numerator = subtotal12 * BigInt(rateBp);
  return (numerator + PPN_DENOMINATOR / 2n) / PPN_DENOMINATOR;
}

/** Convert 6dp volume + 2dp price to the exact 12dp line amount. */
function referenceItemScaled(vMicro, pCents) {
  return vMicro * pCents * 10000n;
}

const RATES_BP = [
  0, 1, 5, 25, 99, 100, 500, 1000, 1100, 1126, 1150, 1200, 1250, 1500, 3333,
  5000, 9999, 10000,
];

/* -------------------------------------------------------------------------- */
/*  Generators                                                                */
/* -------------------------------------------------------------------------- */

const rng = mulberry32(0x57a2_1a2c);

function nextInt(maxExclusive) {
  return Math.floor(rng() * maxExclusive);
}

const MAX_VOLUME_MICRO = 999_999_999_999_999_000n;
const MAX_PRICE_CENTS = 9_999_999_999_999_990n;

/**
 * Generate a decimal that double `String(value)` represents faithfully
 * (<=15 significant digits), so the independent reference below can be
 * computed from the exact same decimal the production code reads.
 */
function randomFaithfulDecimal(scale, maxIntegerDigits, maxFractionDigits, maxBig) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const intDigits = nextInt(maxIntegerDigits + 1);
    const allowance = Math.max(0, 15 - Math.max(intDigits, 1));
    let fracDigits = Math.min(
      maxFractionDigits,
      scale,
      allowance,
      nextInt(maxFractionDigits + 1),
    );
    let integerPart = "";
    if (intDigits === 0) {
      integerPart = "0";
    } else {
      integerPart = String(1 + nextInt(9));
      for (let index = 1; index < intDigits; index += 1) {
        integerPart += String(nextInt(10));
      }
    }
    let fractionPart = "";
    for (let index = 0; index < fracDigits; index += 1) {
      fractionPart += String(index === fracDigits - 1 ? 1 + nextInt(9) : nextInt(10));
    }
    const text = fractionPart ? `${integerPart}.${fractionPart}` : integerPart;
    const value = Number(text);
    if (!Number.isFinite(value) || value < 0) continue;
    if (String(value) !== text) continue;
    const big = BigInt(fractionPart ? `${integerPart}${fractionPart}` : integerPart) *
      pow10Big(scale - fractionPart.length);
    if (big > maxBig) continue;
    return { value, big };
  }
  return { value: 0, big: 0n };
}

function randomVolume() {
  const bucket = nextInt(7);
  if (bucket === 0) return { value: 0, big: 0n };
  if (bucket === 1) return randomFaithfulDecimal(6, 0, 6, MAX_VOLUME_MICRO);
  if (bucket === 2) return randomFaithfulDecimal(6, 3, 6, MAX_VOLUME_MICRO);
  if (bucket === 3) return randomFaithfulDecimal(6, 6, 6, MAX_VOLUME_MICRO);
  if (bucket === 4) return randomFaithfulDecimal(6, 9, 3, MAX_VOLUME_MICRO);
  if (bucket === 5) return randomFaithfulDecimal(6, 11, 1, MAX_VOLUME_MICRO);
  return randomFaithfulDecimal(6, 12, 0, MAX_VOLUME_MICRO);
}

function randomPrice() {
  const bucket = nextInt(7);
  if (bucket === 0) return { value: 0, big: 0n };
  if (bucket === 1) return randomFaithfulDecimal(2, 2, 2, MAX_PRICE_CENTS);
  if (bucket === 2) return randomFaithfulDecimal(2, 5, 2, MAX_PRICE_CENTS);
  if (bucket === 3) return randomFaithfulDecimal(2, 8, 2, MAX_PRICE_CENTS);
  if (bucket === 4) return randomFaithfulDecimal(2, 11, 2, MAX_PRICE_CENTS);
  if (bucket === 6) return randomFaithfulDecimal(2, 14, 1, MAX_PRICE_CENTS);
  return randomFaithfulDecimal(2, 13, 2, MAX_PRICE_CENTS);
}

function makeItems(count) {
  const items = [];
  const micro = [];
  const cents = [];
  for (let index = 0; index < count; index += 1) {
    const volume = randomVolume();
    const price = randomPrice();
    micro.push(volume.big);
    cents.push(price.big);
    items.push({
      id: `item-${index}`,
      description: `Pekerjaan ${index}`,
      volume: volume.value,
      unit: "m2",
      unitPrice: price.value,
    });
  }
  return { items, micro, cents };
}

/* -------------------------------------------------------------------------- */
/*  1. Seeded RAB property fuzz — 10,000 default / 100,000 heavy documents    */
/* -------------------------------------------------------------------------- */

test(`fuzz RAB (${RAB_DOCS.toLocaleString("en-US")} seeded documents): exact 12dp/8dp totals, PPN cents parity, extremes, invariants`, () => {
  const GENERATED_DOCS = RAB_DOCS;
  let checkedPpn = 0;
  let checkedLarge = 0;
  let maxSubtotal = 0;

  for (let docIndex = 0; docIndex < GENERATED_DOCS; docIndex += 1) {
    const itemCount = 1 + nextInt(5);
    const { items, micro, cents } = makeItems(itemCount);
    const rateBp = RATES_BP[nextInt(RATES_BP.length)];
    const rate = rateBp / 100;
    const enabled = rng() < 0.78;

    let exactSubtotal12 = 0n;
    for (let index = 0; index < itemCount; index += 1) {
      exactSubtotal12 += referenceItemScaled(micro[index], cents[index]);
    }
    const expPpnCents =
      enabled && rateBp > 0n && exactSubtotal12 > 0n
        ? referencePpnCents(exactSubtotal12, rateBp)
        : 0n;
    const expGrand12 = exactSubtotal12 + expPpnCents * CENT_TO_SCALE12;
    const expSubtotal = decimalNumber(exactSubtotal12, 12);
    const expPpn = decimalNumber(expPpnCents, 2);
    const expGrand = decimalNumber(expGrand12, 12);

    const totals = calc.calculateRabTotals(items, {
      ppnEnabled: enabled,
      ppnRate: rate,
    });

    assert.equal(totals.subtotal, expSubtotal, `doc ${docIndex} subtotal`);
    assert.equal(totals.ppnAmount, expPpn, `doc ${docIndex} ppn (rate ${rate}, enabled ${enabled})`);
    assert.equal(totals.grandTotal, expGrand, `doc ${docIndex} grand`);
    assert.equal(
      Number.isFinite(totals.subtotal) &&
        Number.isFinite(totals.ppnAmount) &&
        Number.isFinite(totals.grandTotal),
      true,
      `doc ${docIndex} finite`,
    );
    assert.ok(totals.grandTotal >= totals.subtotal, `doc ${docIndex} ordering`);
    if (!enabled) {
      assert.equal(totals.ppnAmount, 0, `doc ${docIndex} disabled ppn zero`);
      assert.equal(totals.grandTotal, totals.subtotal, `doc ${docIndex} disabled grand`);
    }
    if (rateBp === 0) {
      assert.equal(totals.ppnAmount, 0, `doc ${docIndex} 0% ppn`);
      assert.equal(totals.grandTotal, totals.subtotal, `doc ${docIndex} 0% grand`);
    }

    // calculateRabTotal / amount paths agree with calculateRabTotals.subtotal.
    assert.equal(
      calc.calculateRabTotal(items),
      totals.subtotal,
      `doc ${docIndex} calculateRabTotal`,
    );
    assert.equal(
      calc.scaledAmountToNumber(calc.calculateRabTotalScaled(items)),
      totals.subtotal,
      `doc ${docIndex} scaled total`,
    );

    // calculateRabTotalsFromSubtotal agrees whenever the subtotal double
    // round-trips the exact decimal representation (<=15 significant digits).
    const exactText = decimalString(exactSubtotal12, 12);
    if (String(totals.subtotal) === exactText) {
      const fromSubtotal = calc.calculateRabTotalsFromSubtotal(totals.subtotal, {
        ppnEnabled: enabled,
        ppnRate: rate,
      });
      assert.deepEqual(
        fromSubtotal,
        totals,
        `doc ${docIndex} fromSubtotal parity (${exactText})`,
      );
    }

    // Order independence: a deterministic shuffle produces the same totals.
    if (docIndex % 25 === 0 && itemCount > 1) {
      const shuffled = [...items].reverse();
      const shuffledTotals = calc.calculateRabTotals(shuffled, {
        ppnEnabled: enabled,
        ppnRate: rate,
      });
      assert.deepEqual(shuffledTotals, totals, `doc ${docIndex} order independence`);
    }

    // Add-then-remove round-trip for every 20th document.
    if (docIndex % 20 === 0) {
      const extraVolume = randomVolume();
      const extraPrice = randomPrice();
      const extra = {
        id: "extra",
        description: "Tambahan",
        volume: extraVolume.value,
        unit: "m2",
        unitPrice: extraPrice.value,
      };
      const withExtra = [...items, extra];
      const added = calc.calculateRabTotals(withExtra, {
        ppnEnabled: enabled,
        ppnRate: rate,
      });
      assert.ok(added.grandTotal >= totals.grandTotal, `doc ${docIndex} add monotonic`);
      const removed = calc.calculateRabTotals(withExtra.slice(0, -1), {
        ppnEnabled: enabled,
        ppnRate: rate,
      });
      assert.deepEqual(removed, totals, `doc ${docIndex} add/remove round-trip`);
    }

    if (enabled && rateBp > 0) checkedPpn += 1;
    if (exactSubtotal12 > SCALE12 * 1_000_000_000_000n) checkedLarge += 1;
    if (totals.subtotal > maxSubtotal) maxSubtotal = totals.subtotal;
  }

  assert.ok(
    checkedPpn > Math.floor(RAB_DOCS * 0.5),
    `expected >50% PPN-enabled docs, got ${checkedPpn}/${RAB_DOCS}`,
  );
  assert.ok(
    checkedLarge > Math.max(100, Math.floor(RAB_DOCS / 100)),
    `expected large (>1e12 IDR) docs, got ${checkedLarge}/${RAB_DOCS}`,
  );
  assert.ok(Number.isFinite(maxSubtotal), "max subtotal finite");
});

/* -------------------------------------------------------------------------- */
/*  2. Explicit adversarial edge cases                                        */
/* -------------------------------------------------------------------------- */

test("extremes: half-cent PPN boundaries, trillions IDR, sub-cent volumes, invalid operands, empty documents", () => {
  // Half-cent boundaries (exact decimal, not binary float).
  const halfCent = [
    { subtotal: 0.05, rate: 10, expectedPpn: 0.01 },
    { subtotal: 0.05, rate: 11, expectedPpn: 0.01 }, // 0.0055 -> 0.01
    { subtotal: 0.1, rate: 5, expectedPpn: 0.01 },
    { subtotal: 0.04, rate: 10, expectedPpn: 0 },
    { subtotal: 1.005, rate: 10, expectedPpn: 0.1 }, // 0.1005 -> 0.10
  ];
  for (const { subtotal, rate, expectedPpn } of halfCent) {
    const totals = calc.calculateRabTotalsFromSubtotal(subtotal, {
      ppnEnabled: true,
      ppnRate: rate,
    });
    assert.equal(totals.ppnAmount, expectedPpn, `half-cent ${subtotal}@${rate}%`);
    assert.equal(totals.grandTotal, Number((subtotal + expectedPpn).toFixed(12)));
  }

  // Sub-cent volume × large price stays exact.
  const tiny = calc.calculateRabTotals(
    [{ volume: 0.00000001, unitPrice: 100_000_000_000_000 }],
    { ppnEnabled: true, ppnRate: 11 },
  );
  assert.equal(tiny.subtotal, 1_000_000);
  assert.equal(tiny.ppnAmount, 110_000);
  assert.equal(tiny.grandTotal, 1_110_000);

  // Trillions IDR with cents: exact to the cent through 8-decimal DB precision.
  const trillions = calc.calculateRabTotals(
    [
      { volume: 123_456.123456, unitPrice: 9_876_543.21 },
      { volume: 987_654.654321, unitPrice: 1_234_567.89 },
      { volume: 0.9375, unitPrice: 21_000.5 },
      { volume: 312.0625, unitPrice: 1_000_000 },
    ],
    { ppnEnabled: true, ppnRate: 11.5 },
  );
  // Reference from exact 6dp × 2dp operands.
  const vMicro = [123_456_123_456n, 987_654_654_321n, 937_500n, 312_062_500n];
  const pCents = [987_654_321n, 123_456_789n, 2_100_050n, 100_000_000n];
  let exact12 = 0n;
  for (let index = 0; index < vMicro.length; index += 1) {
    exact12 += referenceItemScaled(vMicro[index], pCents[index]);
  }
  const expectedCents = referencePpnCents(exact12, 1150);
  assert.equal(trillions.subtotal, decimalNumber(exact12, 12));
  assert.equal(trillions.ppnAmount, decimalNumber(expectedCents, 2));
  assert.equal(
    trillions.grandTotal,
    decimalNumber(exact12 + expectedCents * CENT_TO_SCALE12, 12),
  );
  assert.ok(trillions.grandTotal > 1_000_000_000_000, "expected trillion-scale grand total");
  assert.ok(Number.isFinite(trillions.grandTotal));

  // Invalid/negative/NaN operands are treated as zero, never NaN/Infinity.
  const invalidItems = [
    { volume: -5, unitPrice: 1000 },
    { volume: 5, unitPrice: -1000 },
    { volume: Number.NaN, unitPrice: 1000 },
    { volume: 5, unitPrice: Number.POSITIVE_INFINITY },
    { volume: Number.NEGATIVE_INFINITY, unitPrice: Number.NaN },
    { volume: 0, unitPrice: 0 },
  ];
  const invalid = calc.calculateRabTotals(invalidItems, {
    ppnEnabled: true,
    ppnRate: 11,
  });
  assert.deepEqual(invalid, { subtotal: 0, ppnAmount: 0, grandTotal: 0 });
  for (const item of invalidItems) {
    assert.equal(calc.calculateItemAmount(item), 0);
  }

  // Empty categories/document and empty AHSP analysis all total zero.
  assert.deepEqual(calc.calculateRabTotals([], { ppnEnabled: true, ppnRate: 12 }), {
    subtotal: 0,
    ppnAmount: 0,
    grandTotal: 0,
  });
  assert.equal(calc.calculateRabTotal([]), 0);
  assert.deepEqual(hierarchy.summarizeGroups([]), { rows: [], itemCount: 0, total: 0 });
  assert.deepEqual(
    hierarchy.summarizeDisplayRows(hierarchy.buildDisplayRows([])),
    { rows: [], itemCount: 0, total: 0 },
  );
  const emptyAnalysis = { components: [], overheadProfitPercent: 15 };
  assert.equal(ahsp.analysisSubtotalCents(emptyAnalysis), 0n);
  assert.equal(ahsp.analysisOverheadCents(emptyAnalysis), 0n);
  assert.equal(ahsp.analysisTotalCents(emptyAnalysis), 0n);
  assert.equal(ahsp.analysisTotal(emptyAnalysis), 0);
  assert.deepEqual(ahsp.groupComponents([]), []);

  // DB numeric quantization clamps safely and is idempotent.
  assert.equal(calc.quantizeRabVolume(-2), 0);
  assert.equal(calc.quantizeRabVolume(Number.NaN), 0);
  assert.equal(calc.quantizeRabVolume(Number.POSITIVE_INFINITY), 0);
  assert.equal(calc.quantizeRabVolume(1e15), calc.RAB_VOLUME_MAX);
  assert.equal(calc.quantizeRabVolume(0.1234565), 0.123457);
  assert.equal(calc.quantizeRabVolume(calc.quantizeRabVolume(169.423201)), 169.423201);
  assert.equal(calc.quantizeRabUnitPrice(1e16), calc.RAB_UNIT_PRICE_MAX);
  assert.equal(calc.quantizeRabUnitPrice(123.456), 123.46);
  assert.equal(calc.quantizeRabUnitPrice(calc.quantizeRabUnitPrice(1500.5)), 1500.5);
});

/* -------------------------------------------------------------------------- */
/*  3. AHSP deterministic fuzz — 2,500 default / 25,000 heavy analyses        */
/* -------------------------------------------------------------------------- */

test(`fuzz AHSP (${AHSP_CASES.toLocaleString("en-US")} seeded analyses): component cents, overhead toggles, exact BigInt parity`, () => {
  const GENERATED_AHSP_CASES = AHSP_CASES;
  let toggled = 0;

  for (let caseIndex = 0; caseIndex < GENERATED_AHSP_CASES; caseIndex += 1) {
    const count = 1 + nextInt(5);
    const components = [];
    const micro = [];
    const cents = [];
    for (let index = 0; index < count; index += 1) {
      const coefficient = randomVolume();
      const price = randomPrice();
      micro.push(coefficient.big);
      cents.push(price.big);
      components.push({
        id: `c-${index}`,
        analysisId: "a",
        catalogItemId: null,
        resourceName: `Sumber ${index}`,
        resourceCategory: "Material",
        unit: "m2",
        coefficient: coefficient.value,
        unitPrice: price.value,
        createdAt: "",
        updatedAt: "",
      });
    }
    const overheadBp = RATES_BP[nextInt(RATES_BP.length)];
    const overheadPercent = overheadBp / 100;

    let subtotalCents = 0n;
    for (let index = 0; index < count; index += 1) {
      const numerator = micro[index] * cents[index];
      subtotalCents += (numerator + 500_000n) / 1_000_000n;
    }
    const overheadCents =
      overheadBp === 0 ? 0n : (subtotalCents * BigInt(overheadBp) + 5000n) / 10000n;
    const totalCents = subtotalCents + overheadCents;

    const analysis = { components, overheadProfitPercent: overheadPercent };
    assert.equal(ahsp.analysisSubtotalCents(analysis), subtotalCents, `a${caseIndex} subtotal`);
    assert.equal(ahsp.analysisOverheadCents(analysis), overheadCents, `a${caseIndex} overhead`);
    assert.equal(ahsp.analysisTotalCents(analysis), totalCents, `a${caseIndex} total`);

    const totalNumber = Number(decimalString(totalCents, 2));
    assert.equal(ahsp.analysisTotal(analysis), totalNumber, `a${caseIndex} totalNumber`);
    assert.equal(
      ahsp.componentCost(components[0].coefficient, components[0].unitPrice),
      Number(
        decimalString((micro[0] * cents[0] + 500_000n) / 1_000_000n, 2),
      ),
      `a${caseIndex} componentCost`,
    );

    // Overhead toggles: 0% returns exact subtotal; 15% & 12.5% match reference.
    if (caseIndex % 10 === 0) {
      for (const pct of [0, 10, 15, 12.5]) {
        const analysisRated = { components, overheadProfitPercent: pct };
        const bp = Math.round(pct * 100);
        const expectedOver = bp === 0 ? 0n : (subtotalCents * BigInt(bp) + 5000n) / 10000n;
        assert.equal(
          ahsp.analysisTotalCents(analysisRated),
          subtotalCents + expectedOver,
          `a${caseIndex} toggle ${pct}%`,
        );
        toggled += 1;
      }
    }

    // Grouping subtotals reconcile with the analysis subtotal.
    if (caseIndex % 25 === 0) {
      const grouped = ahsp.groupComponents(components);
      const groupedCents = grouped.reduce((sum, group) => sum + group.subtotalCents, 0n);
      assert.equal(groupedCents, subtotalCents, `a${caseIndex} grouped subtotal`);
    }

    // Preset snapshot is detached from later analysis mutations.
    if (caseIndex % 50 === 0) {
      const detail = { id: "a", name: "Analisa", category: "Struktur", unit: "m3", description: "", components };
      const preset = ahsp.ahspAnalysisToWorkItemPreset(detail);
      const before = preset.unitPrice;
      components[0].coefficient = 999_999;
      assert.equal(preset.unitPrice, before, `a${caseIndex} snapshot detached`);
    }
  }

  assert.ok(
    toggled >= Math.max(800, Math.floor(AHSP_CASES * 0.3)),
    `expected >=${Math.max(800, Math.floor(AHSP_CASES * 0.3))} overhead toggle checks, got ${toggled}`,
  );
});

// Meta guard so the heavy tier really executes >100k generated cases.
test("fuzz tier metadata: default fast tier stays 10,000 RAB; heavy env scales AHSP", () => {
  assert.ok(RAB_DOCS >= 1, "RAB count positive");
  assert.ok(AHSP_CASES >= 1, "AHSP count positive");
  if (process.env.FUZZ_CASES === undefined) {
    assert.equal(RAB_DOCS, 10_000, "default RAB tier must stay 10,000");
    assert.equal(AHSP_CASES, 2_500, "default AHSP tier must stay 2,500");
  }
  assert.ok(FUZZ_LABEL.includes("RAB"));
});
