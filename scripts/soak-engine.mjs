#!/usr/bin/env node
/**
 * Extension Phase B — sustained concurrency & heap soak.
 *
 * Standalone (NOT part of the fast unit-test glob). Run directly:
 *   node --expose-gc scripts/soak-engine.mjs
 *
 * Defaults to 10 minutes real wall-clock time and samples heapUsed every
 * 30 seconds (override for smoke runs with SOAK_MS / SOAK_SAMPLE_MS).
 *
 * Workload:
 *  - randomized SaveQueue edit bursts across several documents/items
 *  - out-of-order write/document responses, transient faults, null zero-row
 *    responses, failed add recovery and explicit retries
 *  - 1,000-row BOQ totals/display-row recalculations continuously
 *  - periodic handler replacement (no listener accumulation)
 *
 * Fails (exit 1) on any unhandled rejection, queue-map growth beyond a fixed
 * bound after quiescence, or unbounded post-warmup heap growth.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { performance } from "node:perf_hooks";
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
const { SaveQueue } = load("lib/save-queue.ts");

function positiveIntEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${name} tidak valid: ${raw}`);
  }
  return Math.floor(parsed);
}

const SOAK_MS = positiveIntEnv("SOAK_MS", 600_000);
const SAMPLE_MS = positiveIntEnv("SOAK_SAMPLE_MS", 30_000);
const SEED = positiveIntEnv("SOAK_SEED", 0x50a4_c0de);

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

const rng = mulberry32(SEED);
const nextInt = (maxExclusive) => Math.floor(rng() * maxExclusive);
const pick = (values) => values[nextInt(values.length)];
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeItem(itemId, patch = {}) {
  return {
    id: itemId,
    description: "Pekerjaan soak",
    volume: 1,
    unit: "m2",
    unitPrice: 1000,
    createdAt: "",
    ...patch,
  };
}

function makeDocument(documentId, patch = {}) {
  return {
    id: documentId,
    projectId: "project-soak",
    title: "Dokumen soak",
    date: "2026-12-24",
    createdAt: "2026-12-24T00:00:00.000Z",
    ppnEnabled: true,
    ppnRate: 11.5,
    ...patch,
  };
}

const pendingInserts = new Map();

function createFakeOps() {
  return {
    async writeItem(itemId, patch) {
      await delay(nextInt(4));
      if (rng() < 0.07) throw new Error("jaringan putus saat menyimpan item");
      if (rng() < 0.025) return null;
      return makeItem(itemId, patch);
    },
    async writeDocument(documentId, patch) {
      await delay(nextInt(5));
      if (rng() < 0.06) throw new Error("jaringan putus saat menyimpan dokumen");
      return makeDocument(documentId, patch);
    },
    async createItem(documentId, preset) {
      await delay(nextInt(4));
      if (rng() < 0.1) {
        // Simulasikan respons hilang setelah server sebenarnya menyimpan.
        if (rng() < 0.5 && pendingInserts.size < 32) {
          pendingInserts.set(preset.id, {
            documentId,
            item: makeItem(preset.id, preset),
          });
        }
        throw new Error("timeout membuat item");
      }
      return makeItem(preset.id, preset);
    },
    async fetchItem(itemId) {
      await delay(nextInt(2));
      const pending = pendingInserts.get(itemId) ?? null;
      pendingInserts.delete(itemId);
      return pending;
    },
    async deleteItem() {
      await delay(nextInt(3));
      if (rng() < 0.06) throw new Error("jaringan putus saat menghapus item");
    },
  };
}

/* -------------------------------------------------------------------------- */
/*  1,000-row BOQ recalculation workload                                      */
/* -------------------------------------------------------------------------- */

function makeLargeBoq() {
  const units = ["m2", "m3", "m", "kg", "unit", "ls", "titik", "set", "bh", "zak"];
  const items = [];
  for (let index = 0; index < 1000; index += 1) {
    const groupIndex = Math.floor((index * 15) / 1000);
    items.push({
      id: `boq-${index}`,
      description: `Pekerjaan soak ${index}`,
      volume: 1 + (index % 50) + (index % 7) / 8,
      unit: units[index % units.length],
      unitPrice: 1000 + index * 3.25,
      groupName: `Kelompok ${groupIndex} Pekerjaan`,
      subgroupName: `Sub ${groupIndex}-${index % 3}`,
      itemGroupName: index % 5 === 0 ? `Item ${index}` : undefined,
      sortOrder: index + 1,
    });
  }
  return items;
}

