import type { Page, Route } from "@playwright/test";

/**
 * Mock Supabase 100% lokal untuk E2E (W8).
 *
 * Playwright `playwright.config.ts` menjalankan Next.js dengan
 * `NEXT_PUBLIC_SUPABASE_URL=https://e2e-mock.supabase.co`, sehingga semua
 * panggilan `@supabase/supabase-js` bisa dicegat lewat route interception
 * tanpa pernah menyentuh proyek Supabase sungguhan.
 *
 * - Sesi auth disuntikkan ke `localStorage["rab-mini:auth"]` (kunci yang
 *   dipakai `getSupabaseClient()`) sebelum aplikasi dimuat.
 * - `/auth/v1/**` menjawab user/sesi tiruan.
 * - `/rest/v1/**` menjalankan mock PostgREST in-memory yang stateful:
 *   handler hidup di proses Node test sehingga data bertahan lintas
 *   `page.reload()` dalam satu test.
 * - Tabel `rab_document_summaries` adalah view terkomputasi dari
 *   `rab_documents` + `rab_items` (`item_count` & `total` dihitung ulang
 *   setiap request), sama seperti view SQL aslinya.
 */

export const SUPABASE_STORAGE_KEY = "rab-mini:auth";
export const MOCK_USER_ID = "e2e-user-1";
export const MOCK_USER_EMAIL = "e2e@astaworks.local";

type Row = Record<string, unknown>;

export interface MockedSupabaseStore {
  tables: Record<string, Row[]>;
}

const SESSION_TTL_SECONDS = 86_400;

function buildMockUser(userMetadata?: Record<string, unknown>): Row {
  return {
    id: MOCK_USER_ID,
    aud: "authenticated",
    role: "authenticated",
    email: MOCK_USER_EMAIL,
    phone: "",
    app_metadata: { provider: "email", providers: ["email"] },
    user_metadata: userMetadata ?? {
      full_name: "E2E Tester",
      company: {
        name: "PT Uji Konstruksi",
        address: "Jakarta",
        phone: "021-5550100",
        email: MOCK_USER_EMAIL,
        currency: "IDR",
      },
    },
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    email_confirmed_at: "2026-01-01T00:00:00.000Z",
    confirmed_at: "2026-01-01T00:00:00.000Z",
    last_sign_in_at: "2026-01-01T00:00:00.000Z",
    identities: [],
  };
}

function buildMockSession(user: Row): Row {
  const nowSeconds = Math.floor(Date.now() / 1000);
  return {
    access_token: "e2e-mock-access-token",
    refresh_token: "e2e-mock-refresh-token",
    token_type: "bearer",
    expires_in: SESSION_TTL_SECONDS,
    expires_at: nowSeconds + SESSION_TTL_SECONDS,
    user,
  };
}

function asNumber(value: unknown): number {
  const num = typeof value === "number" ? value : Number(value);
  return Number.isFinite(num) ? num : 0;
}

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, POST, PATCH, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "*",
  "Access-Control-Expose-Headers": "Content-Range, Content-Length",
};

