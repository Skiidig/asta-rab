#!/usr/bin/env node
/**
 * Single reproducible verification gate for ASTA-RAB.
 *
 * Runs (sequentially, stopping on first failure):
 *   1. typecheck   (tsc --noEmit, strict + noUnusedLocals/noUnusedParameters)
 *   2. lint        (eslint)
 *   3. unit/fuzz/integration tests (node --test scripts/*.test.mjs + test-*.mjs)
 *   4. UI tests    (vitest run)
 *   5. production build (next build)
 *   6. static bundle assertions + repository hygiene assertions
 *
 * Optional: `node scripts/verify-marathon.mjs --with-e2e` also runs Playwright E2E.
 *
 * Zero new dependencies; uses only Node built-ins and the repo's existing tools.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
process.chdir(ROOT);

const WITH_E2E = process.argv.includes("--with-e2e");
const results = [];

function formatMs(ms) {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`;
}

function runStep(label, command) {
  const start = Date.now();
  const result =
    process.platform === "win32"
      ? spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", command], {
          cwd: ROOT,
          stdio: "inherit",
        })
      : spawnSync("sh", ["-c", command], { cwd: ROOT, stdio: "inherit" });
  const durationMs = Date.now() - start;
  const ok = result.status === 0;
  results.push({ label, ok, durationMs });
  if (!ok) {
    console.error(`\n[verify] FAILED: ${label} (exit ${result.status})`);
    process.exit(result.status || 1);
  }
  console.log(`[verify] OK: ${label} (${formatMs(durationMs)})`);
}

function walkFiles(directory) {
  if (!existsSync(directory)) return [];
  const output = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) output.push(...walkFiles(full));
    else output.push(full);
  }
  return output;
}

function gzip9Size(buffer) {
  return zlib.gzipSync(buffer, { level: 9 }).length;
}

function assert(condition, message) {
  if (!condition) {
    console.error(`\n[verify] ASSERTION FAILED: ${message}`);
    process.exit(1);
  }
}

function verifyStaticBundle() {
  const manifestPath = path.join(".next", "build-manifest.json");
  assert(existsSync(manifestPath), "production build manifest is missing");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const rootMainFiles = manifest.rootMainFiles ?? [];
  assert(rootMainFiles.length > 0, "build-manifest rootMainFiles is empty");

  const heavyPattern = /exceljs|jspdf|pdfmake|sheetjs/i;
  let rootRaw = 0;
  let rootGzip = 0;
  for (const entry of rootMainFiles) {
    const full = path.join(".next", entry);
    assert(existsSync(full), `root chunk missing: ${entry}`);
    const buffer = readFileSync(full);
    rootRaw += buffer.length;
    rootGzip += gzip9Size(buffer);
    assert(
      !heavyPattern.test(buffer.toString("latin1")),
      `heavy export library appears in eager root chunk ${entry}`,
    );
  }

  const staticFiles = walkFiles(path.join(".next", "static"));
  const jsFiles = staticFiles.filter((file) => file.endsWith(".js"));
  const cssFiles = staticFiles.filter((file) => file.endsWith(".css"));

  let cssRaw = 0;
  let cssGzip = 0;
  for (const file of cssFiles) {
    const buffer = readFileSync(file);
    cssRaw += buffer.length;
    cssGzip += gzip9Size(buffer);
  }

  let totalStaticRaw = 0;
  let totalStaticGzip = 0;
  const lazyExportChunks = [];
  for (const file of jsFiles) {
    const buffer = readFileSync(file);
    const raw = buffer.length;
    const gz = gzip9Size(buffer);
    totalStaticRaw += raw;
    totalStaticGzip += gz;
    const relative = path.relative(".next", file).replaceAll("\\", "/");
    const isRoot = rootMainFiles.includes(relative);
    if (!isRoot) {
      const text = buffer.toString("latin1");
      if (heavyPattern.test(text)) {
        lazyExportChunks.push({
          file: relative,
          raw,
          gzip: gz,
          exceljs: /exceljs/i.test(text),
          jspdf: /jspdf/i.test(text),
        });
      }
    }
  }
  totalStaticRaw += cssRaw;
  totalStaticGzip += cssGzip;

  const hasExcelLazy = lazyExportChunks.some((chunk) => chunk.exceljs);
  const hasPdfLazy = lazyExportChunks.some((chunk) => chunk.jspdf);
  assert(hasExcelLazy, "expected lazily-loaded ExcelJS chunk not found");
  assert(hasPdfLazy, "expected lazily-loaded jsPDF chunk not found");

  const largestExcel = Math.max(
    0,
    ...lazyExportChunks.filter((chunk) => chunk.exceljs).map((chunk) => chunk.gzip),
  );
  const largestPdf = Math.max(
    0,
    ...lazyExportChunks.filter((chunk) => chunk.jspdf).map((chunk) => chunk.gzip),
  );

  // Regression ceilings (generous headroom over current measured sizes).
  const KB = 1024;
  assert(rootGzip <= 180 * KB, `eager root JS gzip budget exceeded: ${(rootGzip / KB).toFixed(1)}KB`);
  assert(cssGzip <= 30 * KB, `CSS gzip budget exceeded: ${(cssGzip / KB).toFixed(1)}KB`);
  assert(
    totalStaticGzip <= 1400 * KB,
    `total static gzip budget exceeded: ${(totalStaticGzip / KB).toFixed(1)}KB`,
  );
  assert(largestExcel <= 350 * KB, `lazy ExcelJS chunk too large: ${(largestExcel / KB).toFixed(1)}KB`);
  assert(largestPdf <= 200 * KB, `lazy PDF chunk too large: ${(largestPdf / KB).toFixed(1)}KB`);

  console.log(
    "BUNDLE_METRICS " +
      JSON.stringify({
        rootMainJsRawKB: Number((rootRaw / KB).toFixed(1)),
        rootMainJsGzip9KB: Number((rootGzip / KB).toFixed(1)),
        cssRawKB: Number((cssRaw / KB).toFixed(1)),
        cssGzip9KB: Number((cssGzip / KB).toFixed(1)),
        totalStaticRawKB: Number((totalStaticRaw / KB).toFixed(1)),
        totalStaticGzip9KB: Number((totalStaticGzip / KB).toFixed(1)),
        lazyExportChunks: lazyExportChunks
          .sort((a, b) => b.gzip - a.gzip)
          .map((chunk) => ({
            file: chunk.file,
            rawKB: Number((chunk.raw / KB).toFixed(1)),
            gzip9KB: Number((chunk.gzip / KB).toFixed(1)),
            exceljs: chunk.exceljs,
            jspdf: chunk.jspdf,
          })),
      }),
  );
}

function verifyHygiene() {
  for (const forbidden of ["LICENSE", ".commandcode", "_marathon", ".tmp"]) {
    assert(
      !existsSync(path.join(ROOT, forbidden)),
      `forbidden/scratch artifact present at repo root: ${forbidden}`,
    );
  }

  const sourceFiles = walkFiles(path.join(ROOT, "src")).filter((file) =>
    /\.(ts|tsx|css)$/.test(file),
  );
  for (const file of sourceFiles) {
    const source = readFileSync(file, "utf8");
    const relative = path.relative(ROOT, file).replaceAll("\\", "/");
    assert(
      !/\bTODO\b|\bFIXME\b/.test(source),
      `unresolved TODO/FIXME marker in ${relative}`,
    );
    assert(
      !/\bdebugger\b/.test(source),
      `debugger statement in ${relative}`,
    );
    assert(
      !/console\.(log|warn|debug)\(/.test(source),
      `stray console logging in ${relative}`,
    );
  }

  for (const required of [
    "src/app/layout.tsx",
    "src/lib/rab-calc.ts",
    "scripts/verify-marathon.mjs",
    "docs/ASTA-RAB-SUPABASE-AUDIT.md",
  ]) {
    assert(existsSync(path.join(ROOT, required)), `required file missing: ${required}`);
  }
  if (existsSync(path.join(ROOT, "docs/ASTA-RAB-MARATHON-HANDOVER.md"))) {
    const handover = readFileSync(
      path.join(ROOT, "docs/ASTA-RAB-MARATHON-HANDOVER.md"),
      "utf8",
    );
    assert(handover.trim().length > 500, "handover report looks unexpectedly empty");
  }
  console.log("[verify] OK: static bundle assertions & repository hygiene");
}

const startAll = Date.now();
runStep("typecheck", "npm run typecheck");
runStep("lint", "npm run lint");
runStep("node tests (unit/fuzz/integration)", "npm test");
runStep("UI tests (vitest)", "npm run test:ui");
runStep("production build (next build)", "npm run build");
verifyStaticBundle();
verifyHygiene();
if (WITH_E2E) {
  runStep("E2E (playwright)", "npm run test:e2e");
}

const totalMs = Date.now() - startAll;
console.log("\n[verify] SUMMARY");
for (const step of results) {
  console.log(`  ✓ ${step.label} — ${formatMs(step.durationMs)}`);
}
console.log(`  TOTAL — ${formatMs(totalMs)}`);