const largeItems = makeLargeBoq();
let boqChecksum = 0;

function recalculateLargeBoq() {
  const target = largeItems[nextInt(largeItems.length)];
  target.volume = Number((1 + rng() * 500).toFixed(6));
  target.unitPrice = Number((1000 + rng() * 10_000_000).toFixed(2));
  const totals = calc.calculateRabTotals(largeItems, {
    ppnEnabled: true,
    ppnRate: 11.5,
  });
  if (
    !Number.isFinite(totals.subtotal) ||
    !Number.isFinite(totals.ppnAmount) ||
    !Number.isFinite(totals.grandTotal) ||
    totals.grandTotal < totals.subtotal
  ) {
    throw new Error(`BOQ totals invalid: ${JSON.stringify(totals)}`);
  }
  boqChecksum = (boqChecksum + totals.grandTotal) % 1_000_000_007;
  return totals;
}

function recalculateDisplayRows() {
  const rows = hierarchy.buildDisplayRows(largeItems);
  const summary = hierarchy.summarizeDisplayRows(rows);
  if (!Number.isFinite(summary.total) || summary.itemCount !== largeItems.length) {
    throw new Error(`display rows invalid: ${JSON.stringify(summary)}`);
  }
  boqChecksum = (boqChecksum + rows.length) % 1_000_000_007;
}

/* -------------------------------------------------------------------------- */
/*  Save-queue burst workload                                                 */
/* -------------------------------------------------------------------------- */

const DOCUMENTS = Array.from({ length: 8 }, (_, index) => `doc-soak-${index}`);
const ITEMS_PER_DOC = 6;

function itemIdsFor(documentId) {
  const base = DOCUMENTS.indexOf(documentId) * ITEMS_PER_DOC;
  return Array.from({ length: ITEMS_PER_DOC }, (_, index) => `item-${base + index}`);
}

let changedCalls = 0;
let itemUpdatedCalls = 0;
let documentUpdatedCalls = 0;
let handlerGenerations = 0;

function makeHandlers() {
  handlerGenerations += 1;
  return {
    onChanged: () => {
      changedCalls += 1;
    },
    onItemUpdated: () => {
      itemUpdatedCalls += 1;
    },
    onItemRecovered: () => {
      itemUpdatedCalls += 1;
    },
    onItemDeleted: () => {
      itemUpdatedCalls += 1;
    },
    onDocumentUpdated: () => {
      documentUpdatedCalls += 1;
    },
  };
}

function queueMapSizes(queue) {
  return {
    itemWrites: queue.itemWrites?.size ?? -1,
    documentWrites: queue.documentWrites?.size ?? -1,
    failedOps: queue.failedOps?.size ?? -1,
    activeOps: queue.activeOps?.size ?? -1,
    retrying: queue.retrying?.size ?? -1,
  };
}

function totalMapEntries(sizes) {
  return (
    sizes.itemWrites +
    sizes.documentWrites +
    sizes.failedOps +
    sizes.activeOps +
    sizes.retrying
  );
}

