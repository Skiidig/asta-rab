#!/usr/bin/env node
/**
 * W2-2 (`W2-2-db-length-guards`) — DB text-length guard tests aligned with
 * migration `0006_security_and_precision.sql`.
 *
 * Covers:
 *  - `DB_LIMITS` / `clampDbText` (src/lib/db-limits.ts) against every
 *    `CHECK (char_length(...) <= ...)` constraint parsed from migration 0006.
 *  - `classifyImportMatrix` (src/lib/excel-import.ts): exact-limit rows pass,
 *    limit+1 rows are flagged in `plan.problems` instead of being imported.
 *  - `asUnit` (src/lib/supabase/shared.ts): trim + clamp to 64 chars.
 *  - `normalizeCatalogCategory` / `catalogItemToWorkItemPreset`
 *    (src/lib/catalog.ts): clamp to the DB limits of the target columns.
 *
 * Run:
 *   node --test scripts/w2-db-length-guards.test.mjs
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

const dbLimits = loadTsModule(path.join(repoRoot, "src/lib/db-limits.ts"));
const excelImport = loadTsModule(path.join(repoRoot, "src/lib/excel-import.ts"));
const shared = loadTsModule(path.join(repoRoot, "src/lib/supabase/shared.ts"));
const catalog = loadTsModule(path.join(repoRoot, "src/lib/catalog.ts"));

const { DB_LIMITS, clampDbText } = dbLimits;
const { classifyImportMatrix, mapColumns, resolveHeader } = excelImport;
const { asUnit } = shared;
const { catalogItemToWorkItemPreset, normalizeCatalogCategory } = catalog;

/* -------------------------------------------------------------------------- */
/*  DB_LIMITS vs migration 0006                                               */
/* -------------------------------------------------------------------------- */

test("DB_LIMITS matches all 20 char_length CHECK constraints in migration 0006", () => {
  const sql = readFileSync(
    path.join(repoRoot, "supabase/migrations/0006_security_and_precision.sql"),
    "utf8",
  );

  const parsed = new Map();
  for (const chunk of sql.split(/add constraint\s+/).slice(1)) {
    const name = chunk.match(/^(\w+)/)?.[1];
    const limit = chunk.match(/char_length\(\w+\)\s*<=\s*(\d+)/)?.[1];
    if (name && limit) parsed.set(name, Number(limit));
  }
  assert.equal(parsed.size, 20);

  const expected = {
    projects_name_length_chk: DB_LIMITS.projectName,
    projects_client_length_chk: DB_LIMITS.projectClient,
    projects_location_length_chk: DB_LIMITS.projectLocation,
    rab_documents_title_length_chk: DB_LIMITS.documentTitle,
    rab_items_description_length_chk: DB_LIMITS.itemDescription,
    rab_items_unit_length_chk: DB_LIMITS.itemUnit,
    rab_items_group_name_length_chk: DB_LIMITS.groupName,
    rab_items_subgroup_name_length_chk: DB_LIMITS.subgroupName,
    rab_items_item_group_name_length_chk: DB_LIMITS.itemGroupName,
    price_catalog_name_length_chk: DB_LIMITS.catalogName,
    price_catalog_category_length_chk: DB_LIMITS.catalogCategory,
    price_catalog_unit_length_chk: DB_LIMITS.catalogUnit,
    price_catalog_description_length_chk: DB_LIMITS.catalogDescription,
    ahsp_analyses_name_length_chk: DB_LIMITS.ahspName,
    ahsp_analyses_category_length_chk: DB_LIMITS.ahspCategory,
    ahsp_analyses_unit_length_chk: DB_LIMITS.ahspUnit,
    ahsp_analyses_description_length_chk: DB_LIMITS.ahspDescription,
    ahsp_components_resource_name_length_chk: DB_LIMITS.ahspResourceName,
    ahsp_components_resource_category_length_chk: DB_LIMITS.ahspResourceCategory,
    ahsp_components_unit_length_chk: DB_LIMITS.ahspComponentUnit,
  };
  assert.equal(Object.keys(expected).length, 20);
  assert.equal(Object.keys(DB_LIMITS).length, 20);

  for (const [constraint, limit] of Object.entries(expected)) {
    assert.equal(parsed.get(constraint), limit, constraint);
  }
});

