# Wave 1 Static, Dead-Code, Bundle & Type-Strictness Audit

- **Worker:** W9 (`W9-static-type-bundle-audit`)
- **Scope:** `src/**`, `next.config.ts`, `tsconfig.json`, `eslint.config.mjs`, `package.json` (read-only context)
- **Base commit:** `8b3a300` (`chore(test): add Vitest, RTL, and Playwright E2E harness for Wave 1`)
- **Repository snapshot:** 123 TypeScript/TSX files, 26,119 lines, 53 files with `"use client"`

This audit is intentionally **read-only for application behavior**. The only source edit made by W9 is a type-only cast tightening in `src/lib/profile.ts` (see [Owned-file changes](#owned-file-changes)); everything else is documented here for Wave 2. No Supabase schema, migration (`0002`–`0007`), business rule, or file owned by W1–W8 was touched.

---

## Verification snapshot (before W9 changes)

Tooling was installed with `npm ci` because `node_modules` was absent in the worktree.

| Command | Result | Notes |
| --- | --- | --- |
| `npm run typecheck` (clean worktree, before typegen) | **FAIL** (8 errors) | Missing Next-generated global types: `PageProps` (`src/app/(app)/rab/[id]/page.tsx:19`), `LayoutProps` (`src/app/layout.tsx:41`), and PNG module declarations (`src/components/layout/brand-mark.tsx:3-7`). |
| `npx next typegen` | **PASS** | Generated `.next/types` and `next-env.d.ts` (both gitignored). |
| `npm run typecheck` (after typegen) | **PASS** | Zero errors. |
| `npm run lint` | **PASS** | Zero errors/warnings. |
| `npm test` | **PASS** | 98/98 tests pass. |
| `npm run build` | **PASS** | Next 16.4.6 / Turbopack; 16 routes generated. Bundle sizes below are from this build (raw uncompressed `.js` chunks; excludes the legacy `noModule` polyfill where noted). |

**Static scan inventory:**

- `any` keywords: **0**
- non-null assertions (`!`): **0**
- `@ts-ignore` / `@ts-expect-error` / `@ts-nocheck`: **0**
- `eslint-disable` comments: **1** (`src/components/rab/editor/work-items-table.tsx:840`, justified for TanStack Virtual)
- explicit `as` assertions (TypeScript AST scan): **95** total
  - `as const`: **6**
  - `as unknown as` double casts: **6**
  - Supabase row casts: **24**
  - remaining assertions: UI option values, defensively narrowed invariants, and test-internal helpers
- `"use client"` modules: **53** (all route `page.tsx` / `layout.tsx` files remain server components)
- `lucide-react` imports: **42 files / 182 named icon imports**; no namespace/barrel import (`import * as Icons`) was found.

---

## Findings by severity

| Severity | Count | IDs |
| --- | ---: | --- |
| **Critical** | **0** | — |
| **High** | **2** | H-1, H-2 |
| **Medium** | **5** | M-1 … M-5 |
| **Low** | **9** | L-1 … L-9 |

### Critical

No Critical findings. No runtime-confirmed data loss, security boundary violation, or broken production behavior was found in this static/bundle/type pass.

---

### High

#### H-1 — Feature dialogs and export/import adapters are statically imported into initial route chunks

The heavy third-party libraries themselves are correctly lazy (see [Bundle hygiene verification](#bundle-hygiene-verification)), but the **wrapper modules and parser UI** are statically linked into the route chunks because their React components are imported eagerly:

1. **Excel import parser + dialog on `/rab`**
   - `src/components/rab/rab-view.tsx:7` statically imports `ImportExcelDialog`.
   - The dialog only mounts conditionally (`rab-view.tsx:142-144`), but its module statically imports the full parser module from `@/lib/excel-import` (`src/components/rab/import-excel-dialog.tsx:38-68`; `excel-import.ts` is ~1,900 lines of classification/parsing logic).
   - Build evidence: `/rab` HTML loads `1mfr7n18i_qw3.js` (**48.6 KB raw**, contains `ImportExcelDialog` and import parser strings) even before a user opens the dialog.
2. **PDF export adapter on `/rab` and document lists**
   - `src/components/rab/rab-table.tsx:37` statically imports `useRabPdfExport`; `src/components/rab/export-rab-button.tsx:5` imports the same hook.
   - `src/hooks/use-rab-pdf-export.ts:9` statically imports `downloadRabPdf` / `rabPdfFileName` from `@/lib/rab-pdf` (a ~1,100-line adapter).
   - Build evidence: `/rab` loads `1vtpq6s5xxgqj.js` (**29.2 KB raw**) containing `RabTable` + `useRabPdfExport` + the `rab-pdf` adapter; build also emits `39-kc4r95b1lw.js` (**25.1 KB raw**) with the same table/PDF adapter for the project-detail route path.
3. **Excel/compare export adapters in the editor route**
   - `src/components/rab/editor/document-header.tsx:14-15` statically imports `ExportExcelButton` and `ExportRabButton`.
   - `src/components/rab/export-excel-button.tsx:11` statically imports `@/lib/rab-excel`.
   - `src/components/rab/editor/rab-editor.tsx:20` statically imports `CompareDocumentsDialog`; `src/components/rab/compare-documents-dialog.tsx:36` statically imports `@/lib/rab-compare-excel`.
   - Build evidence: editor route chunk `1nx_2igap9bu4.js` (**130.1 KB raw**) contains the editor, table, compare dialog, compare-Excel adapter, RAB-Excel adapter, and picker dialogs.

**Impact:** Every visit to `/rab` downloads the import parser and PDF adapter even if no import/export is used; every editor visit downloads the full editor plus compare/export adapters. Heavy libraries are still deferred, so this is a **High bundle-hygiene finding**, not a correctness failure.

**Wave 2 recommendation:**
- Lazy-load cold dialogs with `next/dynamic` (e.g. `ImportExcelDialog`, `CompareDocumentsDialog`, `DuplicateDocumentDialog`, `CatalogPickerDialog`, `AhspPickerDialog`) while keeping open-state conditional mounting.
- Move the exporter function imports into the click handler: `const { downloadRabExcel } = await import("@/lib/rab-excel")` (and similarly for `rab-pdf`, `rab-compare-excel`, and `excel-import` parser), or split thin button components from adapter modules.
- Keep `exceljs` / `jspdf` / `jspdf-autotable` as `import(...)` (already true) and add a build-budget check to CI if possible.

#### H-2 — Root layout mounts `DataProvider` on public/unauthenticated routes

- `src/app/layout.tsx:5,52-56` wraps every route in `ThemeProvider` → `AuthProvider` → `DataProvider` → `Toaster`.
- `src/components/providers/data-provider.tsx:14-61` statically imports the workspace data layer (`@/lib/supabase/data`, `migrate`, `legacy-migration`, `duplicate-rab`, `save-queue`, `rab-hierarchy`, `rab-calc`, `errors`).
- Build evidence:
  - `06r5hft83y5ap.js` (**45.5 KB raw**, data provider + data layer + migration/save queue/duplicate code) is loaded by `/` (`776.4 KB` raw initial JS), `/login` (`845.8 KB`), and `/register` (`845.8 KB`).
  - `@supabase/supabase-js` is another `007s1c88m0hzp.js` (**244.0 KB raw**) loaded on those same public routes. `AuthProvider` legitimately needs Supabase on `/login` and `/register`, but the `/` redirect shell needs neither workspace data nor auth client state on the client.

**Impact:** Public authentication pages and the redirect shell pay for workspace cache/queue/migration code that cannot be used until authentication succeeds. This is also a client/server composition concern: the provider belongs to the authenticated `(app)` boundary.

**Wave 2 recommendation:**
- Keep only `ThemeProvider` and `Toaster` in the root layout.
- Mount `DataProvider` inside `src/app/(app)/layout.tsx` (above `ProtectedShell`/authenticated views) or inside a small authenticated wrapper, and keep `AuthProvider` only on routes that need auth UI (`(app)`, `/login`, `/register`).
- Consider dynamically importing `migrateLegacySnapshot` inside `runMigration` (`data-provider.tsx:1587`) and the duplicate orchestration only when invoked, so the always-loaded provider chunk shrinks further.
- This changes provider composition and must be validated against `AuthGate` redirect behavior and existing UI tests; do not do it as part of the W9 type-only pass.

---

### Medium

#### M-1 — Duplicate summary algorithm (`summarizeDisplayRows` vs `summarizeGroups`) and dead fallback branch

- `src/components/rab/editor/rab-summary.tsx:18-73` reimplements the exact algorithm in `src/lib/rab-hierarchy.ts:1059-1114` (`summarizeGroups`): same row loop, same `group-${rows.length}` keys, same ungrouped bucket, same amounts.
- `src/components/rab/editor/rab-summary.tsx:96-99` uses the local helper whenever `displayRows` is truthy, otherwise falls back to `summarizeGroups(items)`.
- The only production caller, `src/components/rab/editor/rab-editor.tsx:456`, always passes `displayRows`; therefore the fallback branch and the `items` prop usage in `rab-summary.tsx:89,93,97` are effectively unreachable in the current app.
- The doc comment at `src/components/rab/editor/rab-summary.tsx:78-81` is stale: it says values are computed through `summarizeGroups` → `buildDisplayRows`, but the component uses the local copy.

**Risk:** Any future fix to group reconciliation (e.g. duplicate labels, ungrouped rows, rounding, sorting) applied to only one copy will make the on-screen recap diverge from PDF/Excel/compare recaps. **Wave 2 recommendation:** move a pure `summarizeDisplayRows(displayRows, ungroupedLabel)` into `rab-hierarchy.ts` and have both `summarizeGroups` and `RabSummary` call it; drop the unused `items` prop/fallback or cover it with an explicit contract test; update the comment.

#### M-2 — Supabase client is untyped; 24 row/result casts bypass schema checking

- `src/lib/supabase/client.ts:1,30` calls `createClient(url, publishableKey, ...)` without a `Database` generic. Query results are therefore structurally untyped at the call boundary.
- Casts found:
  - `src/lib/supabase/data.ts` (13): lines `285, 312, 324, 368, 400, 442, 460, 504, 534, 600, 620, 702, 804`
  - `src/lib/supabase/ahsp.ts` (8): lines `124, 137, 185, 209, 231, 249, 276, 294`
  - `src/lib/supabase/catalog.ts` (3): lines `70, 90, 108`
- Runtime mappers (`mapProjectRow`, `mapDocumentSummaryRow`, `mapWorkItemRow`, `mapAhspAnalysisRow`, `mapCatalogRow`, `asText`, `asNonNegativeNumber`, `normalize*Category`) do defensive coercion, which materially limits runtime risk today. However, a DB/view/migration drift (for example the `rab_document_summaries` fallback path in `data.ts:272-341`) will not be caught by `tsc`.

**Wave 2 recommendation:** add a hand-written `Database` type that mirrors existing schemas/migrations `0002`–`0007` (no schema change), parameterize `createClient<Database>` (or a `TypedSupabaseClient` alias), and remove the `as Row` casts. Keep mapper runtime normalization as defense in depth.

#### M-3 — Six `as unknown as` double casts plus one extra PDF cast

- `src/lib/rab-excel.ts:142,144` — dynamic `import("exceljs")` result cast through `unknown` to access CJS `.default` / namespace.
- `src/lib/excel-import.ts:1703,1705` — identical duplicate loader with identical double casts.
- `src/lib/rab-pdf.ts:638,1082` — `doc as unknown as { lastAutoTable?: { finalY: number } }` to read the `jspdf-autotable` plugin attachment.
- `src/lib/rab-pdf.ts:992` — `new jsPDF(...) as PdfDocument` (lower risk; constructor shape from dynamic module).

**Mitigations already present:** both Excel loaders check `typeof candidate.Workbook === "function"` before returning `candidate`; PDF code falls back to `startY`/`tableStartY` when `lastAutoTable` is absent; existing tests exercise PDF/Excel output.

**Residual risk:** the double casts suppress module-shape errors at compile time. If a bundler/exports shape changes, failure moves to runtime. **Wave 2 recommendation:** introduce one shared, runtime-checked `loadExcelJs` helper returning a narrowed type without double casts; add a module augmentation (or one small typed helper) for `lastAutoTable`; remove the duplicate loader.

#### M-4 — Duplicated user-scoped cache/dedupe/listener machinery in `useAhsp` and `useCatalog`

- `src/hooks/use-ahsp.ts:28-270` and `src/hooks/use-catalog.ts:29-115` independently implement the same module-level pattern: `activeOwnerId`, per-user cache, in-flight deduplication, listener sets, owner sync on user change, notification loops, owner-scoped optimistic mutation.
- The hooks have diverged details (AHSP has item cache/in-flight maps and sorting; catalog has mutation fallback `Dispatch`), making auth-switch behavior easy to fix in one place and miss in the other.

**Wave 2 recommendation:** extract a small generic user-scoped store/dedupe helper (or shared utility) and add tests for stale-response rejection and owner switch; preserve existing hook return shapes. Classify as maintainability/regression risk, not a current functional bug.

#### M-5 — Clean-checkout `npm run typecheck` fails until `next typegen` runs

- In a fresh worktree without `.next/types` or `next-env.d.ts`, `npm run typecheck` fails with 8 errors (`PageProps`, `LayoutProps`, and 5 `*.png` module declarations) even though application code is type-correct.
- `next-env.d.ts` and `/.next/` are gitignored (`.gitignore` lines 29-31, 53), so a fresh checkout/CI job that runs only `npm run typecheck` will fail before any W9/W1-W8 change is evaluated.
- Running `npx next typegen` (or a build) first makes `npm run typecheck` pass.

**Wave 2 recommendation:** document/encode the order in CI and verification tooling: `next typegen` → `tsc --noEmit`. A `pretypecheck` script or CI step would fix this; that requires `package.json` ownership outside W9, so it is left for Wave 2.

---

### Low

#### L-1 — Zero-reference and dead exported surface

- `src/lib/legacy-migration.ts:57` — `MigrationMarkerInput` is a dead interface: it extends `LegacyMigrationSummary` (`lines 51-55`) and redeclares the exact same three fields; no references anywhere. Remove.
- `src/lib/format.ts:24` — `formatIDR` has zero code references (only a comment mention at `format.ts:39`; UI uses `formatIDRMoney`/`formatIDRPrecise`). Remove or document as a deliberate public formatter.
- Unused UI primitive exports (no imports outside their defining file):
  - `src/components/ui/card.tsx:38,54,64` — `CardDescription`, `CardFooter`
  - `src/components/ui/dialog.tsx:10-11,82-83` — `DialogTrigger`, `DialogClose`
  - `src/components/ui/dropdown-menu.tsx:80,125,139,142` — `DropdownMenuCheckboxItem`, `DropdownMenuShortcut`
  - `src/components/ui/select.tsx:102,117` — `SelectGroupLabel`
  - `src/components/ui/badge.tsx:6,55` — `badgeVariants` (internal use only at line 43)
  - `src/components/ui/button.tsx:8,41,89` — `buttonVariants`, `ButtonProps` (internal use only)
- Test-only exports (no production references; consumed by `scripts/autosave.test.mjs` / `scripts/calc-core.test.mjs` / `scripts/test-excel-import.mjs`): `signedMoney` (`src/components/rab/compare-documents-dialog.tsx:61`), `parseSpreadsheetNumber` (`src/lib/excel-import.ts:527`), `formatQuantityForEditing` (`src/lib/volume-format.ts:59`), `cleanNumber` (`src/lib/volume-format.ts:18`), and the PDF/Excel/AHSP low-level helpers listed in the export scan.
- **Wave 2 recommendation:** delete the truly dead interface/function; for UI primitives decide whether to retain as a documented design-system surface or de-export; keep test seams intentionally documented (or move test helpers into a test-support module) rather than leaving accidental `export`s.

#### L-2 — Over-exported internal helpers/types (119 exports with no external source references)

The export scan found **119 exported symbols referenced only inside their own file** (plus the zero-reference and test-only cases above). Representative high-value cleanup candidates:

- `src/lib/save-queue.ts:123` `createClientId` — used only internally at line 416.
- `src/lib/excel-import.ts:134,162,179,536,919,1684` — `normalizeHeader`, `combineHeaderRows`, `looksLikeHeaderContinuation`, `normalizeSpreadsheetUnit`, `detectCodeColumn`, `hasValidExcelMagicBytes`; all used internally only.
- `src/lib/rab-collapse.ts:23,59,105,126,144` — `collectGroupMeta`, `applyCollapsedGroups`, `groupIdentities`, `groupStructureSignature`, `resolveCollapsedIds`; the component uses `buildCollapseView`/`collectGroupMeta`, while internal helpers are exported unnecessarily.
- `src/lib/rab-hierarchy.ts:105,465` — `hasHierarchy`, `lastContext` internal only (plus several placement/summary type exports).
- `src/lib/rab-pdf.ts:150,979` — `buildRabPdfRecapData`, `buildRabPdf` internal only (and several row/options types).
- Duplicated/redundant exported types throughout `supabase/data.ts`, `supabase/ahsp.ts`, `supabase/catalog.ts`, `excel-import.ts`, `save-queue.ts` (`*Row`, `*Input`, `*Patch`), `ui/button.tsx`, `ui/badge.tsx`, etc.

**Wave 2 recommendation:** reduce `export` to local declarations where no module boundary needs them; keep exports only for public module contracts and tested seams. This is low risk but should be done in a dedicated mechanical pass with a fresh reference scan.

#### L-3 — Dead `DataContext` members still published and in memo dependencies

- Declared in `DataContextValue`: `getDocument` (`src/components/providers/data-provider.tsx:387`), `getDocumentSaveState` (`:448`), `flushDocumentWrites` (`:452`).
- Implemented at `:972`, `:1547`, `:904`; published in the context value at `:1606`, `:1628-1630` and in the `useMemo` dependency list at `:1644`, `:1666-1668`.
- No consumer outside `data-provider.tsx` uses any of these three (`getDocumentSaveState` is superseded by the external-store hook `useDocumentSaveState` at `:1691-1699`, used by `save-status.tsx:51`; `flushDocumentWrites` is only used internally by structural operations).

**Wave 2 recommendation:** remove `getDocument`, `getDocumentSaveState`, and `flushDocumentWrites` from `DataContextValue`/value/deps; keep the internal `flushDocumentWrites` callback for `createGroupWithItem`/`renameGroup`/`moveItemToGroup`/`reorderItem`.

#### L-4 — Duplicated small helpers and filename/error logic

- `loadExcelJs` duplicated verbatim: `src/lib/rab-excel.ts:140-146` and `src/lib/excel-import.ts:1701-1707` (both dynamic import + CJS default/namespace fallback).
- UUID fallback generation duplicated: `src/lib/supabase/migrate.ts:16-37` (`createUuid`) and `src/lib/save-queue.ts:123-135` (`createClientId`).
- File-name slug/year logic duplicated: `src/lib/rab-excel.ts:121-131`, `src/lib/rab-pdf.ts:235-245`, `src/lib/rab-compare-excel.ts:115-132`; the last re-implements slugification instead of using `slugifyFileName` (`src/lib/supabase/shared.ts:26-39`).
- Error-message extraction duplicated in `src/lib/errors.ts:2-14`, `src/lib/auth/messages.ts:57-64`, and `src/lib/save-queue.ts:117-121`.

**Wave 2 recommendation:** consolidate to shared pure helpers where it does not force a heavy module into the initial bundle (keep the Excel loader split if bundler boundaries require it). Low risk, small maintenance win.

#### L-5 — Weak nullability / validation checks

- `src/lib/format.ts:68-69` — `formatDate(value)` calls `new Date(value)` and passes it to `Intl.DateTimeFormat` without checking `Number.isFinite(date.getTime())`; an invalid stored date string can throw a `RangeError` during render. Guard and return a fallback (e.g. `"—"`/`""`) in Wave 2.
- `src/lib/profile.ts:40-41` — `typeof stored !== "object"` admits arrays (though `textOr` below safely treats missing keys as fallback). Keep runtime behavior; if hardened later, use a `Record<string, unknown>` guard that excludes arrays.
- `src/lib/supabase/migrate.ts:91` — `project_id: projectIdMap.get(document.projectId) ?? ""` can silently produce an invalid empty UUID if `migrateLegacySnapshot` is called with an inconsistent snapshot (the localStorage reader filters such documents, so normal UI path is safe). Prefer throwing a clear error or skipping invalid documents.
- `src/components/providers/auth-provider.tsx:149,177` — `user_metadata` is cast to `Record<string, unknown>`; `resolveDisplayName`/`resolveCompanyProfile` tolerate missing keys, and `...currentMetadata` at `:183-190` assumes object metadata per Supabase contract. Low risk.
- `src/lib/status.ts:23-24` and `src/lib/ahsp.ts:230-231` — `includes(value as T)` casts are safe at runtime because `includes` uses strict equality, but a shared type-predicate helper would make narrowing explicit.

#### L-6 — Remaining low-risk casts (UI option values and proven invariants)

- 25 casts in Base UI select/callback handlers, e.g. `src/components/rab/import-excel-dialog.tsx:473,604,668-669,923-924,1155-1156,1179-1180`, `src/components/projects/project-form-dialog.tsx:192-193`, `src/components/projects/projects-view.tsx:102-103`, `src/components/rab/editor/work-items-table.tsx:187`, `src/components/rab/ahsp-picker-dialog.tsx:105,132-133`, `src/components/catalog/catalog-view.tsx:146`, `src/components/ahsp/ahsp-view.tsx:151`, and form dialogs. Values come from fixed internal option arrays, so real risk is low; validate against option values if options ever become dynamic.
- `src/components/rab/import-excel-dialog.tsx:756,761` — `mapping[field.key] as number` is guarded by `mappedFields` filtering non-null mappings (`:220-223`); safe today, a helper that narrows the record would remove the cast.
- `src/lib/rab-hierarchy.ts:192,199` (loop index `0..2`), `:596` (after non-empty guard), `:1029-1030` (after non-null/duplicate checks) — assert invariants already established at runtime.
- `src/lib/save-queue.ts:172` — `active.get(key) as Promise<T> | undefined` relies on operation-key type consistency; operation keys are prefixed `add:`/`delete:`, so current call sites are safe. A typed per-operation map would remove the assertion.
- `src/lib/rab-excel.ts:155` (`new Uint8Array(...).buffer as ArrayBuffer`) and `src/lib/rab-excel.ts:670` / `src/lib/rab-compare-excel.ts:205` (values already normalized to string/number) are safe.

#### L-7 — Whole `package.json` bundled into an authenticated client chunk

- `src/lib/app-version.ts:1,7` imports `../../package.json` and exports `packageJson.version`.
- `src/components/layout/app-sidebar.tsx:7,92` consumes `APP_VERSION` in a client component.
- Build evidence: shared authenticated chunk `1jb0ogluevv_x.js` (**33.6 KB raw**) contains the entire package manifest (`name`, `version`, `private`, `scripts`, `dependencies`, `devDependencies`, ...), not just `version`.

**Wave 2 recommendation:** provide `APP_VERSION` from a build-time `NEXT_PUBLIC_*` env value or a tiny generated module so client code does not import `package.json`; keep `package.json` as the source of truth in build tooling.

#### L-8 — Stale comments / documentation drift and one formatting nit

- `src/components/dashboard/migration-banner.tsx:19-21` — comment says the localStorage snapshot is "never modified or removed", but the success path removes it via `markLegacyMigrationComplete` → `clearLegacySnapshot` (`src/lib/legacy-migration.ts:225-242`, call at `:241`), and the UI copy at `:76-77` correctly says it will be cleaned. Update the comment (or confirm intended product behavior; current code and UI agree on cleanup).
- `src/components/rab/editor/rab-summary.tsx:78-81` — stale "via `summarizeGroups` → `buildDisplayRows`" comment while code uses local `summarizeDisplayRows` (see M-1).
- `src/components/layout/brand-mark.tsx:13` — references nonexistent path `src/assets/branding/rev/`; actual imports are from `src/assets/branding/` (`:3-7`).
- `src/lib/format.ts:87` — `export function getInitials(name: string) {  return name` has inconsistent single-line formatting; lint passes because no formatting rule is enabled. Normalize in a formatting pass.

#### L-9 — TypeScript strictness options and suppression hygiene

- `tsconfig.json:7` enables `strict: true`, but does not enable `noUncheckedIndexedAccess` or `exactOptionalPropertyTypes`. Indexed lookups such as `segments[0]`, `rows[index]`, and record lookups rely on manual guards. Enabling either flag is a Wave 2 incremental project (will surface real findings in `rab-hierarchy.ts`, `excel-import.ts`, `supabase/data.ts`); do not flip without triage.
- Only suppression in `src/`: `src/components/rab/editor/work-items-table.tsx:840` (`eslint-disable-next-line react-hooks/incompatible-library`) with an explanatory comment for TanStack Virtual's mutable instance; justified, keep.
- No `@ts-ignore`, `@ts-expect-error`, `any`, or non-null assertions exist in `src/`; preserve this baseline.

---

## Detailed verification

### Dead code and unused export scan

Method: AST/regex scan across `src/`, `scripts/`, and `tests/` for all exported declarations, counting references outside the defining file and excluding declaration lines but retaining comments (so comment-only mentions were checked manually).

Summary:

- **1 zero-code-reference export:** `MigrationMarkerInput` (`src/lib/legacy-migration.ts:57`).
- **1 comment-only export:** `formatIDR` (`src/lib/format.ts:24`; only mentioned in comment at `:39`).
- **119 exports with no external source references** (internal-only exports; representative list in L-2).
- **26 exports referenced only by scripts/tests** (test seams; examples in L-1).
- **Duplicated algorithm:** `src/components/rab/editor/rab-summary.tsx:18-73` vs `src/lib/rab-hierarchy.ts:1059-1114` (M-1).
- **Dead branches/props in app:** `RabSummary` `displayRows` fallback + `items` prop (`rab-summary.tsx:89-99`); `WorkItemsTable` `displayRows` fallback `providedDisplayRows ?? buildDisplayRows(items)` (`work-items-table.tsx:768-769`) is similarly unused by its only caller (`rab-editor.tsx:436`), though harmless and potentially useful for standalone tests.
- **Dead `DataContext` API:** `getDocument`, `getDocumentSaveState`, `flushDocumentWrites` (L-3).

### Bundle hygiene verification

#### Heavy libraries: PASS (dynamic-only at runtime)

| Library | Type-only imports (erased) | Runtime dynamic import(s) | Build evidence |
| --- | --- | --- | --- |
| `exceljs` | `src/lib/rab-excel.ts:1-9`, `src/lib/excel-import.ts:1`, `src/lib/rab-compare-excel.ts:1` | `src/lib/rab-excel.ts:141`, `src/lib/excel-import.ts:1702` (used by compare workbook via `loadExcelJs`, `src/lib/rab-compare-excel.ts:5-10,138`) | Lazy chunk `269vg5ikv1gt3.js` (`909.1 KB raw`) is **not referenced by any route HTML**. |
| `jspdf` / `jspdf-autotable` | `src/lib/rab-pdf.ts:24,251-253` | `src/lib/rab-pdf.ts:262-263` (`Promise.all([import("jspdf"), import("jspdf-autotable")])`) | Lazy chunks `2p5puuwsq3-wx.js` (`409.9 KB raw`) and `2sguqtjd1ku3s.js` (`29.9 KB raw`) are **not referenced by any route HTML**. |

No static runtime import (`import x from "exceljs"|"jspdf"|"jspdf-autotable"` without `type`) exists anywhere in `src/`.

#### Route chunk snapshot (raw JS, from `npm run build` / `.next/server/app/**/*.html`, modern chunks excluding `noModule` polyfill)

| Route shell | Raw JS | Notable chunks / observations |
| --- | ---: | --- |
| `/` | 776.4 KB | `007s1c88m0hzp.js` 244.0 KB (Supabase), `06r5hft83y5ap.js` 45.5 KB (DataProvider/data layer) loaded despite server redirect. |
| `/login`, `/register` | 845.8 KB | Includes Supabase chunk 244.0 KB (needed by Auth), plus DataProvider chunk 45.5 KB (H-2); `3od2uiqk4_gvq.js` 24.8 KB auth form. |
| `/dashboard` | 1,067.3 KB | Adds dashboard-specific chunks (`1zhabrsouuf6t` 113.6 KB, `3z6bd5-tr3ml8` 43.3 KB, `3-ymxlhfcvf51` 34.1 KB, etc.). |
| `/projects` | 1,065.0 KB | Similar shell; `344f87n0x57l8.js` 19.5 KB route chunk. |
| `/rab` | 1,123.7 KB | Adds `1mfr7n18i_qw3.js` **48.6 KB** (import dialog + parser) and `1vtpq6s5xxgqj.js` **29.2 KB** (RabTable + PDF hook/adapter) eagerly (H-1). |
| `/settings` | 1,025.8 KB | `1dwur0p3j2ata.js` 14.4 KB route chunk. |
| Editor route (build chunk) | — | `1nx_2igap9bu4.js` **130.1 KB** contains editor/table/compare/Excel adapters (H-1). Dynamic routes are partially prerendered, so their shell HTML does not list route chunks directly; chunk membership was verified by build output markers and manifests. |

**Icon audit:** `lucide-react` is imported via named symbol imports only (no `import * as Lucide`, no barrel re-export). 42 client/server files import 182 icon names; tree-shaking is viable. `src/lib/navigation.ts:1-8` keeps five nav icons in the shared sidebar bundle, which is expected for persistent navigation. `src/components/ui/button.tsx:1-2` imports `next/link` for `ButtonLink` and is used widely; splitting `ButtonLink` would only save a tiny module and is optional.

### Type-strictness and lint hygiene inventory

| Pattern | Count | Locations / notes |
| --- | ---: | --- |
| `any` keyword | 0 | — |
| non-null assertion `!` | 0 | — |
| `@ts-ignore` / `@ts-expect-error` / `@ts-nocheck` | 0 | — |
| `eslint-disable*` | 1 | `src/components/rab/editor/work-items-table.tsx:840` (justified) |
| `as unknown as` double casts | 6 | `rab-excel.ts:142,144`; `excel-import.ts:1703,1705`; `rab-pdf.ts:638,1082` |
| Supabase row casts | 24 | `data.ts` 13, `ahsp.ts` 8, `catalog.ts` 3 (M-2) |
| Other `as` assertions | 59 | 6 `as const`, 25 UI option/select casts, remaining invariant/test/internal assertions (L-6) |
| Total `as` assertions | 95 | AST scan of `src/**/*.{ts,tsx}` |

### Owned-file changes

- **Modified:** `src/lib/profile.ts:40-42`
  - Before: `const stored = metadata?.company as Partial<CompanyProfile> | undefined;`
  - After: `const stored = metadata?.company as Partial<Record<keyof CompanyProfile, unknown>> | undefined;`
  - **Type/lint-only:** the cast is erased by TypeScript; emitted JavaScript and runtime behavior are unchanged. The narrowed type reflects the real contract: metadata fields arrive as `unknown` and are validated by `textOr` at `profile.ts:52-56`. No other owned file required edits (`status.ts`, `breadcrumbs.ts`, `navigation.ts`, `app-version.ts`, `auth/messages.ts`, `rab-collapse.ts`, `rab-search.ts`, `rab-compare.ts` were reviewed and left untouched).

### Verification after W9 change

- `npm run typecheck` — **PASS**
- `npm run lint` — **PASS**
- `npm test` — **PASS** (98/98)

---

## Prioritized Wave 2 recommendations

1. **Bundle (H-1/H-2):** dynamic-import cold dialogs/adapters; move `DataProvider` into the authenticated `(app)` boundary; re-measure route chunks with `npm run build` against a budget.
2. **Type boundary (M-2/M-3):** type `createClient<Database>` and remove the 24 Supabase row casts; replace the 6 `as unknown as` double casts with one shared checked Excel loader and typed `lastAutoTable` access.
3. **Deduplication (M-1/M-4/L-4):** extract shared `summarizeDisplayRows`, shared user-scoped cache helper, shared Excel loader/UUID/slug/error helpers.
4. **CI/verification (M-5):** run `next typegen` before `tsc --noEmit` in verification/CI.
5. **Dead surface & low-risk hardening (L-1–L-9):** remove zero-reference types/UI exports, drop dead `DataContext` members, guard `formatDate`, fix stale comments, avoid bundling `package.json`, evaluate `noUncheckedIndexedAccess` incrementally.
