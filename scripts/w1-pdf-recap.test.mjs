#!/usr/bin/env node
/**
 * Wave 1 (W4) hardening tests for the PDF recapitulation export:
 * `buildRabPdf` end-to-end generation, pagination (`paginatePdfRows` /
 * `DETAIL_MIN_START_SPACE`), long-text clamping, row-height estimation,
 * cross-engine numeric consistency (PDF data vs `rab-calc` /
 * `rab-hierarchy` / ExcelJS workbook), adaptive currency formatting, and
 * optional/empty field handling.
 *
 * Run:
 *   node --test scripts/w1-pdf-recap.test.mjs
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

/* -------------------------------------------------------------------------- */
/*  TS loader (same pattern as scripts/calc-core.test.mjs)                    */
/* -------------------------------------------------------------------------- */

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

const core = createLoader();
const rabCalc = core.load("src/lib/rab-calc.ts");
const hierarchy = core.load("src/lib/rab-hierarchy.ts");
const rabPdf = core.load("src/lib/rab-pdf.ts");
const rabExcel = core.load("src/lib/rab-excel.ts");
const profileModule = core.load("src/lib/profile.ts");

/* -------------------------------------------------------------------------- */
/*  Fixtures & helpers                                                        */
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

function detail(items, overrides = {}) {
  return {
    id: "rab-w4",
    number: "RAB-2026-W4",
    title: "RAB Uji W4",
    projectId: "proj-w4",
    projectName: "Proyek Uji",
    client: "Klien Uji",
    location: "Jakarta",
    date: "2026-11-22",
    createdAt: "2026-11-22T00:00:00Z",
    total: 0,
    itemCount: items.length,
    items,
    ...overrides,
  };
}

const EMPTY_PROFILE = {
  name: "",
  address: "",
  phone: "",
  email: "",
  currency: "IDR",
};

function flatItems(count) {
  return Array.from({ length: count }, (_, index) =>
    item(`f${index + 1}`, { sortOrder: index + 1 }),
  );
}

function groupedItems(groupCount) {
  return Array.from({ length: groupCount }, (_, index) =>
    item(`g${index + 1}`, {
      groupName: `Kelompok ${index + 1}`,
      volume: 1,
      unitPrice: 1000 * (index + 1),
      sortOrder: index + 1,
    }),
  );
}

/** Deterministic stand-in for jsPDF text measurement (as in calc-core). */
function fakeDoc() {
  return {
    splitTextToSize(text, width) {
      const value = String(text ?? "");
      const charsPerLine = Math.max(1, Math.floor(width / 5));
      const count = Math.max(1, Math.ceil(value.length / charsPerLine));
      return Array.from({ length: count }, (_, index) =>
        value.slice(index * charsPerLine, (index + 1) * charsPerLine),
      );
    },
  };
}

/**
 * Decode the `(...)` text-showing strings of every PDF content stream, in
 * page order (one stream segment per page for uncompressed jsPDF output).
 * Octal escapes and raw WinAnsi bytes for `…`/`—` are normalised.
 */
function decodePdfStrings(streamText) {
  const out = [];
  let i = 0;
  while (i < streamText.length) {
    if (streamText[i] !== "(") {
      i += 1;
      continue;
    }
    let depth = 1;
    let j = i + 1;
    let current = "";
    while (j < streamText.length && depth > 0) {
      const char = streamText[j];
      if (char === "\\") {
        const next = streamText[j + 1];
        if (next >= "0" && next <= "7") {
          let octal = next;
          let k = j + 2;
          while (k < streamText.length && k < j + 4 && streamText[k] >= "0" && streamText[k] <= "7") {
            octal += streamText[k];
            k += 1;
          }
          current += String.fromCharCode(parseInt(octal, 8));
          j = k;
          continue;
        }
        current += next ?? "";
        j += 2;
        continue;
      }
      if (char === "(") {
        depth += 1;
        current += char;
      } else if (char === ")") {
        depth -= 1;
        if (depth > 0) current += char;
      } else {
        current += char;
      }
      j += 1;
    }
    out.push(
      current
        .replaceAll("\u0085", "…")
        .replaceAll("\u0097", "—"),
    );
    i = j;
  }
  return out;
}

function pdfPageStrings(doc) {
  const raw = Buffer.from(doc.output("arraybuffer")).toString("latin1");
  const pages = [];
  const streamPattern = /stream\r?\n([\s\S]*?)endstream/g;
  let match;
  while ((match = streamPattern.exec(raw)) !== null) {
    pages.push(decodePdfStrings(match[1]));
  }
  return pages;
}

function pdfAllStrings(doc) {
  return pdfPageStrings(doc).flat();
}

function assertValidPdf(doc) {
  const buffer = Buffer.from(doc.output("arraybuffer"));
  assert.ok(buffer.byteLength > 0, "PDF must not be empty");
  assert.equal(buffer.subarray(0, 5).toString("latin1"), "%PDF-");
  assert.ok(doc.getNumberOfPages() >= 1, "PDF must have at least one page");
  return buffer;
}

function percentStrings(strings) {
  return strings.filter((value) => /^-?[\d.,]+%$/.test(value));
}

/** Generic pagination invariants: order preserved, no orphan heading/subtotal. */
function assertPaginationInvariants(rows, chunks) {
  // Heading "(lanjutan)" sintetis boleh disisipkan di awal chunk lanjutan;
  // baris asli tetap harus muncul lengkap dan berurutan.
  assert.deepEqual(
    chunks
      .flat()
      .filter((row) => !row.continuation)
      .map((row) => `${row.kind}:${row.text}`),
    rows.map((row) => `${row.kind}:${row.text}`),
    "flattened chunks must preserve the original row order",
  );
  for (const chunk of chunks) {
    if (chunk.length === 0) continue;
    assert.notEqual(
      chunk[chunk.length - 1].kind,
      "heading",
      "a chunk must never end with an orphaned heading",
    );
    assert.notEqual(
      chunk[0].kind,
      "subtotal",
      "a chunk must never start with a subtotal",
    );
    for (let index = 0; index < chunk.length; index += 1) {
      if (chunk[index].kind !== "item") continue;
      const originalIndex = rows.indexOf(chunk[index]);
      let next = chunk[index + 1];
      let lookahead = originalIndex + 1;
      while (rows[lookahead]?.kind === "subtotal") {
        assert.equal(
          next?.kind,
          "subtotal",
          "an item and its consecutive subtotals must share a chunk",
        );
        assert.equal(next, rows[lookahead]);
        lookahead += 1;
        next = chunk[chunk.indexOf(rows[lookahead - 1]) + 1];
      }
    }
  }
}

