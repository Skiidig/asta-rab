#!/usr/bin/env node
/**
 * Extension Phase C — zero-dependency mutation testing runner.
 *
 * Targets core high-risk source modules only and runs their targeted tests for
 * each mutant. Every mutant is wrapped in try/finally and the EXACT original
 * file bytes (Buffer) are restored before/after every execution; at the end
 * the runner verifies `git diff --quiet` for every touched source file.
 *
 * Zero new dependencies: uses TypeScript already present in node_modules,
 * Node built-ins, and the repo's existing tests.
 *
 * Usage:
 *   node scripts/mutation-runner.mjs [--module=calc,ahsp,...] [--output=path]
 *                                   [--max=N] [--list]
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const rootRequire = createRequire(import.meta.url);
const ts = rootRequire(path.join(ROOT, "node_modules/typescript"));

const args = process.argv.slice(2);
const argValue = (prefix) => {
  const match = args.find((arg) => arg.startsWith(`${prefix}=`));
  return match ? match.slice(prefix.length + 1) : null;
};
const hasFlag = (flag) => args.includes(flag);
const ONLY_MODULES = (argValue("--module") ?? "")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);
const OUTPUT_PATH = argValue("--output");
const MAX_MUTANTS = argValue("--max") ? Number(argValue("--max")) : null;
const LIST_ONLY = hasFlag("--list");

const FUZZ_TESTS = ["scripts/marathon-financial-fuzz.test.mjs"];
const IMPORT_TESTS = ["scripts/marathon-import-export-hardening.test.mjs"];
const SANITIZE_TESTS = ["scripts/w2-parsing-export-guards.test.mjs"];
const SAVE_TESTS = ["scripts/marathon-save-queue-resilience.test.mjs"];
const ERROR_TESTS = ["scripts/marathon-save-queue-resilience.test.mjs"];

/**
 * Modules and their targeted tests. Function filters keep mutation scope on
 * the core high-risk logic (parsers/sanitizers/state machine) instead of
 * cosmetic or React-only helpers.
 */
