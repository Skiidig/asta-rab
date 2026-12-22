import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

// W4-1 — Batch 6B domain, calculations, compare metadata, migration 0009.
const require = createRequire(import.meta.url);
const src = fileURLToPath(new URL("../src/", import.meta.url));

function sourceLoader(mocks = {}) {
  const modules = new Map();
  function load(path) {
    const filename = resolve(src, path);
    if (modules.has(filename)) return modules.get(filename).exports;
    const record = { exports: {} };
    modules.set(filename, record);
    const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
      fileName: filename,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
      },
    });
    const importModule = (name) => {
      if (Object.hasOwn(mocks, name)) return mocks[name];
      if (name.startsWith("@/")) return load(`${name.slice(2)}.ts`);
      if (name.startsWith(".")) return load(resolve(dirname(filename), `${name}.ts`));
      return require(name);
    };
    new Function("require", "module", "exports", outputText)(
      importModule,
      record,
      record.exports,
    );
    return record.exports;
  }
  return load;
}

const load = sourceLoader();
const ahsp = load("lib/ahsp.ts");
const calc = load("lib/rab-calc.ts");
const compare = load("lib/rab-compare.ts");
const format = load("lib/format.ts");

const migrationSql = readFileSync(
  new URL("../supabase/migrations/0009_ahsp_overhead_ppn.sql", import.meta.url),
  "utf8",
);
const schemaSql = readFileSync(
  new URL("../supabase/schema.sql", import.meta.url),
  "utf8",
);

/* -------------------------------------------------------------------------- */
/* Migration 0009 + schema.sql                                                 */
/* -------------------------------------------------------------------------- */

test("0009: adds numeric columns with safe defaults and 0..100 CHECK constraints", () => {
  for (const sql of [migrationSql, schemaSql]) {
    assert.match(
      sql,
      /overhead_profit_percent\s+numeric\(5,\s*2\)\s+not null\s+default 0/i,
    );
    assert.match(sql, /ppn_enabled\s+boolean\s+not null\s+default false/i);
    assert.match(
      sql,
      /ppn_rate\s+numeric\(5,\s*2\)\s+not null\s+default 11\.00/i,
    );
    assert.match(sql, /ahsp_analyses_overhead_profit_percent_check/);
    assert.match(sql, /overhead_profit_percent >= 0 and overhead_profit_percent <= 100/);
    assert.match(sql, /rab_documents_ppn_rate_check/);
    assert.match(sql, /ppn_rate >= 0 and ppn_rate <= 100/);
  }
});