function cellPlainValue(cell) {
  if (cell && typeof cell === "object" && "result" in cell) return cell.result;
  return cell;
}

function sheetGrid(worksheet) {
  const rows = [];
  worksheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    const values = [];
    for (let column = 1; column <= 6; column += 1) {
      values[column - 1] = cellPlainValue(row.getCell(column).value);
    }
    rows[rowNumber - 1] = values;
  });
  return rows.filter(Boolean);
}

/** Extract [{label, amount}] recap entries + grand total from an ExcelJS workbook. */
function excelRecapEntries(workbook) {
  const recapSheet = workbook.getWorksheet("Rekapitulasi");
  assert.ok(recapSheet, "workbook must contain a Rekapitulasi sheet");
  const grid = sheetGrid(recapSheet);
  const headerIndex = grid.findIndex(
    (row) => row[0] === "No" && row[1] === "Uraian Pekerjaan / Kelompok",
  );
  assert.ok(headerIndex >= 0, "recap header row must exist");

  const entries = [];
  let grandTotal;
  for (let index = headerIndex + 1; index < grid.length; index += 1) {
    const row = grid[index];
    if (row[0] === "GRAND TOTAL" || row[1] === "GRAND TOTAL") {
      grandTotal = row[2];
      break;
    }
    if (typeof row[1] === "string") {
      entries.push({ label: row[1], amount: row[2] });
    }
  }
  return { entries, grandTotal };
}

function excelGrandTotal(workbook) {
  const rabSheet = workbook.getWorksheet("RAB");
  assert.ok(rabSheet, "workbook must contain an RAB sheet");
  const row = sheetGrid(rabSheet).find((entry) => entry[0] === "GRAND TOTAL");
  assert.ok(row, "RAB sheet must contain a GRAND TOTAL row");
  return row[5];
}

function excelLevelZeroSubtotals(workbook) {
  return sheetGrid(workbook.getWorksheet("RAB"))
    .filter((row) => typeof row[0] === "string" && row[0].startsWith("Total "))
    .map((row) => ({ label: row[0], amount: row[5] }));
}

/* -------------------------------------------------------------------------- */
/*  1. End-to-end buildRabPdf (compress: false)                               */
/* -------------------------------------------------------------------------- */

const e2eCases = [
  ["empty (0 items)", []],
  ["flat", flatItems(2)],
  [
    "grouped 3-level",
    [
      item("a", {
        groupName: "Pondasi",
        subgroupName: "Galian",
        itemGroupName: "Tanah",
        volume: 2,
        unitPrice: 1000,
        sortOrder: 1,
      }),
      item("b", {
        groupName: "Pondasi",
        subgroupName: "Galian",
        itemGroupName: "Tanah",
        sortOrder: 2,
      }),
      item("c", { groupName: "Struktur", sortOrder: 3 }),
    ],
  ],
  [
    "mixed grouped + ungrouped",
    [
      item("u1", { sortOrder: 1 }),
      item("a", { groupName: "Pondasi", volume: 2, unitPrice: 1500, sortOrder: 2 }),
      item("u2", { sortOrder: 3 }),
    ],
  ],
];

for (const [name, items] of e2eCases) {
  test(`buildRabPdf e2e: valid PDF for ${name} document`, async () => {
    const doc = await rabPdf.buildRabPdf(detail(items), { compress: false });
    assertValidPdf(doc);

    const strings = pdfAllStrings(doc);
    assert.ok(strings.includes("REKAPITULASI PER KELOMPOK"));
    assert.ok(
      strings.filter((value) => value === "GRAND TOTAL").length >= 2,
      "GRAND TOTAL must appear in the recap foot and the detail grand-total row",
    );
    assert.ok(
      strings.includes(`Halaman 1 dari ${doc.getNumberOfPages()}`),
      "footer must state page 1 of the real page count",
    );
    if (items.length === 0) {
      assert.ok(strings.includes("Belum ada item pekerjaan"));
    }
  });
}

test("buildRabPdf e2e: default compression still yields a valid PDF", async () => {
  const doc = await rabPdf.buildRabPdf(detail(flatItems(3)));
  assertValidPdf(doc);
});

test("buildRabPdf e2e: running header and footer track real pagination over many pages", async () => {
  const doc = await rabPdf.buildRabPdf(detail(flatItems(80)), { compress: false });
  assertValidPdf(doc);
  const pages = doc.getNumberOfPages();
  assert.ok(pages >= 3, `expected a multi-page document, got ${pages}`);

  const pageStrings = pdfPageStrings(doc);
  assert.equal(pageStrings.length, pages, "one content stream per page");
  pageStrings.forEach((strings, index) => {
    assert.ok(
      strings.includes(`Halaman ${index + 1} dari ${pages}`),
      `page ${index + 1} footer must match getNumberOfPages()`,
    );
    assert.equal(
      strings.filter((value) => value === "RENCANA ANGGARAN BIAYA").length,
      1,
      `page ${index + 1} must carry exactly one running/document header`,
    );
    if (index > 0) {
      assert.ok(
        strings.includes("Proyek Uji"),
        `continuation page ${index + 1} must carry the running project header`,
      );
    }
  });
  assert.equal(
    pdfAllStrings(doc).filter((value) => value === "GRAND TOTAL").length,
    2,
    "multi-page detail must not repeat the grand total",
  );
});

/* -------------------------------------------------------------------------- */
/*  2. Pagination & long groups (DETAIL_MIN_START_SPACE)                      */
/* -------------------------------------------------------------------------- */

