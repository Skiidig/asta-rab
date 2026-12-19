#!/usr/bin/env node
/**
 * Wave 1 / W2 hardening tests for RAB hierarchy planning in
 * `src/lib/rab-hierarchy.ts`: `planReorderItem`, `planRenameGroup`,
 * `planMoveItemToGroup`, `planCreateGroupWithItem`, `buildAddItemPlacement`,
 * `buildGroupPlacementOptions`, `buildDisplayRows`, `summarizeGroups`,
 * `sortWorkItems`, `effectiveHierarchyPath`, and `hierarchyIndent`.
 *
 * Complements `scripts/calc-core.test.mjs` (which covers the happy paths)
 * with boundary, legacy-document, repeated-label, whitespace, NaN-sortOrder,
 * and round-trip/idempotency cases.
 *
 * Run:
 *   node --test scripts/w1-hierarchy-reorder.test.mjs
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

  return { load: (relativePath) => load(path.join(repoRoot, relativePath)) };
}

const hierarchy = createLoader().load("src/lib/rab-hierarchy.ts");

function item(id, overrides = {}) {
  return {
    id,
    description: `Item ${id}`,
    volume: 1,
    unit: "m2",
    unitPrice: 1000,
    ...overrides,
  };
}

/** Apply `planReorderItem` updates (`{id, sortOrder}`) to a copy of items. */
function applySortUpdates(items, updates) {
  const byId = new Map(updates.map((u) => [u.id, u.sortOrder]));
  return items.map((entry) =>
    byId.has(entry.id) ? { ...entry, sortOrder: byId.get(entry.id) } : entry,
  );
}

/** Apply `planMoveItemToGroup` / `planRenameGroup` updates (`{id, patch}`). */
function applyPatches(items, updates) {
  const byId = new Map(updates.map((u) => [u.id, u.patch]));
  return items.map((entry) =>
    byId.has(entry.id) ? { ...entry, ...byId.get(entry.id) } : entry,
  );
}

function orderIds(items) {
  return hierarchy.sortWorkItems(items).map((entry) => entry.id);
}

/** Compact, comparable signature of display rows (ids/labels/amounts). */
function rowsSig(items) {
  return hierarchy.buildDisplayRows(items).map((row) =>
    row.kind === "heading"
      ? `H${row.depth}:${row.label}@${row.context.anchorItemId}`
      : row.kind === "item"
        ? `I${row.number}:${row.item.id}`
        : `S${row.depth}:${row.label}:${row.amount}`,
  );
}

/* -------------------------------------------------------------------------- */
/*  sortWorkItems                                                             */
/* -------------------------------------------------------------------------- */

test("sortWorkItems: numeric order preserved (no renumbering), ties stable, input not mutated", () => {
  const items = [
    item("c", { sortOrder: 30 }),
    item("a", { sortOrder: 10 }),
    item("b", { sortOrder: 20 }),
    item("t1", { sortOrder: 20 }),
    item("t2", { sortOrder: 20 }),
    item("neg", { sortOrder: -5 }),
  ];
  const snapshot = JSON.stringify(items);

  const sorted = hierarchy.sortWorkItems(items);
  assert.deepEqual(sorted.map((e) => e.id), ["neg", "a", "b", "t1", "t2", "c"]);
  // Values are passed through untouched — sortWorkItems never renumbers.
  assert.deepEqual(sorted.map((e) => e.sortOrder), [-5, 10, 20, 20, 20, 30]);
  assert.notEqual(sorted, items);
  assert.equal(JSON.stringify(items), snapshot, "input array must not be mutated");

  assert.deepEqual(hierarchy.sortWorkItems([]), []);
});

test("sortWorkItems: null/undefined/NaN/non-finite sortOrder sort last, stably", () => {
  // Legacy items (undefined/null) keep their relative input order at the end.
  assert.deepEqual(
    hierarchy
      .sortWorkItems([
        item("a", { sortOrder: 1 }),
        item("n", { sortOrder: null }),
        item("u", {}),
        item("b", { sortOrder: 2 }),
      ])
      .map((e) => e.id),
    ["a", "b", "n", "u"],
  );

  // NaN is a `number` typeof, but it is not a usable order: it must behave
  // like a missing sortOrder (last), not stick to its input position.
  assert.deepEqual(
    hierarchy
      .sortWorkItems([
        item("n", { sortOrder: Number.NaN }),
        item("a", { sortOrder: 1 }),
        item("b", { sortOrder: 2 }),
      ])
      .map((e) => e.id),
    ["a", "b", "n"],
  );
  assert.deepEqual(
    hierarchy
      .sortWorkItems([
        item("a", { sortOrder: 1 }),
        item("n", { sortOrder: Number.NaN }),
        item("b", { sortOrder: 2 }),
      ])
      .map((e) => e.id),
    ["a", "b", "n"],
  );

  // Infinities are not finite orders either: both go last, input order kept.
  assert.deepEqual(
    hierarchy
      .sortWorkItems([
        item("i", { sortOrder: Infinity }),
        item("a", { sortOrder: 1 }),
        item("j", { sortOrder: Infinity }),
        item("b", { sortOrder: 2 }),
        item("m", { sortOrder: -Infinity }),
      ])
      .map((e) => e.id),
    ["a", "b", "i", "j", "m"],
  );
});

/* -------------------------------------------------------------------------- */
/*  effectiveHierarchyPath / hierarchyIndent / hasHierarchy                   */
/* -------------------------------------------------------------------------- */

test("effectiveHierarchyPath + hierarchyIndent: full promotion/indent matrix", () => {
  assert.deepEqual(hierarchy.effectiveHierarchyPath({}), {
    groupName: null,
    subgroupName: null,
    itemGroupName: null,
  });
  assert.equal(hierarchy.hierarchyIndent({}), 0);

  // Group only, then 2-level, then full 3-level.
  assert.deepEqual(hierarchy.effectiveHierarchyPath({ groupName: "G" }), {
    groupName: "G",
    subgroupName: null,
    itemGroupName: null,
  });
  assert.equal(hierarchy.hierarchyIndent({ groupName: "G" }), 1);
  assert.equal(hierarchy.hierarchyIndent({ groupName: "G", subgroupName: "S" }), 2);
  assert.equal(
    hierarchy.hierarchyIndent({ groupName: "G", subgroupName: "S", itemGroupName: "IG" }),
    3,
  );

  // Promoted: group + item_group without subgroup becomes the subgroup.
  assert.deepEqual(
    hierarchy.effectiveHierarchyPath({ groupName: "G", itemGroupName: "IG" }),
    { groupName: "G", subgroupName: "IG", itemGroupName: null },
  );
  assert.equal(hierarchy.hierarchyIndent({ groupName: "G", itemGroupName: "IG" }), 2);
  // Empty-string / null subgroup promotes exactly like a missing subgroup.
  assert.deepEqual(
    hierarchy.effectiveHierarchyPath({ groupName: "G", subgroupName: "", itemGroupName: "IG" }),
    { groupName: "G", subgroupName: "IG", itemGroupName: null },
  );
  assert.deepEqual(
    hierarchy.effectiveHierarchyPath({ groupName: "G", subgroupName: null, itemGroupName: "IG" }),
    { groupName: "G", subgroupName: "IG", itemGroupName: null },
  );

  // No group: no promotion and no indent, whatever the lower labels are.
  assert.deepEqual(
    hierarchy.effectiveHierarchyPath({ subgroupName: "S", itemGroupName: "IG" }),
    { groupName: null, subgroupName: "S", itemGroupName: "IG" },
  );
  assert.equal(hierarchy.hierarchyIndent({ subgroupName: "S", itemGroupName: "IG" }), 0);
  assert.equal(hierarchy.hierarchyIndent({ itemGroupName: "IG" }), 0);
  assert.equal(hierarchy.hierarchyIndent({ groupName: null, subgroupName: "S" }), 0);
});

test("effectiveHierarchyPath: whitespace-padded labels are trimmed, whitespace-only labels are null", () => {
  assert.deepEqual(
    hierarchy.effectiveHierarchyPath({
      groupName: "  G  ",
      subgroupName: "\tS ",
      itemGroupName: " IG",
    }),
    { groupName: "G", subgroupName: "S", itemGroupName: "IG" },
  );
  assert.equal(
    hierarchy.hierarchyIndent({ groupName: " G ", subgroupName: " S ", itemGroupName: " IG " }),
    3,
  );

  // A whitespace-only group is no group at all: no promotion, indent 0.
  assert.deepEqual(
    hierarchy.effectiveHierarchyPath({ groupName: "   ", itemGroupName: "IG" }),
    { groupName: null, subgroupName: null, itemGroupName: "IG" },
  );
  assert.equal(hierarchy.hierarchyIndent({ groupName: "   " }), 0);
  assert.equal(hierarchy.hierarchyIndent({ groupName: "   ", subgroupName: "  " }), 0);

  assert.equal(hierarchy.hasHierarchy([]), false);
  assert.equal(hierarchy.hasHierarchy([{ description: "x" }]), false);
  assert.equal(hierarchy.hasHierarchy([{ groupName: "   " }]), false);
  assert.equal(hierarchy.hasHierarchy([{ groupName: " ", subgroupName: "\t" }]), false);
  assert.equal(hierarchy.hasHierarchy([{ subgroupName: "S" }]), true);
  assert.equal(hierarchy.hasHierarchy([{ groupName: "G", itemGroupName: "IG" }]), true);
});

/* -------------------------------------------------------------------------- */
/*  buildDisplayRows                                                          */
/* -------------------------------------------------------------------------- */