test("0009: view exposes subtotal/ppn_amount/total with security_invoker and SELECT-only grants", () => {
  for (const sql of [migrationSql, schemaSql]) {
    assert.match(sql, /with \(security_invoker = true\) as/);
    assert.match(sql, /d\.ppn_enabled/);
    assert.match(sql, /d\.ppn_rate/);
    assert.match(sql, /as subtotal/);
    assert.match(sql, /as ppn_amount/);
    assert.match(sql, /as total/);
    assert.match(sql, /round\(/);
  }
  assert.match(
    migrationSql,
    /revoke all on table public\.rab_document_summaries from anon, authenticated/i,
  );
  assert.match(
    migrationSql,
    /grant select on table public\.rab_document_summaries to authenticated/i,
  );
  assert.doesNotMatch(
    migrationSql,
    /grant (insert|update|delete|all).*rab_document_summaries.*authenticated/i,
  );
  assert.match(
    migrationSql,
    /alter view public\.rab_document_summaries set \(security_invoker = true\)/i,
  );
});

/* -------------------------------------------------------------------------- */
/* formatPercentLabel                                                          */
/* -------------------------------------------------------------------------- */

test("formatPercentLabel: whole/decimal id-ID labels and safe fallbacks", () => {
  assert.equal(format.formatPercentLabel(11), "11%");
  assert.equal(format.formatPercentLabel(11.5), "11,5%");
  assert.equal(format.formatPercentLabel(11.25), "11,25%");
  assert.equal(format.formatPercentLabel(0), "0%");
  assert.equal(format.formatPercentLabel(100), "100%");
  assert.equal(format.formatPercentLabel(Number.NaN), "0%");
  assert.equal(format.formatPercentLabel(120), "100%");
  assert.equal(format.formatPercentLabel(-5), "0%");
});

/* -------------------------------------------------------------------------- */
/* AHSP overhead & profit                                                      */
/* -------------------------------------------------------------------------- */

const component = (coefficient, unitPrice) => ({
  id: "c",
  analysisId: "a",
  catalogItemId: null,
  resourceName: "Komponen",
  resourceCategory: "Material",
  unit: "m2",
  coefficient,
  unitPrice,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
});

test("AHSP: overhead default 0 preserves existing totals exactly", () => {
  const components = [
    component(1, 100),
    component(0.5, 200),
    component(0.35, 65000),
  ];
  const oldTotal = ahsp.totalCost(components);
  assert.equal(ahsp.analysisTotal({ components }), oldTotal);
  assert.equal(ahsp.analysisTotal({ components, overheadProfitPercent: 0 }), oldTotal);
  assert.equal(ahsp.analysisOverhead({ components }), 0);
  assert.equal(ahsp.analysisSubtotal({ components }), oldTotal);
  assert.equal(
    ahsp.analysisTotal({ components, overheadProfitPercent: undefined }),
    oldTotal,
  );
});

test("AHSP: overhead is applied to subtotal and rounded half-up to cents", () => {
  // Subtotal = Rp1,50 (150 sen); 3% = 4,5 sen -> half-up 5 sen -> total 155 sen.
  const components = [component(1.5, 1)];
  assert.equal(ahsp.analysisSubtotal({ components }), 1.5);
  const total = ahsp.analysisTotal({ components, overheadProfitPercent: 3 });
  assert.equal(total, 1.55);
  assert.equal(ahsp.analysisOverhead({ components, overheadProfitPercent: 3 }), 0.05);
  assert.equal(
    ahsp.analysisTotal({ components, overheadProfitPercent: 0.3 }),
    1.5,
  );
});

test("AHSP: overhead normalization clamps invalid/out-of-range and rounds 2 decimals", () => {
  assert.equal(ahsp.normalizeOverheadProfitPercent(undefined), 0);
  assert.equal(ahsp.normalizeOverheadProfitPercent(Number.NaN), 0);
  assert.equal(ahsp.normalizeOverheadProfitPercent(-3), 0);
  assert.equal(ahsp.normalizeOverheadProfitPercent(150), 100);
  assert.equal(ahsp.normalizeOverheadProfitPercent(12.345), 12.35);
  assert.equal(ahsp.normalizeOverheadProfitPercent("7.5"), 7.5);
  // 100% of component subtotal doubles it.
  const components = [component(1, 10)];
  assert.equal(ahsp.analysisTotal({ components, overheadProfitPercent: 100 }), 20);
});

test("AHSP: snapshot preset includes overhead and is detached from later analysis edits", () => {
  const components = [component(1, 1000)];
  const analysis = {
    id: "a",
    name: "Galian",
    category: "Tanah",
    unit: "m3",
    description: "",
    components,
    overheadProfitPercent: 10,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
  assert.equal(ahsp.analysisTotal(analysis), 1100);
  const preset = ahsp.ahspAnalysisToWorkItemPreset(analysis);
  assert.equal(preset.unitPrice, 1100);
  assert.equal(preset.description, "Galian");

  analysis.overheadProfitPercent = 25;
  components[0] = component(1, 5000);
  assert.equal(preset.unitPrice, 1100);
  assert.equal(ahsp.analysisTotal(analysis), 6250);
});

/* -------------------------------------------------------------------------- */
/* RAB PPN                                                                     */
/* -------------------------------------------------------------------------- */

const item = (volume, unitPrice) => ({ volume, unitPrice });

test("RAB: PPN disabled defaults to subtotal with zero PPN and exact grandTotal", () => {
  const items = [item(2, 500000), item(1, 0.3)];
  const subtotal = calc.calculateRabTotal(items);
  for (const config of [
    undefined,
    {},
    { ppnEnabled: false, ppnRate: 11 },
    { ppnEnabled: false, ppnRate: 0 },
  ]) {
    const totals = calc.calculateRabTotals(items, config);
    assert.equal(totals.subtotal, subtotal);
    assert.equal(totals.ppnAmount, 0);
    assert.equal(totals.grandTotal, subtotal);
  }
});

test("RAB: enabled PPN computes half-up PPN to cents and exact grand total", () => {
  const totals = calc.calculateRabTotals([item(2, 500000)], {
    ppnEnabled: true,
    ppnRate: 11,
  });
  assert.equal(totals.subtotal, 1000000);
  assert.equal(totals.ppnAmount, 110000);
  assert.equal(totals.grandTotal, 1110000);

  // 5% of Rp0,10 = Rp0,005 -> half-up Rp0,01 (sen boundary).
  const halfUp = calc.calculateRabTotals([item(1, 0.1)], {
    ppnEnabled: true,
    ppnRate: 5,
  });
  assert.equal(halfUp.ppnAmount, 0.01);
  assert.equal(halfUp.grandTotal, 0.11);

  // 11% of Rp0,05 = Rp0,0055 -> Rp0,01.
  const small = calc.calculateRabTotals([item(1, 0.05)], {
    ppnEnabled: true,
    ppnRate: 11,
  });
  assert.equal(small.ppnAmount, 0.01);
  assert.equal(small.grandTotal, 0.06);
});

test("RAB: grandTotal avoids float noise and stays precise to 6 decimals", () => {
  const noisySubtotal = [item(1, 0.1), item(1, 0.2)];
  assert.equal(calc.calculateRabTotal(noisySubtotal), 0.3);
  assert.equal(calc.calculateRabTotal([item(3, 0.1)]), 0.3);
  assert.equal(
    calc.calculateRabTotal(Array.from({ length: 100 }, () => item(0.1, 3))),
    30,
  );
  const totals = calc.calculateRabTotals(noisySubtotal, {
    ppnEnabled: true,
    ppnRate: 11,
  });
  assert.equal(totals.ppnAmount, 0.03);
  assert.equal(totals.grandTotal, 0.33);
  assert.equal(String(totals.grandTotal), "0.33");

  const fractional = calc.calculateRabTotals([item(1, 123.456789)], {
    ppnEnabled: true,
    ppnRate: 11,
  });
  // 123.456789 * 11% = 13.58024679 -> 13.58; grand = 137.036789 (6 desimal).
  assert.equal(fractional.ppnAmount, 13.58);
  assert.equal(fractional.grandTotal, 137.036789);
  assert.equal(String(fractional.grandTotal), "137.036789");
});

test("RAB: rate normalization (0, >100, NaN, 2 decimals) and subtotal helper parity", () => {
  const items = [item(1, 200)];
  const zeroRate = calc.calculateRabTotals(items, { ppnEnabled: true, ppnRate: 0 });
  assert.equal(zeroRate.ppnAmount, 0);
  assert.equal(zeroRate.grandTotal, 200);

  const capped = calc.calculateRabTotals(items, { ppnEnabled: true, ppnRate: 150 });
  assert.equal(capped.ppnAmount, 200);
  assert.equal(capped.grandTotal, 400);

  const fallback = calc.calculateRabTotals(items, {
    ppnEnabled: true,
    ppnRate: Number.NaN,
  });
  assert.equal(fallback.ppnAmount, 22);

  const roundedRate = calc.calculateRabTotals(items, {
    ppnEnabled: true,
    ppnRate: 11.255,
  });
  // 11.255 dinormalisasi half-up ke 11.26%; 200*11.26% = 22.52.
  assert.equal(roundedRate.ppnAmount, 22.52);

  assert.deepEqual(
    calc.calculateRabTotalsFromSubtotal(200, { ppnEnabled: true, ppnRate: 11 }),
    { subtotal: 200, ppnAmount: 22, grandTotal: 222 },
  );
  assert.equal(calc.normalizePercent(undefined, 11), 11);
  assert.equal(calc.normalizePercent("", 11), 11);
  assert.equal(calc.normalizePercent("garbage", 11), 11);
});

/* -------------------------------------------------------------------------- */
/* Compare PPN summary                                                         */
/* -------------------------------------------------------------------------- */

test("Compare PPN: disabled docs have no note and subtotal equals grand total", () => {
  const summary = compare.buildComparisonPpnSummary(
    { items: [item(1, 100)] },
    { items: [item(2, 100)] },
  );
  assert.equal(summary.anyEnabled, false);
  assert.equal(summary.ratesDiffer, false);
  assert.equal(summary.note, null);
  assert.deepEqual(summary.baseline, {
    enabled: false,
    rate: 11,
    subtotal: 100,
    ppnAmount: 0,
    grandTotal: 100,
  });
  assert.equal(summary.comparison.grandTotal, 200);
});

test("Compare PPN: note explains one-sided and differing-rate PPN", () => {
  const baselineOnly = compare.buildComparisonPpnSummary(
    { items: [item(1, 1000)], ppnEnabled: true, ppnRate: 11 },
    { items: [item(1, 1000)] },
  );
  assert.equal(baselineOnly.anyEnabled, true);
  assert.equal(baselineOnly.ratesDiffer, false);
  assert.match(baselineOnly.note, /subtotal pra-PPN/);
  assert.match(baselineOnly.note, /hanya pada dokumen acuan/);
  assert.match(baselineOnly.note, /11%/);
  assert.equal(baselineOnly.baseline.ppnAmount, 110);
  assert.equal(baselineOnly.baseline.grandTotal, 1110);
  assert.equal(baselineOnly.comparison.grandTotal, 1000);

  const orderDiff = compare.buildComparisonPpnSummary(
    { items: [item(1, 1000)], ppnEnabled: true, ppnRate: 11 },
    { items: [item(1, 1000)], ppnEnabled: true, ppnRate: 12 },
  );
  assert.equal(orderDiff.anyEnabled, true);
  assert.equal(orderDiff.ratesDiffer, true);
  assert.match(orderDiff.note, /Tarif PPN berbeda/);
  assert.match(orderDiff.note, /acuan 11%/);
  assert.match(orderDiff.note, /pembanding 12%/);
  assert.equal(orderDiff.comparison.ppnAmount, 120);
  assert.equal(orderDiff.comparison.grandTotal, 1120);
});