test("buildRabPdf pagination: detail table is deferred when the recap fills page 1", async () => {
  for (const groupCount of [25, 45]) {
    const doc = await rabPdf.buildRabPdf(detail(groupedItems(groupCount)), {
      compress: false,
    });
    assertValidPdf(doc);
    const pages = doc.getNumberOfPages();
    assert.ok(pages >= 3, `${groupCount} groups must span several pages`);

    const pageStrings = pdfPageStrings(doc);
    assert.equal(pageStrings.length, pages);
    // Page 1 holds the (start of the) recapitulation table only; the detail
    // table head ("Uraian Pekerjaan", distinct from the recap head
    // "Uraian Kelompok Pekerjaan") must be deferred to a fresh page.
    assert.ok(pageStrings[0].includes("Uraian Kelompok Pekerjaan"));
    assert.ok(
      !pageStrings[0].includes("Uraian Pekerjaan"),
      `${groupCount} groups: detail table must not start at the bottom of page 1`,
    );
    assert.ok(
      pageStrings[1].includes("Uraian Pekerjaan"),
      `${groupCount} groups: detail table must start on page 2`,
    );
    pageStrings.forEach((strings, index) => {
      assert.ok(strings.includes(`Halaman ${index + 1} dari ${pages}`));
    });
    assert.equal(
      pdfAllStrings(doc).filter((value) => value === "GRAND TOTAL").length,
      2,
    );
    const all = pdfAllStrings(doc);
    for (const signature of ["Dibuat oleh", "Diperiksa oleh", "Disetujui oleh"]) {
      assert.ok(all.includes(signature), `signature block must contain "${signature}"`);
    }
  }

  // Contrast: a small document keeps header, recap and detail on page 1.
  const small = await rabPdf.buildRabPdf(detail(groupedItems(2)), { compress: false });
  assert.ok(pdfPageStrings(small)[0].includes("Uraian Pekerjaan"));
});

test("paginatePdfRows: heading chains stay with the first item block", () => {
  const doc = fakeDoc();
  const rows = [
    { kind: "item", index: 1, text: "Filler ".repeat(60), volume: 1, unit: "m2", unitPrice: 100, amount: 100, indent: 0 },
    { kind: "heading", level: 0, text: "G2", indent: 0 },
    { kind: "heading", level: 1, text: "S2", indent: 1 },
    { kind: "heading", level: 2, text: "IG2", indent: 2 },
    { kind: "item", index: 2, text: "Pekerjaan", volume: 1, unit: "m2", unitPrice: 1000, amount: 1000, indent: 3 },
    { kind: "subtotal", level: 2, text: "Subtotal IG2", amount: 1000, indent: 2 },
    { kind: "subtotal", level: 1, text: "Subtotal S2", amount: 1000, indent: 1 },
    { kind: "subtotal", level: 0, text: "Total G2", amount: 1000, indent: 0 },
    { kind: "grand_total", text: "GRAND TOTAL", amount: 1100, indent: 0 },
  ];

  for (const startY of [76, 200, 400, 500, 600, 700]) {
    const chunks = rabPdf.paginatePdfRows(doc, rows, startY);
    assertPaginationInvariants(rows, chunks);
    if (startY === 700) {
      // The tall filler itself defers: leading empty chunk, then filler and
      // the whole heading chain together on the fresh page.
      assert.deepEqual(chunks[0], []);
      assert.equal(chunks.filter((chunk) => chunk.length > 0).length, 1);
      assert.equal(chunks[1][1].text, "G2");
      assert.deepEqual(chunks[1].slice(1, 4).map((row) => row.level), [0, 1, 2]);
    } else if (startY >= 500) {
      assert.ok(chunks.length >= 2, `startY=${startY} must paginate before the heading chain`);
      assert.equal(chunks[0].at(-1).kind, "item", "first chunk ends before the chain, not on a heading");
      assert.equal(chunks[1][0].text, "G2", "chain opens the next chunk");
      assert.deepEqual(
        chunks[1].slice(0, 3).map((row) => row.level),
        [0, 1, 2],
        "all three heading levels travel together",
      );
    }
  }
});

test("paginatePdfRows: tall items keep their consecutive subtotals in the same chunk", () => {
  const doc = fakeDoc();
  const tallItem = (index) => ({
    kind: "item",
    index,
    text: "Pekerjaan ".repeat(60),
    volume: 1,
    unit: "m2",
    unitPrice: 1000,
    amount: 1000,
    indent: 0,
  });
  const rows = [
    { kind: "heading", level: 0, text: "G", indent: 0 },
    tallItem(1),
    { kind: "subtotal", level: 1, text: "Subtotal S", amount: 1000, indent: 1 },
    { kind: "subtotal", level: 0, text: "Total G", amount: 1000, indent: 0 },
    { kind: "heading", level: 0, text: "H", indent: 0 },
    tallItem(2),
    { kind: "subtotal", level: 0, text: "Total H", amount: 1000, indent: 0 },
    { kind: "grand_total", text: "GRAND TOTAL", amount: 2000, indent: 0 },
  ];

  // From a high start the whole document fits one page; from lower starts
  // it must paginate. The invariants hold either way.
  for (const startY of [76, 200]) {
    const chunks = rabPdf.paginatePdfRows(doc, rows, startY);
    assert.equal(chunks.length, 1, `startY=${startY} fits on one page`);
    assertPaginationInvariants(rows, chunks);
  }
  for (const startY of [450, 650]) {
    const chunks = rabPdf.paginatePdfRows(doc, rows, startY);
    assert.ok(chunks.length >= 2, `startY=${startY} must paginate tall rows`);
    assertPaginationInvariants(rows, chunks);
  }
});

