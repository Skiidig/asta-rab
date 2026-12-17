#!/usr/bin/env node
/**
 * Deterministic offline regression tests for core RAB modules:
 * `rab-calc.ts`, `ahsp.ts`, `rab-hierarchy.ts`, `rab-compare.ts`,
 * `volume-format.ts`, and PDF pagination/format helpers in `rab-pdf.ts`,
 * plus `NumberInput` parsing/validation behaviour.
 *
 * Run:
 *   node --test scripts/calc-core.test.mjs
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
const hierarchy = core.load("src/lib/rab-hierarchy.ts");
const rabCompare = core.load("src/lib/rab-compare.ts");
const volumeFormat = core.load("src/lib/volume-format.ts");
const rabPdf = core.load("src/lib/rab-pdf.ts");

/* -------------------------------------------------------------------------- */
/*  rab-calc.ts                                                               */
/* -------------------------------------------------------------------------- */

test("H3 regression: parseNumberInput handles multi-dot Indonesian thousands in dotAsDecimal mode", () => {
  // Pasting "1.500.000" into volume/coefficient must not become 1.5.
  assert.equal(rabCalc.parseNumberInput("1.500.000", { dotAsDecimal: true }), 1500000);
  assert.equal(rabCalc.parseNumberInput("12.345.678", { dotAsDecimal: true }), 12345678);
  assert.equal(rabCalc.parseNumberInput("1.500.000", { dotAsDecimal: false }), 1500000);

  // Single dot stays decimal for quantities: 12.345 is a valid volume.
  assert.equal(rabCalc.parseNumberInput("12.345", { dotAsDecimal: true }), 12.345);
  assert.equal(rabCalc.parseNumberInput("0.333333", { dotAsDecimal: true }), 0.333333);
  assert.equal(rabCalc.parseNumberInput("169.423201", { dotAsDecimal: true }), 169.423201);
  assert.equal(rabCalc.parseNumberInput("2,5", { dotAsDecimal: true }), 2.5);
  assert.equal(rabCalc.parseNumberInput("0.500", { dotAsDecimal: true }), 0.5);
  assert.equal(rabCalc.parseNumberInput("1.500", { dotAsDecimal: false }), 1500);
  assert.equal(rabCalc.parseNumberInput("Rp 1.000", {}), 1000);

  // Negative, lone separators, and non-numeric input are rejected.
  assert.equal(rabCalc.parseNumberInput("-5", { dotAsDecimal: true }), null);
  assert.equal(rabCalc.parseNumberInput("-", { dotAsDecimal: true }), null);
  assert.equal(rabCalc.parseNumberInput("-1.500.000", { dotAsDecimal: true }), null);
  assert.equal(rabCalc.parseNumberInput("", { dotAsDecimal: true }), null);
  assert.equal(rabCalc.parseNumberInput("abc", { dotAsDecimal: true }), null);
  assert.equal(rabCalc.parseNumberInput("1.2.3", { dotAsDecimal: true }), 1.23);
});

test("rab-calc: amounts sanitize invalid/negative values and totals stay consistent", () => {
  const items = [
    { volume: 2, unitPrice: 150000 },
    { volume: 0.5, unitPrice: 199999.5 },
    { volume: Number.NaN, unitPrice: 1000 },
    { volume: -3, unitPrice: 1000 },
    { volume: 1, unitPrice: Number.POSITIVE_INFINITY },
  ];

  assert.equal(rabCalc.sanitizeNumber(-5), 0);
  assert.equal(rabCalc.sanitizeNumber(Number.NaN), 0);
  assert.equal(rabCalc.sanitizeNumber(Number.POSITIVE_INFINITY), 0);
  assert.equal(rabCalc.sanitizeNumber(12.5), 12.5);

  assert.equal(rabCalc.calculateItemAmount(items[0]), 300000);
  assert.equal(rabCalc.calculateItemAmount(items[1]), 99999.75);
  assert.equal(rabCalc.calculateItemAmount(items[2]), 0);
  assert.equal(rabCalc.calculateItemAmount(items[3]), 0);
  assert.equal(rabCalc.calculateItemAmount(items[4]), 0);
  assert.equal(rabCalc.calculateRabTotal(items), 399999.75);

  assert.equal(rabCalc.countFilledItems([
    { description: "A", volume: 1, unitPrice: 1 },
    { description: "   ", volume: 1, unitPrice: 1 },
  ]), 1);

  assert.equal(rabCalc.formatNumberInput(1500.5), "1.500,5");
  assert.equal(rabCalc.formatNumberInput(Number.NaN), "");
});

test("H3 regression: NumberInput preserves negative sign and never turns invalid drafts into 0", () => {
  let currentHooks = null;
  const reactMock = {
    useState(initial) {
      assert.ok(currentHooks, "useState called outside render");
      const index = currentHooks.cursor++;
      if (!(index in currentHooks.slots)) currentHooks.slots[index] = initial;
      return [
        currentHooks.slots[index],
        (next) => {
          currentHooks.slots[index] =
            typeof next === "function" ? next(currentHooks.slots[index]) : next;
        },
      ];
    },
  };
  const { NumberInput } = createLoader({ react: reactMock }).load(
    "src/components/rab/editor/number-input.tsx",
  );

  function mount(initialProps) {
    const slots = [];
    const changes = [];
    const props = {
      ...initialProps,
      onChange: (value) => changes.push(value),
    };
    const render = () => {
      currentHooks = { slots, cursor: 0 };
      return NumberInput(props);
    };
    let element = render();
    return {
      changes,
      focus: () => {
        element.props.onFocus?.();
        element = render();
        return element;
      },
      change: (raw) => {
        element.props.onChange({ target: { value: raw } });
        element = render();
        return element;
      },
      blur: () => {
        element.props.onBlur?.();
        element = render();
        return element;
      },
      get element() {
        return element;
      },
    };
  }

  // Typing "-5" while stored value is 5 must keep the minus sign and NOT
  // call onChange with null/0 or flip to positive 5.
  const negative = mount({
    value: 5,
    onChange: () => {},
    ariaLabel: "Harga",
  });
  let input = negative.focus();
  assert.equal(input.props.value, "5");
  input = negative.change("-5");
  assert.equal(input.props.value, "-5");
  assert.deepEqual(negative.changes, []);

  // Lone minus sign is also preserved without clobbering the stored value.
  const loneMinus = mount({
    value: 5,
    onChange: () => {},
    ariaLabel: "Harga",
  });
  loneMinus.focus();
  input = loneMinus.change("-");
  assert.equal(input.props.value, "-");
  assert.deepEqual(loneMinus.changes, []);

  // Non-empty invalid draft ("1,2,3") is rejected without onChange(null).
  const invalid = mount({
    value: 5,
    onChange: () => {},
    ariaLabel: "Volume",
    dotAsDecimal: true,
  });
  invalid.focus();
  input = invalid.change("1,2,3");
  assert.equal(input.props.value, "1,2,3");
  assert.deepEqual(invalid.changes, []);

  // Only genuinely clearing the input reports null (parent maps to 0).
  const cleared = mount({
    value: 5,
    onChange: () => {},
    ariaLabel: "Harga",
  });
  cleared.focus();
  cleared.change("");
  assert.deepEqual(cleared.changes, [null]);

  // Valid input still emits parsed values, including multi-dot thousands.
  const valid = mount({
    value: 1,
    onChange: () => {},
    ariaLabel: "Volume",
    dotAsDecimal: true,
  });
  valid.focus();
  valid.change("1.500.000");
  assert.deepEqual(valid.changes, [1500000]);

  const same = mount({
    value: 5,
    onChange: () => {},
    ariaLabel: "Harga",
  });
  same.focus();
  same.change("5");
  assert.deepEqual(same.changes, []);
});