test("clampDbText: exact limit unchanged, limit+1 truncated, null becomes empty", () => {
  assert.equal(clampDbText("a".repeat(2000), 2000), "a".repeat(2000));
  assert.equal(clampDbText("a".repeat(2001), 2000).length, 2000);
  assert.equal(clampDbText("pendek", 2000), "pendek");
  assert.equal(clampDbText(null, 10), "");
  assert.equal(clampDbText(undefined, 10), "");
});

/* -------------------------------------------------------------------------- */
/*  classifyImportMatrix                                                      */
/* -------------------------------------------------------------------------- */

const HEADER = ["No", "Uraian Pekerjaan", "Volume", "Satuan", "Harga Satuan", "Jumlah Harga"];

function classify(matrix) {
  const mapping = mapColumns(resolveHeader(matrix, 0).labels);
  return classifyImportMatrix(matrix, mapping, 0);
}

test("classifyImportMatrix: exact-limit description/unit/group/subgroup pass", () => {
  const plan = classify([
    HEADER,
    ["I", "G".repeat(248), null, null, null, null], // label "I " + 248 = 250
    ["A.", "S".repeat(247), null, null, null, null], // label "A. " + 247 = 250
    [1, "D".repeat(2000), 1, "U".repeat(64), 1000, null],
  ]);

  assert.equal(plan.problems.length, 0);
  assert.equal(plan.items.length, 1);
  assert.equal(plan.items[0].description.length, 2000);
  assert.equal(plan.items[0].groupName.length, 250);
  assert.equal(plan.items[0].subgroupName.length, 250);
});

test("classifyImportMatrix: description at limit+1 (2001) is flagged, not imported", () => {
  const plan = classify([
    HEADER,
    [1, "D".repeat(2001), 1, "m2", 1000, null],
  ]);

  assert.equal(plan.items.length, 0);
  assert.deepEqual(plan.problems.map((p) => p.rowNumber), [2]);
  assert.ok(plan.problems[0].reasons.some((r) => /Uraian pekerjaan terlalu panjang/.test(r)));
  assert.ok(plan.problems[0].reasons.some((r) => /2001/.test(r) && /2000/.test(r)));
  assert.equal(plan.rows.find((r) => r.rowNumber === 2)?.kind, "problem");
});

test("classifyImportMatrix: unit at limit+1 (65) is flagged, not imported", () => {
  const plan = classify([
    HEADER,
    [1, "Pekerjaan Valid", 1, "U".repeat(65), 1000, null],
  ]);

  assert.equal(plan.items.length, 0);
  assert.deepEqual(plan.problems.map((p) => p.rowNumber), [2]);
  assert.ok(plan.problems[0].reasons.some((r) => /Satuan terlalu panjang/.test(r)));
});

test("classifyImportMatrix: group heading at limit+1 flags heading and its items", () => {
  const plan = classify([
    HEADER,
    ["I", "G".repeat(249), null, null, null, null], // label 251 chars
    [1, "Pekerjaan Valid", 1, "m2", 1000, null],
  ]);

  assert.equal(plan.items.length, 0);
  assert.deepEqual(plan.problems.map((p) => p.rowNumber), [2, 3]);
  assert.ok(plan.problems[0].reasons.some((r) => /Nama kelompok terlalu panjang/.test(r)));
  assert.ok(plan.problems[1].reasons.some((r) => /Nama kelompok terlalu panjang/.test(r)));
  // Hierarchy context is preserved (not silently dropped).
  assert.equal(plan.rows.find((r) => r.rowNumber === 3)?.groupName.length, 251);
});