test("paginatePdfRows: extreme firstStartY near the page bottom never orphans a heading", () => {
  const doc = fakeDoc();
  const rows = [
    { kind: "heading", level: 0, text: "G", indent: 0 },
    { kind: "item", index: 1, text: "Beton", volume: 1, unit: "m2", unitPrice: 1000, amount: 1000, indent: 0 },
    { kind: "subtotal", level: 0, text: "Total G", amount: 1000, indent: 0 },
    { kind: "grand_total", text: "GRAND TOTAL", amount: 1000, indent: 0 },
  ];

  // Comfortable start: everything fits on one chunk.
  assert.deepEqual(
    rabPdf.paginatePdfRows(doc, rows, 76).map((chunk) => chunk.map((row) => row.kind)),
    [["heading", "item", "subtotal", "grand_total"]],
  );

  // Tight fit (700): heading+item+subtotal fit, grand total moves alone.
  assert.deepEqual(
    rabPdf.paginatePdfRows(doc, rows, 700).map((chunk) => chunk.map((row) => row.kind)),
    [["heading", "item", "subtotal"], ["grand_total"]],
  );

  // Extreme starts: the whole first block must defer to a fresh page
  // (leading empty chunk) instead of stranding the heading at the bottom.
  for (const startY of [740, 760, 780, 800]) {
    const chunks = rabPdf.paginatePdfRows(doc, rows, startY);
    assert.equal(chunks.length, 2, `startY=${startY}`);
    assert.deepEqual(chunks[0], [], `startY=${startY} must defer instead of orphaning`);
    assert.deepEqual(
      chunks[1].map((row) => row.kind),
      ["heading", "item", "subtotal", "grand_total"],
    );
    assertPaginationInvariants(rows, chunks);
  }

  // A lone grand-total row near the bottom defers the same way, and an
  // empty row set keeps the established [[]] sentinel.
  const loneGrand = [{ kind: "grand_total", text: "GRAND TOTAL", amount: 0, indent: 0 }];
  assert.deepEqual(rabPdf.paginatePdfRows(doc, loneGrand, 780), [[], loneGrand]);
  assert.deepEqual(rabPdf.paginatePdfRows(doc, [], 100), [[]]);
});

test("paginatePdfRows: mid-group page break inserts a '(lanjutan)' group heading", () => {
  const doc = fakeDoc();
  const rows = [
    { kind: "heading", level: 0, text: "IV. PEKERJAAN FINISHING", indent: 0 },
  ];
  for (let index = 1; index <= 16; index += 1) {
    rows.push({
      kind: "item",
      index,
      text: `Item ${index} `.repeat(18),
      volume: 1,
      unit: "m2",
      unitPrice: 1000,
      amount: 1000,
      indent: 0,
    });
  }
  rows.push({ kind: "subtotal", level: 0, text: "Total IV", amount: 16000, indent: 0 });

  const chunks = rabPdf.paginatePdfRows(doc, rows, 76);
  assert.ok(chunks.length >= 2, "long group must paginate");
  const continuationChunks = chunks.filter((chunk) => chunk[0]?.continuation);
  assert.ok(continuationChunks.length >= 1, "continuation chunk must start with heading lanjutan");
  assert.match(continuationChunks[0][0].text, /IV\. PEKERJAAN FINISHING \(lanjutan\)/);
  assertPaginationInvariants(rows, chunks);
});

/* -------------------------------------------------------------------------- */
/*  3. Long text wrapping, clamping & row-height estimation                   */
/* -------------------------------------------------------------------------- */

test("clamping: descriptions clamp at 900 chars, group labels at 160, exactly at the limit unchanged", () => {
  const atLimit = rabPdf.buildRabPdfData(
    detail([item("a", { description: "X".repeat(900) })]),
  );
  const atLimitRow = atLimit.rows.find((row) => row.kind === "item");
  assert.equal(atLimitRow.text.length, 900);
  assert.ok(!atLimitRow.text.endsWith("…"));

  const overLimit = rabPdf.buildRabPdfData(
    detail([item("a", { description: "X".repeat(1200) })]),
  );
  const overRow = overLimit.rows.find((row) => row.kind === "item");
  assert.equal(overRow.text.length, 900);
  assert.ok(overRow.text.endsWith("…"));
  assert.equal(overRow.text.slice(0, -1), "X".repeat(899));

  const longGroup = "G".repeat(300);
  const grouped = rabPdf.buildRabPdfData(
    detail([
      item("a", {
        groupName: longGroup,
        subgroupName: "S".repeat(250),
        itemGroupName: "I".repeat(250),
        sortOrder: 1,
      }),
    ]),
  );
  const headings = grouped.rows.filter((row) => row.kind === "heading");
  assert.deepEqual(headings.map((row) => row.level), [0, 1, 2]);
  for (const heading of headings) {
    assert.equal(heading.text.length, 160, `heading level ${heading.level} must clamp to 160`);
    assert.ok(heading.text.endsWith("…"));
  }
  // groupTotals and the recap label must agree with the rendered heading.
  assert.equal(grouped.groupTotals.length, 1);
  assert.equal(grouped.groupTotals[0].label, headings[0].text);
  assert.equal(grouped.recap.rows[0].label, headings[0].text);
  const subtotal = grouped.rows.find((row) => row.kind === "subtotal" && row.level === 0);
  assert.equal(subtotal.text.length, 160);
  assert.ok(subtotal.text.startsWith("Total "));

  const exactGroup = rabPdf.buildRabPdfData(
    detail([item("a", { groupName: "G".repeat(160), sortOrder: 1 })]),
  );
  assert.equal(
    exactGroup.rows.find((row) => row.kind === "heading").text,
    "G".repeat(160),
  );
});

test("clamping: header fields clamp in the rendered PDF (project/location/title 160, client 120)", async () => {
  const doc = await rabPdf.buildRabPdf(
    detail([item("a")], {
      title: "T".repeat(250),
      projectName: "P".repeat(250),
      client: "C".repeat(200),
      location: "L".repeat(250),
    }),
    { compress: false },
  );
  assertValidPdf(doc);
  const page1 = pdfPageStrings(doc)[0];

  // Isolate strings made only of the field's repeated char (+ ellipsis):
  // word strings elsewhere in the page also contain P/C/L/T letters.
  const runCounts = (char) => {
    const runs = page1.filter((value) => new RegExp(`^[${char}…]+$`).test(value));
    const chars = runs.reduce(
      (total, value) => total + [...value].filter((entry) => entry === char).length,
      0,
    );
    const ellipses = runs.filter((value) => value.endsWith("…")).length;
    return { chars, ellipses };
  };

  assert.deepEqual(runCounts("P"), { chars: 159, ellipses: 1 }, "projectName clamps to 159 + ellipsis");
  assert.deepEqual(runCounts("C"), { chars: 119, ellipses: 1 }, "client clamps to 119 + ellipsis");
  assert.deepEqual(runCounts("L"), { chars: 159, ellipses: 1 }, "location clamps to 159 + ellipsis");
  assert.deepEqual(runCounts("T"), { chars: 159, ellipses: 1 }, "title clamps to 159 + ellipsis");
});

