# Overnight Hardening Audit — asta-rab

- **Branch:** `chore/overnight-hardening` (base `main` @ `ab42031`)
- **Date (UTC):** 2026-12-21
- **Scope:** read-only audit of `src/**`, `supabase/**`, `scripts/**`, `tests/**`, `package.json`, `vitest.config.ts`
- **Method:** full static read of domain modules, data layer, providers, editors, forms and migrations; automated probe of pure calculation/export modules through the existing `typescript.transpileModule` loader; baseline verification commands.
- **No application code was modified in Phase 1.** The only file written is this document.

---

## Verification baseline (before any change)

| Command | Result |
| --- | --- |
| `npm run typecheck` | PASS (0 errors) |
| `npm run lint` | PASS (0 errors/warnings) |
| `npm test` (`node --test "scripts/*.test.mjs" "scripts/test-*.mjs"`) | PASS — 405 tests |
| `npm run test:ui` (`vitest run`) | PASS — 5 files, 76 tests |
| Static scan of `src/**/*.{ts,tsx}` (125 files) | 0 `any`, 0 `TODO/FIXME/HACK/XXX`, 1 `eslint-disable`, 2 `console.*`, 6 double-cast sites |

The repository is mature: existing waves already hardened RLS, BigInt AHSP/PPN math, save-queue recovery, Excel/PDF pagination, and a11y. This audit therefore focuses on the remaining gaps rather than re-stating covered ground.

---

## Severity summary

| ID | Severity | Area | Finding | Fix in Phase 3 |
| --- | --- | --- | --- | --- |
| H-1 | **High** | Calculation accuracy | PPN/grand total pre-rounds the subtotal to 6 decimals, while Postgres (`numeric(18,6) × numeric(16,2)`) is exact to 8 decimals. Boundary cases diverge by Rp 0,01 between UI/PDF and the database summary (and Excel recalculates to a third cached value). | Yes |
| H-2 | **High** | Validation / import | Excel import accepts numeric cells outside DB column ranges (`volume > 999.999.999.999,999999`, `unit_price > 99.999.999.999.999,99`). Review step reports no problem, then the commit fails mid-insert with `22003` and relies on best-effort rollback. | Yes |
| H-3 | **High** | Validation / import | Import document title has no `maxLength`/length validation (unlike `RabDocumentDialog`), so a >200-char title fails at `createDocumentRecord` with `22001`. Only write path that breaks the `db-limits.ts` contract. | Yes |
| M-1..M-16 | Medium | — | See table below. | No (documented) |
| L-1..L-10 | Low | — | See table below. | No (documented) |

