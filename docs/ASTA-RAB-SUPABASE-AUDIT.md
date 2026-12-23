# ASTA-RAB Supabase / PostgreSQL Deep Audit (Proposal Only)

> **Status: PROPOSAL ONLY — NOT APPLIED.**
> This document is the result of a static, read-only review of
> `supabase/schema.sql` and `supabase/migrations/0002`–`0011`. **No SQL in this
> document has been executed against any live Supabase project.** Nothing here
> should be run in production without owner review, a staging restore, and the
> validation steps listed at the end.

- Audit date: 2026-12-23
- Scope: static SQL analysis, RLS policies, indexes, functions/triggers, view
  `rab_document_summaries`, numeric precision alignment, and frontend query
  patterns.
- Not performed (by design): live connections, `supabase db push`, remote
  migrations, DDL/DML against Supabase, or reading `.env*` secrets.
- Local verification: `supabase/schema.sql` + migrations were inspected as
  files; client-side changes in Wave 4 are covered by
  `scripts/marathon-supabase-hardening.test.mjs` and existing suites.

---

## 1. Current State Summary

### Tables and ownership

| Table | Ownership model | RLS enabled | Notes |
| --- | --- | --- | --- |
| `public.projects` | `user_id` (default `auth.uid()`) | Yes | Root of ownership graph |
| `public.rab_documents` | Via `project_id → projects.user_id` | Yes | Has `ppn_enabled`, `ppn_rate numeric(5,2)` |
| `public.rab_items` | Via `rab_id → rab_documents → projects` | Yes | `volume numeric(18,6)`, `unit_price numeric(16,2)`, nullable hierarchy columns, `sort_order integer` |
| `public.price_catalog` | `user_id` (default `auth.uid()`) | Yes | Intentional snapshot source for RAB/AHSP, not FK-linked from `rab_items` |
| `public.ahsp_analyses` | `user_id` (default `auth.uid()`) | Yes | `overhead_profit_percent numeric(5,2)` |
| `public.ahsp_components` | Via `analysis_id → ahsp_analyses.user_id` | Yes | `catalog_item_id` FK `ON DELETE SET NULL`; 0006/0008 also check catalog ownership |

### Functions, triggers, view

- `public.set_updated_at()` — `LANGUAGE plpgsql`, `SET search_path = ''`,
  `pg_catalog.now()`. Attached to `price_catalog`, `ahsp_analyses`,
  `ahsp_components` (BEFORE UPDATE).
- `public.sync_ahsp_component_prices_on_catalog_update()` — `SECURITY DEFINER`,
  `SET search_path = ''`; trigger `AFTER UPDATE OF unit_price ON price_catalog`.
  Update is explicitly scoped with `a.user_id = new.user_id`; EXECUTE revoked
  from `public, anon, authenticated`.
- `public.rab_document_summaries` — `WITH (security_invoker = true)`. Computes
  `item_count`, `subtotal`, `ppn_amount` (rounded to 2 decimals when PPN on),
  and `total`. `authenticated` has only `SELECT`.
- Grants: all six base tables `SELECT/INSERT/UPDATE/DELETE` to `authenticated`;
  `anon` revoked; `service_role` full; view `SELECT` only for
  `authenticated`/`service_role`.

### Numeric / text alignment (already consistent)

- `rab_items.volume numeric(18,6)` ↔ client `quantizeRabVolume` (6dp, non-negative).
- `rab_items.unit_price numeric(16,2)`, `price_catalog.unit_price`,
  `ahsp_components.unit_price` ↔ client `quantizeRabUnitPrice` (2dp, non-negative).
- `rab_documents.ppn_rate numeric(5,2)` constraint `0..100` ↔ client
  `normalizePercent` (2dp, clamped).
- `ahsp_analyses.overhead_profit_percent numeric(5,2)` constraint `0..100` ↔
  client `normalizeOverheadProfitPercent`.
- PPN math: view uses Postgres `round(numeric, 2)` (half away from zero; for
  non-negative values = half-up), matching the client's BigInt half-up cent
  calculation. Wave 1 fuzz (`scripts/marathon-financial-fuzz.test.mjs`,
  10,000 RAB cases + 2,500 AHSP cases) verifies exact 8-decimal subtotal and
  PPN-cent parity.
- Text `CHECK` limits in `schema.sql` match `src/lib/db-limits.ts`; Wave 4
  added client clamping before every Supabase write (projects, documents,
  items, catalog, AHSP, legacy migration).

---