/* -------------------------------------------------------------------------- */
/*  ahsp.ts                                                                   */
/* -------------------------------------------------------------------------- */

test("ahsp: exact integer arithmetic rounds component costs to cents", () => {
  // 0.1 × 3 must be exactly 0.30, not 0.30000000000000004.
  assert.equal(ahsp.componentCost(0.1, 3), 0.3);
  assert.equal(ahsp.componentCostCents(0.1, 3), 30n);
  assert.equal(ahsp.componentCost(0.5, 1999.99), 1000);
  assert.equal(ahsp.componentCost(1.5, 1000), 1500);
  assert.equal(ahsp.coefficientToMicro(1.5), 1500000n);
  assert.equal(ahsp.priceToCents(12.34), 1234n);
  assert.equal(ahsp.componentCost(-5, 1000), 0);

  const components = [
    { coefficient: 1, unitPrice: 100000 },
    { coefficient: 0.333333, unitPrice: 150000 },
    { coefficient: 2, unitPrice: 25000.5 },
  ];
  const expected =
    ahsp.componentCostCents(components[0].coefficient, components[0].unitPrice) +
    ahsp.componentCostCents(components[1].coefficient, components[1].unitPrice) +
    ahsp.componentCostCents(components[2].coefficient, components[2].unitPrice);
  assert.equal(ahsp.totalCostCents(components), expected);
  assert.equal(ahsp.totalCost(components), Number(expected) / 100);

  const grouped = ahsp.groupComponents([
    { ...components[0], resourceCategory: "Material" },
    { ...components[1], resourceCategory: "Tenaga kerja" },
    { ...components[2], resourceCategory: "Material" },
  ]);
  assert.deepEqual(grouped.map((group) => group.category), ["Material", "Tenaga kerja"]);
  assert.equal(grouped[0].components.length, 2);
});

test("M7 regression: extreme AHSP values clamp safely without BigInt RangeError", () => {
  assert.equal(ahsp.MAX_AHSP_COEFFICIENT, 999_999_999_999);
  assert.equal(ahsp.MAX_AHSP_UNIT_PRICE, 99_999_999_999_999);
  assert.equal(ahsp.clampCoefficient(-2), 0);
  assert.equal(ahsp.clampCoefficient(Number.POSITIVE_INFINITY), 0);
  assert.equal(ahsp.clampCoefficient(1e20), ahsp.MAX_AHSP_COEFFICIENT);
  assert.equal(ahsp.clampUnitPrice(1e20), ahsp.MAX_AHSP_UNIT_PRICE);

  // Should not throw RangeError from BigInt conversion on extreme numbers.
  assert.equal(ahsp.coefficientToMicro(Number.MAX_VALUE), 999_999_999_999n * 1_000_000n);
  assert.equal(ahsp.priceToCents(Number.MAX_VALUE), 99_999_999_999_999n * 100n);
  assert.equal(ahsp.coefficientToMicro(Number.POSITIVE_INFINITY), 0n);
  assert.equal(ahsp.priceToCents(Number.NaN), 0n);

  const huge = ahsp.componentCost(Number.MAX_VALUE, Number.MAX_VALUE);
  assert.equal(Number.isFinite(huge), true);
  assert.ok(huge > 0);
});

/* -------------------------------------------------------------------------- */
/*  rab-hierarchy.ts                                                          */
/* -------------------------------------------------------------------------- */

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

test("rab-hierarchy: buildDisplayRows derives headings, subtotals, and grand totals", () => {
  const items = [
    item("a", { groupName: "G", subgroupName: "S", volume: 2, unitPrice: 1000, sortOrder: 1 }),
    item("b", { groupName: "G", subgroupName: "S", sortOrder: 2 }),
    item("c", { groupName: "H", sortOrder: 3 }),
  ];

  const rows = hierarchy.buildDisplayRows(items);
  assert.deepEqual(
    rows.map((row) => {
      if (row.kind === "heading") return `H:${row.depth}:${row.label}`;
      if (row.kind === "item") return `I:${row.number}:${row.item.id}`;
      return `S:${row.depth}:${row.label}:${row.amount}`;
    }),
    [
      "H:0:G",
      "H:1:S",
      "I:1:a",
      "I:2:b",
      "S:1:Subtotal S:3000",
      "S:0:Total G:3000",
      "H:0:H",
      "I:3:c",
      "S:0:Total H:1000",
    ],
  );

  const summary = hierarchy.summarizeGroups(items);
  assert.deepEqual(
    summary.rows.map((row) => [row.label, row.itemCount, row.amount]),
    [["G", 2, 3000], ["H", 1, 1000]],
  );
  assert.equal(summary.itemCount, 3);
  assert.equal(summary.total, 4000);

  // Legacy flat document stays flat without synthetic headings/subtotals.
  const flat = hierarchy.buildDisplayRows([item("x"), item("y")]);
  assert.deepEqual(flat.map((row) => row.kind), ["item", "item"]);
});