test("clamping: a >900-char description still renders a valid multi-line PDF row", async () => {
  const doc = await rabPdf.buildRabPdf(
    detail([
      item("a", {
        description: `Pekerjaan uraian panjang ${"dengan rincian material ".repeat(40)}`,
        volume: 2,
        unitPrice: 75000,
      }),
    ]),
    { compress: false },
  );
  assertValidPdf(doc);
  const strings = pdfAllStrings(doc);
  assert.ok(strings.some((value) => value.includes("Pekerjaan uraian panjang")));
});

test("estimatePdfRowHeight: long descriptions, wide amounts and deep indents scale up", () => {
  const doc = fakeDoc();
  const base = {
    kind: "item",
    index: 1,
    text: "Beton",
    volume: 1,
    unit: "m3",
    unitPrice: 1000,
    amount: 1000,
    indent: 0,
  };
  const approx = (actual, expected) =>
    assert.ok(Math.abs(actual - expected) < 0.01, `expected ~${expected}, got ${actual}`);

  // One line: 8.6 * 1.15 + 9 + 2.5.
  approx(rabPdf.estimatePdfRowHeight(doc, base), 21.39);

  // 500 chars at indent 0 -> 15 wrapped lines with the fake measurer.
  const longHeight = rabPdf.estimatePdfRowHeight(doc, {
    ...base,
    text: "Pekerjaan ".repeat(50),
  });
  approx(longHeight, 159.85);
  assert.ok(longHeight > rabPdf.estimatePdfRowHeight(doc, base) * 5);

  // Indent narrows the description column: heights never decrease with
  // indent 0..3, and indents beyond the cap behave exactly like indent 3.
  const indentText = { ...base, text: "Pekerjaan ".repeat(20) };
  const heights = [0, 1, 2, 3].map((indent) =>
    rabPdf.estimatePdfRowHeight(doc, { ...indentText, indent }),
  );
  for (let index = 1; index < heights.length; index += 1) {
    assert.ok(
      heights[index] >= heights[index - 1],
      `indent ${index} height ${heights[index]} must be >= indent ${index - 1} height ${heights[index - 1]}`,
    );
  }
  assert.ok(heights[3] > heights[0]);
  assert.equal(
    rabPdf.estimatePdfRowHeight(doc, { ...indentText, indent: 99 }),
    heights[3],
    "indent is capped at 3",
  );

  // Wide numeric cells wrap in their narrow columns.
  const wideAmount = rabPdf.estimatePdfRowHeight(doc, {
    ...base,
    volume: 1234567890123,
    unitPrice: 99999999999999,
    amount: 99999999999999,
  });
  assert.ok(wideAmount > rabPdf.estimatePdfRowHeight(doc, base));
  const wideUnit = rabPdf.estimatePdfRowHeight(doc, {
    ...base,
    unit: "satuan-kustom-yang-sangat-panjang-sekali",
  });
  assert.ok(wideUnit > rabPdf.estimatePdfRowHeight(doc, base));

  // Heading bases per level, growing when the label wraps.
  for (const [level, expected] of [[0, 24], [1, 22], [2, 20]]) {
    approx(
      rabPdf.estimatePdfRowHeight(doc, { kind: "heading", level, text: "G", indent: level }),
      expected,
    );
    assert.ok(
      rabPdf.estimatePdfRowHeight(doc, {
        kind: "heading",
        level,
        text: "G ".repeat(120).trim(),
        indent: level,
      }) > expected,
      `wrapped level-${level} heading must be taller`,
    );
  }

  // Subtotal / grand-total rows grow with wrapped labels or amounts.
  const shortSubtotal = rabPdf.estimatePdfRowHeight(doc, {
    kind: "subtotal",
    level: 0,
    text: "Total",
    amount: 1000,
    indent: 0,
  });
  approx(shortSubtotal, 17);
  assert.ok(
    rabPdf.estimatePdfRowHeight(doc, {
      kind: "subtotal",
      level: 0,
      text: "Total ".repeat(80).trim(),
      amount: 1000,
      indent: 0,
    }) > shortSubtotal,
  );
  assert.ok(
    rabPdf.estimatePdfRowHeight(doc, {
      kind: "grand_total",
      text: "GRAND TOTAL",
      amount: 999999999999999999,
      indent: 0,
    }) >
      rabPdf.estimatePdfRowHeight(doc, {
        kind: "grand_total",
        text: "GRAND TOTAL",
        amount: 1000,
        indent: 0,
      }),
  );
});

test("buildPdfBodyRows: description indent padding follows hierarchyIndent capped at 3", () => {
  const paddings = [0, 1, 2, 3, 99].map((indent) => {
    const [row] = rabPdf.buildPdfBodyRows([
      { kind: "item", index: 1, text: "X", volume: 1, unit: "m2", unitPrice: 1, amount: 1, indent },
    ]);
    return row[1].styles.cellPadding.left;
  });
  assert.deepEqual(paddings, [10, 19, 28, 37, 37]);
});

/* -------------------------------------------------------------------------- */
/*  4. Cross-engine numeric & percentage consistency                          */
/* -------------------------------------------------------------------------- */