test("classifyImportMatrix: subgroup heading at limit+1 flags heading and its items", () => {
  const plan = classify([
    HEADER,
    // Heading > 8 chars so it is not mistaken for a header-continuation row.
    ["I", "PEKERJAAN STRUKTUR", null, null, null, null],
    ["A.", "S".repeat(248), null, null, null, null], // label "A. " + 248 = 251
    [1, "Pekerjaan Valid", 1, "m2", 1000, null],
  ]);

  assert.equal(plan.items.length, 0);
  assert.deepEqual(plan.problems.map((p) => p.rowNumber), [3, 4]);
  assert.ok(plan.problems[0].reasons.some((r) => /Nama subkelompok terlalu panjang/.test(r)));
  assert.ok(plan.problems[1].reasons.some((r) => /Nama subkelompok terlalu panjang/.test(r)));
});

test("classifyImportMatrix: item-group heading at limit+1 flags heading and its items", () => {
  const plan = classify([
    HEADER,
    // Heading > 8 chars so it is not mistaken for a header-continuation row.
    ["I", "PEKERJAAN STRUKTUR", null, null, null, null],
    ["A.", "PEKERJAAN BETON", null, null, null, null],
    ["", `- ${"K".repeat(249)}`, null, null, null, null], // label 251 chars
    [1, "Pekerjaan Valid", 1, "m2", 1000, null],
  ]);

  assert.equal(plan.items.length, 0);
  assert.deepEqual(plan.problems.map((p) => p.rowNumber), [4, 5]);
  assert.ok(plan.problems[0].reasons.some((r) => /Nama kelompok item terlalu panjang/.test(r)));
  assert.ok(plan.problems[1].reasons.some((r) => /Nama kelompok item terlalu panjang/.test(r)));
});

/* -------------------------------------------------------------------------- */
/*  asUnit / normalizeCatalogCategory / catalogItemToWorkItemPreset           */
/* -------------------------------------------------------------------------- */

test("asUnit: exact 64 chars pass, 65 clamped to 64, trim and fallback preserved", () => {
  assert.equal(asUnit("U".repeat(64)), "U".repeat(64));
  assert.equal(asUnit("U".repeat(65)).length, 64);
  assert.equal(asUnit("  Point  "), "Point");
  assert.equal(asUnit("   "), "unit");
  assert.equal(asUnit(null), "unit");
  assert.equal(asUnit(undefined), "unit");
});

test("normalizeCatalogCategory: exact 100 chars pass, 101 clamped to 100, fallback preserved", () => {
  assert.equal(normalizeCatalogCategory("C".repeat(100)), "C".repeat(100));
  assert.equal(normalizeCatalogCategory("C".repeat(101)).length, 100);
  assert.equal(normalizeCatalogCategory("  Material  "), "Material");
  assert.equal(normalizeCatalogCategory(""), "Lainnya");
  assert.equal(normalizeCatalogCategory("   "), "Lainnya");
  assert.equal(normalizeCatalogCategory(null), "Lainnya");
  assert.equal(normalizeCatalogCategory(42), "Lainnya");
});

test("catalogItemToWorkItemPreset: description clamped to 2000, unit to 64", () => {
  const exact = catalogItemToWorkItemPreset({
    id: "x",
    name: "N".repeat(2000),
    category: "Material",
    unit: "U".repeat(64),
    unitPrice: 5,
    description: "",
  });
  assert.equal(exact.description.length, 2000);
  assert.equal(exact.unit.length, 64);
  assert.equal(exact.unitPrice, 5);

  const over = catalogItemToWorkItemPreset({
    id: "x",
    name: "N".repeat(2001),
    category: "Material",
    unit: "U".repeat(65),
    unitPrice: 5,
    description: "",
  });
  assert.equal(over.description.length, 2000);
  assert.equal(over.unit.length, 64);

  const short = catalogItemToWorkItemPreset({
    id: "x",
    name: "Semen Portland",
    category: "Material",
    unit: "kg",
    unitPrice: 12000,
    description: "",
  });
  assert.deepEqual(short, {
    description: "Semen Portland",
    unit: "kg",
    unitPrice: 12000,
  });
});