test("H5 regression: group -> item_group without subgroup is promoted consistently", () => {
  const items = [
    item("a", { groupName: "G", itemGroupName: "IG", sortOrder: 1 }),
    item("b", { groupName: "G", itemGroupName: "IG", sortOrder: 2 }),
  ];

  const path = hierarchy.effectiveHierarchyPath(items[0]);
  assert.deepEqual(path, { groupName: "G", subgroupName: "IG", itemGroupName: null });
  assert.equal(hierarchy.hierarchyIndent(items[0]), 2);

  const rows = hierarchy.buildDisplayRows(items);
  assert.deepEqual(
    rows.map((row) => ({
      kind: row.kind,
      depth: row.kind === "heading" || row.kind === "subtotal" ? row.depth : undefined,
      label: row.kind === "heading" || row.kind === "subtotal" ? row.label : undefined,
    })),
    [
      { kind: "heading", depth: 0, label: "G" },
      { kind: "heading", depth: 1, label: "IG" },
      { kind: "item", depth: undefined, label: undefined },
      { kind: "item", depth: undefined, label: undefined },
      { kind: "subtotal", depth: 1, label: "Subtotal IG" },
      { kind: "subtotal", depth: 0, label: "Total G" },
    ],
  );

  // Item with full 3-level hierarchy keeps indent 3.
  assert.equal(
    hierarchy.hierarchyIndent(item("x", { groupName: "G", subgroupName: "S", itemGroupName: "IG" })),
    3,
  );
  assert.equal(hierarchy.hierarchyIndent(item("x", { groupName: "G", subgroupName: "S" })), 2);
  assert.equal(hierarchy.hierarchyIndent(item("x", { groupName: "G" })), 1);
  assert.equal(hierarchy.hierarchyIndent(item("x")), 0);
});

test("M8 regression: repeated headings carry anchorItemId and insert into the clicked contiguous block", () => {
  const items = [
    item("a", { groupName: "G", sortOrder: 1 }),
    item("b", { groupName: "G", sortOrder: 2 }),
    item("h", { groupName: "H", sortOrder: 3 }),
    item("c", { groupName: "G", sortOrder: 4 }),
    item("d", { groupName: "G", sortOrder: 5 }),
  ];

  const rows = hierarchy.buildDisplayRows(items);
  const headings = rows.filter((row) => row.kind === "heading");
  assert.deepEqual(headings.map((heading) => heading.context.anchorItemId), ["a", "h", "c"]);

  const firstGroup = headings[0].context;
  const placement = hierarchy.buildAddItemPlacement(items, firstGroup);
  assert.equal(placement.groupName, "G");
  assert.equal(placement.sortOrder, 2);

  const added = item("new", { ...placement });
  const ordered = hierarchy.sortWorkItems([...items, added]);
  assert.deepEqual(ordered.map((entry) => entry.id), ["a", "b", "new", "h", "c", "d"]);

  const lastGroup = headings[2].context;
  const lastPlacement = hierarchy.buildAddItemPlacement(items, lastGroup);
  assert.equal(lastPlacement.groupName, "G");
  assert.equal(lastPlacement.sortOrder, 6);
});

test("M8 regression: anchor scope preserves subgroup/item_group labels on repeated groups", () => {
  const items = [
    item("a", { groupName: "G", subgroupName: "S1", sortOrder: 1 }),
    item("b", { groupName: "G", subgroupName: "S1", sortOrder: 2 }),
    item("c", { groupName: "G", subgroupName: "S2", sortOrder: 3 }),
    item("h", { groupName: "H", sortOrder: 4 }),
    item("d", { groupName: "G", subgroupName: "S1", sortOrder: 5 }),
  ];

  const headings = hierarchy
    .buildDisplayRows(items)
    .filter((row) => row.kind === "heading");
  const firstSubgroup = headings.find(
    (heading) => heading.depth === 1 && heading.label === "S1",
  );
  assert.ok(firstSubgroup);
  assert.equal(firstSubgroup.context.anchorItemId, "a");

  const placement = hierarchy.buildAddItemPlacement(items, firstSubgroup.context);
  assert.deepEqual(
    {
      groupName: placement.groupName,
      subgroupName: placement.subgroupName,
      itemGroupName: placement.itemGroupName,
    },
    { groupName: "G", subgroupName: "S1", itemGroupName: null },
  );
  // Inserted after b (sort 2), before c (sort 3) — not after second G block.
  assert.equal(placement.sortOrder, 2);
  const ordered = hierarchy.sortWorkItems([...items, item("new", placement)]);
  assert.deepEqual(ordered.map((entry) => entry.id), ["a", "b", "new", "c", "h", "d"]);

  // buildGroupPlacementOptions locks repeated labels to their own anchor.
  const options = hierarchy.buildGroupPlacementOptions(items);
  assert.deepEqual(options.map((option) => option.context.anchorItemId), ["a", "h", "d"]);
  assert.equal(options[0].label, "G (kemunculan 1)");
});

test("M8 regression: legacy document without sortOrder returns a rank for middle insertion and null at the end", () => {
  const legacy = [
    item("a", { groupName: "G", subgroupName: "S1" }),
    item("b", { groupName: "G", subgroupName: "S1" }),
    item("c", { groupName: "G", subgroupName: "S2" }),
    item("h", { groupName: "H" }),
  ];

  const headingS1 = hierarchy
    .buildDisplayRows(legacy)
    .find((row) => row.kind === "heading" && row.depth === 1 && row.label === "S1");
  assert.ok(headingS1);

  // Middle insertion: rank 3 initializes sequential sortOrder in DataProvider
  // (a=1, b=2, new=3, c=4, h=5).
  const middle = hierarchy.buildAddItemPlacement(legacy, headingS1.context);
  assert.equal(middle.sortOrder, 3);
  assert.equal(middle.subgroupName, "S1");

  // End-of-document insertion keeps null (appends naturally).
  const headingH = hierarchy
    .buildDisplayRows(legacy)
    .find((row) => row.kind === "heading" && row.label === "H");
  assert.equal(hierarchy.buildAddItemPlacement(legacy, headingH.context).sortOrder, null);
  assert.equal(hierarchy.buildAddItemPlacement(legacy).sortOrder, null);

  // Legacy promotion context also resolves consistently.
  const promotedLegacy = [item("p", { groupName: "G", itemGroupName: "IG" })];
  const promotedHeading = hierarchy
    .buildDisplayRows(promotedLegacy)
    .find((row) => row.kind === "heading" && row.depth === 1);
  assert.equal(promotedHeading.label, "IG");
  assert.equal(
    hierarchy.buildAddItemPlacement(promotedLegacy, promotedHeading.context).subgroupName,
    "IG",
  );
});