## 2. Findings and Recommendations

Severity is a proposal priority, not a claim of an observed production
incident. None of these are applied.

### F1 (Priority 1 — Performance / RLS): wrap `auth.uid()` in `(select auth.uid())`

**Finding.** All policies call `auth.uid()` directly in `USING` / `WITH CHECK`
(e.g. `user_id = auth.uid()`, and inside `EXISTS (... p.user_id = auth.uid())`
for child tables). PostgreSQL can evaluate `auth.uid()` per row; wrapping it as
`(select auth.uid())` lets the planner hoist it into a one-row InitPlan per
statement. This is the standard Supabase RLS performance recommendation,
especially relevant for `rab_items` lists and the summary view.

**Semantic impact.** None intended: `auth.uid()` is stable for the duration of
a statement. RLS remains owner-scoped; `USING` and `WITH CHECK` conditions stay
identical apart from the InitPlan wrapper.

**Draft SQL (proposal only).** Idempotent policy replacement; run in a
transaction after reviewing the plan with `EXPLAIN`:

```sql
-- Run inside BEGIN; ... COMMIT; on staging first.
-- projects
drop policy if exists "projects_select_own" on public.projects;
create policy "projects_select_own" on public.projects
  for select to authenticated using (user_id = (select auth.uid()));

drop policy if exists "projects_insert_own" on public.projects;
create policy "projects_insert_own" on public.projects
  for insert to authenticated with check (user_id = (select auth.uid()));

drop policy if exists "projects_update_own" on public.projects;
create policy "projects_update_own" on public.projects
  for update to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

drop policy if exists "projects_delete_own" on public.projects;
create policy "projects_delete_own" on public.projects
  for delete to authenticated using (user_id = (select auth.uid()));

-- rab_documents (ownership through projects)
drop policy if exists "rab_documents_select_own" on public.rab_documents;
create policy "rab_documents_select_own" on public.rab_documents
  for select to authenticated using (
    exists (
      select 1 from public.projects p
      where p.id = rab_documents.project_id
        and p.user_id = (select auth.uid())
    )
  );

drop policy if exists "rab_documents_insert_own" on public.rab_documents;
create policy "rab_documents_insert_own" on public.rab_documents
  for insert to authenticated with check (
    exists (
      select 1 from public.projects p
      where p.id = rab_documents.project_id
        and p.user_id = (select auth.uid())
    )
  );

drop policy if exists "rab_documents_update_own" on public.rab_documents;
create policy "rab_documents_update_own" on public.rab_documents
  for update to authenticated
  using (
    exists (
      select 1 from public.projects p
      where p.id = rab_documents.project_id
        and p.user_id = (select auth.uid())
    )
  )
  with check (
    exists (
      select 1 from public.projects p
      where p.id = rab_documents.project_id
        and p.user_id = (select auth.uid())
    )
  );

drop policy if exists "rab_documents_delete_own" on public.rab_documents;
create policy "rab_documents_delete_own" on public.rab_documents
  for delete to authenticated using (
    exists (
      select 1 from public.projects p
      where p.id = rab_documents.project_id
        and p.user_id = (select auth.uid())
    )
  );

-- rab_items (ownership through rab_documents → projects)
drop policy if exists "rab_items_select_own" on public.rab_items;
create policy "rab_items_select_own" on public.rab_items
  for select to authenticated using (
    exists (
      select 1 from public.rab_documents d
      join public.projects p on p.id = d.project_id
      where d.id = rab_items.rab_id
        and p.user_id = (select auth.uid())
    )
  );

drop policy if exists "rab_items_insert_own" on public.rab_items;
create policy "rab_items_insert_own" on public.rab_items
  for insert to authenticated with check (
    exists (
      select 1 from public.rab_documents d
      join public.projects p on p.id = d.project_id
      where d.id = rab_items.rab_id
        and p.user_id = (select auth.uid())
    )
  );

drop policy if exists "rab_items_update_own" on public.rab_items;
create policy "rab_items_update_own" on public.rab_items
  for update to authenticated
  using (
    exists (
      select 1 from public.rab_documents d
      join public.projects p on p.id = d.project_id
      where d.id = rab_items.rab_id
        and p.user_id = (select auth.uid())
    )
  )
  with check (
    exists (
      select 1 from public.rab_documents d
      join public.projects p on p.id = d.project_id
      where d.id = rab_items.rab_id
        and p.user_id = (select auth.uid())
    )
  );

drop policy if exists "rab_items_delete_own" on public.rab_items;
create policy "rab_items_delete_own" on public.rab_items
  for delete to authenticated using (
    exists (
      select 1 from public.rab_documents d
      join public.projects p on p.id = d.project_id
      where d.id = rab_items.rab_id
        and p.user_id = (select auth.uid())
    )
  );

-- price_catalog / ahsp_analyses (direct user_id)
drop policy if exists "price_catalog_select_own" on public.price_catalog;
create policy "price_catalog_select_own" on public.price_catalog
  for select to authenticated using (user_id = (select auth.uid()));
drop policy if exists "price_catalog_insert_own" on public.price_catalog;
create policy "price_catalog_insert_own" on public.price_catalog
  for insert to authenticated with check (user_id = (select auth.uid()));
drop policy if exists "price_catalog_update_own" on public.price_catalog;
create policy "price_catalog_update_own" on public.price_catalog
  for update to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));
drop policy if exists "price_catalog_delete_own" on public.price_catalog;
create policy "price_catalog_delete_own" on public.price_catalog
  for delete to authenticated using (user_id = (select auth.uid()));

drop policy if exists "ahsp_analyses_select_own" on public.ahsp_analyses;
create policy "ahsp_analyses_select_own" on public.ahsp_analyses
  for select to authenticated using (user_id = (select auth.uid()));
drop policy if exists "ahsp_analyses_insert_own" on public.ahsp_analyses;
create policy "ahsp_analyses_insert_own" on public.ahsp_analyses
  for insert to authenticated with check (user_id = (select auth.uid()));
drop policy if exists "ahsp_analyses_update_own" on public.ahsp_analyses;
create policy "ahsp_analyses_update_own" on public.ahsp_analyses
  for update to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));
drop policy if exists "ahsp_analyses_delete_own" on public.ahsp_analyses;
create policy "ahsp_analyses_delete_own" on public.ahsp_analyses
  for delete to authenticated using (user_id = (select auth.uid()));

-- ahsp_components (ownership through ahsp_analyses + optional catalog owner)
drop policy if exists "ahsp_components_select_own" on public.ahsp_components;
create policy "ahsp_components_select_own" on public.ahsp_components
  for select to authenticated using (
    exists (
      select 1 from public.ahsp_analyses a
      where a.id = ahsp_components.analysis_id
        and a.user_id = (select auth.uid())
    )
  );

drop policy if exists "ahsp_components_insert_own" on public.ahsp_components;
create policy "ahsp_components_insert_own" on public.ahsp_components
  for insert to authenticated with check (
    exists (
      select 1 from public.ahsp_analyses a
      where a.id = ahsp_components.analysis_id
        and a.user_id = (select auth.uid())
    )
    and (
      ahsp_components.catalog_item_id is null
      or exists (
        select 1 from public.price_catalog c
        where c.id = ahsp_components.catalog_item_id
          and c.user_id = (select auth.uid())
      )
    )
  );

drop policy if exists "ahsp_components_update_own" on public.ahsp_components;
create policy "ahsp_components_update_own" on public.ahsp_components
  for update to authenticated
  using (
    exists (
      select 1 from public.ahsp_analyses a
      where a.id = ahsp_components.analysis_id
        and a.user_id = (select auth.uid())
    )
  )
  with check (
    exists (
      select 1 from public.ahsp_analyses a
      where a.id = ahsp_components.analysis_id
        and a.user_id = (select auth.uid())
    )
    and (
      ahsp_components.catalog_item_id is null
      or exists (
        select 1 from public.price_catalog c
        where c.id = ahsp_components.catalog_item_id
          and c.user_id = (select auth.uid())
      )
    )
  );

drop policy if exists "ahsp_components_delete_own" on public.ahsp_components;
create policy "ahsp_components_delete_own" on public.ahsp_components
  for delete to authenticated using (
    exists (
      select 1 from public.ahsp_analyses a
      where a.id = ahsp_components.analysis_id
        and a.user_id = (select auth.uid())
    )
  );
```