test("buildDisplayRows: empty and purely flat documents have no headings or subtotals", () => {
  assert.deepEqual(hierarchy.buildDisplayRows([]), []);

  // Input order is irrelevant: numbering follows sortOrder.
  const rows = hierarchy.buildDisplayRows([
    item("b", { sortOrder: 20 }),
    item("a", { sortOrder: 10 }),
    item("c", { sortOrder: 30 }),
  ]);
  assert.deepEqual(
    rows.map((r) => [r.kind, r.number, r.item.id]),
    [["item", 1, "a"], ["item", 2, "b"], ["item", 3, "c"]],
  );

  // Whitespace-only labels do not create (blank) headings.
  assert.deepEqual(
    rowsSig([item("a", { groupName: "   ", sortOrder: 1 }), item("b", { sortOrder: 2 })]),
    ["I1:a", "I2:b"],
  );
});

test("buildDisplayRows: padded label variants merge into one heading; blank subgroups open no heading", () => {
  assert.deepEqual(
    rowsSig([
      item("a", { groupName: " G ", sortOrder: 1 }),
      item("b", { groupName: "G", sortOrder: 2 }),
    ]),
    ["H0:G@a", "I1:a", "I2:b", "S0:Total G:2000"],
  );
  assert.deepEqual(
    rowsSig([
      item("a", { groupName: "G", subgroupName: " S ", sortOrder: 1 }),
      item("b", { groupName: "G", subgroupName: "S", sortOrder: 2 }),
    ]),
    [
      "H0:G@a",
      "H1:S@a",
      "I1:a",
      "I2:b",
      "S1:Subtotal S:2000",
      "S0:Total G:2000",
    ],
  );
  // Whitespace subgroup under a real group: only the group heading opens.
  assert.deepEqual(
    rowsSig([item("a", { groupName: "G", subgroupName: "  ", sortOrder: 1 })]),
    ["H0:G@a", "I1:a", "S0:Total G:1000"],
  );
});

test("buildDisplayRows: full 3-level nesting rolls amounts up exactly once per level", () => {
  const items = [
    item("a", { groupName: "G", subgroupName: "S1", itemGroupName: "IG1", sortOrder: 1 }),
    item("b", { groupName: "G", subgroupName: "S1", itemGroupName: "IG1", volume: 2, sortOrder: 2 }),
    item("c", { groupName: "G", subgroupName: "S1", itemGroupName: "IG2", volume: 3, sortOrder: 3 }),
    item("d", { groupName: "G", subgroupName: "S2", volume: 4, sortOrder: 4 }),
  ];
  assert.deepEqual(rowsSig(items), [
    "H0:G@a",
    "H1:S1@a",
    "H2:IG1@a",
    "I1:a",
    "I2:b",
    "S2:Subtotal IG1:3000",
    "H2:IG2@c",
    "I3:c",
    "S2:Subtotal IG2:3000",
    "S1:Subtotal S1:6000",
    "H1:S2@d",
    "I4:d",
    "S1:Subtotal S2:4000",
    "S0:Total G:10000",
  ]);

  // Heading contexts for the second item group anchor on its first item (c).
  const ig2 = hierarchy
    .buildDisplayRows(items)
    .find((r) => r.kind === "heading" && r.depth === 2 && r.label === "IG2");
  assert.deepEqual(ig2.context, {
    groupName: "G",
    subgroupName: "S1",
    itemGroupName: "IG2",
    anchorItemId: "c",
  });
});

test("buildDisplayRows: same subgroup label under different groups, repeated group, and orphan subgroup", () => {
  // Same subgroup label under two groups is two distinct blocks.
  assert.deepEqual(
    rowsSig([
      item("a", { groupName: "G1", subgroupName: "S", sortOrder: 1 }),
      item("b", { groupName: "G2", subgroupName: "S", sortOrder: 2 }),
    ]),
    [
      "H0:G1@a",
      "H1:S@a",
      "I1:a",
      "S1:Subtotal S:1000",
      "S0:Total G1:1000",
      "H0:G2@b",
      "H1:S@b",
      "I2:b",
      "S1:Subtotal S:1000",
      "S0:Total G2:1000",
    ],
  );

  // A group label that reappears after another group gets fresh headings
  // and its own subtotal (amounts are not merged across the gap).
  assert.deepEqual(
    rowsSig([
      item("a", { groupName: "G", volume: 1, sortOrder: 1 }),
      item("b", { groupName: "H", volume: 2, sortOrder: 2 }),
      item("c", { groupName: "G", volume: 3, sortOrder: 3 }),
    ]),
    [
      "H0:G@a",
      "I1:a",
      "S0:Total G:1000",
      "H0:H@b",
      "I2:b",
      "S0:Total H:2000",
      "H0:G@c",
      "I3:c",
      "S0:Total G:3000",
    ],
  );

  // Orphan subgroup (no group) renders as a plain item row: no heading can
  // open without its parent group.
  assert.deepEqual(
    rowsSig([
      item("a", { subgroupName: "S", sortOrder: 1 }),
      item("b", { groupName: "G", sortOrder: 2 }),
    ]),
    ["I1:a", "H0:G@b", "I2:b", "S0:Total G:1000"],
  );
});

test("buildDisplayRows: ungrouped items between groups have no heading/subtotal of their own", () => {
  assert.deepEqual(
    rowsSig([
      item("u0", { sortOrder: 1 }),
      item("a", { groupName: "G", sortOrder: 2 }),
      item("u1", { sortOrder: 3 }),
      item("b", { groupName: "H", sortOrder: 4 }),
    ]),
    [
      "I1:u0",
      "H0:G@a",
      "I2:a",
      "S0:Total G:1000",
      "I3:u1",
      "H0:H@b",
      "I4:b",
      "S0:Total H:1000",
    ],
  );
});

test("buildDisplayRows: invalid volume/price amounts sanitize to zero subtotals", () => {
  const rows = hierarchy.buildDisplayRows([
    item("a", { groupName: "G", volume: Number.NaN, sortOrder: 1 }),
    item("b", { groupName: "G", volume: 2, unitPrice: -50, sortOrder: 2 }),
  ]);
  assert.deepEqual(
    rows.map((r) => r.kind),
    ["heading", "item", "item", "subtotal"],
  );
  assert.equal(rows[3].amount, 0);
});

/* -------------------------------------------------------------------------- */
/*  summarizeGroups                                                           */
/* -------------------------------------------------------------------------- */

test("summarizeGroups: empty, flat (default + custom label), and mixed documents", () => {
  assert.deepEqual(hierarchy.summarizeGroups([]), { rows: [], itemCount: 0, total: 0 });

  const flat = [
    item("a", { volume: 2, sortOrder: 2 }),
    item("b", { volume: 1, sortOrder: 1 }),
  ];
  assert.deepEqual(hierarchy.summarizeGroups(flat), {
    rows: [{ key: "ungrouped", label: "Tanpa kelompok", itemCount: 2, amount: 3000 }],
    itemCount: 2,
    total: 3000,
  });
  assert.equal(hierarchy.summarizeGroups(flat, "Lainnya").rows[0].label, "Lainnya");

  // The ungrouped bucket is always reported last, wherever its items sit.
  const mixed = hierarchy.summarizeGroups([
    item("u", { sortOrder: 1 }),
    item("a", { groupName: "G", sortOrder: 2 }),
    item("u2", { sortOrder: 3 }),
  ]);
  assert.deepEqual(
    mixed.rows.map((r) => [r.label, r.itemCount, r.amount]),
    [["G", 1, 1000], ["Tanpa kelompok", 2, 2000]],
  );
  assert.equal(mixed.itemCount, 3);
  assert.equal(mixed.total, 3000);
});

test("summarizeGroups: repeated groups stay separate, 3-level docs expose only group rows, totals reconcile", () => {
  const repeated = hierarchy.summarizeGroups([
    item("a", { groupName: "G", sortOrder: 1 }),
    item("x", { groupName: "H", sortOrder: 2 }),
    item("b", { groupName: "G", sortOrder: 3 }),
  ]);
  assert.deepEqual(repeated.rows, [
    { key: "group-0", label: "G", itemCount: 1, amount: 1000 },
    { key: "group-1", label: "H", itemCount: 1, amount: 1000 },
    { key: "group-2", label: "G", itemCount: 1, amount: 1000 },
  ]);

  const nested = [
    item("a", { groupName: "G", subgroupName: "S1", itemGroupName: "IG1", volume: 2, sortOrder: 1 }),
    item("b", { groupName: "G", subgroupName: "S1", volume: 3, sortOrder: 2 }),
    item("p", { groupName: "H", itemGroupName: "IGP", volume: 4, sortOrder: 3 }),
    item("bad", { groupName: "H", volume: Number.NaN, sortOrder: 4 }),
  ];
  const summary = hierarchy.summarizeGroups(nested);
  // Only top-level groups appear; promoted items count under their group;
  // the invalid-volume item still counts as an item with amount 0.
  assert.deepEqual(
    summary.rows.map((r) => [r.label, r.itemCount, r.amount]),
    [["G", 2, 5000], ["H", 2, 4000]],
  );
  assert.equal(summary.itemCount, 4);
  assert.equal(summary.total, 9000);
  assert.equal(
    summary.rows.reduce((sum, r) => sum + r.amount, 0),
    summary.total,
  );
});

test("summarizeGroups: whitespace-padded groups merge and whitespace-only items are ungrouped", () => {
  const summary = hierarchy.summarizeGroups([
    item("a", { groupName: " G ", volume: 1, sortOrder: 1 }),
    item("b", { groupName: "G", volume: 2, sortOrder: 2 }),
    item("w", { groupName: "   ", volume: 3, sortOrder: 3 }),
  ]);
  assert.deepEqual(
    summary.rows.map((r) => [r.label, r.itemCount, r.amount]),
    [["G", 2, 3000], ["Tanpa kelompok", 1, 3000]],
  );
});

/* -------------------------------------------------------------------------- */
/*  buildGroupPlacementOptions                                                */
/* -------------------------------------------------------------------------- */