test("Batch 6A: planCreateGroupWithItem validates, normalizes, and places new groups deterministically", () => {
  assert.throws(
    () => hierarchy.planCreateGroupWithItem([], { groupName: "   " }),
    /wajib diisi/,
  );

  // Normalisasi + promosi itemGroupName tanpa subgroupName.
  assert.deepEqual(
    hierarchy.planCreateGroupWithItem([], {
      groupName: "  Pondasi ",
      itemGroupName: "  Beton ",
    }),
    {
      groupName: "Pondasi",
      subgroupName: "Beton",
      itemGroupName: null,
      sortOrder: 1,
      sortOrderUpdates: [],
    },
  );
  assert.equal(
    hierarchy.planCreateGroupWithItem([], {
      groupName: "G",
      subgroupName: "   ",
      itemGroupName: "IG",
    }).subgroupName,
    "IG",
  );

  // GROUP baru di akhir dokumen: maxSort + 1, null untuk legacy, 1 untuk kosong.
  const numeric = [
    item("a", { groupName: "G", sortOrder: 10 }),
    item("b", { groupName: "G", sortOrder: 20 }),
  ];
  assert.deepEqual(
    hierarchy.planCreateGroupWithItem(numeric, { groupName: "Baru" }),
    {
      groupName: "Baru",
      subgroupName: null,
      itemGroupName: null,
      sortOrder: 21,
      sortOrderUpdates: [],
    },
  );
  const legacyTop = [item("a", { groupName: "G" })];
  assert.equal(
    hierarchy.planCreateGroupWithItem(legacyTop, { groupName: "Baru" })
      .sortOrder,
    null,
  );

  // Legacy sisip di tengah: inisialisasi berurutan 1..n dengan celah di rank baru.
  const legacy = [
    item("a", { groupName: "G" }),
    item("b", { groupName: "G" }),
    item("h", { groupName: "H" }),
  ];
  const legacyPlan = hierarchy.planCreateGroupWithItem(legacy, {
    groupName: "G",
    subgroupName: "S2",
    anchorItemId: "a",
  });
  assert.equal(legacyPlan.sortOrder, 3);
  assert.deepEqual(legacyPlan.sortOrderUpdates, [
    { id: "a", sortOrder: 1 },
    { id: "b", sortOrder: 2 },
    { id: "h", sortOrder: 4 },
  ]);
  const reindexedLegacy = legacy.map((entry) => {
    const update = legacyPlan.sortOrderUpdates.find(
      (candidate) => candidate.id === entry.id,
    );
    return update ? { ...entry, sortOrder: update.sortOrder } : entry;
  });
  assert.deepEqual(
    hierarchy
      .sortWorkItems([
        ...reindexedLegacy,
        item("new", {
          groupName: legacyPlan.groupName,
          subgroupName: legacyPlan.subgroupName,
          itemGroupName: legacyPlan.itemGroupName,
          sortOrder: legacyPlan.sortOrder,
        }),
      ])
      .map((entry) => entry.id),
    ["a", "b", "new", "h"],
  );

  // Legacy di ujung dokumen: null, tanpa update batch.
  const legacyEnd = [item("h", { groupName: "H" }), item("a", { groupName: "G" })];
  const legacyEndPlan = hierarchy.planCreateGroupWithItem(legacyEnd, {
    groupName: "G",
    subgroupName: "S",
    anchorItemId: "a",
  });
  assert.equal(legacyEndPlan.sortOrder, null);
  assert.deepEqual(legacyEndPlan.sortOrderUpdates, []);

  // Numeric dengan celah: sortOrder mengisi celah setelah blok induk.
  const gap = [
    item("a", { groupName: "G", sortOrder: 1 }),
    item("b", { groupName: "G", sortOrder: 5 }),
    item("h", { groupName: "H", sortOrder: 10 }),
  ];
  const gapPlan = hierarchy.planCreateGroupWithItem(gap, {
    groupName: "G",
    subgroupName: "S",
    anchorItemId: "a",
  });
  assert.equal(gapPlan.sortOrder, 6);
  assert.deepEqual(gapPlan.sortOrderUpdates, []);

  // Numeric rapat: nilai sama dengan item terakhir blok (stabil setelahnya).
  const tight = [
    item("a", { groupName: "G", sortOrder: 1 }),
    item("b", { groupName: "G", sortOrder: 2 }),
    item("h", { groupName: "H", sortOrder: 3 }),
  ];
  const tightPlan = hierarchy.planCreateGroupWithItem(tight, {
    groupName: "G",
    subgroupName: "S",
    anchorItemId: "a",
  });
  assert.equal(tightPlan.sortOrder, 2);
  assert.deepEqual(
    hierarchy
      .sortWorkItems([
        ...tight,
        item("new", { sortOrder: tightPlan.sortOrder }),
      ])
      .map((entry) => entry.id),
    ["a", "b", "new", "h"],
  );

  // Anchor mengunci blok GROUP berulang.
  const repeated = [
    item("a", { groupName: "G", sortOrder: 1 }),
    item("h", { groupName: "H", sortOrder: 2 }),
    item("c", { groupName: "G", sortOrder: 3 }),
    item("d", { groupName: "G", sortOrder: 4 }),
  ];
  const anchored = hierarchy.planCreateGroupWithItem(repeated, {
    groupName: "G",
    subgroupName: "S",
    anchorItemId: "a",
  });
  assert.equal(anchored.sortOrder, 1);
  assert.deepEqual(
    hierarchy
      .sortWorkItems([...repeated, item("new", { sortOrder: anchored.sortOrder })])
      .map((entry) => entry.id),
    ["a", "new", "h", "c", "d"],
  );

  // ITEM GROUP baru di dalam SUBGROUP yang sudah ada.
  const nested = hierarchy.planCreateGroupWithItem(
    [
      item("a", { groupName: "G", subgroupName: "S1", sortOrder: 1 }),
      item("h", { groupName: "H", sortOrder: 2 }),
    ],
    {
      groupName: "G",
      subgroupName: "S1",
      itemGroupName: "IG",
      anchorItemId: "a",
    },
  );
  assert.equal(nested.itemGroupName, "IG");
  assert.equal(nested.sortOrder, 1);

  assert.throws(
    () =>
      hierarchy.planCreateGroupWithItem(numeric, {
        groupName: "G",
        subgroupName: "S",
        anchorItemId: "tidak-ada",
      }),
    /tidak lagi tersedia/,
  );
});