const MODULES = [
  {
    id: "calc",
    file: "src/lib/rab-calc.ts",
    functions: [
      "calculateItemAmount",
      "itemAmountScaled",
      "scaledAmountToNumber",
      "calculateRabTotalScaled",
      "amountToScaled",
      "sumAmounts",
      "calculateRabTotal",
      "pow10",
      "decimalToScaledInteger",
      "scaledIntegerToDecimal",
      "quantizePercent",
      "normalizePercent",
      "calculateRabTotalsFromSubtotal",
      "applyPpnToScaledSubtotal",
      "calculateRabTotals",
      "countFilledItems",
      "sanitizeNumber",
      "quantizeNonNegative",
      "quantizeRabVolume",
      "quantizeRabUnitPrice",
    ],
    tests: [...FUZZ_TESTS, "scripts/marathon-mutation-killers.test.mjs"],
    timeoutMs: 10_000,
    equivalents: [],
  },
  {
    id: "ahsp",
    file: "src/lib/ahsp.ts",
    functions: null,
    tests: [...FUZZ_TESTS, "scripts/marathon-mutation-killers.test.mjs"],
    timeoutMs: 10_000,
    equivalents: [],
  },
  {
    id: "import-export",
    files: [
      {
        file: "src/lib/excel-import.ts",
        includeTopLevel: false,
        functions: [
          "columnLetter",
          "normalizeHeader",
          "combineHeaderRows",
          "looksLikeHeaderContinuation",
          "isNumericHeaderCell",
          "isHeaderContinuationCell",
          "isHeaderContinuationRow",
          "resolveHeader",
          "mapColumns",
          "detectHeaderRow",
          "selectInitialSheet",
          "inspectSpreadsheetNumber",
          "parseSpreadsheetNumber",
          "normalizeSpreadsheetUnit",
          "isSupportedExcelFileName",
          "hasValidExcelMagicBytes",
          "hasZipMagicBytes",
          "hasOleMagicBytes",
        ],
      },
      {
        file: "src/lib/rab-excel.ts",
        includeTopLevel: false,
        functions: [
          "sanitizeExcelText",
          "buildExcelSumFormula",
          "rabExcelFileName",
        ],
      },
    ],
    tests: [...IMPORT_TESTS, ...SANITIZE_TESTS, "scripts/w1-input-sanitization.test.mjs", "scripts/marathon-mutation-killers.test.mjs"],
    testNamePattern:
      "selectInitialSheet|resolveHeader|short group heading|classification recognizes|plain merged heading|exported workbook re-imports|import side:|export neutralizes|sanitizeExcelText|export filenames|parseNumberInput|inspectSpreadsheetNumber|normalizeSpreadsheetUnit|column mapping|header helpers|headerless sheet|parseWorkbookFile rejects|isSupportedExcelFileName|hasValidExcelMagicBytes|classifyImportMatrix W2|mutation kill \\(import\\)",
    timeoutMs: 12_000,
    equivalents: [],
  },
  {
    id: "save-queue",
    file: "src/lib/save-queue.ts",
    functions: null,
    tests: [...SAVE_TESTS, "scripts/marathon-mutation-killers.test.mjs"],
    testNamePattern: "SaveQueue:|mutation kill \\(save\\)",
    timeoutMs: 10_000,
    equivalents: [],
  },
  {
    id: "errors",
    file: "src/lib/supabase/errors.ts",
    functions: ["isNetworkError", "isAuthSessionError", "mapSupabaseError"],
    tests: [...ERROR_TESTS, "scripts/marathon-mutation-killers.test.mjs"],
    testNamePattern: "mapSupabaseError|mutation kill \\(errors\\)",
    timeoutMs: 10_000,
    equivalents: [],
  },
];

const BINARY_REPLACEMENTS = new Map([
  [ts.SyntaxKind.PlusToken, "-"],
  [ts.SyntaxKind.MinusToken, "+"],
  [ts.SyntaxKind.AsteriskToken, "/"],
  [ts.SyntaxKind.SlashToken, "*"],
  [ts.SyntaxKind.PercentToken, "*"],
  [ts.SyntaxKind.AsteriskAsteriskToken, "*"],
  [ts.SyntaxKind.LessThanToken, "<="],
  [ts.SyntaxKind.LessThanEqualsToken, "<"],
  [ts.SyntaxKind.GreaterThanToken, ">="],
  [ts.SyntaxKind.GreaterThanEqualsToken, ">"],
  [ts.SyntaxKind.EqualsEqualsEqualsToken, "!=="],
  [ts.SyntaxKind.ExclamationEqualsEqualsToken, "==="],
  [ts.SyntaxKind.EqualsEqualsToken, "!="],
  [ts.SyntaxKind.ExclamationEqualsToken, "=="],
  [ts.SyntaxKind.AmpersandAmpersandToken, "||"],
  [ts.SyntaxKind.BarBarToken, "&&"],
]);

function lineCol(sourceFile, position) {
  const { line, character } = sourceFile.getLineAndCharacterOfPosition(position);
  return { line: line + 1, column: character + 1 };
}

function functionNameOf(node) {
  if (
    (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) &&
    node.name
  ) {
    return node.name.getText();
  }
  if (
    ts.isVariableDeclaration(node) &&
    ts.isIdentifier(node.name) &&
    node.initializer &&
    (ts.isArrowFunction(node.initializer) ||
      ts.isFunctionExpression(node.initializer))
  ) {
    return node.name.text;
  }
  return null;
}

