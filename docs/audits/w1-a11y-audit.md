# Wave 1 Accessibility (WCAG 2.1 AA) Audit — RAB Editor Components

- **Date:** 2026-12-19
- **Worker:** W10 (`W10-a11y-perf-fixture`) — Wave 1 Hardening & Test Coverage Blitz
- **Standard:** WCAG 2.1 Level AA (Level A criteria are included because AA conformance requires them)
- **Method:** Static source review of the seven RAB editor components plus their directly used UI primitives (`dialog.tsx`, `dropdown-menu.tsx`, `select.tsx`, `button.tsx`, `input.tsx`, `label.tsx`, `search-input.tsx`) and layout shell (`app-shell.tsx`, `app-header.tsx`). Contrast ratios were calculated from the light/dark tokens in `src/app/globals.css`. No browser/screen-reader runtime session was available in this Wave 1 worktree; runtime verification items are listed for Wave 2.
- **Scope (all read-only in Wave 1):**
  - `src/components/rab/editor/rab-editor.tsx`
  - `src/components/rab/editor/work-items-table.tsx`
  - `src/components/rab/editor/document-header.tsx`
  - `src/components/rab/editor/group-dialogs.tsx`
  - `src/components/rab/editor/save-status.tsx`
  - `src/components/rab/editor/rab-summary.tsx`
  - `src/components/rab/editor/number-input.tsx`

## 1. Executive Summary

| Severity | Count | Headline |
| --- | ---: | --- |
| **Critical** | 1 | Row action menu (`Naik`, `Turun`, `Pindah Kelompok…`, `Hapus`) is unreachable by keyboard because its trigger uses `tabIndex={-1}` and there is no alternative keyboard path. |
| **High** | 2 | Virtualized table (>60 rows, including the 240+/500+ RAB datasets) has no ARIA row-count/row-index metadata or group semantics; menu-launched group dialogs have no explicit focus-return target and can drop focus to `<body>` after closing. |
| **Medium** | 8 | Incomplete `UnitSelect` focus restoration; title editor loses focus after Enter/Escape; validation feedback is color-only/silent and not linked via `aria-describedby`; dialog validation focus management; placeholder contrast below 4.5:1; conditional save-status live regions; group/subtotal table cells lack row-header semantics. |
| **Low** | 6 | Heading level mismatch in recap section; loading skeletons not announced as status; busy dialog close button remains active; `Hapus pencarian` affordance/focus styling; sticky footer can obscure focused rows; recalculation of summary total is silent. |

Overall, the editor has a good accessibility foundation (table caption, `scope="col"`, sticky header/footer, `aria-expanded` on collapse controls, `aria-live` search count, labeled inputs, labeled dialogs/errors, keyboard spreadsheet navigation). The **Critical** keyboard trap for row actions and the **High** virtualization/focus-return gaps should be fixed in Wave 2 before treating the RAB editor as WCAG 2.1 AA conformant.

### Severity definitions used in this audit

- **Critical:** Blocks a core task completely for keyboard-only, screen-reader, or assistive-technology users; no workaround exists.
- **High:** Significant barrier for a group of users in a common/default flow; workaround is difficult or unavailable without pointer sight.
- **Medium:** Accessibility defect that impairs comprehension, focus continuity, error recovery, or AA contrast, but core task remains possible with effort.
- **Low:** Minor semantic, consistency, or discoverability issue; low user impact but easy to fix alongside Wave 2 changes.

## 2. Verified Positives (Do Not Regress)