No **Critical** finding was verified. Evidence for the Critical bucket is listed under [Critical checks](#critical-checks-no-findings).

---

## High findings

### H-1 — PPN rounding disagrees with the database at the cent boundary

**Where**
- `src/lib/rab-calc.ts:45` (`RAB_DECIMAL_SCALE = 6`)
- `src/lib/rab-calc.ts:62-63` (`PPN_DENOMINATOR`, `CENTS_TO_SIX_DECIMAL_SCALE`)
- `src/lib/rab-calc.ts:156-161` (`calculateRabTotalsFromSubtotal` quantizes the subtotal to 6 decimals before applying the rate)
- `src/lib/rab-calc.ts:173-178` (`calculateRabTotals` passes the IEEE-754 float sum as the subtotal)
- Reference implementation in SQL: `supabase/schema.sql:430-447`
  (`sum(i.volume * i.unit_price)` exact numeric → `round(subtotal * ppn_rate / 100, 2)`)

**Root cause**

`rab_items.volume` is `numeric(18,6)` and `unit_price` is `numeric(16,2)` (`supabase/schema.sql:52,55`, migrations `0006:28`, `0008:89`), so a line amount is exact to **8 decimals** and the database rounds PPN from that exact subtotal. The client truncates the subtotal to **6 decimals** before applying PPN. When the exact PPN lands within 0,000006 cents of a half-cent boundary, the client rounds down and the database rounds up.

**Verified reproduction (probe through the repo's own TS loader)**

Items (volume, unit price):

| volume | unitPrice | line amount |
| --- | --- | --- |
| 99.299304 | 59,535.73 | 5,911,859.89… |
| 307.843268 | 110,150.00 | 33,908,961.72… |
| 142.057435 | 437,029.65 | 62,082,344.10… |
| 198.413212 | 538,125.98 | 106,772,242.06… |

- Exact subtotal (8 dp): `208,675,407.77272743`
- Exact 11% PPN: `22,954,294.85500002` → database `round(...,2)` = **22,954,294.86**
- Current client (`calculateRabTotals(items, {ppnEnabled:true, ppnRate:11})`): `ppnAmount = 22,954,294.85`, `grandTotal = 231,629,702.622727` → formatted `Rp 231.629.702,62`
- Database summary view for the same rows: PPN `22,954,294.86`, total `231,629,702.63272743` → formatted `Rp 231.629.702,63`

**Impact**

- Document list/dashboard (summary view) and editor/PDF (`calculateRabTotals`) can disagree by Rp 0,01 for the same document; opening a document recomputes totals locally and can change the displayed total.
- The Excel workbook writes the client PPN as a cached result while the formula `ROUND(F<subtotal>*rate/100,2)` is recalculated on load (`workbook.calcProperties.fullCalcOnLoad = true`, `src/lib/rab-excel.ts:697,987`). In the reproduction, an opened workbook recalculates to `.86` while its cached value is `.85`.
- Probability is low per document (about 1 in 400 000 random line sets in a 400 000-sample simulation), but financial totals must not depend on luck; a 1-cent mismatch is a correctness defect in the core calculation the app exists to perform.

**Fix direction (Phase 3)**

Keep `calculateRabTotal` (float sum) untouched — its IEEE-754 behavior is pinned by `scripts/w1-calc-precision.test.mjs`. Fix `calculateRabTotals` / `calculateRabTotalsFromSubtotal` to use **8-decimal** scaled arithmetic:
- quantize each item product exactly from its decimal parts (BigInt, half-up) and sum scaled ticks, or at minimum scale the given subtotal to 8 decimals;
- `PPN_DENOMINATOR = 100 × 10^8`, cents-to-scale factor `10^6`;
- regression test on the fixture above and on `123.456789`, `0.1 + 0.2`, `0.05 @ 11%`, `0.1 @ 5%`, `11.255%`, `150%`, empty items.

---

### H-2 — Excel import does not validate DB numeric ranges; commit fails mid-insert

**Where**
- `src/lib/excel-import.ts:1058-1063` (volume / price parsed, any finite non-negative value is accepted)
- `src/lib/excel-import.ts:1226-1279` (only text-length guards exist today)
- `src/lib/excel-import.ts:438-530` (`inspectSpreadsheetNumber` only rejects non-finite/negative/malformed, no upper bound)
- `src/components/providers/data-provider.tsx:1618-1654` (chunked insert, rollback on failure)
- DB bounds: `supabase/schema.sql:52,55` — `numeric(18,6)` max `999,999,999,999.999999`; `numeric(16,2)` max `99,999,999,999,999.99`

**Evidence**

A workbook whose price cell is `100000000000000` (or a volume `1000000000000`) passes `classifyImportMatrix` as a `kind: "item"` row with no issue. On import, `createDocumentRecord` succeeds first, then the first `insertWorkItemsRecord` chunk raises Postgres `22003` (mapped to “Angka yang dimasukkan melebihi batas yang dapat disimpan.”). The provider then deletes the document as a best-effort rollback (`data-provider.tsx:1646-1653`); if that delete fails (offline/RLS/transient), a partial document remains and the user must remove it manually — the README's documented non-atomic import limitation.

The same gap exists in the manual inline editor (`src/components/rab/editor/number-input.tsx` → `updateWorkItemRecord`, `src/lib/supabase/data.ts:771-776`): an out-of-range value is saved optimistically and fails in the save queue (visible “Gagal menyimpan” status), but this is at least surfaced per document and recoverable by editing the cell. The import path is worse because the failure happens only after the whole review step said “ready” and after the first write.

**Fix direction (Phase 3)**

Validate against DB numeric limits in `classifyImportMatrix` (before a row is marked importable) and report it as a `problem` row:
- `volume > 999_999_999_999.999999` → “Volume melebihi batas maksimum database (…)”;
- `unitPrice > 99_999_999_999_999.99` → “Harga satuan melebihi batas maksimum database (…)”;
- add a regression test that builds a plan with out-of-range rows and asserts `kind === "problem"`, `canImport` requires confirmation, and no row is silently importable.

---

### H-3 — Import title length is unvalidated (violates the `db-limits.ts` write-path contract)

**Where**
- `src/components/rab/import-excel-dialog.tsx:536-542` (title `<Input>` has no `maxLength`, unlike `src/components/rab/rab-document-dialog.tsx:298` and `src/components/rab/editor/document-header.tsx:104`)
- `src/components/rab/import-excel-dialog.tsx` `handleImport` submits `title.trim() || "RAB Impor"` with no length check
- `src/lib/supabase/data.ts:575-593` (`createDocumentRecord` trims but does not clamp the title)
- Contract stated in `src/lib/db-limits.ts:1-10` (“semua jalur penulisan harus memvalidasi atau memotong teks sebelum insert/update”)

**Evidence**

`DB_LIMITS.documentTitle = 200` and `supabase/migrations/0006_security_and_precision.sql` enforces `char_length(title) <= 200`. A user pasting a 250-character title in the import dialog reaches `createDocumentRecord` unchanged and fails with `22001` → “Gagal menyimpan dokumen RAB. Teks yang dimasukkan terlalu panjang.” No document is created, but the import cannot complete and the error is not attached to the title field. Every other create/edit dialog validates its text lengths inline before writing (project, RAB document, catalog, AHSP, AHSP component, group dialogs), so this is the single inconsistent write path.

**Fix direction (Phase 3)**

Mirror `RabDocumentDialog`: `maxLength={DB_LIMITS.documentTitle}` on the title input, an inline error + disabled/blocked submit when `title.trim().length > DB_LIMITS.documentTitle`, and a guard/clamp in `createDocumentRecord` (defense in depth) so no caller can insert an over-limit title. Add a UI test rendering `ImportExcelDialog` (or the classifier-level helper if the component test is impractical) that rejects a 201-character title before `importDocument` is called.

---

## Medium findings (documented; not fixed in Phase 3)

| ID | Location | Finding | Impact / note |
| --- | --- | --- | --- |
| M-1 | `src/components/rab/editor/rab-summary.tsx:149-152` | `ppnEnabledInput` / `ppnRateInput` local state is initialised once and never re-synced when `ppnEnabled` / `ppnRate` props change (e.g. `resync()` after a failed background write, or another tab saving metadata). | Stale form controls can overwrite newer server PPN settings on the next Simpan. Low-frequency; defaults are visually correct on normal navigation. |
| M-2 | `src/components/rab/editor/rab-summary.tsx:43-97` vs `src/lib/rab-hierarchy.ts` (`summarizeGroups`) | Duplicate group summarisation logic. They diverge only for an item whose `groupName` is whitespace-only (screen counts it into the previous group; PDF/Excel/compare place it under ungrouped). Current write paths trim group names, so it is latent. | Maintenance risk and a latent cross-surface mismatch. Tests pin both separately. |
| M-3 | `src/hooks/use-catalog.ts`, `src/hooks/use-ahsp.ts` (`force` refresh path) | A forced refresh starts a second request while an earlier in-flight request may still resolve later; the older response unconditionally writes the module cache and notifies listeners, so UI/cache can flip back to stale data. | Rare; only matters when server data changes between overlapping requests. |
| M-4 | `src/components/rab/import-excel-dialog.tsx` (`handleFileChange`) | Selecting file B while file A is still being parsed has no request-id guard; A resolving later overwrites B's parsed workbook/title. | Low-frequency UI race. |
| M-5 | `src/lib/supabase/data.ts:505-513, 575-593, 672-703, 741-763` | Write mappers trim text but never clamp to `DB_LIMITS`; the only line of defence is UI validation. Import title (H-3) is the proven gap; other fields are validated in their dialogs. | Defense-in-depth gap. |
| M-6 | `src/components/rab/editor/number-input.tsx`, `src/lib/supabase/data.ts:765-808` | Manual inline edits accept volume/price beyond DB numeric limits; the optimistic value stays visible with a document-level “Gagal menyimpan” message instead of an inline field error. | Recoverable; the error message names the value problem via `22003` mapping. |
| M-7 | `src/lib/rab-calc.ts:32-36` | `calculateItemAmount` can return `Infinity` for two finite huge operands (`Number.MAX_VALUE`), characterized by `w1-calc-precision`. DB-valid values cannot reach it. | Documented characterization; keep unless product clamping is desired. |
| M-8 | `src/components/rab/editor/rab-summary.tsx` (`ppnRateInput` init) | Initial rate is `String(number)` (`"11.5"`), which displays a dot while the app otherwise uses Indonesian comma formatting; `parseNumberInput` accepts both. | Cosmetic inconsistency. |
| M-9 | `src/components/rab/editor/work-items-table.tsx` (`requestAnimationFrame` in menu focus restore) | Two RAF callbacks are scheduled without cleanup on unmount. | Trivial; callback touches refs/state harmlessly. |
| M-10 | `src/hooks/use-now.ts` | "Today" value is captured once per mount; the dashboard date label does not roll over at midnight without a remount. | Cosmetic. |
| M-11 | `src/lib/auth/messages.ts:76` | `console.error("[auth] unmapped error:", raw)` runs in production too. | Raw auth error object is logged to the browser console; no cross-user data, but noise in production. Other logging in `supabase/errors.ts:37` is development-only. |
| M-12 | `src/components/dashboard/migration-banner.tsx`, `src/lib/legacy-migration.ts` | Banner copy/flow is fine, but the snapshot key is removed after success and a marker is written; a failed marker write still clears the snapshot (tested). No data-loss path found. | Informational. |
| M-13 | `src/components/shared/confirm-dialog.tsx` callers (project/document/catalog/AHSP/rab editors) | `onConfirm` handlers catch errors and show toasts, so the dialog closes even when the delete fails and the row remains. | Intentional pattern in this codebase; error is surfaced by toast. |
| M-14 | `src/components/rab/editor/document-header.tsx` | Title commit happens on blur/Enter. Navigating away with the browser Back button while an inline title edit is active can lose the draft text (no commit). | Edge; title reverts to saved value on next mount. |
| M-15 | `src/components/rab/editor/group-dialogs.tsx` | Group-name inputs have `maxLength={250}` but no inline length message (browser truncates silently). | Acceptable; DB limit matches. |
| M-16 | `src/components/settings/settings-view.tsx` | Company name/address/phone/email inputs have no `maxLength` (persisted to Supabase user metadata, not a DB table). Very long values can be saved into `user_metadata` and break PDF/Excel header layout (text is wrapped/split, but header space is not bounded). | Low-impact cosmetic/UX. |
| M-17 | `supabase/migrations/0007_workspace_summary.sql:13-25`, `supabase/migrations/0008_privilege_and_schema_reconcile.sql:86-103` vs `0009_ahsp_overhead_ppn.sql` | Re-running 0007 or 0008 after 0009 recreates `rab_document_summaries` **without** `ppn_enabled, ppn_rate, subtotal, ppn_amount`, silently downgrading the view. Both old files claim to be idempotent. The client then falls back via `isMissingSummaryViewError` and computes PPN locally. | Confirmed by independent sub-audit. Do not edit old migrations; add a forward migration or document “apply in order, never rerun 0007/0008 after 0009”. |
| M-18 | `supabase/migrations/0008_privilege_and_schema_reconcile.sql:26-58` vs `:123-153` | Preflight guard only checks `user_id`, status, null units and `unit_price`; the 20 text-length constraints it later validates are not pre-checked, so legacy over-length text fails at `validate constraint` instead of the intended early guard. | Medium/Low: transaction still fails without partial schema change, but message is generic. |
| M-19 | `src/lib/supabase/data.ts:810-851` | `updateWorkItemsStructureRecord` updates rows in chunks of 25 with `Promise.all`, no transaction/RPC. If one row fails mid-way, earlier rows are committed while callers only commit local state after full success. | Hierarchy in DB vs memory can diverge until reload. Medium. |
| M-20 | `src/lib/supabase/shared.ts:10-15`, `src/lib/supabase/data.ts:160-183` | `asNonNegativeNumber` converts `numeric(18,6)` volume and `numeric(16,2)` price to IEEE-754 doubles. At DB-valid extremes (`~1e12` volume, `~1e14` price) the 6th decimal / cents are lost; a read followed by a write can rewrite a rounded value. | Limited to extreme values, but they pass schema. Medium. |
| M-21 | `src/lib/supabase/data.ts:549-553, 639-643, 853-857` | Delete helpers do not verify that a row was deleted; PostgREST returns no error for a 0-row delete (missing or RLS-hidden id), so the UI can report a delete that matched nothing. | Medium/Low. Chain `.select("id")` and throw when empty. |

---

## Low findings

| ID | Location | Finding |
| --- | --- | --- |
| L-1 | `src/lib/excel-import.ts:1776,1778`, `src/lib/rab-excel.ts:153,155`, `src/lib/rab-pdf.ts:760,1283` | Dynamic-import / `jspdf-autotable` interop double casts. Bounded, typed locally, no `any`. Could be tightened with module-type helpers later. |
| L-2 | `src/components/rab/editor/work-items-table.tsx:1034` | Single `eslint-disable-next-line react-hooks/incompatible-library` for TanStack Virtual; justified. |
| L-3 | `src/lib/legacy-migration.ts:195-196` | Duplicated doc comment line before `clearLegacySnapshot`. |
| L-4 | `src/components/providers/data-provider.tsx:1088-1091` | `getDocument` is exposed on the context but has no consumer in `src/`. Convenience API; harmless. |
| L-5 | `src/lib/rab-calc.ts:127-134`, `src/lib/ahsp.ts` | `normalizePercent` / `normalizeNonNegative` coerce booleans (`true` → 1). Types prevent this in app code; no runtime issue. |
| L-6 | `src/components/rab/rab-not-found.tsx`, `project-detail-view.tsx`, `ahsp-editor.tsx` | NotFound states interpolate the raw route id into the description; a very long unbroken id may overflow the text box (no `break-words`). React escapes the value (no XSS). |
| L-7 | `src/components/rab/editor/rab-summary.tsx:157` | Group percentages compute `amount / subtotal` from separately summarised rows; uses float divide but only for a 1-decimal display. |
| L-8 | `src/lib/supabase/data.ts:94-100` | `documentNumber` derives the year from `new Date(createdAt).getFullYear()` (local time) from a UTC timestamp; deterministic per timezone, but the number is cosmetic only. |
| L-9 | `src/components/providers/theme-provider.tsx` | Theme is applied in a client effect, so first paint can flash the default theme if the stored theme differs (standard next-themes trade-off; no layout shift of content). |
| L-10 | `src/hooks/use-ahsp.ts`, `src/hooks/use-catalog.ts` | Module-level caches are cleared on sign-out/user switch via `session-caches`; no persistence, so a hard reload drops caches (expected). |
| L-11 | `src/lib/save-queue.ts:255-269, 293-325` | Edits merged while a write is in flight and then fail keep the merged patch with an error and no debounce timer; retry stays manual (visible error + Coba lagi). |
| L-12 | `src/components/rab/editor/number-input.tsx:128,135-141` | `aria-invalid` is set for an unparseable draft but the class list has no `aria-invalid:` styling, so invalid numeric drafts look identical to valid ones. |
| L-13 | `src/components/rab/rab-document-dialog.tsx:62,75-95` | When the project list fails to load, the dialog shows only “Tutup” (no retry) and `aria-busy` ignores the loading state. |
| L-14 | `src/components/dashboard/dashboard-view.tsx:142-145` | Dashboard renders `ProjectTable` (`min-w-[760px]`) at all widths, while `/projects` swaps to `ProjectCard` below `md`. |
| L-15 | `src/components/ui/dropdown-menu.tsx:69,89`, `src/components/ui/select.tsx:89` | Keyboard highlight uses `bg-foreground/[0.05]` only; weak focus cue inside menus/selects. |
| L-16 | `src/components/rab/editor/document-header.tsx:126`, `projects/project-detail-view.tsx:111`, `ahsp/ahsp-editor.tsx:224` | Long unbroken titles lack `break-words` (200-char DB limit) and can widen the page at 360px. |
| L-17 | `src/components/projects/project-table.tsx:73-86`, `dashboard/recent-documents-card.tsx:52`, `ahsp/ahsp-editor.tsx:408`, `rab/editor/rab-summary.tsx:206-208`, `rab/duplicate-document-dialog.tsx:77` | Truncated cells lack `title` tooltips and several count strings lack `tabular-nums`. |
| L-18 | Dialog forms (`project-form-dialog`, `rab-document-dialog`, `catalog-form-dialog`, `ahsp-form-dialog`, `ahsp-component-dialog` vs `duplicate-document-dialog`, `group-dialogs`, pickers) | Body top spacing varies (`py-5` vs `pt-4 pb-5`); 4px visual inconsistency. |

---

## Area notes

### 1. RAB calculation accuracy

- `calculateItemAmount` / `calculateRabTotal` intentionally replicate IEEE-754 double arithmetic; tests pin this and bound drift from decimal truth (`scripts/w1-calc-precision.test.mjs`). Not changed.
- AHSP math (`src/lib/ahsp.ts`) uses BigInt cents/micro-coefficients with explicit half-up rounding, clamps to DB bounds (`999_999_999_999` coefficient, `99_999_999_999_999` unit price), and its `analysisTotal`, `overheadProfit` and `componentCost` are covered by `calc-core`, `w1-calc-precision` and `w4-domain-calc`. Probed empty components, zero-priced components, max coefficient/price, fractional overhead (12.5% of 3.33 → 0.42), and tiny coefficients; no defect found beyond the documented characterizations.
- **H-1 is the one real correctness defect found in RAB totals.** Excel/PDF generators otherwise consume `calculateRabTotals` consistently (same cached values, same labels, same rate normalisation) and are covered by `w4-exports-ppn`, `w1-pdf-recap` and `w1-excel-recap`.
- Non-PPN documents still sum with IEEE-754 in `calculateRabTotal` for PDF/Excel; that drift is bounded to sub-cent values for realistic documents and is explicitly documented/tested. The audit treats it as characterization, not a bug, because changing `calculateRabTotal` would break the pinned contract. (After H-1, PPN-enabled summaries use exact 8-dp scaled totals; non-PPN summary view vs client float can still differ below 0,01 display precision.)

### 2. Supabase security / Auth / RLS

Reviewed `supabase/schema.sql`, migrations `0001`–`0009`, `src/lib/supabase/*`, `src/components/providers/auth-provider.tsx`, `session-caches.ts`, `legacy-migration.ts`, `migrate.ts`.

Checks performed and results:

- Client uses only the publishable key (`src/lib/supabase/client.ts`); no service-role key in `src/`. `service_role` grants exist only for server/dashboard administration.
- RLS is enabled on all six user tables (`projects`, `rab_documents`, `rab_items`, `price_catalog`, `ahsp_analyses`, `ahsp_components`); `anon` privileges are revoked (`0006`, `0008`, `schema.sql:463-469`).
- Policies require `user_id = auth.uid()` or parent ownership through join; `ahsp_components` insert/update also verify the referenced `catalog_item_id` belongs to the same user (`0006`), preventing cross-user catalog references.
- `rab_document_summaries` is recreated with `security_invoker = true` (`0008`, `schema.sql:419-420`); no `security definer` functions exist.
- `AuthGate` blocks rendering while loading/unauthenticated; the real boundary remains RLS (documented in `auth-gate.tsx:9-16`).
- Session caches (`useAhsp`, `useCatalog`, `DataProvider`) reset on sign-out and user switch; legacy localStorage snapshot is owner-bound and cleared after migration.
- Error mapping covers Postgres/PostgREST codes and masks raw server messages; auth errors are mapped without leaking provider details.
- `migrateLegacySnapshot` writes only into the current user's rows; rollback deletes only the project ids it just created.

**Conclusion:** no Critical or High security/RLS finding. The only security-adjacent note is M-11 (production console logging of unmapped auth errors).

### 3. Real-world UI states

Reviewed all pages (`dashboard`, `projects`, `projects/[id]`, `rab`, `rab/[id]`, `catalog`, `ahsp`, `ahsp/[id]`, `settings`, `login`, `register`) and the dialogs/forms:

- Loading, empty, error-with-retry and not-found states exist for every data-driven page and dialog (dashboard, lists, detail/editor, pickers, compare, import, duplicate, migration banner). Save status has pending/saving/saved/error + retry with `aria-live`.
- Form validation covers empty required fields, numeric zero/negative, percent 0–100, decimal precision, and text lengths for project, RAB document, catalog, AHSP, AHSP component and group dialogs.
- **Gaps found:** import title length (H-3), import numeric ranges (H-2), optimistic out-of-range inline edits (M-6), RabSummary stale state (M-1), long route id overflow (L-6).
- Narrow viewports: tables are wrapped in `overflow-x-auto` by `Table` (`src/components/ui/table.tsx:7-13`); editors use horizontal scroll/virtualised rows; headers use `min-w-0` + truncation. No blocking 360px overflow found in code review; the independent UI/UX sub-audit is recorded in the addendum below when it returns.

### 4. Dead code, `any` / unsafe casts, memory leaks, re-renders

- Zero `any`, zero `@ts-ignore`/`@ts-expect-error`, zero `TODO/FIXME/HACK`. All TS/TSX files compile under `strict`.
- Six double-cast sites are localized to dynamic module/plugin interop (L-1). No unsafe `as` chains reach data structures.
- Effects: listeners, intervals and subscriptions are cleaned up (verified in data/auth/theme providers, search/now hooks, compare dialog, pickers). Two un-cleaned RAF callbacks (M-9) and one module-level interval pattern (`useNow` uses `setTimeout` only on mount) are benign.
- Re-render hot paths: `SaveQueue` updates go through `applySingleItemUpdate` (no full workspace recompute per keystroke); `RabEditor` memoises `calculateRabTotals`; long tables are virtualised. `DataProvider.commit` calls `recomputeWorkspace` on structural/document changes and `RabSummary` re-summarises rows on item changes — acceptable for 1 000-item documents (bounded test data).
- Duplication worth tracking: `RabSummary.summarizeDisplayRows` vs `rab-hierarchy.summarizeGroups` (M-2).

---

## Critical checks (no findings)

- **Client-side privilege escalation / cross-user reads:** none found; all queries go through RLS-scoped `supabase` client calls in `src/lib/supabase/` and every write is an INSERT/UPDATE/DELETE under an ownership policy.
- **Service-role exposure:** none (`grep` for `service_role`/`SUPABASE_SERVICE` only matches SQL grants, no `NEXT_PUBLIC_*`).
- **XSS / HTML injection:** no `dangerouslySetInnerHTML`, no `eval`; Excel formulas are sanitized through `sanitizeExcelText` and all user text cells are written as strings; PDF text is drawn with jsPDF, not HTML.
- **Auth bypass:** `AuthGate` refuses to render children unless `status === "authenticated"`; protected routes live under `(app)` layout.
- **Fatal crash on empty/invalid data:** `fetchWorkspace` / `fetchDocumentItems` reject atomically, pages render error states with retry; probes on empty items/zero values/empty descriptions produced zero throws (PDF/Excel handled empty documents).
- **Data loss on normal navigation:** autosave queue flushes on hide/pagehide, exports flush pending writes first, sign-out blocks on unsaved changes with explicit discard confirm.

---

## Phase 3 scope (proven High only)

1. `fix(calc): align PPN rounding with database 8-decimal precision` — H-1; regression tests for boundary fixture and existing rounding matrix.
2. `fix(import): reject out-of-range numeric cells before commit` — H-2; classifier tests.
3. `fix(import): validate document title length before insert` — H-3; dialog/UI test + defensive guard.

Each commit is followed by `npm run typecheck`, `npm run lint`, `npm test`, `npm run test:ui`.

---

## Addendum — independent sub-audit notes

Two read-only sub-audits were dispatched in parallel:

1. **Security / numeric / export consistency lane** — found no new Critical/High issue beyond H-1..H-3. It added M-17..M-21 and L-11 above (migration rerun downgrade of the summary view, 0008 preflight gap, non-atomic structure updates, double precision loss at DB extremes, unverified deletes). RLS policies, auth cache clearing, legacy snapshot binding, Excel/PDF formula generation and compare summaries were re-checked and confirmed solid.
2. **UI/UX states and responsive lane** — confirmed loading/empty/error triplets, `tabular-nums` on primary money columns, scroll wrappers and dialog footers are solid. It added L-12..L-18 above (invalid numeric draft feedback, project-load error dead end in `RabDocumentDialog`, dashboard table at 360px, weak menu highlight, long-title wrapping, missing tooltips/count `tabular-nums`, dialog body spacing).

These findings are Medium/Low by the sprint's scope; they are recorded here and, where low-risk, addressed in the dedicated Surgical UI/UX Polish sub-phase (separate commits). Migration-related findings (M-17/M-18) are left as documentation because existing migration files must not be edited.