function isValidTypeScript(source, filePath) {
  const result = ts.transpileModule(source, {
    fileName: filePath,
    reportDiagnostics: true,
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });
  return !(result.diagnostics ?? []).some(
    (diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error,
  );
}

function collectMutants(fileConfig, source) {
  const filePath = path.join(ROOT, fileConfig.file);
  const sourceFile = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    true,
    fileConfig.file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const allowedFunctions = fileConfig.functions
    ? new Set(fileConfig.functions)
    : null;
  const mutants = [];
  const stack = [];

  const inScope = () =>
    !allowedFunctions ||
    stack.some((name) => allowedFunctions.has(name)) ||
    (stack.length === 0 && fileConfig.includeTopLevel !== false);

  const pushMutant = (node, operator, replacement, originalOverride) => {
    const start = node.getStart(sourceFile);
    const end = node.getEnd();
    const original = originalOverride ?? source.slice(start, end);
    if (original === replacement) return;
    const { line, column } = lineCol(sourceFile, start);
    const mutatedSource =
      source.slice(0, start) + replacement + source.slice(end);
    if (!isValidTypeScript(mutatedSource, filePath)) return;
    const key = `${fileConfig.file}:${line}:${column} [${operator}] ${original
      .replace(/\s+/g, " ")
      .slice(0, 70)} -> ${replacement.replace(/\s+/g, " ").slice(0, 70)}`;
    mutants.push({
      key,
      file: fileConfig.file,
      line,
      column,
      operator,
      original: original.slice(0, 160),
      replacement: replacement.slice(0, 160),
      mutatedSource,
    });
  };

  function visit(node) {
    if (ts.isTypeNode(node)) return;
    if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) {
      return;
    }
    const name = functionNameOf(node);
    if (name) stack.push(name);
    const active = inScope();

    if (active) {
      if (ts.isBinaryExpression(node)) {
        const replacement = BINARY_REPLACEMENTS.get(node.operatorToken.kind);
        if (replacement) {
          const start = node.getStart(sourceFile);
          const operatorStart = node.operatorToken.getStart(sourceFile);
          const operatorEnd = node.operatorToken.getEnd();
          const mutated =
            source.slice(start, operatorStart) +
            replacement +
            source.slice(operatorEnd, node.getEnd());
          pushMutant(
            node,
            `binary ${node.operatorToken.getText(sourceFile)} -> ${replacement}`,
            mutated,
            source.slice(start, node.getEnd()),
          );
        }
      }

      if (
        ts.isPrefixUnaryExpression(node) &&
        node.operator === ts.SyntaxKind.ExclamationToken
      ) {
        pushMutant(node, "unary ! removal", node.operand.getText(sourceFile));
      }

      if (ts.isNumericLiteral(node)) {
        const text = node.getText(sourceFile).replaceAll("_", "");
        if (/^\d+n$/.test(text)) {
          const next = `${BigInt(text.slice(0, -1)) + 1n}n`;
          pushMutant(node, "bigint literal +1", next);
        } else if (/^\d+$/.test(text)) {
          const next = `${BigInt(text) + 1n}`;
          pushMutant(node, "numeric literal +1", next);
        }
      }

      if (ts.isBooleanLiteral(node)) {
        const next = node.kind === ts.SyntaxKind.TrueKeyword ? "false" : "true";
        pushMutant(node, "boolean literal flip", next);
      }

      if (ts.isConditionalExpression(node)) {
        const condition = node.condition.getText(sourceFile);
        const whenTrue = node.whenTrue.getText(sourceFile);
        const whenFalse = node.whenFalse.getText(sourceFile);
        pushMutant(
          node,
          "conditional branches swap",
          `(${condition} ? ${whenFalse} : ${whenTrue})`,
        );
      }
    }

    ts.forEachChild(node, visit);
    if (name) stack.pop();
  }

  visit(sourceFile);
  return mutants;
}

const restoreHandlers = new Map();

function restoreAll() {
  for (const [file, original] of restoreHandlers) {
    writeFileSync(file, original);
  }
}

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function killProcessTree(child) {
  if (!child.pid) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
    });
  } else {
    try {
      child.kill("SIGKILL");
    } catch {
      // already gone
    }
  }
}