**Validation.** `select schemaname, tablename, policyname, cmd, qual, with_check
from pg_policies where schemaname = 'public' order by tablename, policyname;`
and `EXPLAIN (ANALYZE, BUFFERS)` on the main client queries before/after. Check
`auth.uid()` appears as `InitPlan` in the plan and no policy condition changed
in boolean logic. Note: `schema.sql` and the migration drafts should be updated
together if approved; keep 0002–0011 history intact and add a new migration
number for the change.

### F2 (Priority 1 — Data access / indexes): add query-shaped indexes

**Finding.** The app's primary reads and the summary view are paginated and
ordered, but current indexes don't fully cover the sort/aggregation patterns:

| Query / operation | Current index coverage | Gap |
| --- | --- | --- |
| `rab_document_summaries` aggregates `count(i.id)` + `sum(i.volume * i.unit_price)` per document | `rab_items_rab_id_created_at_idx (rab_id, created_at, id)`, `rab_items_rab_sort_idx (rab_id, sort_order)` | Neither includes `volume, unit_price`; index-only scan is not possible. |
| `fetchDocumentSummaries` fallback: `rab_documents` ordered `created_at desc, id asc` | `rab_documents_project_id_idx (project_id)` | No index for global created_at ordering; large workspaces sort in memory. |
| Documents for one project ordered newest first | same | Composite `(project_id, created_at desc, id)` is better for project pages. |
| `fetchWorkspace`: `projects` ordered `created_at desc, id asc` | `projects_user_id_idx (user_id)` | No `(user_id, created_at desc, id)` order index. |
| Catalog/AHSP lists: `price_catalog` / `ahsp_analyses` ordered `name asc, id asc` | `(user_id, lower(name))`, `(user_id, category)` | Ordering on `name` (not `lower(name)`) cannot use the expression index; add `(user_id, name, id)` if lists grow. |
| Catalog price cascade trigger updates components by `catalog_item_id` | `ahsp_components_catalog_idx (catalog_item_id)` (present in `schema.sql`/0004) | Verify index exists on drifted databases; `0011` did not reconcile it. |