- **Landmarks & outer heading:** `src/components/layout/app-shell.tsx:23` renders `<main>`; `src/components/layout/app-header.tsx:34` renders the page `<h1>` using the title override from `rab-editor.tsx:105-108`. The editor content does not add a second `<main>`.
- **Section labeling:** `rab-editor.tsx:363-368` uses `<section aria-labelledby="work-items-heading">` with an `<h2>` heading; `rab-summary.tsx:106-112` uses `<section aria-labelledby="rab-recap-heading">`.
- **Main table semantics:** `work-items-table.tsx:1458-1486` has `<table>`, `<caption className="sr-only">`, `<thead>`, and `<th scope="col">` on every column. Header cells use sticky positioning (`STICKY_HEAD_CELL` at lines 653-654), and the footer uses sticky cells (`STICKY_FOOT_CELL` at lines 655-656). Virtual spacer rows are `aria-hidden="true"` (lines 1513, 1526).
- **Recap table semantics:** `rab-summary.tsx:126-145` has a `<caption className="sr-only">` and `<th scope="col">` headers.
- **Collapse controls:** `work-items-table.tsx:511-532` gives every GROUP toggle a descriptive `aria-label` (`Buka/Lipat kelompok …`) and synchronized `aria-expanded={!collapsed}` (line 517), using the same effective `collapsedKeys` state as row filtering.
- **Live search count:** `work-items-table.tsx:1408-1412` announces `N dari M pekerjaan` via `aria-live="polite"`.
- **Non-color save states:** `save-status.tsx:20-48` intentionally pairs text + icon for pending/saving/saved/error; not color-only. Icons in the codebase are rendered `aria-hidden="true"` by `lucide-react` defaults.
- **Input labeling & busy states:** Description, volume, price, and unit inputs have `aria-label` with row number (`work-items-table.tsx:380, 396, 417, 141, 190`); `NumberInput` uses `inputMode="decimal" | "numeric"` (`number-input.tsx:119`); dialog inputs use `<Label htmlFor>` (`group-dialogs.tsx:223-225, 243-245, 377-380`); add/dialog buttons expose `aria-busy` (`work-items-table.tsx:538, 1560`; `group-dialogs.tsx:214, 281, 414, 626`).
- **Dialog semantics:** `group-dialogs.tsx` uses `DialogTitle`, `DialogDescription`, `Label`, `role="alert"` errors, `aria-invalid`, and a labeled `role="radiogroup"` for move targets. "Saat ini" is textual, not color-only (`group-dialogs.tsx:595-601`). `DialogContent` provides a labeled close button (`dialog.tsx:35-40`).
- **Focus helpers already present:** `UnitSelect` has a restore-focus effect for common close reasons (`work-items-table.tsx:125-130, 175-186`); new/moved rows can be focused with retry support for virtualization (`work-items-table.tsx:889-983`); dialogs use Base UI's modal focus trap; `DocumentHeader` title editor auto-focuses on open (`document-header.tsx:70-72`).
- **Keyboard spreadsheet navigation:** `work-items-table.tsx:1216-1316` moves between inputs/unit triggers with ArrowUp/ArrowDown/Enter/Shift+Enter, including virtualized row scroll + focus retry.

## 3. Findings by Severity

### Critical

#### C-1 — Row actions (`Naik`, `Turun`, `Pindah Kelompok…`, `Hapus`) are unreachable by keyboard

- **Location:**
  - `src/components/rab/editor/work-items-table.tsx:218-318` (`ItemRowMenu`)
  - Trigger buttons: `work-items-table.tsx:246-260` (`tabIndex={-1}` at line 250) and `work-items-table.tsx:269-280` (`tabIndex={-1}` at line 273)
  - Keyboard navigation only targets `input, [data-unit-trigger='true']`: `work-items-table.tsx:1226-1228, 1287, 1304`
  - Delete confirmation is only triggered from the menu: `work-items-table.tsx:425-435` → `rab-editor.tsx:505-523`
- **WCAG 2.1 criteria:** 2.1.1 Keyboard (A), 2.4.3 Focus Order (A), 4.1.2 Name, Role, Value (A).
- **Impact:** The `⋯` trigger is deliberately removed from the tab order (`tabIndex={-1}`) to keep Tab moving between cell inputs, but no alternative keyboard path exists for reorder, move-to-group, or delete. Keyboard-only, switch-access, and many screen-reader users cannot perform these core row operations at all. The row menu also has no focus restoration to the trigger/row after it closes, so even if a menu item were triggered, focus is lost.
- **Wave 2 remediation (concrete):**
  1. Provide a discoverable keyboard path without breaking spreadsheet Tab flow. Recommended: roving tab index on the row action cell (e.g., reachable via `Tab` from the last cell or `ArrowRight` on the price cell) **and/or** shortcuts on focused rows (`Alt+ArrowUp/Down` for reorder, `Alt+M` for move, `Alt+Delete` for delete with the existing confirm dialog), plus `Shift+F10`/ContextMenu to open the menu. Document shortcuts in a visible help hint and accessible description.
  2. Remove `tabIndex={-1}` from `ItemRowMenu`'s rendered trigger (or add roving `tabIndex={0}` behavior) and support `Enter`/`Space` activation; Base UI `MenuPrimitive.Trigger` supplies menu ARIA attributes once mounted.
  3. Add `triggerRef` and restore focus to the row menu trigger or the next logical row/input after reorder, move, or delete cancel/confirm.
  4. Add a keyboard-only regression test (Playwright/Testing Library) covering open menu → reorder → move dialog → delete cancel/confirm.