test("buildGroupPlacementOptions: empty, flat, and whitespace-only documents offer no groups", () => {
  assert.deepEqual(hierarchy.buildGroupPlacementOptions([]), []);
  assert.deepEqual(
    hierarchy.buildGroupPlacementOptions([item("a"), item("b")]),
    [],
  );
  assert.deepEqual(
    hierarchy.buildGroupPlacementOptions([
      item("a", { groupName: "   ", sortOrder: 1 }),
      item("b", { groupName: "G", sortOrder: 2 }),
    ]),
    [{ id: "b", label: "G", context: { groupName: "G", anchorItemId: "b" } }],
  );
});

test("buildGroupPlacementOptions: one option per contiguous run, occurrence labels for repeats", () => {
  const single = hierarchy.buildGroupPlacementOptions([
    item("a", { groupName: "G", subgroupName: "S1", sortOrder: 1 }),
    item("b", { groupName: "G", subgroupName: "S2", sortOrder: 2 }),
  ]);
  // Subgroups inside one contiguous group run still yield a single option,
  // and the context carries only the group + anchor (no subgroup keys).
  assert.deepEqual(single, [
    { id: "a", label: "G", context: { groupName: "G", anchorItemId: "a" } },
  ]);

  const repeated = hierarchy.buildGroupPlacementOptions([
    item("a", { groupName: "G", sortOrder: 1 }),
    item("u", { sortOrder: 2 }),
    item("b", { groupName: "G", sortOrder: 3 }),
    item("x", { groupName: "H", sortOrder: 4 }),
    item("c", { groupName: "G", sortOrder: 5 }),
  ]);
  assert.deepEqual(
    repeated.map((o) => [o.id, o.label, o.context.anchorItemId]),
    [
      ["a", "G (kemunculan 1)", "a"],
      ["b", "G (kemunculan 2)", "b"],
      ["x", "H", "x"],
      ["c", "G (kemunculan 3)", "c"],
    ],
  );

  // Runs follow sortOrder, not input array order.
  const shuffled = hierarchy.buildGroupPlacementOptions([
    item("b", { groupName: "G", sortOrder: 2 }),
    item("a", { groupName: "G", sortOrder: 1 }),
    item("x", { groupName: "H", sortOrder: 3 }),
  ]);
  assert.deepEqual(shuffled.map((o) => o.id), ["a", "x"]);
});

test("buildGroupPlacementOptions: padded variants are one trimmed run", () => {
  assert.deepEqual(
    hierarchy.buildGroupPlacementOptions([
      item("a", { groupName: " G ", sortOrder: 1 }),
      item("b", { groupName: "G", sortOrder: 2 }),
    ]),
    [{ id: "a", label: "G", context: { groupName: "G", anchorItemId: "a" } }],
  );
});

/* -------------------------------------------------------------------------- */
/*  planReorderItem                                                           */
/* -------------------------------------------------------------------------- */

test("planReorderItem: boundary no-ops (block edges, single-item block, unknown id, empty doc)", () => {
  const items = [
    item("a", { groupName: "G", sortOrder: 1 }),
    item("b", { groupName: "G", sortOrder: 2 }),
    item("c", { groupName: "H", sortOrder: 3 }),
    item("d", { groupName: "H", sortOrder: 4 }),
  ];
  assert.deepEqual(hierarchy.planReorderItem(items, "a", "up"), []);
  assert.deepEqual(hierarchy.planReorderItem(items, "b", "down"), []); // next block is H
  assert.deepEqual(hierarchy.planReorderItem(items, "c", "up"), []); // previous block is G
  assert.deepEqual(hierarchy.planReorderItem(items, "d", "down"), []);

  // Single-item block sandwiched between other groups cannot move either way.
  const sandwiched = [
    item("a", { groupName: "G", sortOrder: 1 }),
    item("x", { groupName: "H", sortOrder: 2 }),
    item("b", { groupName: "G", sortOrder: 3 }),
  ];
  assert.deepEqual(hierarchy.planReorderItem(sandwiched, "x", "up"), []);
  assert.deepEqual(hierarchy.planReorderItem(sandwiched, "x", "down"), []);

  assert.deepEqual(hierarchy.planReorderItem(items, "missing", "up"), []);
  assert.deepEqual(hierarchy.planReorderItem(items, "missing", "down"), []);
  assert.deepEqual(hierarchy.planReorderItem([], "a", "up"), []);
  assert.deepEqual(hierarchy.planReorderItem([], "a", "down"), []);
  assert.deepEqual(
    hierarchy.planReorderItem([item("only", { groupName: "G", sortOrder: 1 })], "only", "up"),
    [],
  );
  assert.deepEqual(
    hierarchy.planReorderItem([item("only", { groupName: "G", sortOrder: 1 })], "only", "down"),
    [],
  );
});

test("planReorderItem: repeats of the same group label are isolated contiguous blocks", () => {
  const items = [
    item("a", { groupName: "G", sortOrder: 1 }),
    item("b", { groupName: "G", sortOrder: 2 }),
    item("x", { groupName: "H", sortOrder: 3 }),
    item("c", { groupName: "G", sortOrder: 4 }),
    item("d", { groupName: "G", sortOrder: 5 }),
  ];
  // b is the last item of the FIRST G block; c is the first of the SECOND.
  // Neither may jump across the H item between the blocks.
  assert.deepEqual(hierarchy.planReorderItem(items, "b", "down"), []);
  assert.deepEqual(hierarchy.planReorderItem(items, "c", "up"), []);
  // Inside each block, swaps work normally.
  assert.deepEqual(hierarchy.planReorderItem(items, "a", "down"), [
    { id: "b", sortOrder: 1 },
    { id: "a", sortOrder: 2 },
  ]);
  assert.deepEqual(hierarchy.planReorderItem(items, "d", "up"), [
    { id: "d", sortOrder: 4 },
    { id: "c", sortOrder: 5 },
  ]);
});

test("planReorderItem: numeric gaps are exchanged verbatim; ungrouped items reorder among themselves", () => {
  const gapped = [
    item("a", { groupName: "G", sortOrder: 10 }),
    item("b", { groupName: "G", sortOrder: 20 }),
    item("c", { groupName: "G", sortOrder: 35 }),
  ];
  assert.deepEqual(hierarchy.planReorderItem(gapped, "a", "down"), [
    { id: "b", sortOrder: 10 },
    { id: "a", sortOrder: 20 },
  ]);

  const withUngrouped = [
    item("a", { groupName: "G", sortOrder: 1 }),
    item("u1", { sortOrder: 2 }),
    item("u2", { sortOrder: 3 }),
    item("b", { groupName: "G", sortOrder: 4 }),
  ];
  assert.deepEqual(hierarchy.planReorderItem(withUngrouped, "u1", "down"), [
    { id: "u2", sortOrder: 2 },
    { id: "u1", sortOrder: 3 },
  ]);
  assert.deepEqual(hierarchy.planReorderItem(withUngrouped, "u2", "down"), []); // b is grouped
  assert.deepEqual(hierarchy.planReorderItem(withUngrouped, "u1", "up"), []); // a is grouped
});

test("planReorderItem: promoted and real subgroup items with the same effective path share one block", () => {
  const items = [
    item("p", { groupName: "G", itemGroupName: "IG", sortOrder: 1 }),
    item("r", { groupName: "G", subgroupName: "IG", sortOrder: 2 }),
    item("z", { groupName: "G", subgroupName: "OTHER", sortOrder: 3 }),
  ];
  assert.deepEqual(hierarchy.planReorderItem(items, "r", "up"), [
    { id: "r", sortOrder: 1 },
    { id: "p", sortOrder: 2 },
  ]);
  assert.deepEqual(hierarchy.planReorderItem(items, "r", "down"), []); // z is a different subgroup
});

test("planReorderItem: duplicate neighbor sortOrder triggers full 1..n reindex; duplicates elsewhere do not", () => {
  // Neighbors share sortOrder 5 -> deterministic full reindex of the document.
  const dupNeighbors = [
    item("a", { groupName: "G", sortOrder: 5 }),
    item("b", { groupName: "G", sortOrder: 5 }),
    item("c", { groupName: "G", sortOrder: 9 }),
  ];
  assert.deepEqual(hierarchy.planReorderItem(dupNeighbors, "a", "down"), [
    { id: "b", sortOrder: 1 },
    { id: "a", sortOrder: 2 },
    { id: "c", sortOrder: 3 },
  ]);

  // Duplicate exists between b/c, but the swapping pair (a,b) is distinct:
  // plain value exchange, the unrelated duplicate is left untouched.
  const dupElsewhere = [
    item("a", { groupName: "G", sortOrder: 1 }),
    item("b", { groupName: "G", sortOrder: 5 }),
    item("c", { groupName: "G", sortOrder: 5 }),
  ];
  assert.deepEqual(hierarchy.planReorderItem(dupElsewhere, "a", "down"), [
    { id: "b", sortOrder: 1 },
    { id: "a", sortOrder: 5 },
  ]);
});