async function runQueueBurst(queue, cycle) {
  const docId = pick(DOCUMENTS);
  const itemIds = itemIdsFor(docId);
  const pending = [];

  const editBurst = 1 + nextInt(5);
  for (let index = 0; index < editBurst; index += 1) {
    const itemId = pick(itemIds);
    queue.updateItem(docId, itemId, {
      volume: Number((rng() * 100).toFixed(6)),
      unitPrice: Number((rng() * 1_000_000).toFixed(2)),
    });
  }

  if (rng() < 0.35) {
    void queue.flushDocument(docId).catch(() => undefined);
  }

  if (rng() < 0.25) {
    pending.push(
      queue
        .updateDocument(docId, {
          title: `Judul ${cycle}`,
          ppnRate: pick([0, 11, 11.5, 12]),
        })
        .catch(() => undefined),
    );
  }

  if (rng() < 0.14) {
    pending.push(
      queue
        .addItem(docId, {
          description: `Item tambahan ${cycle}`,
          volume: 1,
          unit: "m2",
          unitPrice: 2500,
        })
        .catch(() => undefined),
    );
  }

  if (rng() < 0.1) {
    pending.push(
      queue
        .deleteItem(docId, pick(itemIds))
        .catch(() => undefined),
    );
  }

  if (rng() < 0.05) queue.discardItem(pick(itemIds));

  if (rng() < 0.06) {
    queue.flushAllBestEffort();
  }

  pending.push(
    queue
      .flushDocument(docId)
      .catch(async () => {
        await queue.retry(docId).catch(() => undefined);
      }),
  );

  if (rng() < 0.04) {
    const otherDoc = pick(DOCUMENTS);
    pending.push(queue.retry(otherDoc).catch(() => undefined));
  }

  await Promise.allSettled(pending);
  await delay(0);

  // Jangan biarkan kegagalan yang terus-menerus menumpuk tanpa batas;
  // bersihkan dokumen sesekali seperti menutup editor / retry gagal.
  const snapshot = queue.snapshot(docId);
  if (snapshot.phase === "error" || rng() < 0.02) {
    await queue.retry(docId).catch(() => undefined);
    if (queue.snapshot(docId).phase === "error") queue.clearDocument(docId);
  }
}

/* -------------------------------------------------------------------------- */
/*  Heap telemetry and main loop                                              */
/* -------------------------------------------------------------------------- */

const unhandledRejections = [];
process.on("unhandledRejection", (reason) => {
  unhandledRejections.push(reason instanceof Error ? reason.message : String(reason));
});

function heapSample(elapsedMs, queue) {
  if (typeof global.gc === "function") {
    global.gc();
    global.gc();
  }
  const usage = process.memoryUsage();
  return {
    elapsedMs: Math.round(elapsedMs),
    heapUsedMB: Number((usage.heapUsed / 1024 / 1024).toFixed(2)),
    heapTotalMB: Number((usage.heapTotal / 1024 / 1024).toFixed(2)),
    rssMB: Number((usage.rss / 1024 / 1024).toFixed(2)),
    externalMB: Number((usage.external / 1024 / 1024).toFixed(2)),
    queueMaps: queue ? queueMapSizes(queue) : null,
  };
}

const queue = new SaveQueue(createFakeOps(), makeHandlers(), { debounceMs: 1 });
const samples = [];
let maxQueueEntryCount = 0;
let cycles = 0;
let largeRecalcs = 0;
let largeDisplayRecalcs = 0;

const startedAt = performance.now();

// Warm-up so JIT/startup allocation is not mistaken for a leak.
for (let index = 0; index < 40; index += 1) {
  await runQueueBurst(queue, index);
  recalculateLargeBoq();
  largeRecalcs += 1;
}
queue.setHandlers(makeHandlers());
await delay(10);
queue.clearDocument(pick(DOCUMENTS));
queue.clearAll();
await delay(10);

let nextSampleAt = 0;
let sampleIndex = 0;
const initial = heapSample(0, queue);
samples.push(initial);
console.log(
  `SOAK_SAMPLE ${JSON.stringify({
    index: 0,
    ...initial,
  })}`,
);
nextSampleAt = Math.max(1, SAMPLE_MS);

while (true) {
  const elapsed = performance.now() - startedAt;
  if (elapsed >= SOAK_MS) break;

  cycles += 1;
  await runQueueBurst(queue, cycles);

  // Recalculate 1,000-row BOQ continuously (totals each cycle, display rows
  // periodically because it builds the full virtualized display model).
  recalculateLargeBoq();
  largeRecalcs += 1;
  if (cycles % 4 === 0) {
    recalculateDisplayRows();
    largeDisplayRecalcs += 1;
  }

  if (cycles % 250 === 0) {
    queue.setHandlers(makeHandlers());
  }

  if (cycles % 250 === 0) {
    const sizes = queueMapSizes(queue);
    maxQueueEntryCount = Math.max(maxQueueEntryCount, totalMapEntries(sizes));
  }

  const now = performance.now() - startedAt;
  if (now >= nextSampleAt) {
    sampleIndex += 1;
    const sample = heapSample(now, queue);
    samples.push(sample);
    console.log(
      `SOAK_SAMPLE ${JSON.stringify({
        index: sampleIndex,
        ...sample,
      })}`,
    );
    nextSampleAt += SAMPLE_MS;
  }
}