test("Batch 6A: planRenameGroup targets only the anchored heading occurrence and handles promoted labels", () => {
  const items = [
    item("a", { groupName: "G", sortOrder: 1 }),
    item("b", { groupName: "G", subgroupName: "S1", sortOrder: 2 }),
    item("c", { groupName: "H", sortOrder: 3 }),
    item("d", { groupName: "G", subgroupName: "S1", sortOrder: 4 }),
  ];

  // GROUP berulang: anchor a hanya mengubah blok pertama (a,b).
  assert.deepEqual(
    hierarchy.planRenameGroup(
      items,
      { level: "group", groupName: "G" },
      "  G Baru ",
      "a",
    ),
    [
      { id: "a", patch: { groupName: "G Baru" } },
      { id: "b", patch: { groupName: "G Baru" } },
    ],
  );

  // Anchor d hanya mengubah blok kedua (d).
  assert.deepEqual(
    hierarchy.planRenameGroup(
      items,
      { level: "group", groupName: "G" },
      "G2",
      "d",
    ),
    [{ id: "d", patch: { groupName: "G2" } }],
  );

  // Tanpa anchor: hanya blok kontigu pertama yang diubah.
  assert.deepEqual(
    hierarchy.planRenameGroup(items, { level: "group", groupName: "G" }, "G3"),
    [
      { id: "a", patch: { groupName: "G3" } },
      { id: "b", patch: { groupName: "G3" } },
    ],
  );

  // SUBGROUP berulang di blok GROUP terpisah.
  const repeatedSubgroups = [
    item("a", { groupName: "G", subgroupName: "S1", sortOrder: 1 }),
    item("x", { groupName: "G", subgroupName: "S2", sortOrder: 2 }),
    item("b", { groupName: "G", subgroupName: "S1", sortOrder: 3 }),
  ];
  assert.deepEqual(
    hierarchy.planRenameGroup(
      repeatedSubgroups,
      { level: "subgroup", groupName: "G", subgroupName: "S1" },
      "S1 Baru",
      "b",
    ),
    [{ id: "b", patch: { subgroupName: "S1 Baru" } }],
  );

  // Item dengan itemGroupName dipromosikan: rename SUBGROUP mem-patch itemGroupName.
  const promoted = [
    item("p1", { groupName: "G", itemGroupName: "IG", sortOrder: 1 }),
    item("p2", { groupName: "G", itemGroupName: "IG", sortOrder: 2 }),
  ];
  assert.deepEqual(
    hierarchy.planRenameGroup(
      promoted,
      { level: "subgroup", groupName: "G", subgroupName: "IG" },
      "IG Baru",
    ),
    [
      { id: "p1", patch: { itemGroupName: "IG Baru" } },
      { id: "p2", patch: { itemGroupName: "IG Baru" } },
    ],
  );
  const patchedPromoted = promoted.map((entry) => ({
    ...entry,
    itemGroupName: "IG Baru",
  }));
  assert.deepEqual(hierarchy.effectiveHierarchyPath(patchedPromoted[0]), {
    groupName: "G",
    subgroupName: "IG Baru",
    itemGroupName: null,
  });

  // Rename ITEM GROUP.
  const itemGroups = [
    item("x", { groupName: "G", subgroupName: "S1", itemGroupName: "IG1", sortOrder: 1 }),
    item("y", { groupName: "G", subgroupName: "S1", itemGroupName: "IG2", sortOrder: 2 }),
  ];
  assert.deepEqual(
    hierarchy.planRenameGroup(
      itemGroups,
      {
        level: "item_group",
        groupName: "G",
        subgroupName: "S1",
        itemGroupName: "IG1",
      },
      "IG Baru",
    ),
    [{ id: "x", patch: { itemGroupName: "IG Baru" } }],
  );

  // No-op, validasi kosong, dan anchor hilang.
  assert.deepEqual(
    hierarchy.planRenameGroup(
      items,
      { level: "group", groupName: "G" },
      " G ",
      "a",
    ),
    [],
  );
  assert.throws(
    () =>
      hierarchy.planRenameGroup(
        items,
        { level: "group", groupName: "G" },
        "   ",
      ),
    /wajib diisi/,
  );
  assert.throws(
    () =>
      hierarchy.planRenameGroup(
        items,
        { level: "group", groupName: "G" },
        "G2",
        "tidak-ada",
      ),
    /tidak ditemukan/,
  );
});