test("cross-engine: repeated groups, 3-level hierarchy and ungrouped bucket agree everywhere", async () => {
  const items = [
    item("a", { groupName: "G1", subgroupName: "S1", itemGroupName: "IG1", volume: 2, unitPrice: 1000, sortOrder: 1 }),
    item("b", { groupName: "G1", subgroupName: "S1", itemGroupName: "IG1", volume: 1, unitPrice: 500, sortOrder: 2 }),
    item("c", { groupName: "G1", subgroupName: "S2", volume: 3, unitPrice: 100, sortOrder: 3 }),
    item("d", { groupName: "H", volume: 1, unitPrice: 700, sortOrder: 4 }),
    item("e", { groupName: "G1", volume: 1, unitPrice: 200, sortOrder: 5 }),
    item("f", { volume: 2, unitPrice: 150, sortOrder: 6 }),
  ];
  const docDetail = detail(items);
  const expectedTotal = 4000;
  const expectedRecap = [
    { label: "G1", itemCount: 3, amount: 2800 },
    { label: "H", itemCount: 1, amount: 700 },
    { label: "G1", itemCount: 1, amount: 200 },
    { label: "Tanpa kelompok", itemCount: 1, amount: 300 },
  ];

  // rab-calc is the arithmetic source of truth.
  assert.equal(rabCalc.calculateRabTotal(items), expectedTotal);

  // Hierarchy summary (shared with the editor).
  const summary = hierarchy.summarizeGroups(items);
  assert.equal(summary.total, expectedTotal);
  assert.equal(summary.itemCount, 6);
  assert.deepEqual(
    summary.rows.map((row) => ({ label: row.label, itemCount: row.itemCount, amount: row.amount })),
    expectedRecap,
  );

  // PDF data.
  const pdfData = rabPdf.buildRabPdfData(docDetail);
  assert.equal(pdfData.total, expectedTotal);
  assert.equal(pdfData.itemCount, 6);
  assert.deepEqual(pdfData.groupTotals, [
    { label: "G1", amount: 2800 },
    { label: "H", amount: 700 },
    { label: "G1", amount: 200 },
  ]);
  assert.equal(pdfData.recap.total, expectedTotal);
  assert.equal(pdfData.recap.itemCount, 6);
  assert.deepEqual(
    pdfData.recap.rows.map((row) => ({ label: row.label, itemCount: row.itemCount, amount: row.amount })),
    expectedRecap,
  );
  // Distinct rows for the repeated "G1" occurrences.
  assert.notEqual(pdfData.recap.rows[0].key, pdfData.recap.rows[2].key);
  // Percents: exact shares of the total, summing to ~100%.
  for (const row of pdfData.recap.rows) {
    assert.equal(row.percent, (row.amount / expectedTotal) * 100);
  }
  const percentSum = pdfData.recap.rows.reduce((total, row) => total + row.percent, 0);
  assert.ok(Math.abs(percentSum - 100) < 1e-6, `percents must sum to ~100, got ${percentSum}`);

  // PDF item rows carry the shared 3-level indents.
  const itemRows = pdfData.rows.filter((row) => row.kind === "item");
  assert.deepEqual(itemRows.map((row) => row.indent), [3, 3, 2, 1, 1, 0]);
  assert.deepEqual(itemRows.map((row) => row.index), [1, 2, 3, 4, 5, 6]);

  // Excel workbook: recap sheet, level-0 subtotals and grand total.
  const workbook = await rabExcel.buildRabWorkbook(docDetail, EMPTY_PROFILE);
  const recap = excelRecapEntries(workbook);
  assert.equal(recap.grandTotal, expectedTotal);
  assert.deepEqual(
    recap.entries.map((entry) => ({ label: entry.label, amount: entry.amount })),
    expectedRecap.map(({ label, amount }) => ({ label, amount })),
  );
  assert.equal(excelGrandTotal(workbook), expectedTotal);
  assert.deepEqual(
    excelLevelZeroSubtotals(workbook).map((row) => row.amount),
    [2800, 700, 200],
  );

  // The rendered PDF shows the same grand total figure.
  const pdfDoc = await rabPdf.buildRabPdf(docDetail, { compress: false });
  assert.ok(pdfAllStrings(pdfDoc).includes("4.000"));
});

test("cross-engine: flat and empty documents agree across PDF, calc and Excel", async () => {
  const flat = detail([
    item("a", { volume: 2, unitPrice: 1500, sortOrder: 1 }),
    item("b", { volume: 1, unitPrice: 1000, sortOrder: 2 }),
  ]);
  assert.equal(rabCalc.calculateRabTotal(flat.items), 4000);
  const flatPdf = rabPdf.buildRabPdfData(flat);
  assert.equal(flatPdf.total, 4000);
  assert.deepEqual(flatPdf.groupTotals, []);
  assert.deepEqual(
    flatPdf.recap.rows.map((row) => ({ label: row.label, itemCount: row.itemCount, amount: row.amount })),
    [{ label: "Tanpa kelompok", itemCount: 2, amount: 4000 }],
  );
  const flatWorkbook = await rabExcel.buildRabWorkbook(flat, EMPTY_PROFILE);
  assert.deepEqual(excelRecapEntries(flatWorkbook).entries, [
    { label: "Tanpa kelompok", amount: 4000 },
  ]);
  assert.equal(excelRecapEntries(flatWorkbook).grandTotal, 4000);
  assert.equal(excelGrandTotal(flatWorkbook), 4000);

  const empty = detail([]);
  assert.equal(rabCalc.calculateRabTotal(empty.items), 0);
  const emptyPdf = rabPdf.buildRabPdfData(empty);
  assert.equal(emptyPdf.total, 0);
  assert.equal(emptyPdf.itemCount, 0);
  assert.deepEqual(emptyPdf.rows, [
    { kind: "grand_total", text: "GRAND TOTAL", amount: 0, indent: 0 },
  ]);
  assert.deepEqual(emptyPdf.recap, { rows: [], itemCount: 0, total: 0 });
  assert.deepEqual(hierarchy.summarizeGroups(empty.items), { rows: [], itemCount: 0, total: 0 });

  const emptyWorkbook = await rabExcel.buildRabWorkbook(empty, EMPTY_PROFILE);
  const emptyRecap = excelRecapEntries(emptyWorkbook);
  assert.deepEqual(emptyRecap.entries, [
    { label: "Belum ada item pekerjaan", amount: 0 },
  ]);
  // ExcelJS drops the cached `result` of the recap grand-total formula
  // cell in memory when that result is 0, leaving a formula-only value
  // pointing at the RAB sheet grand-total cell (which itself is plain 0).
  assert.equal(typeof emptyRecap.grandTotal, "object");
  assert.match(emptyRecap.grandTotal.formula, /^'RAB'!F\d+$/);
  assert.equal(excelGrandTotal(emptyWorkbook), 0);
});