async function fulfillJson(
  route: Route,
  status: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<void> {
  await route.fulfill({
    status,
    contentType: "application/json",
    headers: { ...CORS_HEADERS, ...extraHeaders },
    body: JSON.stringify(payload),
  });
}

async function fulfillEmpty(
  route: Route,
  status: number,
  extraHeaders: Record<string, string> = {},
): Promise<void> {
  await route.fulfill({
    status,
    headers: { ...CORS_HEADERS, ...extraHeaders },
    body: "",
  });
}

function pgrstErrorBody(message: string): Row {
  return {
    code: "PGRST116",
    details: message,
    hint: null,
    message: "JSON object requested, multiple (or no) rows returned",
  };
}

function matchesFilter(value: unknown, operator: string, operand: string): boolean {
  if (value === null || value === undefined) {
    return operator === "neq" && operand !== "null";
  }
  const numericValue = typeof value === "number" ? value : Number.NaN;
  const numericOperand = Number(operand);
  const bothNumeric =
    Number.isFinite(numericValue) &&
    operand.trim() !== "" &&
    Number.isFinite(numericOperand);

  let comparison: number;
  if (bothNumeric) {
    comparison =
      numericValue === numericOperand
        ? 0
        : numericValue < numericOperand
          ? -1
          : 1;
  } else {
    const text = String(value);
    comparison = text === operand ? 0 : text < operand ? -1 : 1;
  }

  switch (operator) {
    case "eq":
      return comparison === 0;
    case "neq":
      return comparison !== 0;
    case "gt":
      return comparison > 0;
    case "gte":
      return comparison >= 0;
    case "lt":
      return comparison < 0;
    case "lte":
      return comparison <= 0;
    default:
      return true;
  }
}

function applyFilters(rows: Row[], params: URLSearchParams): Row[] {
  let result = rows;
  for (const [column, raw] of params.entries()) {
    if (
      column === "select" ||
      column === "order" ||
      column === "limit" ||
      column === "offset"
    ) {
      continue;
    }
    const match = raw.match(/^(eq|neq|gt|gte|lt|lte)\.([\s\S]*)$/);
    if (!match) continue;
    const operator = match[1];
    const operand = match[2];
    result = result.filter((row) => matchesFilter(row[column], operator, operand));
  }
  return result;
}

interface OrderTerm {
  column: string;
  ascending: boolean;
  nullsFirst: boolean | null;
}

function parseOrder(orderParam: string | null): OrderTerm[] {
  if (!orderParam) return [];
  return orderParam
    .split(",")
    .map((part) => part.trim().split("."))
    .filter((parts) => parts.length >= 2)
    .map(([column, direction, modifier]) => ({
      column,
      ascending: direction !== "desc",
      nullsFirst:
        modifier === "nullsfirst"
          ? true
          : modifier === "nullslast"
            ? false
            : null,
    }));
}

function compareCellValues(a: unknown, b: unknown): number {
  if (typeof a === "number" && typeof b === "number") {
    return a === b ? 0 : a < b ? -1 : 1;
  }
  const textA = String(a);
  const textB = String(b);
  return textA === textB ? 0 : textA < textB ? -1 : 1;
}

function applyOrder(rows: Row[], orderParam: string | null): Row[] {
  const terms = parseOrder(orderParam);
  if (terms.length === 0) return rows;
  return [...rows].sort((a, b) => {
    for (const term of terms) {
      const aValue = a[term.column];
      const bValue = b[term.column];
      const aNull = aValue === null || aValue === undefined;
      const bNull = bValue === null || bValue === undefined;
      if (aNull || bNull) {
        if (aNull && bNull) continue;
        // Default Postgres: ASC -> nulls last, DESC -> nulls first.
        const nullsFirst = term.nullsFirst ?? !term.ascending;
        if (aNull) return nullsFirst ? -1 : 1;
        return nullsFirst ? 1 : -1;
      }
      const comparison = compareCellValues(aValue, bValue);
      if (comparison !== 0) return term.ascending ? comparison : -comparison;
    }
    return 0;
  });
}

function applyRange(
  rows: Row[],
  headers: Record<string, string>,
  params: URLSearchParams,
): { sliced: Row[]; from: number } {
  let from = 0;
  let to = rows.length - 1;
  const rangeHeader = headers["range"];
  const rangeMatch = rangeHeader?.match(/^(\d+)-(\d*)$/);
  if (rangeMatch) {
    from = Number(rangeMatch[1]);
    to = rangeMatch[2] === "" ? rows.length - 1 : Number(rangeMatch[2]);
  } else {
    const offset = params.get("offset");
    const limit = params.get("limit");
    if (offset) from = Number(offset);
    if (limit) to = from + Number(limit) - 1;
  }
  return { sliced: rows.slice(from, to + 1), from };
}

function projectRows(rows: Row[], select: string | null): Row[] {
  if (!select || select.trim() === "*") return rows.map((row) => ({ ...row }));
  const columns = select.split(",").map((part) => part.trim()).filter(Boolean);
  if (
    columns.length === 0 ||
    columns.includes("*") ||
    columns.some((column) => /[()]/.test(column))
  ) {
    return rows.map((row) => ({ ...row }));
  }
  return rows.map((row) => {
    const projected: Row = {};
    for (const column of columns) {
      projected[column] = column in row ? row[column] : null;
    }
    return projected;
  });
}

function contentRangeHeader(total: number): string {
  return total === 0 ? "*/0" : `0-${total - 1}/${total}`;
}

/**
 * Pasang interception Supabase lokal pada halaman.
 *
 * @param page Halaman Playwright yang akan dicegat.
 * @param options `seedAuth: false` untuk test tanpa sesi (mis. gerbang auth).
 * @returns Store in-memory yang dipakai handler (berguna untuk debugging).
 */
export async function installSupabaseMock(
  page: Page,
  options: { seedAuth?: boolean } = {},
): Promise<MockedSupabaseStore> {
  const seedAuth = options.seedAuth ?? true;
  const tables: Record<string, Row[]> = {
    projects: [],
    rab_documents: [],
    rab_items: [],
    price_catalog: [],
    ahsp_analyses: [],
    ahsp_components: [],
  };

  let timestampSeq = 0;
  const nextTimestamp = (): string =>
    new Date(Date.now() + timestampSeq++).toISOString();

  let currentUser: Row = buildMockUser();
  const currentSession = (): Row => buildMockSession(currentUser);

  const tableRows = (table: string): Row[] => {
    if (table === "rab_document_summaries") {
      return tables.rab_documents.map((doc) => {
        const items = tables.rab_items.filter((item) => item.rab_id === doc.id);
        const total = items.reduce(
          (sum, item) => sum + asNumber(item.volume) * asNumber(item.unit_price),
          0,
        );
        return {
          id: doc.id,
          project_id: doc.project_id,
          title: doc.title,
          date: doc.date ?? null,
          created_at: doc.created_at,
          item_count: items.length,
          total,
        };
      });
    }
    return tables[table] ?? (tables[table] = []);
  };

  async function handleAuth(route: Route): Promise<void> {
    const request = route.request();
    const method = request.method();
    const path = new URL(request.url()).pathname;

    if (method === "OPTIONS") {
      await fulfillEmpty(route, 204);
      return;
    }

    if (path.endsWith("/auth/v1/logout")) {
      await fulfillEmpty(route, 204);
      return;
    }

    if (path.endsWith("/auth/v1/user") && method === "GET") {
      await fulfillJson(route, 200, currentUser);
      return;
    }

    if (path.endsWith("/auth/v1/user") && (method === "PUT" || method === "POST")) {
      let body: Row = {};
      try {
        body = (request.postDataJSON() as Row | undefined) ?? {};
      } catch {
        body = {};
      }
      const data = (body.data as Record<string, unknown> | undefined) ?? {};
      const metadata = {
        ...((currentUser.user_metadata as Record<string, unknown>) ?? {}),
        ...data,
      };
      currentUser = {
        ...currentUser,
        user_metadata: metadata,
        updated_at: nextTimestamp(),
      };
      await fulfillJson(route, 200, currentUser);
      return;
    }

    if (
      path.includes("/auth/v1/token") ||
      path.includes("/auth/v1/signup") ||
      path.includes("/auth/v1/verify")
    ) {
      await fulfillJson(route, 200, currentSession());
      return;
    }

    await fulfillJson(route, 200, currentUser);
  }

  async function respondRows(
    route: Route,
    rows: Row[],
    wantsObject: boolean,
    wantsRepresentation: boolean,
    created: boolean,
  ): Promise<void> {
    if (wantsObject) {
      if (rows.length === 1) {
        await fulfillJson(route, created ? 201 : 200, rows[0]);
      } else {
        await fulfillJson(
          route,
          406,
          pgrstErrorBody(
            rows.length === 0
              ? "The result contains 0 rows"
              : "JSON object requested, multiple rows returned",
          ),
        );
      }
      return;
    }
    if (wantsRepresentation) {
      await fulfillJson(route, created ? 201 : 200, rows);
      return;
    }
    await fulfillEmpty(route, created ? 201 : 204);
  }

  async function handleRest(route: Route): Promise<void> {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const headers = request.headers();

    if (method === "OPTIONS") {
      await fulfillEmpty(route, 204);
      return;
    }

    const segments = url.pathname.split("/").filter(Boolean);
    const table = decodeURIComponent(segments[segments.length - 1] ?? "");
    const params = url.searchParams;
    const accept = headers["accept"] ?? "";
    const prefer = headers["prefer"] ?? "";
    const wantsObject = accept.includes("application/vnd.pgrst.object+json");
    const wantsRepresentation =
      wantsObject || prefer.includes("return=representation");

    if (method === "HEAD") {
      const total = applyFilters(tableRows(table), params).length;
      await fulfillEmpty(route, 200, {
        "Content-Range": contentRangeHeader(total),
      });
      return;
    }

    if (method === "GET") {
      const filtered = applyFilters(tableRows(table), params);
      const ordered = applyOrder(filtered, params.get("order"));
      const { sliced } = applyRange(ordered, headers, params);
      const projected = projectRows(sliced, params.get("select"));
      if (wantsObject) {
        if (projected.length === 1) {
          await fulfillJson(route, 200, projected[0]);
        } else {
          await fulfillJson(
            route,
            406,
            pgrstErrorBody(
              projected.length === 0
                ? "The result contains 0 rows"
                : "JSON object requested, multiple rows returned",
            ),
          );
        }
        return;
      }
      const extraHeaders: Record<string, string> = {};
      if (prefer.includes("count=exact")) {
        extraHeaders["Content-Range"] = contentRangeHeader(ordered.length);
      }
      await fulfillJson(route, 200, projected, extraHeaders);
      return;
    }

    if (method === "POST") {
      let payload: unknown = {};
      try {
        payload = request.postDataJSON();
      } catch {
        payload = {};
      }
      const inputs = (Array.isArray(payload) ? payload : [payload]) as Row[];
      const target = tables[table] ?? (tables[table] = []);
      const inserted: Row[] = [];
      for (const input of inputs) {
        const row: Row = { ...input };
        if (row.id === undefined || row.id === null || row.id === "") {
          row.id = globalThis.crypto.randomUUID();
        }
        if (target.some((existing) => existing.id === row.id)) {
          await fulfillJson(route, 409, {
            code: "23505",
            details: null,
            hint: null,
            message: `duplicate key value violates unique constraint "${table}_pkey"`,
          });
          return;
        }
        if (row.created_at === undefined || row.created_at === null) {
          row.created_at = nextTimestamp();
        }
        if (row.updated_at === undefined) {
          row.updated_at = row.created_at;
        }
        target.push(row);
        inserted.push({ ...row });
      }
      await respondRows(route, inserted, wantsObject, wantsRepresentation, true);
      return;
    }

    if (method === "PATCH") {
      let payload: Row = {};
      try {
        payload = (request.postDataJSON() as Row | undefined) ?? {};
      } catch {
        payload = {};
      }
      const matched = applyFilters(tableRows(table), params);
      for (const row of matched) {
        Object.assign(row, payload);
      }
      await respondRows(
        route,
        matched.map((row) => ({ ...row })),
        wantsObject,
        wantsRepresentation,
        false,
      );
      return;
    }

    if (method === "DELETE") {
      const all = tableRows(table);
      const matched = applyFilters(all, params);
      const matchedSet = new Set(matched);
      const deletedIds = new Set(
        matched.map((row) => row.id).filter((id): id is string => typeof id === "string"),
      );

      if (table !== "rab_document_summaries") {
        tables[table] = all.filter((row) => !matchedSet.has(row));
      }

      // Cascade tiruan sesuai relasi tabel sungguhan.
      if (table === "projects" && deletedIds.size > 0) {
        const orphanDocIds = new Set(
          tables.rab_documents
            .filter((doc) => deletedIds.has(doc.project_id as string))
            .map((doc) => doc.id as string),
        );
        tables.rab_documents = tables.rab_documents.filter(
          (doc) => !deletedIds.has(doc.project_id as string),
        );
        tables.rab_items = tables.rab_items.filter(
          (item) => !orphanDocIds.has(item.rab_id as string),
        );
      } else if (table === "rab_documents" && deletedIds.size > 0) {
        tables.rab_items = tables.rab_items.filter(
          (item) => !deletedIds.has(item.rab_id as string),
        );
      } else if (table === "ahsp_analyses" && deletedIds.size > 0) {
        tables.ahsp_components = tables.ahsp_components.filter(
          (component) => !deletedIds.has(component.analysis_id as string),
        );
      }

      await respondRows(
        route,
        matched.map((row) => ({ ...row })),
        false,
        wantsRepresentation && !wantsObject,
        false,
      );
      return;
    }

    await fulfillJson(route, 200, {});
  }

  if (seedAuth) {
    await page.addInitScript(
      ({ key, value }: { key: string; value: string }) => {
        window.localStorage.setItem(key, value);
      },
      {
        key: SUPABASE_STORAGE_KEY,
        value: JSON.stringify(currentSession()),
      },
    );
  }

  await page.route("**/auth/v1/**", handleAuth);
  await page.route("**/rest/v1/**", handleRest);

  return { tables };
}