test("planReorderItem: legacy documents (undefined, explicit null, or partially null) reindex 1..n", () => {
  const legacy = [
    item("a", { groupName: "G" }),
    item("b", { groupName: "G" }),
    item("c", { groupName: "G" }),
    item("d", { groupName: "G" }),
  ];
  assert.deepEqual(hierarchy.planReorderItem(legacy, "b", "down"), [
    { id: "a", sortOrder: 1 },
    { id: "c", sortOrder: 2 },
    { id: "b", sortOrder: 3 },
    { id: "d", sortOrder: 4 },
  ]);

  const explicitNull = [
    item("a", { groupName: "G", sortOrder: null }),
    item("b", { groupName: "G", sortOrder: null }),
  ];
  assert.deepEqual(hierarchy.planReorderItem(explicitNull, "b", "up"), [
    { id: "b", sortOrder: 1 },
    { id: "a", sortOrder: 2 },
  ]);

  // One null-sort item anywhere makes the whole document legacy for planning.
  const mixed = [
    item("a", { groupName: "G", sortOrder: 1 }),
    item("b", { groupName: "G", sortOrder: 2 }),
    item("x", { groupName: "H", sortOrder: null }),
  ];
  assert.deepEqual(hierarchy.planReorderItem(mixed, "b", "up"), [
    { id: "b", sortOrder: 1 },
    { id: "a", sortOrder: 2 },
    { id: "x", sortOrder: 3 },
  ]);

  // NaN sortOrder is legacy too, and (after sorting last) reindexes by
  // position in the sorted order rather than by input position.
  const withNaN = [
    item("a", { groupName: "G", sortOrder: 1 }),
    item("n", { groupName: "G", sortOrder: Number.NaN }),
    item("b", { groupName: "G", sortOrder: 2 }),
  ];
  const nanUpdates = hierarchy.planReorderItem(withNaN, "a", "down");
  assert.deepEqual(nanUpdates, [
    { id: "b", sortOrder: 1 },
    { id: "a", sortOrder: 2 },
    { id: "n", sortOrder: 3 },
  ]);
  assert.deepEqual(orderIds(applySortUpdates(withNaN, nanUpdates)), ["b", "a", "n"]);
});

test("planReorderItem: round-trip down+up and up+down restore exact order, sorts, and display rows (numeric)", () => {
  const items = [
    item("a", { groupName: "G", subgroupName: "S", volume: 1, sortOrder: 1 }),
    item("b", { groupName: "G", subgroupName: "S", volume: 2, sortOrder: 2 }),
    item("c", { groupName: "G", subgroupName: "S", volume: 3, sortOrder: 3 }),
    item("d", { groupName: "H", volume: 4, sortOrder: 4 }),
  ];
  const snapshot = JSON.stringify(items);
  const sig0 = rowsSig(items);

  // down, then up on the same item.
  const step1 = applySortUpdates(items, hierarchy.planReorderItem(items, "b", "down"));
  assert.deepEqual(orderIds(step1), ["a", "c", "b", "d"]);
  const step2 = applySortUpdates(step1, hierarchy.planReorderItem(step1, "b", "up"));
  assert.deepEqual(orderIds(step2), ["a", "b", "c", "d"]);
  assert.deepEqual(
    step2.map((e) => e.sortOrder),
    [1, 2, 3, 4],
  );
  assert.deepEqual(rowsSig(step2), sig0);

  // up, then down on the same item.
  const alt1 = applySortUpdates(items, hierarchy.planReorderItem(items, "c", "up"));
  assert.deepEqual(orderIds(alt1), ["a", "c", "b", "d"]);
  const alt2 = applySortUpdates(alt1, hierarchy.planReorderItem(alt1, "c", "down"));
  assert.deepEqual(orderIds(alt2), ["a", "b", "c", "d"]);
  assert.deepEqual(rowsSig(alt2), sig0);

  // Planning is pure: the original items were never mutated.
  assert.equal(JSON.stringify(items), snapshot);
});

test("planReorderItem: legacy round-trip restores display rows and then stabilizes to plain swaps", () => {
  const legacy = [
    item("a", { groupName: "G", volume: 1 }),
    item("b", { groupName: "G", volume: 2 }),
    item("c", { groupName: "G", volume: 3 }),
  ];
  const sig0 = rowsSig(legacy);

  const step1 = applySortUpdates(legacy, hierarchy.planReorderItem(legacy, "c", "up"));
  assert.deepEqual(orderIds(step1), ["a", "c", "b"]);
  assert.deepEqual(
    step1.map((e) => e.sortOrder),
    [1, 3, 2],
  );

  const step2 = applySortUpdates(step1, hierarchy.planReorderItem(step1, "c", "down"));
  assert.deepEqual(orderIds(step2), ["a", "b", "c"]);
  assert.deepEqual(rowsSig(step2), sig0);
  // Sorts are now initialized 1..n (order restored, values normalized).
  assert.deepEqual(
    hierarchy.sortWorkItems(step2).map((e) => e.sortOrder),
    [1, 2, 3],
  );

  // Second cycle is a plain two-item exchange — no full reindex anymore.
  assert.deepEqual(hierarchy.planReorderItem(step2, "c", "up"), [
    { id: "c", sortOrder: 2 },
    { id: "b", sortOrder: 3 },
  ]);
});

test("planReorderItem: duplicate-sort round-trip restores order/display and normalizes the pair", () => {
  const dup = [
    item("a", { groupName: "G", volume: 1, sortOrder: 1 }),
    item("b", { groupName: "G", volume: 2, sortOrder: 1 }),
    item("c", { groupName: "G", volume: 3, sortOrder: 3 }),
  ];
  const sig0 = rowsSig(dup);

  // Only `a` actually changes value in the reindex (b keeps 1, c keeps 3).
  const up = hierarchy.planReorderItem(dup, "b", "up");
  assert.deepEqual(up, [{ id: "a", sortOrder: 2 }]);
  const step1 = applySortUpdates(dup, up);
  assert.deepEqual(orderIds(step1), ["b", "a", "c"]);

  const down = hierarchy.planReorderItem(step1, "b", "down");
  assert.deepEqual(down, [
    { id: "a", sortOrder: 1 },
    { id: "b", sortOrder: 2 },
  ]);
  const step2 = applySortUpdates(step1, down);
  assert.deepEqual(orderIds(step2), ["a", "b", "c"]);
  assert.deepEqual(rowsSig(step2), sig0);
});

/* -------------------------------------------------------------------------- */
/*  planRenameGroup                                                           */
/* -------------------------------------------------------------------------- */

test("planRenameGroup: anchored rename touches only the anchored block among repeats (all levels)", () => {
  const groupRepeats = [
    item("a", { groupName: "G", sortOrder: 1 }),
    item("x", { groupName: "H", sortOrder: 2 }),
    item("b", { groupName: "G", sortOrder: 3 }),
    item("y", { groupName: "H", sortOrder: 4 }),
    item("c", { groupName: "G", sortOrder: 5 }),
  ];
  assert.deepEqual(
    hierarchy.planRenameGroup(groupRepeats, { level: "group", groupName: "G" }, "G2", "b"),
    [{ id: "b", patch: { groupName: "G2" } }],
  );

  const subgroupRepeats = [
    item("a", { groupName: "G", subgroupName: "S1", sortOrder: 1 }),
    item("x", { groupName: "G", subgroupName: "S2", sortOrder: 2 }),
    item("b", { groupName: "G", subgroupName: "S1", sortOrder: 3 }),
  ];
  // Without an anchor only the FIRST contiguous S1 block is renamed.
  assert.deepEqual(
    hierarchy.planRenameGroup(
      subgroupRepeats,
      { level: "subgroup", groupName: "G", subgroupName: "S1" },
      "S1 Baru",
    ),
    [{ id: "a", patch: { subgroupName: "S1 Baru" } }],
  );
  assert.deepEqual(
    hierarchy.planRenameGroup(
      subgroupRepeats,
      { level: "subgroup", groupName: "G", subgroupName: "S1" },
      "S1 Baru",
      "b",
    ),
    [{ id: "b", patch: { subgroupName: "S1 Baru" } }],
  );

  const itemGroupRepeats = [
    item("a", { groupName: "G", subgroupName: "S", itemGroupName: "IG", sortOrder: 1 }),
    item("b", { groupName: "G", subgroupName: "S", itemGroupName: "IG2", sortOrder: 2 }),
    item("c", { groupName: "G", subgroupName: "S", itemGroupName: "IG", sortOrder: 3 }),
  ];
  assert.deepEqual(
    hierarchy.planRenameGroup(
      itemGroupRepeats,
      { level: "item_group", groupName: "G", subgroupName: "S", itemGroupName: "IG" },
      "IGX",
      "c",
    ),
    [{ id: "c", patch: { itemGroupName: "IGX" } }],
  );
});

test("planRenameGroup: promoted subgroup rename patches itemGroupName (incl. mixed promoted/real blocks)", () => {
  const mixed = [
    item("p", { groupName: "G", itemGroupName: "IG", sortOrder: 1 }),
    item("r", { groupName: "G", subgroupName: "IG", sortOrder: 2 }),
  ];
  const updates = hierarchy.planRenameGroup(
    mixed,
    { level: "subgroup", groupName: "G", subgroupName: "IG" },
    "IG Baru",
  );
  assert.deepEqual(updates, [
    { id: "p", patch: { itemGroupName: "IG Baru" } },
    { id: "r", patch: { subgroupName: "IG Baru" } },
  ]);

  const applied = applyPatches(mixed, updates);
  // Both storage forms now resolve to the same effective subgroup heading.
  assert.deepEqual(
    applied.map((e) => hierarchy.effectiveHierarchyPath(e).subgroupName),
    ["IG Baru", "IG Baru"],
  );
  assert.deepEqual(rowsSig(applied), [
    "H0:G@p",
    "H1:IG Baru@p",
    "I1:p",
    "I2:r",
    "S1:Subtotal IG Baru:2000",
    "S0:Total G:2000",
  ]);
});