test("Batch 6A: planMoveItemToGroup reindexes sequentially, locks anchored blocks, and supports ungrouped", () => {
  const items = [
    item("a", { groupName: "G", sortOrder: 1 }),
    item("b", { groupName: "G", sortOrder: 2 }),
    item("c", { groupName: "H", sortOrder: 3 }),
    item("d", { groupName: "H", sortOrder: 4 }),
  ];

  // Pindah ke akhir blok H: seluruh item diurutkan ulang 1..4.
  assert.deepEqual(
    hierarchy.planMoveItemToGroup(items, "a", { groupName: "H" }),
    [
      { id: "b", patch: { sortOrder: 1 } },
      { id: "c", patch: { sortOrder: 2 } },
      { id: "d", patch: { sortOrder: 3 } },
      {
        id: "a",
        patch: {
          groupName: "H",
          subgroupName: null,
          itemGroupName: null,
          sortOrder: 4,
        },
      },
    ],
  );

  // Pindah ke ungrouped (tanpa blok ungrouped yang ada -> akhir dokumen).
  assert.deepEqual(
    hierarchy.planMoveItemToGroup(items, "c", {
      groupName: null,
      subgroupName: null,
      itemGroupName: null,
    }),
    [
      { id: "d", patch: { sortOrder: 3 } },
      {
        id: "c",
        patch: {
          groupName: null,
          subgroupName: null,
          itemGroupName: null,
          sortOrder: 4,
        },
      },
    ],
  );

  // Pindah ke blok ungrouped yang sudah ada: label dibersihkan; sortOrder tetap.
  const withUngrouped = [
    item("a", { groupName: "G", sortOrder: 1 }),
    item("u", { sortOrder: 2 }),
    item("b", { groupName: "G", sortOrder: 3 }),
  ];
  assert.deepEqual(
    hierarchy.planMoveItemToGroup(withUngrouped, "b", {
      groupName: null,
      subgroupName: null,
      itemGroupName: null,
    }),
    [
      {
        id: "b",
        patch: { groupName: null, subgroupName: null, itemGroupName: null },
      },
    ],
  );

  // Anchor mengunci blok GROUP berulang.
  const repeated = [
    item("a", { groupName: "G", sortOrder: 1 }),
    item("x", { groupName: "H", sortOrder: 2 }),
    item("b", { groupName: "G", sortOrder: 3 }),
    item("c", { groupName: "G", sortOrder: 4 }),
    item("h", { groupName: "H", sortOrder: 5 }),
  ];
  assert.deepEqual(
    hierarchy.planMoveItemToGroup(repeated, "h", {
      groupName: "G",
      anchorItemId: "a",
    }),
    [
      {
        id: "h",
        patch: {
          groupName: "G",
          subgroupName: null,
          itemGroupName: null,
          sortOrder: 2,
        },
      },
      { id: "x", patch: { sortOrder: 3 } },
      { id: "b", patch: { sortOrder: 4 } },
      { id: "c", patch: { sortOrder: 5 } },
    ],
  );

  // Target dengan itemGroupName tanpa subgroupName dipromosikan ke subgroupName.
  assert.deepEqual(
    hierarchy.planMoveItemToGroup(
      [
        item("a", { groupName: "G", sortOrder: 1 }),
        item("b", { groupName: "H", sortOrder: 2 }),
      ],
      "b",
      { groupName: "G", itemGroupName: "IG" },
    ),
    [
      {
        id: "b",
        patch: { groupName: "G", subgroupName: "IG", itemGroupName: null },
      },
    ],
  );

  // Dokumen legacy tanpa sortOrder tetap diinisialisasi 1..n.
  const legacy = [
    item("a", { groupName: "G" }),
    item("b", { groupName: "G" }),
    item("c", { groupName: "H" }),
  ];
  assert.deepEqual(
    hierarchy.planMoveItemToGroup(legacy, "c", { groupName: "G" }),
    [
      { id: "a", patch: { sortOrder: 1 } },
      { id: "b", patch: { sortOrder: 2 } },
      {
        id: "c",
        patch: {
          groupName: "G",
          subgroupName: null,
          itemGroupName: null,
          sortOrder: 3,
        },
      },
    ],
  );

  // No-op: sudah berada di jalur target sebagai item terakhir; item hilang -> [].
  const grouped = [
    item("a", { groupName: "G", sortOrder: 1 }),
    item("b", { groupName: "G", sortOrder: 2 }),
  ];
  assert.deepEqual(
    hierarchy.planMoveItemToGroup(grouped, "b", { groupName: "G" }),
    [],
  );
  assert.deepEqual(
    hierarchy.planMoveItemToGroup(grouped, "missing", { groupName: "G" }),
    [],
  );

  assert.throws(
    () =>
      hierarchy.planMoveItemToGroup(grouped, "a", {
        groupName: "G",
        anchorItemId: "missing",
      }),
    /tidak lagi tersedia/,
  );
});

test("Batch 6A: planReorderItem swaps neighbors inside the same block and initializes legacy sortOrder", () => {
  const items = [
    item("a", { groupName: "G", sortOrder: 1 }),
    item("b", { groupName: "G", sortOrder: 2 }),
    item("c", { groupName: "H", sortOrder: 3 }),
    item("d", { groupName: "H", sortOrder: 4 }),
  ];

  assert.deepEqual(hierarchy.planReorderItem(items, "b", "up"), [
    { id: "b", sortOrder: 1 },
    { id: "a", sortOrder: 2 },
  ]);
  assert.deepEqual(hierarchy.planReorderItem(items, "a", "up"), []);
  // b adalah item terakhir blok G; c berada di blok H.
  assert.deepEqual(hierarchy.planReorderItem(items, "b", "down"), []);
  assert.deepEqual(hierarchy.planReorderItem(items, "c", "down"), [
    { id: "d", sortOrder: 3 },
    { id: "c", sortOrder: 4 },
  ]);
  assert.deepEqual(hierarchy.planReorderItem(items, "missing", "up"), []);

  // Blok berbeda SUBGROUP tidak boleh bertukar.
  const subgroups = [
    item("a", { groupName: "G", subgroupName: "S1", sortOrder: 1 }),
    item("b", { groupName: "G", subgroupName: "S1", sortOrder: 2 }),
    item("c", { groupName: "G", subgroupName: "S2", sortOrder: 3 }),
  ];
  assert.deepEqual(hierarchy.planReorderItem(subgroups, "c", "up"), []);

  // Dokumen legacy (sortOrder null): inisialisasi 1..n setelah swap.
  const legacy = [
    item("a", { groupName: "G" }),
    item("b", { groupName: "G" }),
    item("c", { groupName: "G" }),
  ];
  assert.deepEqual(hierarchy.planReorderItem(legacy, "c", "up"), [
    { id: "a", sortOrder: 1 },
    { id: "c", sortOrder: 2 },
    { id: "b", sortOrder: 3 },
  ]);

  // Satu item null di dokumen memicu inisialisasi berurutan seluruh dokumen.
  const mixed = [
    item("a", { groupName: "G", sortOrder: 1 }),
    item("b", { groupName: "G", sortOrder: 2 }),
    item("c", { groupName: "H" }),
  ];
  assert.deepEqual(hierarchy.planReorderItem(mixed, "b", "up"), [
    { id: "b", sortOrder: 1 },
    { id: "a", sortOrder: 2 },
    { id: "c", sortOrder: 3 },
  ]);

  // sortOrder kembar pada tetangga yang ditukar: reindex deterministik,
  // hanya item yang nilainya benar-benar berubah yang dikembalikan.
  const duplicate = [
    item("a", { groupName: "G", sortOrder: 1 }),
    item("b", { groupName: "G", sortOrder: 1 }),
  ];
  assert.deepEqual(hierarchy.planReorderItem(duplicate, "b", "up"), [
    { id: "a", sortOrder: 2 },
  ]);
});

/* -------------------------------------------------------------------------- */
/*  rab-compare.ts                                                            */
/* -------------------------------------------------------------------------- */

