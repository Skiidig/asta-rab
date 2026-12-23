#!/usr/bin/env node
/**
 * Wave 5 large-BOQ benchmark (1,000 items / 15 main groups).
 *
 * Deterministic workload; prints timings and asserts generous, non-flaky
 * ceilings so regressions in the core pipeline or export builders fail loudly.
 *
 * Run: node --test scripts/marathon-perf-benchmark.test.mjs
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const rootRequire = createRequire(import.meta.url);
const ts = rootRequire(path.join(repoRoot, "node_modules/typescript"));

function createLoader() {
  const cache = new Map();
  const srcRoot = path.join(repoRoot, "src");
  function resolveLocal(specifier, fromDir) {
    let base = null;
    if (specifier.startsWith("@/")) base = path.join(srcRoot, specifier.slice(2));
    else if (specifier.startsWith("./") || specifier.startsWith("../")) {
      base = path.resolve(fromDir, specifier);
    }
    if (!base) return null;
    for (const candidate of [
      base,
      `${base}.ts`,
      `${base}.tsx`,
      path.join(base, "index.ts"),
    ]) {
      try {
        if (readFileSync(candidate)) return candidate;
      } catch {
        // next
      }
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
    const record = { exports: {} };
    cache.set(resolved, record);
    const dir = path.dirname(resolved);
    const nodeRequire = createRequire(resolved);
    const localRequire = (specifier) => {
      const local = resolveLocal(specifier, dir);
      if (local) return load(local);
      return nodeRequire(specifier);
    };
    new Function("require", "module", "exports", outputText)(
      localRequire,
      record,
      record.exports,
    );
    return record.exports;
  }
  return (relative) => load(path.join(srcRoot, relative));
}

const load = createLoader();
const calc = load("lib/rab-calc.ts");
const hierarchy = load("lib/rab-hierarchy.ts");
const search = load("lib/rab-search.ts");
const rabExcel = load("lib/rab-excel.ts");
const rabPdf = load("lib/rab-pdf.ts");

function makeItems(count = 1000) {
  const units = ["m2", "m3", "m", "kg", "unit", "ls", "titik", "set", "bh", "zak"];
  const groupCount = 15;
  const items = [];
  for (let index = 0; index < count; index += 1) {
    const groupIndex = Math.floor((index * groupCount) / count);
    const subgroupIndex = Math.floor((index * groupCount * 3) / count) % 3;
    items.push({
      id: `bench-item-${index}`,
      description: `Pekerjaan ${index} pembangunan struktur dan finishing`,
      volume: Number((1 + (index % 137) + (index % 7) / 8).toFixed(6)),
      unit: units[index % units.length],
      unitPrice: Number(((index % 2 ? 12_500.5 : 987_654.25) + index * 13.33).toFixed(2)),
      groupName: `Kelompok ${String.fromCharCode(65 + groupIndex)} Pekerjaan`,
      subgroupName: `Subkelompok ${groupIndex}-${subgroupIndex}`,
      itemGroupName: index % 5 === 0 ? `Kelompok Item ${index}` : undefined,
      sortOrder: index + 1,
    });
  }
  return items;
}

function timed(label, run) {
  const start = performance.now();
  const result = run();
  return { label, ms: performance.now() - start, result };
}

test("1,000-item / 15-group BOQ core pipeline + export builders stay fast", async () => {
  const items = makeItems(1000);
  const detail = {
    id: "bench-doc",
    number: "RAB-2026-BENCH",
    title: "RAB Benchmark 1000 Item",
    projectId: "bench-project",
    projectName: "Proyek Benchmark",
    client: "Klien",
    location: "Jakarta",
    date: "2026-12-23",
    createdAt: "2026-12-23T00:00:00.000Z",
    ppnEnabled: true,
    ppnRate: 11.5,
    items,
    itemCount: items.length,
    total: 0,
  };

  const check = (label, run, budgetMs) => {
    const measured = timed(label, run);
    assert.ok(
      measured.ms < budgetMs,
      `${label} took ${measured.ms.toFixed(1)}ms (budget ${budgetMs}ms)`,
    );
    return measured;
  };

  const totals = check("calculateRabTotals", () => calc.calculateRabTotals(items, { ppnEnabled: true, ppnRate: 11.5 }), 1500);
  const total = check("calculateRabTotal", () => calc.calculateRabTotal(items), 1000);
  const rows = check("buildDisplayRows", () => hierarchy.buildDisplayRows(items), 1000);
  const summary = check("summarizeDisplayRows", () => hierarchy.summarizeDisplayRows(rows.result), 1000);
  const filtered = check("filterDisplayRows", () => search.filterDisplayRows(rows.result, "pekerjaan 9"), 1000);
  const pdfData = check("buildRabPdfData", () => rabPdf.buildRabPdfData(detail), 1000);
  const workbook = await (async () => {
    const start = performance.now();
    const result = await rabExcel.buildRabWorkbook(detail);
    return { ms: performance.now() - start, result };
  })();
  assert.ok(workbook.ms < 8000, `buildRabWorkbook took ${workbook.ms.toFixed(1)}ms`);

  assert.equal(rows.result.filter((row) => row.kind === "item").length, items.length);
  assert.equal(summary.result.itemCount, items.length);
  assert.equal(summary.result.total, total.result);
  assert.equal(totals.result.subtotal, total.result);
  assert.ok(filtered.result.matchCount > 0);
  assert.equal(pdfData.result.itemCount, items.length);
  assert.equal(pdfData.result.grandTotal, totals.result.grandTotal);
  assert.ok(workbook.result.getWorksheet("RAB"));
  assert.equal(workbook.result.getWorksheet("RAB").rowCount > 1000, true);

  // One machine-readable line for the handover report.
  console.log(
    "LARGE_BOQ_BENCHMARK " +
      JSON.stringify({
        items: items.length,
        groups: new Set(items.map((item) => item.groupName)).size,
        calculateRabTotalsMs: Number(totals.ms.toFixed(2)),
        calculateRabTotalMs: Number(total.ms.toFixed(2)),
        buildDisplayRowsMs: Number(rows.ms.toFixed(2)),
        summarizeDisplayRowsMs: Number(summary.ms.toFixed(2)),
        filterDisplayRowsMs: Number(filtered.ms.toFixed(2)),
        buildRabPdfDataMs: Number(pdfData.ms.toFixed(2)),
        buildRabWorkbookMs: Number(workbook.ms.toFixed(2)),
        displayRows: rows.result.length,
        filteredMatches: filtered.result.matchCount,
      }),
  );
});