test("planRenameGroup: validation, identical-name no-op, missing/mismatched anchor, and not-found cases", () => {
  const items = [
    item("a", { groupName: "G", subgroupName: "S1", sortOrder: 1 }),
    item("b", { groupName: "H", sortOrder: 2 }),
  ];

  // Empty / whitespace-only next name always throws.
  assert.throws(
    () => hierarchy.planRenameGroup(items, { level: "group", groupName: "G" }, ""),
    /wajib diisi/,
  );
  assert.throws(
    () => hierarchy.planRenameGroup(items, { level: "group", groupName: "G" }, "   "),
    /wajib diisi/,
  );
  assert.throws(
    () => hierarchy.planRenameGroup([], { level: "group", groupName: "G" }, "  "),
    /wajib diisi/,
  );

  // Target without its level name cannot be found.
  assert.throws(
    () =>
      hierarchy.planRenameGroup(items, { level: "subgroup", groupName: "G" }, "S2"),
    /tidak ditemukan/,
  );

  // Identical (after trimming) name is a no-op — even with a stale anchor,
  // because the no-op check runs before anchor validation.
  assert.deepEqual(
    hierarchy.planRenameGroup(items, { level: "group", groupName: "G" }, "  G  ", "a"),
    [],
  );
  assert.deepEqual(
    hierarchy.planRenameGroup(items, { level: "group", groupName: "G" }, "G", "missing"),
    [],
  );
  assert.deepEqual(
    hierarchy.planRenameGroup([], { level: "group", groupName: "G" }, "G"),
    [],
  );

  // Stale anchor, and anchor that exists but is outside the target path.
  assert.throws(
    () => hierarchy.planRenameGroup(items, { level: "group", groupName: "G" }, "G2", "missing"),
    /tidak ditemukan/,
  );
  assert.throws(
    () => hierarchy.planRenameGroup(items, { level: "group", groupName: "G" }, "G2", "b"),
    /tidak ditemukan/,
  );
  assert.throws(
    () =>
      hierarchy.planRenameGroup(
        items,
        { level: "subgroup", groupName: "G", subgroupName: "S1" },
        "S2",
        "b",
      ),
    /tidak ditemukan/,
  );
  assert.throws(
    () => hierarchy.planRenameGroup([], { level: "group", groupName: "G" }, "X", "a"),
    /tidak ditemukan/,
  );

  // Without an anchor, a target that matches nothing is a quiet no-op.
  assert.deepEqual(
    hierarchy.planRenameGroup(items, { level: "group", groupName: "ZZZ" }, "X"),
    [],
  );
  assert.deepEqual(
    hierarchy.planRenameGroup([], { level: "group", groupName: "G" }, "X"),
    [],
  );

  // An incomplete target (no groupName for a subgroup rename) matches
  // nothing: quiet without an anchor, throws with one.
  assert.deepEqual(
    hierarchy.planRenameGroup(items, { level: "subgroup", subgroupName: "S1" }, "S2"),
    [],
  );
  assert.throws(
    () =>
      hierarchy.planRenameGroup(items, { level: "subgroup", subgroupName: "S1" }, "S2", "a"),
    /tidak ditemukan/,
  );
});

test("planRenameGroup: whitespace-padded stored/target labels still match; renaming onto a sibling merges in display", () => {
  const padded = [
    item("a", { groupName: " G ", subgroupName: " S1 ", sortOrder: 1 }),
    item("b", { groupName: "G", subgroupName: "S1", sortOrder: 2 }),
  ];
  assert.deepEqual(
    hierarchy.planRenameGroup(
      padded,
      { level: "subgroup", groupName: " G ", subgroupName: "S1" },
      "  S2  ",
    ),
    [
      { id: "a", patch: { subgroupName: "S2" } },
      { id: "b", patch: { subgroupName: "S2" } },
    ],
  );
  assert.deepEqual(
    hierarchy.planRenameGroup(padded, { level: "group", groupName: "G" }, "Baru", "a"),
    [
      { id: "a", patch: { groupName: "Baru" } },
      { id: "b", patch: { groupName: "Baru" } },
    ],
  );

  // Renaming G onto the adjacent H merges them into a single display block.
  const siblings = [
    item("a", { groupName: "G", volume: 1, sortOrder: 1 }),
    item("b", { groupName: "H", volume: 2, sortOrder: 2 }),
  ];
  const merged = applyPatches(
    siblings,
    hierarchy.planRenameGroup(siblings, { level: "group", groupName: "G" }, "H", "a"),
  );
  assert.deepEqual(rowsSig(merged), ["H0:H@a", "I1:a", "I2:b", "S0:Total H:3000"]);
  assert.deepEqual(
    hierarchy.summarizeGroups(merged).rows.map((r) => [r.label, r.itemCount, r.amount]),
    [["H", 2, 3000]],
  );
});

/* -------------------------------------------------------------------------- */
/*  planMoveItemToGroup                                                       */
/* -------------------------------------------------------------------------- */

test("planMoveItemToGroup: moves between groups/subgroups/item_groups and into ungrouped", () => {
  const items = [
    item("a", { groupName: "G", subgroupName: "S1", sortOrder: 1 }),
    item("b", { groupName: "H", subgroupName: "S2", sortOrder: 2 }),
    item("c", { groupName: "H", subgroupName: "S2", sortOrder: 3 }),
  ];
  const toSubgroup = hierarchy.planMoveItemToGroup(items, "a", {
    groupName: "H",
    subgroupName: "S2",
  });
  assert.deepEqual(toSubgroup[toSubgroup.length - 1], {
    id: "a",
    patch: { groupName: "H", subgroupName: "S2", itemGroupName: null, sortOrder: 3 },
  });
  assert.deepEqual(orderIds(applyPatches(items, toSubgroup)), ["b", "c", "a"]);

  // Into an existing item_group: lands at the end of that block.
  const nested = [
    item("a", { groupName: "G", subgroupName: "S", itemGroupName: "IG1", sortOrder: 1 }),
    item("b", { groupName: "G", subgroupName: "S", itemGroupName: "IG2", sortOrder: 2 }),
    item("c", { groupName: "G", subgroupName: "S", itemGroupName: "IG2", sortOrder: 3 }),
    item("d", { groupName: "H", sortOrder: 4 }),
  ];
  const toItemGroup = hierarchy.planMoveItemToGroup(nested, "a", {
    groupName: "G",
    subgroupName: "S",
    itemGroupName: "IG2",
  });
  const movedNested = applyPatches(nested, toItemGroup);
  assert.deepEqual(orderIds(movedNested), ["b", "c", "a", "d"]);
  assert.deepEqual(hierarchy.effectiveHierarchyPath(movedNested.find((e) => e.id === "a")), {
    groupName: "G",
    subgroupName: "S",
    itemGroupName: "IG2",
  });

  // Group-only target clears subgroup and item_group labels.
  const toGroupOnly = hierarchy.planMoveItemToGroup(nested, "a", { groupName: "H" });
  assert.deepEqual(toGroupOnly[toGroupOnly.length - 1].patch, {
    groupName: "H",
    subgroupName: null,
    itemGroupName: null,
    sortOrder: 4,
  });

  // Ungrouped -> grouped appends at the end of the target block.
  const withUngrouped = [
    item("u1", { sortOrder: 1 }),
    item("a", { groupName: "G", sortOrder: 2 }),
    item("b", { groupName: "G", sortOrder: 3 }),
  ];
  const intoGroup = hierarchy.planMoveItemToGroup(withUngrouped, "u1", { groupName: "G" });
  assert.deepEqual(intoGroup, [
    { id: "a", patch: { sortOrder: 1 } },
    { id: "b", patch: { sortOrder: 2 } },
    {
      id: "u1",
      patch: { groupName: "G", subgroupName: null, itemGroupName: null, sortOrder: 3 },
    },
  ]);
});

test("planMoveItemToGroup: to 'Tanpa kelompok' clears all labels and lands after existing ungrouped items", () => {
  // Scattered ungrouped items: target block end is after the LAST of them.
  const scattered = [
    item("u1", { sortOrder: 1 }),
    item("a", { groupName: "G", sortOrder: 2 }),
    item("u2", { sortOrder: 3 }),
    item("b", { groupName: "G", sortOrder: 4 }),
  ];
  const updates = hierarchy.planMoveItemToGroup(scattered, "b", { groupName: null });
  assert.deepEqual(updates, [
    { id: "b", patch: { groupName: null, subgroupName: null, itemGroupName: null } },
  ]);
  assert.deepEqual(orderIds(applyPatches(scattered, updates)), ["u1", "a", "u2", "b"]);

  // Ungrouped block at the top: moving there reindexes the shifted items.
  const topUngrouped = [
    item("u1", { sortOrder: 1 }),
    item("a", { groupName: "G", sortOrder: 2 }),
    item("b", { groupName: "G", sortOrder: 3 }),
  ];
  const updates2 = hierarchy.planMoveItemToGroup(topUngrouped, "b", { groupName: null });
  assert.deepEqual(updates2, [
    {
      id: "b",
      patch: { groupName: null, subgroupName: null, itemGroupName: null, sortOrder: 2 },
    },
    { id: "a", patch: { sortOrder: 3 } },
  ]);
  assert.deepEqual(orderIds(applyPatches(topUngrouped, updates2)), ["u1", "b", "a"]);
});

test("planMoveItemToGroup: moving the last item out leaves no ghost headings or subtotals", () => {
  const items = [
    item("a", { groupName: "G", subgroupName: "S", itemGroupName: "IG", volume: 1, sortOrder: 1 }),
    item("b", { groupName: "H", volume: 2, sortOrder: 2 }),
    item("c", { groupName: "H", volume: 3, sortOrder: 3 }),
  ];
  const moved = applyPatches(
    items,
    hierarchy.planMoveItemToGroup(items, "a", { groupName: null }),
  );
  assert.deepEqual(rowsSig(moved), [
    "H0:H@b",
    "I1:b",
    "I2:c",
    "S0:Total H:5000",
    "I3:a",
  ]);
  assert.deepEqual(
    hierarchy.summarizeGroups(moved).rows.map((r) => [r.label, r.itemCount, r.amount]),
    [["H", 2, 5000], ["Tanpa kelompok", 1, 1000]],
  );

  // Single-item document moved to ungrouped renders completely flat.
  const single = [item("a", { groupName: "G", subgroupName: "S", sortOrder: 1 })];
  const singleUpdates = hierarchy.planMoveItemToGroup(single, "a", { groupName: null });
  assert.deepEqual(singleUpdates, [
    { id: "a", patch: { groupName: null, subgroupName: null, itemGroupName: null } },
  ]);
  assert.deepEqual(rowsSig(applyPatches(single, singleUpdates)), ["I1:a"]);
});