**Draft SQL (proposal only).**

```sql
-- Cover summary view aggregation (count + sum) and avoid heap fetches.
create index if not exists rab_items_rab_summary_idx
  on public.rab_items (rab_id) include (volume, unit_price);

-- Global and per-project ordered document lists.
create index if not exists rab_documents_created_idx
  on public.rab_documents (created_at desc, id asc);

create index if not exists rab_documents_project_created_idx
  on public.rab_documents (project_id, created_at desc, id asc);

-- Projects list order (existing projects_user_id_idx becomes a left prefix;
-- keep it first, then drop only after confirming no other consumer needs it).
create index if not exists projects_user_created_idx
  on public.projects (user_id, created_at desc, id asc);

-- Ordered list names (case-sensitive order used by .order("name")).
create index if not exists price_catalog_user_name_id_idx
  on public.price_catalog (user_id, name, id);

create index if not exists ahsp_analyses_user_name_id_idx
  on public.ahsp_analyses (user_id, name, id);

-- Drift reconciliation for migrated databases (all idempotent):
create index if not exists rab_items_rab_sort_idx
  on public.rab_items (rab_id, sort_order);
create index if not exists ahsp_components_catalog_idx
  on public.ahsp_components (catalog_item_id);
create index if not exists ahsp_components_analysis_idx
  on public.ahsp_components (analysis_id, created_at, id);
```

**EXPLAIN-ready rationale.**

- Summary view: `SELECT ... count(i.id), coalesce(sum(i.volume * i.unit_price),0)
  FROM rab_documents d LEFT JOIN rab_items i ON i.rab_id = d.id GROUP BY ...`
  should use `rab_items_rab_summary_idx` for an index-only scan on the aggregate
  side; keep RLS enabled and check `EXPLAIN` under an `authenticated` role.
- Document/project lists: `.order("created_at", { ascending: false }).order("id")`
  with `.range(0, 499)` can use the matching composite indexes to avoid an
  explicit sort; the `id` tiebreaker direction in `schema.sql` is `id asc`.
- Note: for RLS, planner still applies policy subqueries; `(select auth.uid())`
  from F1 is a prerequisite for stable InitPlan behavior. Verify with
  `EXPLAIN (ANALYZE, BUFFERS)` on staging data of representative size.

### F3 (Priority 2 — View plan): compute the item aggregate once

**Finding.** `rab_document_summaries` repeats
`coalesce(sum(i.volume * i.unit_price), 0)` three times (subtotal, PPN amount,
total). PostgreSQL may not share the aggregate across all CASE branches;
rewriting with a single `LEFT JOIN LATERAL` aggregate produces the same values
with one aggregate computation per document and clearer EXPLAIN output. Keep
`security_invoker = true` and the same column order/types.

**Draft SQL (proposal only).**