test("rab-compare: matching, unmatched groups, ambiguity, percentages, and reconciliation", () => {
  const baseline = {
    rows: [
      { key: "g0", label: "Pondasi", itemCount: 2, amount: 1000 },
      { key: "g1", label: "Struktur", itemCount: 1, amount: 500 },
      { key: "g2", label: "Unik Acuan", itemCount: 1, amount: 200 },
      { key: "g3", label: "Ganda", itemCount: 1, amount: 100 },
      { key: "g4", label: "Ganda", itemCount: 1, amount: 150 },
    ],
    itemCount: 6,
    total: 1950,
  };
  const comparison = {
    rows: [
      { key: "g0", label: "Pondasi", itemCount: 3, amount: 1200 },
      { key: "g1", label: "Struktur", itemCount: 1, amount: 400 },
      { key: "g2", label: "Unik Pembanding", itemCount: 2, amount: 300 },
      { key: "g3", label: "Ganda", itemCount: 1, amount: 200 },
      { key: "g4", label: "Ganda", itemCount: 1, amount: 250 },
    ],
    itemCount: 8,
    total: 2350,
  };

  const result = rabCompare.compareGroupSummaries(baseline, comparison);
  assert.equal(result.difference, 400);
  assert.equal(result.itemDelta, 2);
  assert.equal(result.direction, "up");
  assert.equal(result.percent, 400 / 1950 * 100);

  const byLabel = (label) => result.rows.filter((row) => row.label === label);

  const pondasi = byLabel("Pondasi")[0];
  assert.equal(pondasi.status, "matched");
  assert.equal(pondasi.difference, 200);
  assert.equal(pondasi.baselineItems, 2);
  assert.equal(pondasi.comparisonItems, 3);
  assert.equal(pondasi.percent, 20);

  const struktur = byLabel("Struktur")[0];
  assert.equal(struktur.direction, undefined);
  assert.equal(struktur.difference, -100);
  assert.equal(struktur.percent, -20);

  assert.equal(byLabel("Unik Acuan")[0].status, "baseline_only");
  assert.equal(byLabel("Unik Acuan")[0].comparison, null);
  assert.equal(byLabel("Unik Acuan")[0].difference, -200);
  // Acuan ada (200) menuju 0 → -100%; persentase null hanya untuk acuan nol.
  assert.equal(byLabel("Unik Acuan")[0].percent, -100);

  assert.equal(byLabel("Unik Pembanding")[0].status, "comparison_only");
  assert.equal(byLabel("Unik Pembanding")[0].baseline, null);
  assert.equal(byLabel("Unik Pembanding")[0].difference, 300);
  assert.equal(byLabel("Unik Pembanding")[0].percent, null);

  const ganda = byLabel("Ganda");
  assert.equal(ganda.length, 4);
  assert.ok(ganda.every((row) => row.status === "unpaired"));
  assert.ok(ganda.every((row) => row.comparison === null || row.baseline === null));

  // Row differences always reconcile with grand total difference.
  const sumDifference = result.rows.reduce((sum, row) => sum + row.difference, 0);
  assert.equal(sumDifference, result.difference);

  // Direction tolerance uses half a cent.
  const tiny = rabCompare.compareGroupSummaries(
    { rows: [], itemCount: 0, total: 100 },
    { rows: [], itemCount: 0, total: 100.004 },
  );
  assert.equal(tiny.direction, "same");

  // Zero baseline yields null percentage unless both sides are zero.
  const bothZero = rabCompare.compareGroupSummaries(
    { rows: [], itemCount: 0, total: 0 },
    { rows: [], itemCount: 0, total: 0 },
  );
  assert.equal(bothZero.percent, 0);
  const zeroBaseline = rabCompare.compareGroupSummaries(
    { rows: [], itemCount: 0, total: 0 },
    { rows: [], itemCount: 0, total: 50 },
  );
  assert.equal(zeroBaseline.percent, null);
});

/* -------------------------------------------------------------------------- */
/*  volume-format.ts                                                          */
/* -------------------------------------------------------------------------- */

test("volume-format: display matches amount and editing preserves full precision", () => {
  assert.equal(volumeFormat.formatVolumeForDisplay(15, 1000, 15000), "15");
  assert.equal(
    volumeFormat.formatVolumeForDisplay(0.9375, 1_000_000, 937_500),
    "0,9375",
  );
  assert.equal(
    volumeFormat.formatVolumeForDisplay(312.0625, 21_000, 312.0625 * 21_000),
    "312,0625",
  );
  assert.equal(
    volumeFormat.formatVolumeForDisplay(2.7916000000000007, 1000, 2791.6),
    "2,7916",
  );
  assert.equal(volumeFormat.formatVolumeForDisplay(Number.NaN, 1000, 0), "0");
  assert.equal(volumeFormat.cleanNumber(2.7916000000000007), 2.7916);

  assert.equal(volumeFormat.formatNumberForEditing(1000), "1.000");
  assert.equal(volumeFormat.formatNumberForEditing(2.5), "2,5");
  assert.equal(volumeFormat.formatNumberForEditing(Number.NaN), "0");

  assert.equal(volumeFormat.formatQuantityForEditing(1500), "1500");
  assert.equal(volumeFormat.formatQuantityForEditing(12.345), "12.345");
  assert.equal(volumeFormat.formatQuantityForEditing(169.42320105820107), "169.42320105820107");
  assert.equal(volumeFormat.formatQuantityForEditing(Number.POSITIVE_INFINITY), "0");
});

/* -------------------------------------------------------------------------- */
/*  rab-pdf.ts helpers                                                        */
/* -------------------------------------------------------------------------- */

function pdfDetail(items) {
  return {
    id: "rab-1",
    number: "RAB-2026-001",
    title: "RAB Uji",
    projectId: "proj-1",
    projectName: "Proyek Uji",
    client: "Klien Uji",
    location: "Jakarta",
    date: "2026-11-22",
    createdAt: "2026-11-22T00:00:00Z",
    total: 0,
    itemCount: items.length,
    items,
  };
}

function fakeDoc() {
  const calls = [];
  return {
    calls,
    splitTextToSize(text, width) {
      const value = String(text ?? "");
      calls.push({ text: value, width });
      const charsPerLine = Math.max(1, Math.floor(width / 5));
      const count = Math.max(1, Math.ceil(value.length / charsPerLine));
      return Array.from({ length: count }, (_, index) => value.slice(index * charsPerLine, (index + 1) * charsPerLine));
    },
  };
}

test("rab-pdf: buildRabPdfData uses shared hierarchy, sanitizes numbers, and totals correctly", () => {
  const detail = pdfDetail([
    item("a", {
      groupName: "G",
      itemGroupName: "IG",
      volume: 2,
      unitPrice: 1000,
      sortOrder: 1,
    }),
    item("b", {
      groupName: "G",
      itemGroupName: "IG",
      volume: -5,
      unitPrice: -100,
      sortOrder: 2,
    }),
  ]);
  detail.total = 2000;

  const data = rabPdf.buildRabPdfData(detail);
  assert.equal(data.total, 2000);
  assert.equal(data.itemCount, 2);
  assert.deepEqual(data.groupTotals, [{ label: "G", amount: 2000 }]);

  const itemRows = data.rows.filter((row) => row.kind === "item");
  assert.equal(itemRows.length, 2);
  // Promoted subgroup heading gives indent 2.
  assert.equal(itemRows[0].indent, 2);
  // Negative / invalid inputs are sanitized to 0.
  assert.equal(itemRows[1].volume, 0);
  assert.equal(itemRows[1].unitPrice, 0);

  const headingRows = data.rows.filter((row) => row.kind === "heading");
  assert.deepEqual(
    headingRows.map((row) => [row.level, row.text]),
    [[0, "G"], [1, "IG"]],
  );
});