test("planMoveItemToGroup: anchored move targets the anchored occurrence; stale/mismatched/self anchors throw", () => {
  const repeated = [
    item("a", { groupName: "G", sortOrder: 1 }),
    item("x", { groupName: "H", sortOrder: 2 }),
    item("b", { groupName: "G", sortOrder: 3 }),
    item("c", { groupName: "G", sortOrder: 4 }),
    item("y", { groupName: "H", sortOrder: 5 }),
  ];
  // Anchor in the SECOND G block: x lands after c, not after a.
  const updates = hierarchy.planMoveItemToGroup(repeated, "x", {
    groupName: "G",
    anchorItemId: "b",
  });
  assert.deepEqual(updates, [
    { id: "b", patch: { sortOrder: 2 } },
    { id: "c", patch: { sortOrder: 3 } },
    {
      id: "x",
      patch: { groupName: "G", subgroupName: null, itemGroupName: null, sortOrder: 4 },
    },
  ]);
  assert.deepEqual(orderIds(applyPatches(repeated, updates)), ["a", "b", "c", "x", "y"]);

  assert.throws(
    () =>
      hierarchy.planMoveItemToGroup(repeated, "x", { groupName: "G", anchorItemId: "missing" }),
    /tidak lagi tersedia/,
  );
  // Anchor exists but is not in the target scope.
  assert.throws(
    () =>
      hierarchy.planMoveItemToGroup(repeated, "x", { groupName: "G", anchorItemId: "y" }),
    /tidak lagi tersedia/,
  );
  // Anchoring on the moving item itself is stale by construction (the
  // anchor is looked up among the remaining items).
  assert.throws(
    () => hierarchy.planMoveItemToGroup(repeated, "a", { groupName: "G", anchorItemId: "a" }),
    /tidak lagi tersedia/,
  );
});

test("planMoveItemToGroup: idempotent no-op at block end, same-path move to block end, and re-plan after applying", () => {
  const grouped = [
    item("a", { groupName: "G", sortOrder: 1 }),
    item("b", { groupName: "G", sortOrder: 2 }),
  ];
  assert.deepEqual(hierarchy.planMoveItemToGroup(grouped, "b", { groupName: "G" }), []);
  assert.deepEqual(
    hierarchy.planMoveItemToGroup([item("u", { sortOrder: 1 })], "u", { groupName: null }),
    [],
  );

  // Same path but not at the end: the item moves to the end of its block.
  const notAtEnd = [
    item("a", { groupName: "G", sortOrder: 1 }),
    item("b", { groupName: "G", sortOrder: 2 }),
    item("c", { groupName: "H", sortOrder: 3 }),
  ];
  assert.deepEqual(hierarchy.planMoveItemToGroup(notAtEnd, "a", { groupName: "G" }), [
    { id: "b", patch: { sortOrder: 1 } },
    {
      id: "a",
      patch: { groupName: "G", subgroupName: null, itemGroupName: null, sortOrder: 2 },
    },
  ]);

  // Applying a move makes the identical move a no-op afterwards.
  const items = [
    item("a", { groupName: "G", sortOrder: 1 }),
    item("b", { groupName: "G", sortOrder: 2 }),
    item("c", { groupName: "H", sortOrder: 3 }),
  ];
  const moved = applyPatches(items, hierarchy.planMoveItemToGroup(items, "a", { groupName: "H" }));
  assert.deepEqual(hierarchy.planMoveItemToGroup(moved, "a", { groupName: "H" }), []);

  const ungrouped = applyPatches(
    items,
    hierarchy.planMoveItemToGroup(items, "a", { groupName: null }),
  );
  assert.deepEqual(hierarchy.planMoveItemToGroup(ungrouped, "a", { groupName: null }), []);
});

test("planMoveItemToGroup: unknown item and empty document are no-ops", () => {
  assert.deepEqual(
    hierarchy.planMoveItemToGroup([item("a", { groupName: "G", sortOrder: 1 })], "missing", {
      groupName: "H",
    }),
    [],
  );
  assert.deepEqual(hierarchy.planMoveItemToGroup([], "a", { groupName: "G" }), []);
});

test("planMoveItemToGroup: legacy documents initialize sequential 1..n sortOrder deterministically", () => {
  const legacy = [
    item("a", { groupName: "G" }),
    item("b", { groupName: "G" }),
    item("c", { groupName: "H" }),
  ];
  const updates = hierarchy.planMoveItemToGroup(legacy, "a", { groupName: null });
  assert.deepEqual(updates, [
    { id: "b", patch: { sortOrder: 1 } },
    { id: "c", patch: { sortOrder: 2 } },
    {
      id: "a",
      patch: { groupName: null, subgroupName: null, itemGroupName: null, sortOrder: 3 },
    },
  ]);
  const moved = applyPatches(legacy, updates);
  assert.deepEqual(orderIds(moved), ["b", "c", "a"]);
  assert.deepEqual(
    hierarchy.sortWorkItems(moved).map((e) => e.sortOrder),
    [1, 2, 3],
  );

  // NaN sortOrders are legacy-initialized the same way.
  const nanDoc = [
    item("a", { groupName: "G", sortOrder: Number.NaN }),
    item("b", { groupName: "H", sortOrder: Number.NaN }),
  ];
  const nanUpdates = hierarchy.planMoveItemToGroup(nanDoc, "b", { groupName: "G" });
  assert.deepEqual(orderIds(applyPatches(nanDoc, nanUpdates)), ["a", "b"]);
  assert.deepEqual(
    hierarchy.sortWorkItems(applyPatches(nanDoc, nanUpdates)).map((e) => e.sortOrder),
    [1, 2],
  );
});

test("planMoveItemToGroup: nonexistent target creates the group at the end; padded targets are trimmed", () => {
  const items = [item("a", { groupName: "G", sortOrder: 1 })];
  const updates = hierarchy.planMoveItemToGroup(items, "a", {
    groupName: "Baru",
    subgroupName: "S",
  });
  // Sort value already matches its new position, so only labels are patched.
  assert.deepEqual(updates, [
    { id: "a", patch: { groupName: "Baru", subgroupName: "S", itemGroupName: null } },
  ]);
  assert.deepEqual(rowsSig(applyPatches(items, updates)), [
    "H0:Baru@a",
    "H1:S@a",
    "I1:a",
    "S1:Subtotal S:1000",
    "S0:Total Baru:1000",
  ]);

  const padded = [
    item("a", { groupName: "H", sortOrder: 1 }),
    item("b", { groupName: "G", sortOrder: 2 }),
  ];
  assert.deepEqual(hierarchy.planMoveItemToGroup(padded, "a", { groupName: "  G  " }), [
    { id: "b", patch: { sortOrder: 1 } },
    {
      id: "a",
      patch: { groupName: "G", subgroupName: null, itemGroupName: null, sortOrder: 2 },
    },
  ]);
});

test("planMoveItemToGroup: promoted source items normalize storage when moved; item_group-only target promotes", () => {
  const promoted = [
    item("p", { groupName: "G", itemGroupName: "IG", sortOrder: 1 }),
    item("q", { groupName: "G", subgroupName: "IG", sortOrder: 2 }),
    item("c", { groupName: "H", sortOrder: 3 }),
  ];
  // Already at the effective target path and at block end: no-op.
  assert.deepEqual(
    hierarchy.planMoveItemToGroup([promoted[0]], "p", { groupName: "G", subgroupName: "IG" }),
    [],
  );

  // Moving within the same effective path rewrites the promoted storage
  // form (itemGroupName) into a real subgroupName.
  const updates = hierarchy.planMoveItemToGroup(promoted, "p", {
    groupName: "G",
    subgroupName: "IG",
  });
  assert.deepEqual(updates, [
    { id: "q", patch: { sortOrder: 1 } },
    {
      id: "p",
      patch: { groupName: "G", subgroupName: "IG", itemGroupName: null, sortOrder: 2 },
    },
  ]);
  const moved = applyPatches(promoted, updates);
  const movedP = moved.find((e) => e.id === "p");
  assert.equal(movedP.subgroupName, "IG");
  assert.equal(movedP.itemGroupName, null);

  // Target with itemGroupName but no subgroupName promotes to subgroupName.
  const two = [
    item("a", { groupName: "G", sortOrder: 1 }),
    item("b", { groupName: "H", sortOrder: 2 }),
  ];
  const promotedTarget = hierarchy.planMoveItemToGroup(two, "b", {
    groupName: "G",
    itemGroupName: "IG",
  });
  assert.deepEqual(promotedTarget, [
    { id: "b", patch: { groupName: "G", subgroupName: "IG", itemGroupName: null } },
  ]);
  assert.deepEqual(
    hierarchy.effectiveHierarchyPath(applyPatches(two, promotedTarget).find((e) => e.id === "b")),
    { groupName: "G", subgroupName: "IG", itemGroupName: null },
  );
});

/* -------------------------------------------------------------------------- */
/*  planCreateGroupWithItem                                                   */
/* -------------------------------------------------------------------------- */

