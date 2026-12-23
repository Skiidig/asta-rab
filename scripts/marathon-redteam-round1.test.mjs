#!/usr/bin/env node
/**
 * Extension Phase D — Red-Team Round 1 (Financial, rounding & import/export).
 *
 * PoC-first regression tests written BEFORE the fixes. Each test fails on the
 * pre-fix source for the exact edge case it documents.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const ts = createRequire(import.meta.url)(path.join(repoRoot, "node_modules/typescript"));

function createLoader() {
  const cache = new Map();
  function resolveLocal(specifier, fromDir) {
    let base = null;
    if (specifier.startsWith("@/")) base = path.join(repoRoot, "src", specifier.slice(2));
    else if (specifier.startsWith("./") || specifier.startsWith("../")) base = path.resolve(fromDir, specifier);
    if (!base) return null;
    for (const candidate of [
      base,
      `${base}.ts`,
      `${base}.tsx`,
      path.join(base, "index.ts"),
      path.join(base, "index.tsx"),
    ]) {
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
  return (relative) => load(path.join(repoRoot, "src", relative));
}

const load = createLoader();
const calc = load("lib/rab-calc.ts");
const compare = load("lib/rab-compare.ts");
const excelImport = load("lib/excel-import.ts");

test("Round 1 PoC: tiny subtotal must not produce grandTotal < subtotal", () => {
  const totals = calc.calculateRabTotalsFromSubtotal(1e-13, {
    ppnEnabled: true,
    ppnRate: 11,
  });
  assert.ok(
    totals.grandTotal >= totals.subtotal,
    `grandTotal ${totals.grandTotal} < subtotal ${totals.subtotal}`,
  );
  assert.deepEqual(totals, { subtotal: 0, ppnAmount: 0, grandTotal: 0 });
});

test("Round 1 PoC: short non-numeric row/heading after header is not swallowed as header continuation", () => {
  const shortRows = [
    {
      matrix: [
        ["Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan"],
        ["Uraian"],
        ["Item Valid", 1, "m2", 1000],
      ],
    },
    {
      matrix: [
        ["Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan"],
        ["Harga", "m2"],
        ["Item Valid", 1, "m2", 1000],
      ],
    },
  ];

  for (const { matrix } of shortRows) {
    const resolved = excelImport.resolveHeader(matrix, 0);
    assert.equal(resolved.usesSecondRow, false, "short row must not become second header");
    const mapping = excelImport.mapColumns(resolved.labels);
    const plan = excelImport.classifyImportMatrix(matrix, mapping, 0);
    const row2 = plan.rows.find((row) => row.rowNumber === 2);
    assert.ok(row2, `row 2 must stay visible for ${JSON.stringify(matrix[1])}`);
    assert.ok(
      row2.kind === "note" || row2.kind === "problem",
      `row 2 must be a non-imported note/problem, got ${row2.kind}`,
    );
    assert.deepEqual(plan.items.map((item) => item.description), ["Item Valid"]);
  }
});

test("Round 1 PoC: baseline-only zero comparison row has null percent and positive zero difference", () => {
  const baseline = {
    rows: [{ key: "g:x", label: "X", amount: 0, itemCount: 1 }],
    itemCount: 1,
    total: 0,
  };
  const comparison = { rows: [], itemCount: 0, total: 0 };
  const result = compare.compareGroupSummaries(baseline, comparison);
  assert.equal(result.rows.length, 1);
  const row = result.rows[0];
  assert.equal(row.status, "baseline_only");
  assert.equal(row.percent, null);
  assert.equal(Object.is(row.difference, 0), true, "difference must not be -0");
});

test("Round 1 PoC: ambiguous baseline zero groups keep normalized zero differences", () => {
  const baseline = {
    rows: [
      { key: "g:x:1", label: "X", amount: 0, itemCount: 1 },
      { key: "g:x:2", label: "X", amount: 0, itemCount: 1 },
    ],
    itemCount: 2,
    total: 0,
  };
  const comparison = {
    rows: [{ key: "g:x:1", label: "X", amount: 0, itemCount: 1 }],
    itemCount: 1,
    total: 0,
  };
  const result = compare.compareGroupSummaries(baseline, comparison);
  assert.equal(result.rows.length, 3);
  for (const row of result.rows) {
    assert.equal(row.status, "unpaired");
    assert.equal(Object.is(row.difference, 0), true, "difference must not be -0");
  }
});