// Final quiescence: drain and clear, then confirm queue maps are empty.
queue.setHandlers(makeHandlers());
queue.clearAll();
await delay(25);
const finalHeap = heapSample(performance.now() - startedAt, queue);
samples.push({ ...finalHeap, final: true });
console.log(`SOAK_SAMPLE ${JSON.stringify({ index: sampleIndex + 1, ...finalHeap, final: true })}`);

const finalMaps = queueMapSizes(queue);
const finalMapEntries = totalMapEntries(finalMaps);
const checkpoints = samples.slice(1, -1); // every-30s samples, excluding initial/final
const firstCheckpoint = checkpoints[0] ?? samples[0];
const lastCheckpoint = checkpoints[checkpoints.length - 1] ?? samples[samples.length - 1];
const heapValues = checkpoints.map((sample) => sample.heapUsedMB);
const minHeapMB = heapValues.length ? Math.min(...heapValues) : finalHeap.heapUsedMB;
const maxHeapMB = heapValues.length ? Math.max(...heapValues) : finalHeap.heapUsedMB;
const heapGrowthMB = Number((lastCheckpoint.heapUsedMB - firstCheckpoint.heapUsedMB).toFixed(2));
const heapRangeMB = Number((maxHeapMB - minHeapMB).toFixed(2));

const result = {
  seed: SEED,
  durationMs: Math.round(performance.now() - startedAt),
  configuredDurationMs: SOAK_MS,
  sampleIntervalMs: SAMPLE_MS,
  cycles,
  largeRecalcs,
  largeDisplayRecalcs,
  handlerGenerations,
  changedCalls,
  itemUpdatedCalls,
  documentUpdatedCalls,
  boqChecksum,
  samples: samples.length,
  heapStartMB: samples[0].heapUsedMB,
  heapFirstCheckpointMB: firstCheckpoint.heapUsedMB,
  heapLastCheckpointMB: lastCheckpoint.heapUsedMB,
  heapFinalMB: finalHeap.heapUsedMB,
  heapGrowthMB,
  heapRangeMB,
  maxQueueEntryCount,
  finalMapEntries,
  finalMaps,
  unhandledRejections: unhandledRejections.length,
  unhandledRejectionMessages: unhandledRejections.slice(0, 5),
};

console.log(`HEAP_SAMPLES_TABLE ${JSON.stringify(samples)}`);
console.log(`SOAK_RESULT ${JSON.stringify(result)}`);

try {
  assert.equal(unhandledRejections.length, 0, `unhandled rejections: ${unhandledRejections.join("; ")}`);
  assert.ok(finalMapEntries === 0, `queue maps not empty after clearAll: ${JSON.stringify(finalMaps)}`);
  assert.ok(maxQueueEntryCount <= 64, `queue maps grew unexpectedly: ${maxQueueEntryCount} entries`);
  // Post-warmup heap must stay bounded: a leak per cycle would grow by
  // hundreds of MB over a 10-minute run; allow GC/JIT noise headroom only.
  assert.ok(
    heapGrowthMB <= 24,
    `unbounded heap growth: +${heapGrowthMB}MB from first to last checkpoint`,
  );
  assert.ok(heapRangeMB <= 40, `heap range too wide: ${heapRangeMB}MB`);
  assert.ok(
    result.durationMs >= Math.max(0, SOAK_MS - 100),
    `soak ended early: ${result.durationMs}ms of ${SOAK_MS}ms`,
  );
  console.log("SOAK_PASS");
} catch (error) {
  console.error(`SOAK_FAIL: ${error.message}`);
  process.exitCode = 1;
}