test("percentages: rendered PDF percents are exact shares, fractional shares round to one decimal", async () => {
  const thirds = detail([
    item("a", { groupName: "Sepertiga", volume: 1, unitPrice: 1, sortOrder: 1 }),
    item("b", { groupName: "Duatiga", volume: 2, unitPrice: 1, sortOrder: 2 }),
  ]);
  const thirdsDoc = await rabPdf.buildRabPdf(thirds, { compress: false });
  const thirdsStrings = pdfAllStrings(thirdsDoc);
  assert.ok(thirdsStrings.includes("33,3%"));
  assert.ok(thirdsStrings.includes("66,7%"));
  assert.ok(thirdsStrings.includes("100%"));

  const recap = rabPdf.buildRabPdfRecapData(thirds);
  assert.ok(Math.abs(recap.rows[0].percent - 100 / 3) < 1e-9);
  assert.ok(Math.abs(recap.rows[1].percent - 200 / 3) < 1e-9);
});

test("percentages: zero total yields 0 / \"0%\" everywhere, never NaN%", async () => {
  const zeroItems = [
    item("a", { groupName: "Gratis", volume: 5, unitPrice: 0, sortOrder: 1 }),
    item("b", { volume: 3, unitPrice: 0, sortOrder: 2 }),
  ];
  const recap = rabPdf.buildRabPdfRecapData(detail(zeroItems));
  assert.equal(recap.total, 0);
  assert.deepEqual(recap.rows.map((row) => row.percent), [0, 0]);

  const doc = await rabPdf.buildRabPdf(detail(zeroItems), { compress: false });
  const strings = pdfAllStrings(doc);
  const percents = percentStrings(strings);
  assert.ok(percents.length >= 2, "recap rows and foot must render percents");
  assert.ok(percents.every((value) => value === "0%"));
  assert.ok(!strings.some((value) => value.includes("NaN")));

  const emptyDoc = await rabPdf.buildRabPdf(detail([]), { compress: false });
  assert.ok(percentStrings(pdfAllStrings(emptyDoc)).includes("0%"));
  assert.ok(!pdfAllStrings(emptyDoc).some((value) => value.includes("NaN")));
});

test("currency formatting: integers drop decimals, fractions always show two places", async () => {
  const body = rabPdf.buildPdfBodyRows([
    { kind: "item", index: 1, text: "Bulat", volume: 2, unit: "m2", unitPrice: 1000, amount: 2000, indent: 0 },
    { kind: "item", index: 2, text: "Pecahan", volume: 1, unit: "m2", unitPrice: 6973312.5, amount: 6973312.5, indent: 0 },
    { kind: "item", index: 3, text: "Setengah rupiah", volume: 1, unit: "m2", unitPrice: 1234.5, amount: 1234.5, indent: 0 },
    { kind: "item", index: 4, text: "Pembulatan Intl", volume: 1, unit: "m3", unitPrice: 35.855, amount: 35.855, indent: 0 },
  ]);
  assert.equal(body[0][4].content, "1.000");
  assert.equal(body[0][5].content, "2.000");
  assert.equal(body[1][4].content, "6.973.312,50");
  assert.equal(body[1][5].content, "6.973.312,50");
  assert.equal(body[2][4].content, "1.234,50");
  assert.equal(body[3][4].content, "35,86");

  for (const row of [...body, ...rabPdf.buildPdfBodyRows([
    { kind: "subtotal", level: 0, text: "Total G", amount: 6973312.5, indent: 0 },
    { kind: "grand_total", text: "GRAND TOTAL", amount: 6000, indent: 0 },
  ])]) {
    for (const cell of row) {
      assert.ok(
        !String(cell.content).endsWith(",00"),
        `formatted money must never end with ",00": ${cell.content}`,
      );
    }
  }

  const [subtotalRow, grandRow] = rabPdf.buildPdfBodyRows([
    { kind: "subtotal", level: 0, text: "Total G", amount: 6973312.5, indent: 0 },
    { kind: "grand_total", text: "GRAND TOTAL", amount: 6000, indent: 0 },
  ]);
  assert.equal(subtotalRow[1].content, "6.973.312,50");
  assert.equal(grandRow[1].content, "6.000");

  // The recap box on the rendered page uses the same adaptive format.
  const fractionalDoc = await rabPdf.buildRabPdf(
    detail([item("a", { volume: 1, unitPrice: 6973312.5 })]),
    { compress: false },
  );
  assert.ok(pdfAllStrings(fractionalDoc).includes("Rp 6.973.312,50"));
  const integerDoc = await rabPdf.buildRabPdf(
    detail([item("a", { volume: 2, unitPrice: 2000 })]),
    { compress: false },
  );
  const integerStrings = pdfAllStrings(integerDoc);
  assert.ok(integerStrings.includes("Rp 4.000"));
  assert.ok(!integerStrings.some((value) => value.includes(",00")));
});

/* -------------------------------------------------------------------------- */
/*  5. Optional / empty fields                                                */
/* -------------------------------------------------------------------------- */

test("empty fields: blank descriptions fall back to \"Tanpa uraian\" in data and PDF", async () => {
  for (const description of ["", "   "]) {
    const data = rabPdf.buildRabPdfData(detail([item("a", { description })]));
    assert.equal(data.rows.find((row) => row.kind === "item").text, "Tanpa uraian");
  }
  const trimmed = rabPdf.buildRabPdfData(
    detail([item("a", { description: "  Beton bertulang  " })]),
  );
  assert.equal(trimmed.rows.find((row) => row.kind === "item").text, "Beton bertulang");

  const doc = await rabPdf.buildRabPdf(detail([item("a", { description: "" })]), {
    compress: false,
  });
  assert.ok(pdfAllStrings(doc).includes("Tanpa uraian"));
});