### High

#### H-1 — Virtualized table lacks ARIA row/column metadata and exposes only mounted rows to assistive technology

- **Location:**
  - Virtualization threshold and virtualizer: `src/components/rab/editor/work-items-table.tsx:81, 839-854`
  - Table markup and windowed `<tbody>`: `work-items-table.tsx:1458-1538` (notably `1458`, `1510-1533`)
  - Group/subtotal rows built as plain `<td>` rows: `work-items-table.tsx:497-508, 619-639`
- **WCAG 2.1 criteria:** 1.3.1 Info and Relationships (A), 4.1.2 Name, Role, Value (A).
- **Impact:** Any RAB with more than 60 display rows (the default 248-item Wave 1 fixture and 520-item mode are always above this threshold) renders only the virtual window in the DOM. The `<table>` has no `aria-rowcount`/`aria-colcount`, and rows have no `aria-rowindex`, so assistive tech reports only the mounted subset and loses the row's absolute position/number. GROUP/SUBGROUP/ITEM GROUP headings and subtotal rows are `<td colSpan>` data cells, not row-group headers, so item rows are not programmatically associated with their enclosing group. Keyboard arrow navigation works through the custom handler, but screen-reader table navigation/announcements are incomplete.
- **Wave 2 remediation (concrete):**
  1. Add `aria-colcount={7}` and `aria-rowcount={rows.length + 1}` to `<table>`, and `aria-rowindex` (1-based, accounting for header row and any virtual spacer rows if kept in the accessibility tree) to each rendered `<tr>`.
  2. Render GROUP/SUBGROUP/ITEM GROUP heading rows with `<th scope="rowgroup">` (or provide an equivalent accessible label/`aria-describedby` context on item rows) and mark subtotal rows with clear accessible text (e.g., `Subtotal …`), keeping `colSpan` layout intact.
  3. Keep spacer rows `aria-hidden="true"` (already done) and verify `aria-rowindex` excludes them. Consider `role="row"` counts in axe/AT smoke tests.
  4. Add a test that renders >60 rows and asserts `aria-rowcount`, `aria-colcount`, and row indices remain correct before/after search/collapse.

#### H-2 — Menu-launched group dialogs have no explicit focus-return target and can drop focus to `<body>`

- **Location:**
  - Dialog roots: `src/components/rab/editor/group-dialogs.tsx:207-213` (`CreateGroupDialog`), `358-364` (`RenameGroupDialog`), `543-549` (`MoveItemToGroupDialog`)
  - Invocation from heading dropdown menu: `work-items-table.tsx:549-581, 1099-1135`
  - Conditional mount/unmount of dialogs: `work-items-table.tsx:1588-1615`
  - Base UI `DialogContent` only sets `returnFocus` via default `finalFocus`: `src/components/ui/dialog.tsx:13-43`
- **WCAG 2.1 criteria:** 2.4.3 Focus Order (A), 2.4.7 Focus Visible (AA) in practice (focus becomes invisible/lost).
- **Impact:** The group dialogs are opened programmatically from transient menu items (`Ubah nama`, `Tambah subkelompok`, `Tambah kelompok item`) that close/unmount before the dialog finishes mounting. Base UI's default return-focus target can therefore be a detached element, and no dialog supplies `finalFocus`. After cancel/escape/save (especially Rename/Move), keyboard users can end up with focus on `<body>` in the middle of a 240+ row table and must traverse the table again. Create has a partial recovery because a new row receives auto-focus (`work-items-table.tsx:939-983`), but cancel/close still relies on implicit restoration.
- **Wave 2 remediation (concrete):**
  1. Capture the invoking control (heading action trigger id, heading row `/` move trigger, or item row id) before opening each dialog and pass an explicit `finalFocus` target (element ref or focus-restoring callback) to `DialogContent`/Base UI Popup, or focus deterministically in `onOpenChange(false)` after unmount.
  2. For Rename: return focus to the same heading's `Aksi lainnya untuk …` button (or heading add button).
  3. For Move: after success, focus the moved item's description input using the existing row-focus retry helper; on cancel, return to the moved row's action trigger/description input. For Create from heading: return to the invoking heading/nearby heading button on cancel; after create keep the existing auto-focus on the new item.
  4. Add focus-return assertions (Testing Library/Playwright) for Escape, Cancel, and success paths on all three dialogs.