test("planCreateGroupWithItem: empty document, blank names, and whitespace normalization", () => {
  assert.deepEqual(hierarchy.planCreateGroupWithItem([], { groupName: "G" }), {
    groupName: "G",
    subgroupName: null,
    itemGroupName: null,
    sortOrder: 1,
    sortOrderUpdates: [],
  });
  assert.throws(() => hierarchy.planCreateGroupWithItem([], { groupName: "" }), /wajib diisi/);
  assert.throws(
    () => hierarchy.planCreateGroupWithItem([], { groupName: "   " }),
    /wajib diisi/,
  );

  // All labels are trimmed; a whitespace subgroup promotes item_group, and
  // whitespace subgroup + whitespace item_group collapses to a top-level group.
  assert.deepEqual(
    hierarchy.planCreateGroupWithItem([item("a", { groupName: "G", sortOrder: 3 })], {
      groupName: "  Baru ",
      subgroupName: "   ",
      itemGroupName: "  ",
    }),
    {
      groupName: "Baru",
      subgroupName: null,
      itemGroupName: null,
      sortOrder: 4,
      sortOrderUpdates: [],
    },
  );
  const paddedNested = hierarchy.planCreateGroupWithItem([], {
    groupName: " G ",
    subgroupName: " S ",
    itemGroupName: " IG ",
  });
  assert.deepEqual(
    [paddedNested.groupName, paddedNested.subgroupName, paddedNested.itemGroupName],
    ["G", "S", "IG"],
  );
});

test("planCreateGroupWithItem: top-level groups always go to the document end (anchor ignored)", () => {
  const numeric = [
    item("a", { groupName: "G", sortOrder: 40 }),
    item("b", { groupName: "G", sortOrder: 50 }),
  ];
  assert.equal(
    hierarchy.planCreateGroupWithItem(numeric, { groupName: "Baru" }).sortOrder,
    51,
  );
  // Even a stale anchor does not matter for a top-level group.
  assert.deepEqual(
    hierarchy.planCreateGroupWithItem(numeric, { groupName: "Baru", anchorItemId: "missing" }),
    {
      groupName: "Baru",
      subgroupName: null,
      itemGroupName: null,
      sortOrder: 51,
      sortOrderUpdates: [],
    },
  );

  const legacy = [item("a", { groupName: "G" })];
  assert.equal(
    hierarchy.planCreateGroupWithItem(legacy, { groupName: "Baru" }).sortOrder,
    null,
  );
});

test("planCreateGroupWithItem: without anchor the LAST parent block is used; anchor locks the occurrence", () => {
  const repeated = [
    item("a", { groupName: "G", sortOrder: 1 }),
    item("x", { groupName: "H", sortOrder: 2 }),
    item("b", { groupName: "G", sortOrder: 3 }),
    item("c", { groupName: "G", sortOrder: 4 }),
  ];
  const noAnchor = hierarchy.planCreateGroupWithItem(repeated, {
    groupName: "G",
    subgroupName: "S",
  });
  assert.equal(noAnchor.sortOrder, 5);
  assert.deepEqual(
    orderIds([...repeated, item("new", { sortOrder: noAnchor.sortOrder })]),
    ["a", "x", "b", "c", "new"],
  );

  const anchoredFirst = hierarchy.planCreateGroupWithItem(repeated, {
    groupName: "G",
    subgroupName: "S",
    anchorItemId: "a",
  });
  assert.equal(anchoredFirst.sortOrder, 1);
  assert.deepEqual(
    orderIds([...repeated, item("new", { sortOrder: anchoredFirst.sortOrder })]),
    ["a", "new", "x", "b", "c"],
  );
});

test("planCreateGroupWithItem: subgroup parent block spans all subgroups of the group; item_group parent is the subgroup", () => {
  const acrossSubgroups = [
    item("a", { groupName: "G", subgroupName: "S1", sortOrder: 1 }),
    item("b", { groupName: "G", subgroupName: "S2", sortOrder: 2 }),
    item("c", { groupName: "H", sortOrder: 3 }),
  ];
  const plan = hierarchy.planCreateGroupWithItem(acrossSubgroups, {
    groupName: "G",
    subgroupName: "S3",
    anchorItemId: "a",
  });
  // Parent block is the whole contiguous G run (a..b): tight gap -> sort 2.
  assert.equal(plan.sortOrder, 2);
  assert.deepEqual(
    orderIds([...acrossSubgroups, item("new", { sortOrder: plan.sortOrder })]),
    ["a", "b", "new", "c"],
  );

  // Missing parent (no anchor): created at the document end.
  assert.equal(
    hierarchy.planCreateGroupWithItem(acrossSubgroups, {
      groupName: "Baru",
      subgroupName: "S",
    }).sortOrder,
    4,
  );
  assert.equal(
    hierarchy.planCreateGroupWithItem([item("a", { groupName: "G" })], {
      groupName: "Baru",
      subgroupName: "S",
    }).sortOrder,
    null,
  );

  // Item group under a PROMOTED subgroup: the promoted item matches the
  // subgroup parent via its effective path.
  const promotedParent = [
    item("p", { groupName: "G", itemGroupName: "S1", sortOrder: 1 }),
    item("h", { groupName: "H", sortOrder: 2 }),
  ];
  const nested = hierarchy.planCreateGroupWithItem(promotedParent, {
    groupName: "G",
    subgroupName: "S1",
    itemGroupName: "IG",
    anchorItemId: "p",
  });
  assert.equal(nested.itemGroupName, "IG");
  assert.equal(nested.sortOrder, 1);
  assert.deepEqual(
    orderIds([...promotedParent, item("new", { sortOrder: nested.sortOrder })]),
    ["p", "new", "h"],
  );
});

test("planCreateGroupWithItem: stale or wrong-parent anchors throw", () => {
  const items = [
    item("a", { groupName: "G", subgroupName: "S1", sortOrder: 1 }),
    item("x", { groupName: "H", sortOrder: 2 }),
  ];
  assert.throws(
    () =>
      hierarchy.planCreateGroupWithItem(items, {
        groupName: "G",
        subgroupName: "S",
        anchorItemId: "missing",
      }),
    /tidak lagi tersedia/,
  );
  // Anchor exists but belongs to a different group.
  assert.throws(
    () =>
      hierarchy.planCreateGroupWithItem(items, {
        groupName: "G",
        subgroupName: "S",
        anchorItemId: "x",
      }),
    /tidak lagi tersedia/,
  );
  // Anchor is in the group but not in the required parent subgroup.
  assert.throws(
    () =>
      hierarchy.planCreateGroupWithItem(items, {
        groupName: "G",
        subgroupName: "S1",
        itemGroupName: "IG",
        anchorItemId: "x",
      }),
    /tidak lagi tersedia/,
  );
});

test("planCreateGroupWithItem: legacy middle insertion reindexes 1..n with a gap at the new rank", () => {
  const legacy = [
    item("x", { groupName: "H" }),
    item("a", { groupName: "G" }),
    item("b", { groupName: "G" }),
    item("y", { groupName: "H" }),
  ];
  const plan = hierarchy.planCreateGroupWithItem(legacy, {
    groupName: "G",
    subgroupName: "S",
    anchorItemId: "a",
  });
  assert.equal(plan.sortOrder, 4);
  assert.deepEqual(plan.sortOrderUpdates, [
    { id: "x", sortOrder: 1 },
    { id: "a", sortOrder: 2 },
    { id: "b", sortOrder: 3 },
    { id: "y", sortOrder: 5 },
  ]);
  const reindexed = applySortUpdates(legacy, plan.sortOrderUpdates);
  assert.deepEqual(
    orderIds([
      ...reindexed,
      item("new", {
        groupName: plan.groupName,
        subgroupName: plan.subgroupName,
        sortOrder: plan.sortOrder,
      }),
    ]),
    ["x", "a", "b", "new", "y"],
  );

  // NaN sortOrders count as legacy for planning.
  const nanDoc = [
    item("a", { groupName: "G", sortOrder: Number.NaN }),
    item("b", { groupName: "G", sortOrder: Number.NaN }),
    item("c", { groupName: "H", sortOrder: Number.NaN }),
  ];
  const nanPlan = hierarchy.planCreateGroupWithItem(nanDoc, {
    groupName: "G",
    subgroupName: "S",
    anchorItemId: "a",
  });
  assert.equal(nanPlan.sortOrder, 3);
  assert.deepEqual(nanPlan.sortOrderUpdates, [
    { id: "a", sortOrder: 1 },
    { id: "b", sortOrder: 2 },
    { id: "c", sortOrder: 4 },
  ]);
});

test("planCreateGroupWithItem: numeric gap fills max+1; tight/duplicate sorts reuse the block max stably", () => {
  // Gap: next document sort (5) is more than max+1 (2) -> use max+1.
  const gap = [
    item("a", { groupName: "G", sortOrder: 1 }),
    item("h", { groupName: "H", sortOrder: 5 }),
  ];
  assert.equal(
    hierarchy.planCreateGroupWithItem(gap, {
      groupName: "G",
      subgroupName: "S",
      anchorItemId: "a",
    }).sortOrder,
    2,
  );

  // Duplicate sorts inside the parent block: reuse the shared max; the new
  // item (created later) sorts stably after the whole block.
  const dup = [
    item("a", { groupName: "G", sortOrder: 1 }),
    item("b", { groupName: "G", sortOrder: 1 }),
    item("c", { groupName: "H", sortOrder: 2 }),
  ];
  const dupPlan = hierarchy.planCreateGroupWithItem(dup, {
    groupName: "G",
    subgroupName: "S",
    anchorItemId: "a",
  });
  assert.equal(dupPlan.sortOrder, 1);
  assert.deepEqual(
    orderIds([...dup, item("new", { sortOrder: dupPlan.sortOrder })]),
    ["a", "b", "new", "c"],
  );
});

/* -------------------------------------------------------------------------- */
/*  buildAddItemPlacement                                                     */
/* -------------------------------------------------------------------------- */