test("empty fields: blank client/location/project render as em dashes, date falls back to createdAt", async () => {
  const blankHeader = await rabPdf.buildRabPdf(
    detail([item("a")], { client: "", location: "", projectName: "", title: "" }),
    { compress: false },
  );
  assertValidPdf(blankHeader);
  const page1 = pdfPageStrings(blankHeader)[0];
  assert.equal(
    page1.filter((value) => value === "—").length,
    3,
    "project, client and location cells must each render an em dash",
  );

  const createdAtFallback = await rabPdf.buildRabPdf(
    detail([item("a")], { date: "", createdAt: "2025-03-04T00:00:00Z" }),
    { compress: false },
  );
  assert.ok(pdfAllStrings(createdAtFallback).includes("4 Mar 2025"));

  // No date and no createdAt at all: the header must still render (with an
  // em dash date cell) instead of throwing on an invalid Date.
  const noDate = await rabPdf.buildRabPdf(
    detail([item("a")], { date: "", createdAt: "" }),
    { compress: false },
  );
  assertValidPdf(noDate);
  assert.equal(pdfPageStrings(noDate)[0].filter((value) => value === "—").length, 1);
});

test("company profile: full identity renders name/contact/footer; empty and whitespace profiles stay clean", async () => {
  const fullProfile = {
    name: "PT Contoh Jaya",
    address: "Jl. Merdeka 1",
    phone: "021-123456",
    email: "halo@contoh.id",
    currency: "IDR",
  };
  const fullDoc = await rabPdf.buildRabPdf(detail([item("a")]), {
    compress: false,
    company: fullProfile,
  });
  const fullStrings = pdfAllStrings(fullDoc);
  assert.ok(fullStrings.includes("PT Contoh Jaya"));
  assert.ok(fullStrings.includes("021-123456  ·  halo@contoh.id"));
  assert.ok(fullStrings.includes("PT Contoh Jaya  ·  Dibuat dengan RAB Mini"));

  for (const [label, options] of [
    ["empty profile", { compress: false, company: EMPTY_PROFILE }],
    ["default profile", { compress: false }],
  ]) {
    const doc = await rabPdf.buildRabPdf(detail([item("a")]), options);
    const strings = pdfAllStrings(doc);
    assert.ok(strings.includes("Dibuat dengan RAB Mini"), label);
    assert.ok(
      !strings.some((value) => value.includes("·") && value.trim().startsWith("·")),
      `${label}: footer must not start with a dangling separator`,
    );
    assert.ok(
      !strings.some((value) => value === "Dibuat dengan RAB Mini  ·"),
      `${label}: footer must not end with a dangling separator`,
    );
  }
  // The shipped default profile really is the empty one.
  assert.deepEqual(profileModule.companyProfile, EMPTY_PROFILE);

  // Whitespace-only name is treated as absent (no blank name line, clean
  // footer) while a real phone number still renders the contact line.
  const whitespaceDoc = await rabPdf.buildRabPdf(detail([item("a")]), {
    compress: false,
    company: { name: "   ", address: "", phone: "021-999", email: "", currency: "IDR" },
  });
  const whitespaceStrings = pdfAllStrings(whitespaceDoc);
  assert.ok(whitespaceStrings.includes("Dibuat dengan RAB Mini"));
  assert.ok(!whitespaceStrings.some((value) => value.includes("  ·  Dibuat")));
  assert.ok(whitespaceStrings.includes("021-999"));
});

test("preparedBy: provided name signs the first column; omitted or whitespace leaves signature lines blank", async () => {
  const placeholder = "(nama & jabatan)";

  const provided = await rabPdf.buildRabPdf(detail([item("a")]), {
    compress: false,
    preparedBy: "Budi Santoso",
  });
  const providedStrings = pdfAllStrings(provided);
  assert.equal(providedStrings.filter((value) => value === "Budi Santoso").length, 1);
  assert.equal(providedStrings.filter((value) => value === placeholder).length, 0);

  for (const preparedBy of [undefined, "   "]) {
    const doc = await rabPdf.buildRabPdf(detail([item("a")]), {
      compress: false,
      ...(preparedBy === undefined ? {} : { preparedBy }),
    });
    const strings = pdfAllStrings(doc);
    assert.equal(
      strings.filter((value) => value === placeholder).length,
      0,
      `preparedBy=${JSON.stringify(preparedBy)} must never render placeholder text`,
    );
    for (const label of ["Dibuat oleh", "Diperiksa oleh", "Disetujui oleh"]) {
      assert.ok(strings.includes(label), `signature label ${label} must stay visible`);
    }
  }
});

test("rabPdfFileName: slug, year and fallback edge cases", () => {
  const currentYear = String(new Date().getFullYear());

  assert.equal(
    rabPdf.rabPdfFileName(detail([], { projectName: "Renovasi Rumah 2026!", date: "2026-01-01" })),
    "RAB_Renovasi_Rumah_2026_2026.pdf",
  );
  // Empty project and title fall back to the "RAB" source name.
  assert.equal(
    rabPdf.rabPdfFileName(detail([], { projectName: "", title: "", date: "", createdAt: "" })),
    `RAB_RAB_${currentYear}.pdf`,
  );
  // A symbols-only name slugs to nothing and uses the Dokumen fallback.
  assert.equal(
    rabPdf.rabPdfFileName(detail([], { projectName: "!!! ???", date: "2024-05-05" })),
    "RAB_Dokumen_2024.pdf",
  );
  // Empty date falls back to the createdAt year; a valid date wins.
  assert.equal(
    rabPdf.rabPdfFileName(
      detail([], { projectName: "Proyek", date: "", createdAt: "2025-05-05T00:00:00Z" }),
    ),
    "RAB_Proyek_2025.pdf",
  );
  assert.equal(
    rabPdf.rabPdfFileName(
      detail([], { projectName: "Proyek", date: "2031-01-01", createdAt: "2025-05-05T00:00:00Z" }),
    ),
    "RAB_Proyek_2031.pdf",
  );
  // Long names are slug-capped at 60 chars.
  const longName = rabPdf.rabPdfFileName(
    detail([], { projectName: "x".repeat(100), date: "2026-01-01" }),
  );
  assert.equal(longName, `RAB_${"x".repeat(60)}_2026.pdf`);
  assert.match(longName, /^RAB_[A-Za-z0-9_]+_\d{4}\.pdf$/);
});