```sql
create or replace view public.rab_document_summaries
with (security_invoker = true) as
select
  d.id,
  d.project_id,
  d.title,
  d.date,
  d.created_at,
  d.ppn_enabled,
  d.ppn_rate,
  coalesce(a.item_count, 0)::bigint as item_count,
  coalesce(a.subtotal, 0)::numeric as subtotal,
  case
    when d.ppn_enabled then
      round(coalesce(a.subtotal, 0)::numeric * d.ppn_rate / 100, 2)
    else 0::numeric
  end as ppn_amount,
  case
    when d.ppn_enabled then
      coalesce(a.subtotal, 0)::numeric
        + round(coalesce(a.subtotal, 0)::numeric * d.ppn_rate / 100, 2)
    else coalesce(a.subtotal, 0)::numeric
  end as total
from public.rab_documents d
left join lateral (
  select
    count(i.id)::bigint as item_count,
    coalesce(sum(i.volume * i.unit_price), 0)::numeric as subtotal
  from public.rab_items i
  where i.rab_id = d.id
) a on true;

revoke all on table public.rab_document_summaries from anon, authenticated;
grant select on table public.rab_document_summaries to authenticated;
grant select on table public.rab_document_summaries to service_role;
alter view public.rab_document_summaries set (security_invoker = true);
```

**Parity check.** Compare against the current view on a staging snapshot:
`select count(*) from (select id, subtotal, ppn_amount, total from
public.rab_document_summaries except select id, subtotal, ppn_amount, total
from public.rab_document_summaries_new) diff;` (create `_new` view for the
comparison, then swap). Expected zero rows. Note the empty-document row must
still return `item_count = 0`, `subtotal = 0`, `total = 0`; LATERAL aggregate
without GROUP BY always yields one row, so `coalesce` preserves this.

### F4 (Priority 2 — Privilege hygiene): revoke EXECUTE on `set_updated_at()`

**Finding.** `set_updated_at()` is a trigger function with no explicit
`REVOKE`. PostgreSQL grants EXECUTE to PUBLIC by default. Trigger functions
cannot be executed directly (`trigger functions can only be called as
triggers`), and PostgREST generally does not expose trigger-returning
functions as RPC, but least privilege recommends revoking anyway. The
`SECURITY DEFINER` cascade function is already revoked from
`public, anon, authenticated` (0010), which should be preserved.

**Draft SQL (proposal only).**

```sql
revoke all on function public.set_updated_at() from public, anon, authenticated;
-- service_role/owner retain trigger execution; triggers run as table owner.
```

**Check after applying.**

```sql
select n.nspname, p.proname, p.prosecdef, p.proconfig, p.proacl
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname in ('set_updated_at', 'sync_ahsp_component_prices_on_catalog_update');
```

Expected: both functions have `search_path=""` (shown as an entry in
`proconfig`); `sync_...` is `SECURITY DEFINER`; neither has PUBLIC/anon/
authenticated EXECUTE. Also verify the trigger functions still work with an
authenticated UPDATE on `price_catalog`/`ahsp_analyses` in staging.

### F5 (Priority 3 — Drift reconciliation): verify all constraints/indexes on migrated DBs

**Finding.** `0011` reconciles `rab_items.volume/unit_price` NOT NULL, CHECKs,
and `rab_documents_project_id_idx`, but older databases migrated through
0002–0009 could still be missing objects introduced in `schema.sql` (e.g.
`rab_items_rab_sort_idx`, `ahsp_components_catalog_idx`,
`ahsp_components_analysis_idx`, `price_catalog_user_name_idx`,
`ahsp_analyses_user_name_idx`, and the `0009` PPN check constraint). Fresh
installs from `schema.sql` have all of them. This is a reconciliation
proposal, not a destructive migration.

**Suggested staging audit queries (read-only).**

```sql
-- Tables missing RLS or without policies
select c.relname
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind = 'r'
  and (not c.relrowsecurity or not exists (
    select 1 from pg_policies p where p.schemaname = 'public' and p.tablename = c.relname
  ));

-- Indexes in schema.sql expected on drifted DBs
select tablename, indexname
from pg_indexes
where schemaname = 'public'
  and tablename in ('projects','rab_documents','rab_items','price_catalog',
                    'ahsp_analyses','ahsp_components')
order by tablename, indexname;

-- Check constraints expected
select conrelid::regclass as table_name, conname, contype, convalidated
from pg_constraint
where connamespace = 'public'::regnamespace
  and contype in ('c','f')
order by 1, 2;
```