test("buildAddItemPlacement: empty and flat documents", () => {
  assert.deepEqual(hierarchy.buildAddItemPlacement([]), {
    groupName: null,
    subgroupName: null,
    itemGroupName: null,
    sortOrder: null,
  });
  assert.deepEqual(hierarchy.buildAddItemPlacement([], { groupName: "G" }), {
    groupName: "G",
    subgroupName: null,
    itemGroupName: null,
    sortOrder: null,
  });

  // Flat numeric doc, no context: inherits nothing, appends at max+1.
  assert.deepEqual(
    hierarchy.buildAddItemPlacement([
      item("a", { sortOrder: 1 }),
      item("b", { sortOrder: 2 }),
    ]),
    { groupName: null, subgroupName: null, itemGroupName: null, sortOrder: 3 },
  );
});

test("buildAddItemPlacement: no-context inherits the last item's effective path (incl. promotion)", () => {
  const items = [
    item("a", { groupName: "H", sortOrder: 1 }),
    item("p", { groupName: "G", itemGroupName: "IG", sortOrder: 2 }),
  ];
  assert.deepEqual(hierarchy.buildAddItemPlacement(items), {
    groupName: "G",
    subgroupName: "IG",
    itemGroupName: null,
    sortOrder: 3,
  });

  // Last item by sortOrder wins, not last in the input array.
  const shuffled = [
    item("p", { groupName: "G", subgroupName: "S", sortOrder: 9 }),
    item("a", { groupName: "H", sortOrder: 1 }),
  ];
  assert.equal(hierarchy.buildAddItemPlacement(shuffled).groupName, "G");
});

test("buildAddItemPlacement: context without anchor scopes over ALL matching items document-wide", () => {
  const repeated = [
    item("a", { groupName: "G", sortOrder: 1 }),
    item("x", { groupName: "H", sortOrder: 2 }),
    item("b", { groupName: "G", sortOrder: 3 }),
  ];
  // No anchor: scope is every G item, so placement follows the LAST G item
  // (sort 4) — unlike the anchored placement for the first G block.
  const placement = hierarchy.buildAddItemPlacement(repeated, { groupName: "G" });
  assert.equal(placement.sortOrder, 4);
  assert.deepEqual(
    orderIds([...repeated, item("new", placement)]),
    ["a", "x", "b", "new"],
  );
});

test("buildAddItemPlacement: anchored placement locks the contiguous block (gap, tight, repeated subgroup)", () => {
  // Gap before the next block: max+1.
  const gap = [
    item("a", { groupName: "G", sortOrder: 1 }),
    item("h", { groupName: "H", sortOrder: 10 }),
  ];
  const gapHeading = hierarchy
    .buildDisplayRows(gap)
    .find((r) => r.kind === "heading" && r.label === "G");
  assert.equal(hierarchy.buildAddItemPlacement(gap, gapHeading.context).sortOrder, 2);

  // Repeated subgroup label in a later block anchors to that block's end.
  const repeatedSub = [
    item("a", { groupName: "G", subgroupName: "S1", sortOrder: 1 }),
    item("b", { groupName: "G", subgroupName: "S2", sortOrder: 2 }),
    item("x", { groupName: "H", sortOrder: 3 }),
    item("c", { groupName: "G", subgroupName: "S1", sortOrder: 4 }),
  ];
  const headings = hierarchy
    .buildDisplayRows(repeatedSub)
    .filter((r) => r.kind === "heading");
  const secondS1 = headings.filter((hd) => hd.label === "S1")[1];
  assert.equal(secondS1.context.anchorItemId, "c");
  const placement = hierarchy.buildAddItemPlacement(repeatedSub, secondS1.context);
  assert.deepEqual(
    [placement.groupName, placement.subgroupName, placement.itemGroupName],
    ["G", "S1", null],
  );
  assert.equal(placement.sortOrder, 5);
});

test("buildAddItemPlacement: anchor-only context (AHSP picker style) uses the anchor's effective path", () => {
  const promoted = [item("p", { groupName: "G", itemGroupName: "IG", sortOrder: 1 })];
  assert.deepEqual(hierarchy.buildAddItemPlacement(promoted, { anchorItemId: "p" }), {
    groupName: "G",
    subgroupName: "IG",
    itemGroupName: null,
    sortOrder: 2,
  });

  // Unknown anchor and anchor without a group both fail cleanly.
  assert.throws(
    () => hierarchy.buildAddItemPlacement(promoted, { anchorItemId: "missing" }),
    /tidak lagi tersedia/,
  );
  assert.throws(
    () =>
      hierarchy.buildAddItemPlacement([item("u", { sortOrder: 1 })], { anchorItemId: "u" }),
    /tidak lagi tersedia/,
  );
  assert.throws(
    () =>
      hierarchy.buildAddItemPlacement([item("o", { subgroupName: "S", sortOrder: 1 })], {
        anchorItemId: "o",
      }),
    /tidak lagi tersedia/,
  );
});

test("buildAddItemPlacement: anchored context whose labels differ from the anchor scopes to the anchor alone (characterized)", () => {
  const items = [
    item("a", { groupName: "G", subgroupName: "S1", sortOrder: 1 }),
    item("b", { groupName: "G", subgroupName: "S1", sortOrder: 2 }),
    item("c", { groupName: "H", sortOrder: 3 }),
  ];
  // The context claims subgroup S2 but is anchored at an S1 item. The block
  // expansion matches neighbors against S2, so only the anchor itself forms
  // the block and placement reuses its sortOrder. UI heading contexts always
  // match their anchor; this locks the current defensive behavior.
  assert.deepEqual(
    hierarchy.buildAddItemPlacement(items, {
      groupName: "G",
      subgroupName: "S2",
      anchorItemId: "a",
    }),
    { groupName: "G", subgroupName: "S2", itemGroupName: null, sortOrder: 1 },
  );
});

test("buildAddItemPlacement: legacy documents return a 1-based rank mid-document and null at the end", () => {
  const legacy = [
    item("a", { groupName: "G", subgroupName: "S1" }),
    item("b", { groupName: "G", subgroupName: "S1" }),
    item("c", { groupName: "G", subgroupName: "S2" }),
  ];
  // Anchorless subgroup context in the middle: rank after b.
  assert.equal(
    hierarchy.buildAddItemPlacement(legacy, { groupName: "G", subgroupName: "S1" }).sortOrder,
    3,
  );
  // Anchored at the document end: null appends naturally.
  const endHeading = hierarchy
    .buildDisplayRows(legacy)
    .find((r) => r.kind === "heading" && r.label === "S2");
  assert.equal(
    hierarchy.buildAddItemPlacement(legacy, endHeading.context).sortOrder,
    null,
  );
  assert.equal(hierarchy.buildAddItemPlacement(legacy).sortOrder, null);
});

test("buildAddItemPlacement: NaN sortOrders are ignored as legacy values instead of poisoning the result", () => {
  const items = [
    item("a", { groupName: "G", sortOrder: 1 }),
    item("b", { groupName: "G", sortOrder: Number.NaN }),
  ];
  // Anchored: finite block max is 1, nothing follows -> 2 (never NaN).
  const anchored = hierarchy.buildAddItemPlacement(items, {
    groupName: "G",
    anchorItemId: "a",
  });
  assert.equal(anchored.sortOrder, 2);
  // No context: inherits b's group, finite scope max is 1 -> 2.
  const inherited = hierarchy.buildAddItemPlacement(items);
  assert.equal(inherited.groupName, "G");
  assert.equal(inherited.sortOrder, 2);
});

test("buildAddItemPlacement: padded context labels are trimmed for both scope and result", () => {
  const items = [
    item("a", { groupName: "G", sortOrder: 1 }),
    item("b", { groupName: "H", sortOrder: 2 }),
  ];
  // Trimmed scope is [a]; tight gap -> reuse sort 1, and the returned
  // groupName is the trimmed label that will actually be stored.
  assert.deepEqual(hierarchy.buildAddItemPlacement(items, { groupName: "  G  " }), {
    groupName: "G",
    subgroupName: null,
    itemGroupName: null,
    sortOrder: 1,
  });
});

test("buildAddItemPlacement: mixed null-block + numeric document falls back to global max (characterized, Wave 2)", () => {
  // The G block has no numeric sortOrder while a later H item does. The
  // current fallback uses the document-wide max, so the placement value
  // would sort outside the G block. DataProvider only reindexes fully
  // legacy (all-null) documents, so a correct fix needs provider-side
  // reindexing (out of scope for this file). Locked here to make any
  // future behavior change a conscious decision.
  const mixed = [
    item("a", { groupName: "G" }),
    item("b", { groupName: "G" }),
    item("c", { groupName: "H", sortOrder: 5 }),
  ];
  const placement = hierarchy.buildAddItemPlacement(mixed, {
    groupName: "G",
    anchorItemId: "a",
  });
  assert.equal(placement.groupName, "G");
  assert.equal(placement.sortOrder, 6);
});

/* -------------------------------------------------------------------------- */
/*  lastContext                                                               */
/* -------------------------------------------------------------------------- */

test("lastContext: empty/flat/whitespace docs yield undefined; grouped docs yield the effective path", () => {
  assert.equal(hierarchy.lastContext([]), undefined);
  assert.equal(hierarchy.lastContext([item("a", { sortOrder: 1 })]), undefined);
  assert.equal(
    hierarchy.lastContext([item("a", { groupName: "   ", sortOrder: 1 })]),
    undefined,
  );
  assert.deepEqual(
    hierarchy.lastContext([item("p", { groupName: "G", itemGroupName: "IG", sortOrder: 1 })]),
    { groupName: "G", subgroupName: "IG", itemGroupName: null },
  );
  assert.deepEqual(
    hierarchy.lastContext([
      item("a", { groupName: "G", subgroupName: "S", itemGroupName: "IG", sortOrder: 1 }),
    ]),
    { groupName: "G", subgroupName: "S", itemGroupName: "IG" },
  );
});
