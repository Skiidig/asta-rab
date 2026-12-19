# RAB Mini

Web app for drafting, comparing, and exporting Indonesian construction cost estimates (*Rencana Anggaran Biaya* / RAB) with AHSP unit price analysis. Built with Next.js and Supabase.

Live app: [asta-rab.vercel.app](https://asta-rab.vercel.app)

![RAB Mini Dashboard](docs/media/dashboard-light.png)

## Features

- **Projects & revisions:** Track projects by client, location, start date, and status. Create, duplicate, or compare multiple RAB revisions at the group level with PDF/Excel diff exports.
- **Hierarchical RAB editor:** Supports flat lists and 3-level work breakdowns (`Group > Subgroup > Item Group`) with group CRUD, item reordering, keyboard row shortcuts (`Alt+Up/Down`, `Alt+M`, `Alt+Delete`, `Shift+F10`), collapsible sections, search, and row virtualization for large documents.
- **Autosave queue:** Inline edits apply optimistically with a 500 ms per-row debounce, serialized through an in-memory queue (`src/lib/save-queue.ts`) with idempotent retries and flush on tab hide.
- **Excel import & export (`exceljs`):** Parses `.xlsx` files with Indonesian/English header detection, separate locale parsing for Volume vs. Price columns, DB-length validation, and partial-import guards. Exports workbooks with a `Rekapitulasi` summary sheet linked via cross-sheet formulas to the `RAB` detail sheet.
- **PDF export (`jsPDF` + `jspdf-autotable`):** Dynamically loaded client-side A4 export with group recapitulation, page-break guards, optional company letterhead, and signature block.
- **Price catalog & AHSP:** Maintain reusable materials, labor, and equipment rates. AHSP unit prices use BigInt integer math (micro-unit coefficients, cent-scaled prices) to prevent floating-point drift, and copied items are saved as snapshots so later catalog edits never change past RABs.
- **Themes & layout:** Light, dark, and system themes stored in `localStorage`, with responsive desktop sidebar and mobile drawer layouts.

## Screenshots

| RAB Editor (Light) | RAB Editor (Dark) |
| :---: | :---: |
| ![RAB Editor Light](docs/media/rab-editor-light.png) | ![RAB Editor Dark](docs/media/rab-editor-dark.png) |

| AHSP Editor | Price Catalog |
| :---: | :---: |
| ![AHSP Editor](docs/media/ahsp-editor-light.png) | ![Price Catalog](docs/media/catalog-light.png) |

<details>
<summary>Mobile view</summary>
<br />
<p align="center">
  <img src="docs/media/mobile-dashboard.png" alt="RAB Mini Mobile Dashboard" width="320" />
</p>
</details>

## Stack

- **App:** Next.js 16 (App Router, Turbopack), React 19, TypeScript 5
- **UI:** Tailwind CSS v4, Base UI, Lucide Icons, Sonner, `@tanstack/react-virtual`
- **Database & Auth:** Supabase (Postgres, Email Auth, Row Level Security)
- **Documents:** ExcelJS, jsPDF, jspdf-autotable
- **Testing:** Node test runner (`node:test`), Vitest + React Testing Library, Playwright
- **Hosting:** Vercel

## Architecture notes

- **Row Level Security:** UI auth gates only handle navigation. All 6 tables (`projects`, `rab_documents`, `rab_items`, `price_catalog`, `ahsp_analyses`, `ahsp_components`) enforce RLS for `authenticated` users, with child tables verifying parent ownership via `EXISTS`. Anonymous table privileges are revoked.
- **Workspace loading:** `DataProvider` is scoped to authenticated app routes. Document totals are aggregated via the `rab_document_summaries` SQL view (`security_invoker = true`), while line items are lazy-loaded per document and updated incrementally on edits.
- **Shared calculations:** UI totals, Excel exports, and PDF exports all pull from `src/lib/rab-calc.ts` and `src/lib/rab-hierarchy.ts`. Heavy export adapters and dialogs are loaded dynamically on demand.

## Local setup

Requires **Node.js 20.11+** and a [Supabase](https://supabase.com) project with the **Email** auth provider enabled.

```bash
git clone https://github.com/Skiidig/asta-rab.git
cd asta-rab
npm install
```

### Database

In the Supabase SQL Editor:
- **Fresh project:** Run [`supabase/schema.sql`](supabase/schema.sql) (already includes migrations `0002` through `0009`).
- **Existing project:** Run migrations `0002` through `0009` in `supabase/migrations/` in order.

### Environment

Create `.env.local` in the project root (public client keys only, never `service_role`):

```env
NEXT_PUBLIC_SUPABASE_URL=https://<your-project-ref>.supabase.co
NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=sb_publishable_<your-publishable-key>
```

Start the dev server:

```bash
npm run dev
```

App runs at `http://localhost:3000`.

## Scripts & testing

```bash
npm test            # Offline unit & integration suite (node:test, no Supabase required)
npm run test:ui     # Component & accessibility tests (Vitest + RTL)
npm run test:e2e    # Browser E2E flows with mocked Supabase (Playwright)
npm run typecheck   # tsc --noEmit
npm run lint        # ESLint
npm run build       # Production build
```

Live Supabase smoke tests (`scripts/smoke-*.mjs`) are also available for verifying CRUD, RLS isolation, catalog, AHSP, and Excel imports against a test project using `RLS_EMAIL_A` / `RLS_PASSWORD_A` and `RLS_EMAIL_B` / `RLS_PASSWORD_B` environment variables.

## Known limitations

- **In-memory save queue:** Pending edits live in browser memory (`SaveQueue`). A sudden tab crash or long offline drop before requests settle can lose unacknowledged changes.
- **Non-atomic Excel import:** Document creation and batched item inserts run from the client. If a batch fails mid-way, best-effort cleanup deletes the new document, though a dropped connection during cleanup can leave a partial document behind.
- **Excel constraints:** Imports support `.xlsx` only (not legacy `.xls`), read hidden rows/columns alongside visible ones, and are capped at 5 MB, 25 sheets, 1,000 items per document, and 5,000 rows x 100 columns per sheet.
- **AHSP coefficients:** No pre-filled SNI or government AHSP data is bundled; coefficients and base prices are entered and maintained by the user.

## License

All rights reserved. This repository is public for portfolio and code review; no open-source license is granted for redistribution or commercial use.