test("M6 regression: PDF money format uses Intl strategy (no Math.round cents mismatch)", () => {
  const rows = [
    {
      kind: "item",
      index: 1,
      text: "Beton",
      volume: 1,
      unit: "m3",
      unitPrice: 35.855,
      amount: 35.855,
      indent: 0,
    },
    {
      kind: "item",
      index: 2,
      text: "Integer",
      volume: 2,
      unit: "m2",
      unitPrice: 1000,
      amount: 2000,
      indent: 0,
    },
    {
      kind: "item",
      index: 3,
      text: "Pecahan",
      volume: 1,
      unit: "m2",
      unitPrice: 1234.5,
      amount: 1234.5,
      indent: 0,
    },
  ];

  const body = rabPdf.buildPdfBodyRows(rows);
  // Intl id-ID rounds 35.855 to 35,86 (Math.round(v*100)/100 produced 35,85).
  assert.equal(body[0][4].content, "35,86");
  // Integer shows no decimal suffix.
  assert.equal(body[1][4].content, "1.000");
  // Fractional amounts always show two decimals.
  assert.equal(body[2][4].content, "1.234,50");

  // formatRupiah sanitizes invalid/negative values to 0.
  const sanitized = rabPdf.buildPdfBodyRows([
    { ...rows[0], unitPrice: -10, amount: Number.NaN },
  ]);
  assert.equal(sanitized[0][4].content, "0");
  assert.equal(sanitized[0][5].content, "0");

  // Volume formatter stays aligned with the editor.
  assert.equal(rabPdf.formatPdfVolume(0.9375, 1_000_000, 937_500), "0,9375");
});

test("M10 regression: estimatePdfRowHeight measures wrapping in headings, subtotals, and every item column", () => {
  const doc = fakeDoc();

  const shortHeading = rabPdf.estimatePdfRowHeight(doc, {
    kind: "heading",
    level: 0,
    text: "G",
    indent: 0,
  });
  const longHeading = rabPdf.estimatePdfRowHeight(doc, {
    kind: "heading",
    level: 0,
    text: "G ".repeat(120).trim(),
    indent: 0,
  });
  assert.equal(shortHeading, 24);
  assert.ok(longHeading > shortHeading, "wrapped heading must be taller");

  const shortSubtotal = rabPdf.estimatePdfRowHeight(doc, {
    kind: "subtotal",
    level: 0,
    text: "Total",
    amount: 1000,
    indent: 0,
  });
  const longSubtotal = rabPdf.estimatePdfRowHeight(doc, {
    kind: "subtotal",
    level: 0,
    text: "Total ".repeat(80).trim(),
    amount: 1000,
    indent: 0,
  });
  assert.equal(shortSubtotal, 17);
  assert.ok(longSubtotal > shortSubtotal, "wrapped subtotal must be taller");

  const baseItem = {
    kind: "item",
    index: 1,
    text: "Beton",
    volume: 1,
    unit: "m3",
    unitPrice: 1000,
    amount: 1000,
    indent: 0,
  };
  const baseHeight = rabPdf.estimatePdfRowHeight(doc, baseItem);

  // Long unit text in the narrow Satuan column must increase row height even
  // when Uraian Pendek is short.
  const longUnitHeight = rabPdf.estimatePdfRowHeight(doc, {
    ...baseItem,
    unit: "satuan-kustom-yang-sangat-panjang-sekali",
  });
  assert.ok(longUnitHeight > baseHeight, "wrapped unit column must be accounted for");

  // Long numbers in other narrow columns must also count.
  const longAmountHeight = rabPdf.estimatePdfRowHeight(doc, {
    ...baseItem,
    volume: 1234567890123.456,
    unitPrice: 99999999999999,
    amount: 99999999999999,
  });
  assert.ok(longAmountHeight > baseHeight, "wrapped numeric columns must be accounted for");

  // Verify every column width is measured for an item row.
  const requiredWidths = new Set(doc.calls.map((call) => Math.round(call.width)));
  for (const width of [30 - 10, 189.28 - 10, 54 - 10, 44 - 10, 94 - 10, 104 - 10]) {
    assert.ok(requiredWidths.has(Math.round(width)), `expected measurement at width ${width}`);
  }
});

test("rab-pdf: paginatePdfRows keeps heading with following rows and never splits item/subtotal blocks", () => {
  const doc = fakeDoc();
  const tallItem = (id) => ({
    kind: "item",
    index: id,
    text: "Pekerjaan ".repeat(120),
    volume: 1,
    unit: "m2",
    unitPrice: 1000,
    amount: 1000,
    indent: 0,
  });
  const rows = [
    { kind: "heading", level: 0, text: "G", indent: 0 },
    tallItem(1),
    { kind: "subtotal", level: 0, text: "Total G", amount: 1000, indent: 0 },
    { kind: "heading", level: 0, text: "H", indent: 0 },
    tallItem(2),
    { kind: "subtotal", level: 0, text: "Total H", amount: 1000, indent: 0 },
    { kind: "grand_total", text: "GRAND TOTAL", amount: 2000, indent: 0 },
  ];

  const chunks = rabPdf.paginatePdfRows(doc, rows, 200);
  assert.ok(chunks.length >= 2);
  // Every chunk begins with a heading/item (not an orphan subtotal), and
  // each item is in the same chunk as its directly following subtotal.
  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index];
    assert.ok(chunk.length > 0);
    assert.notEqual(chunk[0].kind, "subtotal");
    for (let rowIndex = 0; rowIndex < chunk.length; rowIndex += 1) {
      if (chunk[rowIndex].kind !== "item") continue;
      const next = chunk[rowIndex + 1];
      if (rows[rows.indexOf(chunk[rowIndex]) + 1]?.kind === "subtotal") {
        assert.equal(next?.kind, "subtotal");
      }
    }
  }
  const flattened = chunks.flat();
  assert.equal(flattened.length, rows.length);
});