function runTests(moduleConfig, timeoutMs) {
  const args = ["--test"];
  if (moduleConfig.testNamePattern) {
    args.push(`--test-name-pattern=${moduleConfig.testNamePattern}`);
  }
  args.push(...moduleConfig.tests);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      output += "\n[timeout]";
      killProcessTree(child);
    }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      output += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      output += chunk.toString();
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({
        status: code === 0 ? "survived" : "killed",
        code,
        signal,
        timeout: timedOut,
        tail: output.slice(-1600),
      });
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({
        status: "killed",
        code: null,
        signal: null,
        timeout: false,
        tail: `spawn error: ${error.message}`,
      });
    });
  });
}

function gitSourceClean(files) {
  const result = spawnSync("git", ["diff", "--quiet", "--", ...files], {
    cwd: ROOT,
    stdio: "ignore",
  });
  return result.status === 0;
}

async function main() {
  const selectedModules = MODULES.filter(
    (moduleConfig) =>
      ONLY_MODULES.length === 0 || ONLY_MODULES.includes(moduleConfig.id),
  );
  if (selectedModules.length === 0) {
    throw new Error(`module tidak dikenal: ${ONLY_MODULES.join(",")}`);
  }

  const originals = new Map();
  for (const moduleConfig of selectedModules) {
    const files = moduleConfig.files ?? [
      { file: moduleConfig.file, functions: moduleConfig.functions ?? null },
    ];
    for (const fileConfig of files) {
      const absolute = path.join(ROOT, fileConfig.file);
      if (!existsSync(absolute)) throw new Error(`file hilang: ${fileConfig.file}`);
      if (!originals.has(absolute)) {
        originals.set(absolute, readFileSync(absolute));
        restoreHandlers.set(absolute, originals.get(absolute));
      }
    }
  }

  const onSignal = () => {
    restoreAll();
    process.exit(130);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  const allFiles = [...originals.keys()];
  if (!gitSourceClean(allFiles.map((file) => path.relative(ROOT, file)))) {
    throw new Error("source yang ditargetkan sudah kotor sebelum mutation run");
  }

  const results = [];
  for (const moduleConfig of selectedModules) {
    const files = moduleConfig.files ?? [
      { file: moduleConfig.file, functions: moduleConfig.functions ?? null },
    ];
    console.log(`\n=== MUTATION MODULE ${moduleConfig.id} ===`);

    // Baseline must be green before any mutant is run.
    const baseline = await runTests(moduleConfig, moduleConfig.timeoutMs);
    if (baseline.status !== "survived") {
      throw new Error(
        `baseline tests gagal untuk ${moduleConfig.id}: ${baseline.tail}`,
      );
    }

    const mutants = [];
    for (const fileConfig of files) {
      const absolute = path.join(ROOT, fileConfig.file);
      const source = originals.get(absolute).toString("utf8");
      const fileMutants = collectMutants(fileConfig, source);
      for (const mutant of fileMutants) {
        mutants.push({ ...mutant, absolute });
      }
    }
    const limited =
      MAX_MUTANTS && MAX_MUTANTS > 0 ? mutants.slice(0, MAX_MUTANTS) : mutants;

    const equivalents = new Set(moduleConfig.equivalents ?? []);
    let killed = 0;
    let survived = 0;
    let equivalent = 0;
    const survivedList = [];
    const equivalentList = [];
    const killedList = [];

    if (LIST_ONLY) {
      for (const mutant of limited) {
        console.log(`${mutant.key}`);
      }
      continue;
    }

    for (let index = 0; index < limited.length; index += 1) {
      const mutant = limited[index];
      const originalBytes = originals.get(mutant.absolute);
      const originalHash = sha256(originalBytes);
      let outcome;
      try {
        writeFileSync(mutant.absolute, mutant.mutatedSource, "utf8");
        outcome = await runTests(moduleConfig, moduleConfig.timeoutMs);
      } finally {
        writeFileSync(mutant.absolute, originalBytes);
      }
      const restoredHash = sha256(readFileSync(mutant.absolute));
      if (restoredHash !== originalHash) {
        restoreAll();
        throw new Error(`restore mismatch on ${mutant.file} after ${mutant.key}`);
      }
      if (!gitSourceClean(allFiles.map((file) => path.relative(ROOT, file)))) {
        restoreAll();
        throw new Error(`git diff not clean after mutant ${mutant.key}`);
      }

      let verdict = outcome.status;
      if (equivalents.has(mutant.key)) verdict = "equivalent";
      if (verdict === "killed") killed += 1;
      else if (verdict === "equivalent") {
        equivalent += 1;
        equivalentList.push({ key: mutant.key, timeout: outcome.timeout });
      } else {
        survived += 1;
        survivedList.push({ key: mutant.key, timeout: outcome.timeout, tail: outcome.tail });
      }
      if (verdict === "killed") {
        killedList.push({ key: mutant.key, timeout: outcome.timeout });
      }
      console.log(
        `[${moduleConfig.id} ${index + 1}/${limited.length}] ${verdict.toUpperCase()} ${mutant.key}`,
      );
    }

    const total = limited.length;
    const scoreDenominator = total - equivalent;
    const score =
      scoreDenominator === 0 ? 100 : (killed / scoreDenominator) * 100;
    const summary = {
      module: moduleConfig.id,
      total,
      killed,
      survived,
      equivalent,
      score: Number(score.toFixed(2)),
      survivedMutants: survivedList.map((entry) => entry.key),
      equivalentMutants: equivalentList.map((entry) => entry.key),
      killedMutants: killedList.map((entry) => entry.key),
    };
    results.push(summary);
    console.log(`MUTATION_MODULE_RESULT ${JSON.stringify(summary)}`);
  }

  // Final safety: exact original bytes and clean git diff for all files.
  for (const [file, original] of originals) {
    if (sha256(readFileSync(file)) !== sha256(original)) {
      restoreAll();
      throw new Error(`final restore mismatch on ${path.relative(ROOT, file)}`);
    }
  }
  restoreHandlers.clear();
  if (!gitSourceClean(allFiles.map((file) => path.relative(ROOT, file)))) {
    restoreAll();
    throw new Error("final git diff not clean after mutation run");
  }
  console.log("MUTATION_SOURCE_CLEAN_OK");

  const overallKilled = results.reduce((sum, result) => sum + result.killed, 0);
  const overallTotal = results.reduce((sum, result) => sum + result.total, 0);
  const overallEquivalent = results.reduce(
    (sum, result) => sum + result.equivalent,
    0,
  );
  const overallDenominator = overallTotal - overallEquivalent;
  const overallScore =
    overallDenominator === 0 ? 100 : (overallKilled / overallDenominator) * 100;
  const report = {
    generatedAt: new Date().toISOString(),
    modules: results,
    overall: {
      total: overallTotal,
      killed: overallKilled,
      survived: results.reduce((sum, result) => sum + result.survived, 0),
      equivalent: overallEquivalent,
      score: Number(overallScore.toFixed(2)),
    },
  };
  console.log(`MUTATION_REPORT ${JSON.stringify(report)}`);
  if (OUTPUT_PATH) {
    writeFileSync(OUTPUT_PATH, JSON.stringify(report, null, 2), "utf8");
  }
  if (overallScore < 85) {
    console.error(`MUTATION_SCORE_BELOW_THRESHOLD: ${overallScore.toFixed(2)}% < 85%`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  restoreAll();
  console.error(`MUTATION_FAIL: ${error.stack ?? error.message}`);
  process.exitCode = 1;
});