If any expected object is missing, add an idempotent reconciliation migration
(similar style to 0011) after staging verification; do not edit applied
migrations.

### F6 (Priority 3 — Trigger edge notes)

- The catalog price cascade uses `NEW.user_id` to scope the update. If the
  catalog item's `user_id` were ever changed by a direct SQL operation, any
  previously-linked components owned by the old user would not receive future
  price updates; the client never updates `user_id` (RLS `WITH CHECK` also
  requires `user_id = auth.uid()`), so this is not reachable through the app.
  If ownership transfer is ever introduced, revisit this trigger.
- `sync_ahsp_component_prices_on_catalog_update` sets `unit_price`, which fires
  `ahsp_components_set_updated_at`; this is intended (updated_at tracks the
  cascade). No recursion risk since the trigger is only on `price_catalog`.
- The trigger update itself is not wrapped in an explicit `user_id` check on
  `ahsp_components` beyond the join to `ahsp_analyses`; RLS is bypassed by
  `SECURITY DEFINER`, so the join condition is the security boundary. Keep it
  unchanged and cover with staging tests when modifying either table.

---

## 3. RLS / Policy Review Notes (no defect found beyond F1)

- Each of the six tables has RLS enabled; `anon` has all table privileges
  revoked; the summary view is `security_invoker = true` and `authenticated`
  holds `SELECT` only.
- `rab_documents` and `rab_items` UPDATE policies include both `USING` (old row
  scope) and `WITH CHECK` (new row scope), preventing an item/document from
  being moved into another user's project/document.
- `ahsp_components` INSERT/UPDATE policies additionally verify
  `catalog_item_id` belongs to the current user (0006 + schema), closing the
  cross-tenant reference hole.
- No permissive overlap was found between policies: each table has one policy
  per command (`select/insert/update/delete`) with `TO authenticated`.
- Consider adding `FORCE ROW LEVEL SECURITY`? Not recommended here: table
  owner/service_role migrations and admin tasks rely on bypass; RLS currently
  protects `authenticated`/`anon` clients, which is the intended boundary.
- No RPC functions are called by the frontend (`src` uses only `.from()` table/
  view queries); the only routines are trigger functions.

---

## 4. Frontend Query & Type Hardening Completed in Wave 4 (Code, Not SQL)

Applied in source (not migrations) and covered by
`scripts/marathon-supabase-hardening.test.mjs`:

- Replaced every `.select("*")` in `src/lib/supabase/{data,catalog,ahsp}.ts`
  with explicit column lists (`PROJECT_COLUMNS`, `DOCUMENT_COLUMNS`,
  `DOCUMENT_SUMMARY_COLUMNS`, `RAB_ITEM_COLUMNS`, `CATALOG_COLUMNS`,
  `AHSP_ANALYSIS_COLUMNS`, `AHSP_COMPONENT_COLUMNS`).
- Added `clampDbText` to project/catalog/AHSP/item writes and the legacy
  localStorage migration; quantized numeric writes to DB precision
  (`quantizeRabVolume` 6dp / `quantizeRabUnitPrice` 2dp) including catalog and
  AHSP component prices and coefficients.
- Extended `mapSupabaseError` with HTTP-status handling (429, 408/504, 5xx) and
  additional error codes (`23502`, `40001`, `40P01`, `57014`, `PGRST202`,
  `PGRST204`); unknown raw errors remain mapped to a generic message with no
  table/constraint leakage.
- No `.rpc()` calls exist; no N+1 query loops were found (workspace reads use
  two parallel paginated queries + summary view; document items are lazy-loaded
  per document; AHSP reads two paginated tables). Request deduplication in
  `useCatalog`/`useAhsp` handles shared consumers; abort-on-unmount is not
  applied because requests are shared across components and deduped, so
  cancelling one mounted consumer could abort another's request (documented
  decision, not changed).

---

## 5. Required Owner Review Before Applying Anything

1. Confirm target Supabase project/region and take a database backup/snapshot.
2. Apply F1–F5 SQL on a staging/test Supabase project; never run on production
   directly from this document.
3. Run parity checks: summary view rows before/after, RLS policy count and
   semantics, `EXPLAIN (ANALYZE, BUFFERS)` for workspace list, document items,
   and summary view.
4. Roll back on any parity difference; `drop policy`/`create or replace view`
   in the drafts are written to be reversible from the current definitions in
   `schema.sql` / migrations 0002–0011.
5. Update `supabase/schema.sql` and add a new numbered migration only after
   approval; keep existing migrations immutable.