### Medium

#### M-1 — `UnitSelect` restores focus only for three close reasons; other close paths can lose focus

- **Location:** `src/components/rab/editor/work-items-table.tsx:110-208` (restore effect `125-130`; `onOpenChange` `175-186`; lazy trigger `134-160`; mounted `Select` `170-207`)
- **WCAG 2.1 criteria:** 2.4.3 Focus Order (A), 2.1.1 Keyboard (A).
- **Impact:** `restoreFocusRef` is set only when Base UI reports `escape-key`, `item-press`, or `trigger-press`. Closing via focus-out/Tab or another dismissal reason unmounts `Select` back to the lazy `<button>` without focusing it, so focus can be lost. Also, when the lazy button opens the Select on keyboard activation, initial focus is left to Base UI's default rather than explicitly moving into the listbox/trigger; verify keyboard flow in a real browser. The inert trigger's `aria-expanded="false"` is hard-coded (line 143) and replaced only after mount.
- **Wave 2 remediation (concrete):**
  1. In `onOpenChange(nextOpen=false)`, schedule focus restoration for every close reason (or use Base UI's `finalFocus` pointing at the lazy button ref) regardless of reason, after the lazy button renders.
  2. Explicitly set initial focus to the selected option/trigger when opened from keyboard, and verify `aria-expanded`/`aria-haspopup`/`aria-controls` values match the mounted listbox.
  3. Add keyboard test: Tab to unit trigger → Enter/Space opens → Arrow keys select → Escape/Tab/outside blur returns focus to that row's unit trigger.

#### M-2 — Inline title editor loses focus on commit/cancel

- **Location:** `src/components/rab/editor/document-header.tsx:45-51, 69-103`
- **WCAG 2.1 criteria:** 2.4.3 Focus Order (A).
- **Impact:** Pressing `Enter` or `Escape` sets `editing` to `false` and unmounts the `<input>` (`document-header.tsx:70-87`). No ref/focus restoration moves focus back to the title `<button>` (lines 89-102); focus typically falls to `<body>`. The title control is a primary page-header interaction; keyboard users should return to the edit trigger. Also note `Escape` can race with `onBlur={commit}` when the input unmounts.
- **Wave 2 remediation (concrete):**
  1. Keep a `titleButtonRef`, and after `setEditing(false)` (Enter, Escape, blur) focus the title button in a layout/effect callback.
  2. On Escape, prevent the blur commit from persisting and ensure the draft resets to the saved title before returning focus.
  3. Add a keyboard test for Enter commit, Escape cancel, and focus landing on the title button.

#### M-3 — Empty-description warning depends on color and lacks accessible explanation

- **Location:** `src/components/rab/editor/work-items-table.tsx:356, 367-389` (placeholder `379`; `aria-invalid` `381`; warning classes `386-387`)
- **WCAG 2.1 criteria:** 1.4.1 Use of Color (A), 3.3.1 Error Identification (A), 3.3.3 Error Suggestion (AA).
- **Impact:** When a row has no description, the input only gets a warning border/background color (`border-warning-border bg-warning-soft`) and `aria-invalid`. There is no visible text or icon explaining the requirement and no `aria-describedby` message, so color-blind sighted users see no non-color cue and screen-reader users only hear "invalid" without the reason. Conversely, `aria-invalid` is true immediately for every newly added empty row (`missingDescription` computed from empty value, line 356), which marks pristine rows as errors before the user has interacted.
- **Wave 2 remediation (concrete):**
  1. Add a persistent inline error/hint element (e.g., visible text + small alert icon, not color-only) such as `Uraian pekerjaan wajib diisi` with a stable `id`.
  2. Link it with `aria-describedby` on the description input and set `aria-invalid` only after blur/touched or on submit/attempt, not for pristine newly created rows (or announce a neutral "belum diisi" state instead).
  3. When validation state changes, announce the message via a live region/`role="alert"` without interrupting typing on every keystroke.

#### M-4 — `NumberInput` silently rejects invalid drafts with no `aria-invalid` or error message

- **Location:** `src/components/rab/editor/number-input.tsx:79-108, 115-135`
- **WCAG 2.1 criteria:** 3.3.1 Error Identification (A), 3.3.3 Error Suggestion (AA), 4.1.2 Name, Role, Value (A), 4.1.3 Status Messages (AA).
- **Impact:** Negative values (`-5`, lone `-`), non-decimal commas when disallowed, and malformed drafts are kept in the input draft but `parseNumberInput` returns `null` and no `onChange` fires (lines 93-104). There is no `aria-invalid`, no error text, and no live announcement; sighted users also only see their raw text remain (the formatted value snaps back on blur with no explanation). Screen-reader users are not told why the value was not accepted or what format is expected.
- **Wave 2 remediation (concrete):**
  1. Track an invalid-draft state in `NumberInput`; expose `aria-invalid={invalid || undefined}` and link a concise helper/error via `aria-describedby` (e.g., `Masukkan angka 0 atau lebih, gunakan koma untuk desimal`).
  2. Include an optional `aria-describedby`/`id` pass-through so row-level inputs can reference contextual hints; ensure invalid state clears when the draft becomes valid.
  3. Announce validation changes through a polite live region or inline `role="alert"` message, and keep the existing behavior of not writing invalid values to the document.
  4. Add unit/render tests for `-5`, `-`, and `1,2,3` drafts asserting `aria-invalid` and described-by text.

#### M-5 — Dialog validation errors are announced but not associated with fields; Move dialog focus/error linkage is incomplete

- **Location:**
  - CreateGroupDialog: `src/components/rab/editor/group-dialogs.tsx:207-294` (error paragraph `263-270`; inputs `222-260`)
  - RenameGroupDialog: `group-dialogs.tsx:358-427` (error `396-403`; input `376-394`)
  - MoveItemToGroupDialog: `group-dialogs.tsx:543-639` (radiogroup `564-606`; error `608-615`)
- **WCAG 2.1 criteria:** 3.3.1 Error Identification (A), 3.3.3 Error Suggestion (AA), 4.1.3 Status Messages (AA), 2.4.3 Focus Order (A).
- **Impact:** Errors are presented in `role="alert"` (good, non-color-only text), but inputs/radiogroup are not linked via `aria-describedby`, and on submit failure focus remains on the disabled-while-busy submit button or elsewhere rather than moving to the invalid field/radiogroup. In `MoveItemToGroupDialog`, the validation error `"Pilih kelompok tujuan terlebih dahulu."` is not associated with the `radiogroup` (`aria-invalid`/`aria-describedby` missing), focus is not moved to the radiogroup, and no option is initially focused/pre-selected (the currently selected option is only indicated by text "Saat ini"). Repeated failed submits can be confusing for screen-reader users because "required/choose an option" is not attached to the control.
- **Wave 2 remediation (concrete):**
  1. Give each error paragraph a stable `id` and set `aria-describedby` (and `aria-invalid` on the relevant control) on the named input(s) / radiogroup. For Move, set `aria-describedby` and `aria-invalid` on the `radiogroup` div.
  2. On validation failure focus the first invalid field (`name` input) or the radiogroup/first radio; keep `role="alert"` for announcement.
  3. For Move, set initial focus to the current option radio (or first option) on open; retain the "Saat ini" text.
  4. Avoid disabling the focused submit button while preserving focus; use `aria-disabled`/busy state or move focus to a stable element inside the dialog during async save.

#### M-6 — Light-theme placeholder contrast is below WCAG AA 4.5:1

- **Location:**
  - `src/components/rab/editor/work-items-table.tsx:379, 385` (`placeholder:text-muted-foreground/80`)
  - `src/components/rab/editor/number-input.tsx:131` (`placeholder:text-muted-foreground/80`)
  - `src/components/shared/search-input.tsx:41` (same 80% opacity utility used by `WorkItemsTable`)
  - Token source: `src/app/globals.css:12-16` (`--color-background: #f5f6f8`, `--color-surface: #ffffff`, `--color-muted-foreground: #606978`)
- **WCAG 2.1 criteria:** 1.4.3 Contrast (Minimum) — AA.
- **Impact:** Computed contrast for `#606978` at 80% opacity: **3.62:1 on white (`#ffffff`)** and **3.43:1 on background (`#f5f6f8`)**, below the 4.5:1 requirement for normal-size text (13px inputs). Dark theme passes (≈5.0:1 on `#1c1f25`). Low-vision users may struggle to perceive placeholder guidance (`Contoh: Pekerjaan pondasi batu kali`, `0`, `Cari pekerjaan…`).
- **Wave 2 remediation (concrete):**
  1. Replace `placeholder:text-muted-foreground/80` with full-strength `placeholder:text-muted-foreground` (5.54:1 on white / 5.13:1 on background), or choose a dedicated placeholder token ≥ 4.5:1 in both themes.
  2. Add contrast token checks to design-system/QA tests.

#### M-7 — Save-status live region is conditionally mounted and error retry/busy state is under-communicated

- **Location:** `src/components/rab/editor/save-status.tsx:20-40, 49-107` (error branch `66-94`, retry button `82-91`, non-error `<p>` `98-105`)
- **WCAG 2.1 criteria:** 4.1.3 Status Messages (AA), 4.1.2 Name, Role, Value (A), 1.3.1 Info and Relationships (A).
- **Impact:** The component swaps a `<p aria-live="polite">` for a `<div aria-live="polite">` when entering error state and replaces its structure/children; dynamically inserted live regions are inconsistently announced. There is no persistent `role="status"`/`role="alert"` container with `aria-atomic="true"`. On error, the detail message is visually truncated and only exposed via the `title` attribute on a non-focusable `<span>` (lines 74-80), which is unreliable for touch/keyboard/screen-reader access to the full error. The retry button changes to `"Mencoba…"` and disables itself without `aria-busy`, and disabling the focused button can move focus away. Positive: text + icon means status is not color-only.
- **Wave 2 remediation (concrete):**
  1. Render one persistent status container with `role="status"` (`aria-live="polite"`, `aria-atomic="true"`); use `role="alert"` only for the error message sub-region or keep the same live container and update its text.
  2. Expose the full error message in accessible text (not only `title`), e.g., a focusable/expandable detail or full line with wrapping; keep truncation visual only if full text is available to AT.
  3. Add `aria-busy={retrying || undefined}` to the retry button and avoid dropping focus (use `aria-disabled` or restore focus after retry).

#### M-8 — GROUP/SUBGROUP/ITEM GROUP headings and subtotals are plain data cells without row-header/group semantics

- **Location:** `src/components/rab/editor/work-items-table.tsx:497-508` (heading row `<td colSpan={6}>`), `619-639` (subtotal `<td colSpan={5}>` + amount + empty cell), `1539-1549` (grand total footer)
- **WCAG 2.1 criteria:** 1.3.1 Info and Relationships (A), 4.1.2 Name, Role, Value (A).
- **Impact:** Within the table, headings are not exposed as row-group headers (`scope="rowgroup"`/`role="rowheader"`) and item rows have no programmatic association with their enclosing heading hierarchy or subtotal. Screen-reader table navigation announces values in cells but not the group context ("which group does this item belong to?"), especially in long 240+/500+ RAB tables. Sticky header/footer are visual-only enhancements (which is fine), and existing `caption`/`scope="col"` are correct.
- **Wave 2 remediation (concrete):**
  1. Use `<th scope="rowgroup" colSpan={6}>` (or an accessible label/`aria-labelledby` mapping) for GROUP/SUBGROUP/ITEM GROUP heading rows, and give subtotal rows a `<th scope="row">` for the label with the amount in the numeric cell.
  2. If changing markup risks layout, add `role="rowheader"`/accessible labeling and test with NVDA/VoiceOver table navigation; coordinate with H-1 `aria-rowindex` changes so row indices remain correct.
  3. Keep the `<th scope="col">` action column `sr-only` label (`Aksi`).

### Low

#### L-1 — Heading level mismatch: top-level recap section uses `<h3>`

- **Location:** `src/components/rab/editor/rab-summary.tsx:106-119`
- **WCAG 2.1 criteria:** 1.3.1 Info and Relationships (A) / 2.4.6 Headings and Labels (AA) best practice.
- **Impact:** App `<h1>` → work-items `<h2>` → recap `<h3>` jumps a level for a sibling top-level section rather than a subsection of "Rincian Pekerjaan". Screen-reader heading navigation misrepresents the page outline.
- **Wave 2 remediation:** Change the recap heading to `<h2 id="rab-recap-heading">` (keep the same visual styling classes), or nest it semantically under the work-items section only if that matches the layout.

#### L-2 — Loading states have `aria-busy`/`aria-label` but no status/live role

- **Location:** `src/components/rab/editor/rab-editor.tsx:528-550` (`EditorLoading`, `ItemsLoading`), `455-459` (summary skeleton), `390-391` (items loading branch)
- **WCAG 2.1 criteria:** 4.1.3 Status Messages (AA).
- **Impact:** Generic `<div aria-busy="true" aria-label="…">` containers are not live regions; loading start/completion may not be announced to screen-reader users.
- **Wave 2 remediation:** Add `role="status"` with a visually hidden live text (`Memuat dokumen RAB…`, `Memuat item pekerjaan…`) or a persistent polite live region that updates on load completion; keep decorative skeletons `aria-hidden="true"`.

#### L-3 — Busy dialogs keep an apparently active close (`×`) button whose click is ignored

- **Location:** `src/components/rab/editor/group-dialogs.tsx:207-213, 273-289, 358-364, 406-422, 543-549, 618-634`; `src/components/ui/dialog.tsx:35-40`
- **WCAG 2.1 criteria:** 4.1.2 Name, Role, Value (A), 3.2.2 timing/consistency best practice.
- **Impact:** While `busy` is true, `onOpenChange` ignores close requests, but the dialog close button remains enabled/focusable and looks actionable, creating an unresponsive control; `Batal`/submit are disabled. Disabling the focused submit while async runs can also drop focus in some browsers.
- **Wave 2 remediation:** While busy, hide or `aria-disabled` the close button with an explanation, or allow dismissal safely; keep focus inside the dialog on a stable element (e.g., move focus to dialog title/status region) and restore after completion.

#### L-4 — `Hapus pencarian` inline button has weak link affordance and no explicit focus-visible ring; disabled collapse controls rely on surrounding note

- **Location:** `src/components/rab/editor/work-items-table.tsx:1494-1503` (clear search button), `1420-1443` (disabled collapse buttons with `title` only), explanatory paragraph `1448-1453`
- **WCAG 2.1 criteria:** 1.4.1 Use of Color (A), 2.4.7 Focus Visible (AA), 3.3.2 Labels/Instructions best practice.
- **Impact:** `Hapus pencarian` is styled only with `text-primary` (underline only on hover), so its button affordance relies on color; it lacks the explicit `focus-visible:ring-*` styling used by other controls. Disabled collapse buttons use only `title` (not reachable by keyboard when disabled); the visible explanatory text exists only while searching, which partially mitigates.
- **Wave 2 remediation:** Add default underline (`underline underline-offset-2`) or button styling plus `focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:ring-offset-2`; associate the disabled explanation with the controls via `aria-describedby` and/or render a visible inline reason near them.

#### L-5 — Sticky footer may cover the focused row in the non-virtualized table

- **Location:** `src/components/rab/editor/work-items-table.tsx:653-656, 1457, 1539-1549` (sticky tfoot cells; non-virtualized mode)
- **WCAG 2.1 criteria:** 2.4.11 Focus Not Obscured (Minimum) — AA in WCAG 2.2 (forward-looking; WCAG 2.1 has no direct criterion, flagged as usability risk), 2.4.7 Focus Visible (AA).
- **Impact:** The scroll container is `max-h-[70dvh] overflow-auto`, and the sticky Grand Total footer overlays the bottom rows. Virtualized mode sets `scrollPaddingEnd: 48` (line 851), but non-virtualized mode has no scroll padding/margin, so keyboard-focused inputs near the bottom can be partially hidden behind the footer.
- **Wave 2 remediation:** Add bottom `scroll-padding-bottom` matching the sticky footer height on the scroll container and/or `scroll-margin-bottom` on rows/inputs; verify focus visibility at all scroll positions.

#### L-6 — Recalculated totals and row count updates are silent to screen readers

- **Location:** `src/components/rab/editor/rab-summary.tsx:176-191` (grand total in `<tfoot>`), `src/components/rab/editor/rab-editor.tsx:376-380` (filled count paragraph)
- **WCAG 2.1 criteria:** 4.1.3 Status Messages (AA).
- **Impact:** Editing volume/price updates amounts and grand total visually, but the summary total and editor filled-count text are not live regions, so screen-reader users receive no announcement that totals changed (the search result count is live, but the total is not). Over-announcing every keystroke would be noisy, so use polite/debounced announcements or announce on blur.
- **Wave 2 remediation:** Add a polite live region (`role="status"`) for the grand total/row count, updated on blur/commit rather than every keystroke (or provide a "Total diperbarui" status with `aria-live="polite"`), keeping visual layout unchanged.

## 4. Component-by-Component Snapshot

| Component | Landmarks/Headings | Table semantics | ARIA/state | Focus mgmt | Non-color status | Key findings |
| --- | --- | --- | --- | --- | --- | --- |
| `rab-editor.tsx` | `<main>` + `<h1>` in shell; section h2 good | n/a (delegates to table) | `aria-busy` on loading/add | delete confirm via menu (see C-1) | loading not status; delete confirm text | L-2, L-6; C-1 path |
| `work-items-table.tsx` | caption + scope col good | virtualized metadata missing; heading rows td-only | `aria-expanded`/`aria-live`/`aria-invalid`/`aria-busy` present but gaps | UnitSelect partial; ItemRowMenu `tabIndex=-1`; row actions blocked; dialogs no finalFocus | description warning color-only; placeholder contrast | C-1, H-1, H-2, M-1, M-3, M-6, M-8, L-4, L-5 |
| `document-header.tsx` | app h1 covers page title; details `dl` good | n/a | title input aria-label, visible button labels | title editor focus lost on commit/cancel | labels visible, no color-only issue | M-2 |
| `group-dialogs.tsx` | DialogTitle/Description good | n/a | Label htmlFor, role=alert, aria-invalid, aria-busy, radiogroup label | no explicit focus return; Move no initial focus/error linkage; busy close mismatch | errors have text, good; error association gaps | H-2, M-5, L-3 |
| `save-status.tsx` | n/a | n/a | aria-live present, no role=status/aria-busy on retry | retry disables focused button | text+icon good | M-7 |
| `rab-summary.tsx` | section labelled; h3 level mismatch | caption + scope col good; tfoot cells not th | total not live | n/a | amounts/percent text good | L-1, L-6 |
| `number-input.tsx` | n/a | n/a | inputMode + aria-label; no aria-invalid/describedby for bad drafts | focus/blur draft handling okay | silent invalid rejection; placeholder contrast | M-4, M-6 |

## 5. Wave 2 Remediation Order & Verification Plan

1. **Fix C-1 first:** restore keyboard access to row actions and add keyboard-only E2E coverage for reorder/move/delete + focus restoration.
2. **Fix H-1 & H-2:** add virtualized table ARIA metadata + group header semantics; add explicit dialog `finalFocus`/focus restoration with automated focus assertions.
3. **Fix Medium input feedback & focus issues (M-1–M-5, M-7, M-8):** inline/described validation messages, `aria-describedby`, touched-state validation, UnitSelect focus restore on all close reasons, persistent save-status live region, placeholder contrast token fix (M-6).
4. **Fix Low items (L-1–L-6)** alongside the above changes.
5. **Verification (Wave 2):**
   - Automated: axe-core scan on RAB editor with empty + large fixture; Testing Library/Playwright keyboard flows (Tab order, Enter/Space menu, Alt shortcuts if added, Escape/Cancel/Save focus return, UnitSelect close reasons); snapshot assertions for `aria-rowcount`/`aria-rowindex`, `aria-expanded`, `aria-invalid`/`aria-describedby`, live regions.
   - Manual: NVDA (Windows) and VoiceOver (macOS) walkthrough of a 240+ item document: table navigation announces row positions/group context, save status announcements, dialog error association, and focus visibility while editing/scroll.
   - Contrast: verify placeholder token ≥ 4.5:1 in light and dark themes via automated contrast check.
