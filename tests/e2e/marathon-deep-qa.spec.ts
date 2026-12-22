import { expect, test, type Locator, type Page } from "@playwright/test";
import ExcelJS from "exceljs";
import { readFile } from "node:fs/promises";

import {
  MOCK_USER_ID,
  installSupabaseMock,
  type MockedSupabaseStore,
} from "./w1-supabase-mock";

/**
 * Marathon deep-QA E2E suite:
 *  1. catalog → AHSP (overhead/profit) → cascade harga master → persist
 *  2. RAB lifecycle via AHSP picker, PPN 0/11/12 + inline validation,
 *     reload persistence, Excel/PDF export with PPN
 *  3. edge input (0, long decimals, negative/letters, rapid edits),
 *     catalog deletion keeps AHSP component, component delete confirm
 *  4. network failure on save → error + retry, optimistic value preserved
 *  5. dense 65-row virtualized table, sticky header/footer, keyboard Tab/
 *     Enter workflow, collapse, delete confirmation
 */

const PROJECT_NAME = "Proyek QA Marathon";
const DOCUMENT_TITLE = "RAB QA Marathon";
const CATALOG_SEMEN = "Semen QA 50kg";
const CATALOG_PEKERJA = "Pekerja QA";
const AHSP_NAME = "Pasangan Bata QA";

const UUID = {
  project: "11111111-1111-4111-8111-111111111111",
  document: "22222222-2222-4222-8222-222222222222",
  catalogSemen: "33333333-3333-4333-8333-333333333331",
  catalogPekerja: "33333333-3333-4333-8333-333333333332",
  catalogHapus: "33333333-3333-4333-8333-333333333333",
  ahsp: "44444444-4444-4444-8444-444444444441",
  ahspHapus: "44444444-4444-4444-8444-444444444442",
  compSemen: "55555555-5555-4555-8555-555555555551",
  compPekerja: "55555555-5555-4555-8555-555555555552",
  compHapus: "55555555-5555-4555-8555-555555555553",
};

function editorTable(page: Page): Locator {
  return page.locator("section[aria-labelledby='work-items-heading'] table");
}

function grandTotalRow(page: Page): Locator {
  return editorTable(page).locator("tfoot tr", { hasText: "Grand Total" });
}

async function setNumberInput(locator: Locator, text: string): Promise<void> {
  await locator.click();
  await locator.press("Control+A");
  await locator.pressSequentially(text);
  await locator.press("Tab");
}

async function expectSavedAfterEdit(page: Page): Promise<void> {
  await page
    .getByText(/Menunggu penyimpanan|Menyimpan…/)
    .first()
    .waitFor({ state: "attached", timeout: 5_000 })
    .catch(() => undefined);
  await expect(
    page.getByText("Semua perubahan tersimpan", { exact: true }),
  ).toBeVisible({ timeout: 20_000 });
}


async function createProject(page: Page, name: string): Promise<void> {
  await page.goto("/projects");
  await expect(
    page.getByRole("heading", { name: "Proyek", exact: true, level: 2 }),
  ).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Buat Proyek", exact: true }).first().click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible({ timeout: 15_000 });
  await dialog.getByLabel("Nama proyek", { exact: true }).fill(name);
  await dialog.getByRole("button", { name: "Simpan Proyek", exact: true }).click();
  await expect(page.getByText(name).first()).toBeVisible({ timeout: 20_000 });
}

async function createDocument(page: Page, projectName: string, title: string): Promise<void> {
  await page.goto("/rab");
  await expect(
    page.getByRole("heading", { name: "Dokumen RAB", exact: true, level: 2 }),
  ).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Buat RAB", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(
    dialog.getByRole("heading", { name: "Dokumen RAB Baru" }),
  ).toBeVisible({ timeout: 15_000 });
  await dialog.locator("#document-project").click();
  await page.getByRole("option", { name: projectName }).click();
  await dialog.getByLabel("Judul dokumen", { exact: true }).fill(title);
  await dialog.getByRole("button", { name: "Buat Dokumen", exact: true }).click();
  await expect(page).toHaveURL(
    /\/rab\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/,
    { timeout: 30_000 },
  );
}

async function addCatalogItem(
  page: Page,
  name: string,
  price: string,
  category: string | null,
  unit: string | null,
): Promise<void> {
  await page.getByRole("button", { name: "Tambah Item", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Item Katalog Baru" })).toBeVisible({
    timeout: 15_000,
  });
  await dialog.locator("#catalog-name").fill(name);
  if (category) {
    await dialog.locator("#catalog-category").click();
    await page.getByRole("option", { name: category, exact: true }).click();
  }
  if (unit) {
    await dialog.locator("#catalog-unit").click();
    await page.getByRole("option", { name: unit, exact: true }).click();
  }
  await dialog.locator("#catalog-price").fill(price);
  await dialog.getByRole("button", { name: "Simpan Item", exact: true }).click();
  await expect(dialog).toBeHidden({ timeout: 15_000 });
  await expect(page.getByText(name, { exact: true }).first()).toBeVisible({
    timeout: 15_000,
  });
}

async function pickCatalogComponent(
  page: Page,
  catalogName: string,
  coefficient: string,
): Promise<void> {
  await page
    .getByRole("button", { name: "Pilih dari Katalog", exact: true })
    .first()
    .click();
  const picker = page.getByRole("dialog");
  await expect(picker.getByRole("heading", { name: "Pilih dari Katalog" })).toBeVisible({
    timeout: 15_000,
  });
  await picker.getByRole("button", { name: new RegExp(catalogName) }).click();
  const form = page.getByRole("dialog");
  await expect(form.getByRole("heading", { name: "Komponen AHSP" })).toBeVisible({
    timeout: 15_000,
  });
  await setNumberInput(form.getByLabel("Koefisien komponen", { exact: true }), coefficient);
  await form.getByRole("button", { name: "Tambah Komponen", exact: true }).click();
  await expect(form).toBeHidden({ timeout: 15_000 });
}

function seedBaseTables(store: MockedSupabaseStore, semenPrice = 65000): void {
  const ts = "2026-01-01T00:00:00.000Z";
  store.tables.price_catalog.push(
    {
      id: UUID.catalogSemen,
      user_id: MOCK_USER_ID,
      name: CATALOG_SEMEN,
      category: "Material",
      unit: "zak",
      unit_price: semenPrice,
      description: null,
      created_at: ts,
      updated_at: ts,
    },
    {
      id: UUID.catalogPekerja,
      user_id: MOCK_USER_ID,
      name: CATALOG_PEKERJA,
      category: "Upah",
      unit: "hari",
      unit_price: 150000,
      description: null,
      created_at: ts,
      updated_at: ts,
    },
  );
  store.tables.ahsp_analyses.push({
    id: UUID.ahsp,
    user_id: MOCK_USER_ID,
    name: AHSP_NAME,
    category: "Dinding",
    unit: "m2",
    description: "",
    overhead_profit_percent: 15,
    created_at: ts,
    updated_at: ts,
  });
  store.tables.ahsp_components.push(
    {
      id: UUID.compSemen,
      analysis_id: UUID.ahsp,
      catalog_item_id: UUID.catalogSemen,
      resource_name: CATALOG_SEMEN,
      resource_category: "Material",
      unit: "zak",
      coefficient: 0.0125,
      unit_price: semenPrice,
      created_at: ts,
      updated_at: ts,
    },
    {
      id: UUID.compPekerja,
      analysis_id: UUID.ahsp,
      catalog_item_id: UUID.catalogPekerja,
      resource_name: CATALOG_PEKERJA,
      resource_category: "Tenaga kerja",
      unit: "hari",
      coefficient: 1.375,
      unit_price: 150000,
      created_at: ts,
      updated_at: ts,
    },
  );
}

function seedDocItem(
  store: MockedSupabaseStore,
  overrides: Record<string, unknown> & { id: string; rab_id: string; description: string },
): void {
  store.tables.rab_items.push({
    volume: 1,
    unit: "m2",
    unit_price: 1000,
    created_at: "2026-01-01T00:00:00.000Z",
    sort_order: 1,
    group_name: null,
    subgroup_name: null,
    item_group_name: null,
    ...overrides,
  });
}

/* -------------------------------------------------------------------------- */
/* 1. Catalog → AHSP (overhead) → cascade harga master → reload              */
/* -------------------------------------------------------------------------- */

test("marathon-1: catalog prices → AHSP overhead 10%→15% → master price cascade → reload", async ({
  page,
}, testInfo) => {
  testInfo.setTimeout(240_000);
  await installSupabaseMock(page);

  await createProject(page, PROJECT_NAME);

  /* Catalog: bahan + upah */
  await page.goto("/catalog");
  await expect(
    page.getByRole("heading", { name: "Katalog Harga", exact: true, level: 2 }),
  ).toBeVisible({ timeout: 30_000 });
  await addCatalogItem(page, CATALOG_SEMEN, "65000", "Material", "zak");
  await addCatalogItem(page, CATALOG_PEKERJA, "150000", "Upah", "hari");
  await expect(page.getByText("Upah", { exact: true }).first()).toBeVisible();

  /* AHSP: buat analisis + overhead 10% */
  await page.goto("/ahsp");
  await expect(
    page.getByRole("heading", { name: "AHSP", exact: true, level: 2 }),
  ).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Analisis Baru", exact: true }).click();
  const formDialog = page.getByRole("dialog");
  await expect(formDialog.getByRole("heading", { name: "Analisis AHSP Baru" })).toBeVisible({
    timeout: 15_000,
  });
  await formDialog.getByLabel("Nama pekerjaan", { exact: true }).fill(AHSP_NAME);
  await formDialog.locator("#ahsp-category").click();
  await page.getByRole("option", { name: "Dinding", exact: true }).click();
  await formDialog.locator("#ahsp-overhead-profit").fill("10");
  await formDialog.getByRole("button", { name: "Simpan Analisis", exact: true }).click();
  await expect(page).toHaveURL(/\/ahsp\/[0-9a-f-]{36}$/, { timeout: 30_000 });
  await expect(page.getByRole("heading", { name: AHSP_NAME, level: 2 })).toBeVisible({
    timeout: 20_000,
  });

  /* Dua komponen dengan koefisien desimal panjang */
  await pickCatalogComponent(page, CATALOG_SEMEN, "0.0125");
  await expect(page.getByText("812,50").first()).toBeVisible({ timeout: 15_000 });
  await pickCatalogComponent(page, CATALOG_PEKERJA, "1.375");
  await expect(page.getByText("206.250").first()).toBeVisible({ timeout: 15_000 });

  // Subtotal 207.062,50 + overhead 10% (20.706,25) = 227.768,75
  await expect(page.getByText("Rp 207.062,50").first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText("Rp 20.706,25").first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText("Rp 227.768,75").first()).toBeVisible({ timeout: 15_000 });

  /* Ubah overhead ke 15% → total langsung dihitung ulang */
  await page.getByRole("button", { name: "Edit Info", exact: true }).click();
  const editDialog = page.getByRole("dialog");
  await expect(editDialog.getByRole("heading", { name: "Edit Analisis AHSP" })).toBeVisible({
    timeout: 15_000,
  });
  await editDialog.locator("#ahsp-overhead-profit").fill("15");
  await editDialog.getByRole("button", { name: "Simpan Perubahan", exact: true }).click();
  await expect(editDialog).toBeHidden({ timeout: 15_000 });

  // 15% × 207.062,50 = 31.059,375 → half-up Rp 31.059,38; total 238.121,88
  await expect(page.getByText("Overhead & Profit (15%)").first()).toBeVisible({
    timeout: 15_000,
  });
  await expect(page.getByText("Rp 31.059,38").first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText("Rp 238.121,88").first()).toBeVisible({ timeout: 15_000 });

  /* Reload: overhead & total bertahan */
  await page.reload();
  await expect(page.getByRole("heading", { name: AHSP_NAME, level: 2 })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByText("Rp 238.121,88").first()).toBeVisible({ timeout: 15_000 });

  /* Cascade: ubah harga Semen QA 65.000 → 130.000 */
  await page.goto("/catalog");
  await expect(page.getByText(CATALOG_SEMEN, { exact: true }).first()).toBeVisible({
    timeout: 30_000,
  });
  await page.getByRole("button", { name: `Edit ${CATALOG_SEMEN}`, exact: true }).click();
  const priceDialog = page.getByRole("dialog");
  await expect(
    priceDialog.getByRole("heading", { name: "Edit Item Katalog" }),
  ).toBeVisible({ timeout: 15_000 });
  await priceDialog.locator("#catalog-price").fill("130000");
  await priceDialog.getByRole("button", { name: "Simpan Perubahan", exact: true }).click();
  await expect(priceDialog).toBeHidden({ timeout: 15_000 });
  await expect(page.getByText("Rp 130.000", { exact: true }).first()).toBeVisible({
    timeout: 15_000,
  });

  /* Analisa AHSP langsung memakai harga baru: 0,0125×130.000=1.625
     subtotal 207.875; overhead 15% 31.181,25; total 239.056,25 */
  await page.goto("/ahsp");
  const ahspRow = page.locator("tr", { hasText: AHSP_NAME });
  await expect(ahspRow).toContainText("Rp 239.056,25", { timeout: 20_000 });
  await page.getByRole("link", { name: AHSP_NAME, exact: true }).click();
  await expect(page.getByRole("heading", { name: AHSP_NAME, level: 2 })).toBeVisible({
    timeout: 20_000,
  });
  await expect(page.getByText("Rp 130.000").first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText("Rp 239.056,25").first()).toBeVisible({ timeout: 15_000 });
});

/* -------------------------------------------------------------------------- */
/* 2. RAB full flow: AHSP picker, PPN 0/11/12, reload, Excel/PDF             */
/* -------------------------------------------------------------------------- */

test("marathon-2: RAB from AHSP picker, PPN 0↔11↔12, reload persistence, Excel/PDF export", async ({
  page,
}, testInfo) => {
  testInfo.setTimeout(240_000);
  const store = await installSupabaseMock(page);
  seedBaseTables(store, 130000);
  store.tables.projects.push({
    id: UUID.project,
    user_id: MOCK_USER_ID,
    name: PROJECT_NAME,
    client: "PT QA",
    location: "Bandung",
    date: null,
    status: "active",
    created_at: "2026-01-01T00:00:00.000Z",
  });

  await createDocument(page, PROJECT_NAME, DOCUMENT_TITLE);
  await expect(page.getByText("Belum ada pekerjaan", { exact: true })).toBeVisible({
    timeout: 30_000,
  });

  /* Pilih dari AHSP (harga satuan 239.056,25 dari overhead 15%) */
  await page.getByRole("button", { name: "Pilih dari AHSP", exact: true }).click();
  const picker = page.getByRole("dialog");
  await expect(picker.getByRole("heading", { name: "Pilih dari AHSP" })).toBeVisible({
    timeout: 15_000,
  });
  await picker.getByRole("button", { name: new RegExp(AHSP_NAME) }).click();
  await expect(picker).toBeHidden({ timeout: 15_000 });

  const row1 = editorTable(page).locator("tr[data-item-id]").first();
  await expect(row1).toContainText("Rp 239.056,25", { timeout: 15_000 });
  await setNumberInput(page.getByLabel("Volume baris 1", { exact: true }), "8");
  await expectSavedAfterEdit(page);
  await expect(row1).toContainText("Rp 1.912.450", { timeout: 15_000 });

  /* Tambah item manual kedua */
  await page.getByRole("button", { name: "Tambah Pekerjaan", exact: true }).click();
  await expect(page.getByLabel("Uraian pekerjaan baris 2", { exact: true })).toBeVisible({
    timeout: 15_000,
  });
  await page.getByLabel("Uraian pekerjaan baris 2", { exact: true }).fill("Pekerjaan Tambahan QA");
  await setNumberInput(page.getByLabel("Volume baris 2", { exact: true }), "2.5");
  await setNumberInput(page.getByLabel("Harga satuan baris 2", { exact: true }), "100000");
  await expectSavedAfterEdit(page);
  await expect(grandTotalRow(page)).toContainText("Rp 2.162.450", { timeout: 15_000 });

  /* PPN 11% (inline summary) */
  const recap = page.locator("section[aria-labelledby='rab-recap-heading']");
  await page.locator("#summary-ppn-enabled").check();
  await page.locator("#summary-ppn-rate").fill("11");
  await recap.getByRole("button", { name: "Simpan PPN", exact: true }).click();
  await expect(editorTable(page).locator("tfoot")).toContainText("PPN (11%)", { timeout: 15_000 });
  // 2.162.450 × 11% = 237.869,50; grand = 2.400.319,50
  await expect(editorTable(page).locator("tfoot")).toContainText("Rp 237.869,50", { timeout: 15_000 });
  await expect(grandTotalRow(page)).toContainText("Rp 2.400.319,50", { timeout: 15_000 });

  /* PPN 12% → 259.494; grand 2.421.944 */
  await page.locator("#summary-ppn-rate").fill("12");
  await recap.getByRole("button", { name: "Simpan PPN", exact: true }).click();
  await expect(editorTable(page).locator("tfoot")).toContainText("PPN (12%)", { timeout: 15_000 });
  await expect(editorTable(page).locator("tfoot")).toContainText("Rp 259.494", { timeout: 15_000 });
  await expect(grandTotalRow(page)).toContainText("Rp 2.421.944", { timeout: 15_000 });

  /* PPN 0% → PPN 0, grand = subtotal */
  await page.locator("#summary-ppn-rate").fill("0");
  await recap.getByRole("button", { name: "Simpan PPN", exact: true }).click();
  await expect(editorTable(page).locator("tfoot")).toContainText("PPN (0%)", { timeout: 15_000 });
  await expect(editorTable(page).locator("tfoot")).toContainText("Rp 0", { timeout: 15_000 });
  await expect(grandTotalRow(page)).toContainText("Rp 2.162.450", { timeout: 15_000 });

  /* Validasi tarif > 100% ditolak inline, nilai lama tidak berubah */
  await page.locator("#summary-ppn-rate").fill("150");
  await recap.getByRole("button", { name: "Simpan PPN", exact: true }).click();
  await expect(
    recap.getByText("Tarif PPN harus berupa angka 0–100 dengan maksimal 2 desimal."),
  ).toBeVisible({ timeout: 10_000 });

  /* Kembali ke 11% */
  await page.locator("#summary-ppn-rate").fill("11");
  await recap.getByRole("button", { name: "Simpan PPN", exact: true }).click();
  await expect(editorTable(page).locator("tfoot")).toContainText("PPN (11%)", { timeout: 15_000 });
  await expect(grandTotalRow(page)).toContainText("Rp 2.400.319,50", { timeout: 15_000 });

  /* Reload: PPN & semua total persisten */
  await page.reload();
  await expect(
    page.getByRole("button", { name: new RegExp(DOCUMENT_TITLE) }),
  ).toBeVisible({ timeout: 30_000 });
  await expect(page.locator("#summary-ppn-enabled")).toBeChecked({ timeout: 15_000 });
  await expect(page.locator("#summary-ppn-rate")).toHaveValue("11");
  await expect(editorTable(page).locator("tfoot")).toContainText("PPN (11%)", { timeout: 15_000 });
  await expect(grandTotalRow(page)).toContainText("Rp 2.400.319,50", { timeout: 15_000 });
  await expect(recap.locator("tbody tr").first()).toContainText("Tanpa kelompok");
  await expect(recap.locator("tbody tr").first()).toContainText("Rp 2.162.450");
  await expect(recap.locator("tfoot")).toContainText("Grand Total");
  await expect(recap.locator("tfoot")).toContainText("Rp 2.400.319,50");

  /* Ekspor Excel dengan PPN */
  await expectSavedAfterEdit(page).catch(() => undefined);
  const [excelDownload] = await Promise.all([
    page.waitForEvent("download", { timeout: 60_000 }),
    page.getByRole("button", { name: "Ekspor Excel", exact: true }).click(),
  ]);
  expect(excelDownload.suggestedFilename()).toMatch(/\.xlsx$/);
  const excelPath = await excelDownload.path();
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(excelPath as string);
  const rabSheet = workbook.getWorksheet("RAB");
  const recapSheet = workbook.getWorksheet("Rekapitulasi");
  expect(rabSheet).toBeTruthy();
  expect(recapSheet).toBeTruthy();

  const scalar = (value: ExcelJS.CellValue): unknown => {
    if (value && typeof value === "object" && "result" in value) {
      return (value as { result?: unknown }).result;
    }
    return value;
  };
  const terminal = new Map<string, unknown>();
  rabSheet!.eachRow((row) => {
    const label = String(scalar(row.getCell(1).value) ?? "");
    if (["SUBTOTAL", "PPN (11%)", "GRAND TOTAL"].includes(label)) {
      terminal.set(label, scalar(row.getCell(6).value));
    }
  });
  expect(terminal.get("SUBTOTAL")).toBe(2_162_450);
  expect(terminal.get("PPN (11%)")).toBe(237_869.5);
  expect(terminal.get("GRAND TOTAL")).toBe(2_400_319.5);

  const recapText: string[] = [];
  recapSheet!.eachRow((row) => {
    row.eachCell((cell) => {
      const value = scalar(cell.value);
      if (value !== undefined && value !== null) recapText.push(String(value));
    });
  });
  expect(recapText).toEqual(
    expect.arrayContaining(["PPN (11%)", "SUBTOTAL", "GRAND TOTAL"]),
  );
  const recapNumbers: number[] = [];
  recapSheet!.eachRow((row) => {
    row.eachCell((cell) => {
      const value = scalar(cell.value);
      if (typeof value === "number") recapNumbers.push(value);
    });
  });
  expect(recapNumbers).toEqual(
    expect.arrayContaining([2_162_450, 237_869.5, 2_400_319.5]),
  );

  /* Ekspor PDF */
  const [pdfDownload] = await Promise.all([
    page.waitForEvent("download", { timeout: 90_000 }),
    page.getByRole("button", { name: "Ekspor PDF", exact: true }).click(),
  ]);
  expect(pdfDownload.suggestedFilename()).toMatch(/\.pdf$/);
  const pdfBytes = await readFile(await pdfDownload.path());
  expect(pdfBytes.subarray(0, 5).toString("ascii")).toBe("%PDF-");
});

/* -------------------------------------------------------------------------- */
/* 3. Edge inputs, rapid edits, catalog deletion & component confirm          */
/* -------------------------------------------------------------------------- */

test("marathon-3: zero/long decimals, invalid input, rapid edits, catalog delete keeps AHSP", async ({
  page,
}, testInfo) => {
  testInfo.setTimeout(240_000);
  const store = await installSupabaseMock(page);
  const ts = "2026-01-01T00:00:00.000Z";
  store.tables.projects.push({
    id: UUID.project,
    user_id: MOCK_USER_ID,
    name: PROJECT_NAME,
    client: null,
    location: null,
    date: null,
    status: "active",
    created_at: ts,
  });
  store.tables.rab_documents.push({
    id: UUID.document,
    project_id: UUID.project,
    title: "RAB Edge QA",
    date: null,
    created_at: ts,
    ppn_enabled: false,
    ppn_rate: 11,
  });
  seedDocItem(store, {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
    rab_id: UUID.document,
    description: "Item Edge Satu",
    volume: 1,
    unit_price: 1000,
    sort_order: 1,
  });
  seedDocItem(store, {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2",
    rab_id: UUID.document,
    description: "Item Edge Dua",
    volume: 0,
    unit_price: 500,
    sort_order: 2,
  });
  store.tables.price_catalog.push({
    id: UUID.catalogHapus,
    user_id: MOCK_USER_ID,
    name: "Semen Hapus QA",
    category: "Material",
    unit: "zak",
    unit_price: 20000,
    description: null,
    created_at: ts,
    updated_at: ts,
  });
  store.tables.ahsp_analyses.push({
    id: UUID.ahspHapus,
    user_id: MOCK_USER_ID,
    name: "Analisis Hapus QA",
    category: "Lainnya",
    unit: "m3",
    description: "",
    overhead_profit_percent: 0,
    created_at: ts,
    updated_at: ts,
  });
  store.tables.ahsp_components.push({
    id: UUID.compHapus,
    analysis_id: UUID.ahspHapus,
    catalog_item_id: UUID.catalogHapus,
    resource_name: "Batu Hapus QA",
    resource_category: "Material",
    unit: "zak",
    coefficient: 0.5,
    unit_price: 20000,
    created_at: ts,
    updated_at: ts,
  });

  const row1 = editorTable(page).locator(
    'tr[data-item-id="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1"]',
  );

  await page.goto(`/rab/${UUID.document}`);
  await expect(page.getByLabel("Uraian pekerjaan baris 1", { exact: true })).toHaveValue(
    "Item Edge Satu",
    { timeout: 30_000 },
  );
  await expect(grandTotalRow(page)).toContainText("Rp 1.000", { timeout: 15_000 });

  /* Volume 0 → baris Rp 0, total Rp 0 */
  const volume1 = page.getByLabel("Volume baris 1", { exact: true });
  const price1 = page.getByLabel("Harga satuan baris 1", { exact: true });
  await setNumberInput(volume1, "0");
  await expectSavedAfterEdit(page);
  await expect(row1).toContainText("Rp 0");
  await expect(grandTotalRow(page)).toContainText("Rp 0", { timeout: 15_000 });

  /* Desimal panjang & harga miliaran: 0,0005 × 1.000.000.000 = 500.000 */
  await setNumberInput(volume1, "0.0005");
  await setNumberInput(price1, "1000000000");
  await expectSavedAfterEdit(page);
  await expect(row1).toContainText("Rp 500.000", {
    timeout: 15_000,
  });

  /* Lebih dari 6 desimal: state & pratinjau ikut pembulatan DB setelah ack */
  await setNumberInput(volume1, "0.3333337");
  await expectSavedAfterEdit(page);
  await expect.poll(() => volume1.inputValue(), { timeout: 15_000 }).toBe("0,333334");
  await expect(row1).toContainText("Rp 333.334.000", {
    timeout: 15_000,
  });

  /* Input negatif & huruf ditolak, blur mengembalikan nilai tersimpan */
  const volume2 = page.getByLabel("Volume baris 2", { exact: true });
  const price2 = page.getByLabel("Harga satuan baris 2", { exact: true });
  await volume2.click();
  await volume2.pressSequentially("-5");
  await expect(volume2).toHaveAttribute("aria-invalid", "true");
  await volume2.press("Tab");
  await expect(volume2).toHaveValue("");
  await expect(grandTotalRow(page)).toContainText("Rp 333.334.000");

  await price2.click();
  await price2.press("Control+A");
  await price2.pressSequentially("abc");
  await price2.press("Tab");
  await expect(price2).toHaveValue("500");
  await expect(grandTotalRow(page)).toContainText("Rp 333.334.000");

  /* Rapid edit dua sel berturut-turut tanpa menunggu debounce */
  await setNumberInput(price1, "1000");
  await expectSavedAfterEdit(page);
  await volume1.click();
  await volume1.press("Control+A");
  await volume1.pressSequentially("150");
  await price1.click();
  await price1.press("Control+A");
  await price1.pressSequentially("2000");
  await price1.press("Tab");
  await expectSavedAfterEdit(page);
  await expect(volume1).toHaveValue("150");
  await expect(price1).toHaveValue("2.000");
  await expect(row1).toContainText("Rp 300.000", {
    timeout: 15_000,
  });
  await expect(grandTotalRow(page)).toContainText("Rp 300.000", { timeout: 15_000 });

  /* Hapus item katalog yang dipakai AHSP: komponen tetap ada (snapshot).
     Semua navigasi di sini SPA (klik sidebar) agar cache memori AHSP ikut
     teruji, bukan hanya fetch ulang setelah reload. */
  await page.getByRole("link", { name: "AHSP", exact: true }).click();
  await expect(page).toHaveURL(/\/ahsp$/, { timeout: 20_000 });
  const hapusRow = page.locator("tr", { hasText: "Analisis Hapus QA" });
  await expect(hapusRow).toContainText("Rp 10.000", { timeout: 20_000 });
  await page.getByRole("link", { name: "Analisis Hapus QA", exact: true }).click();
  await expect(page).toHaveURL(/\/ahsp\/[0-9a-f-]{36}$/, { timeout: 20_000 });
  await expect(page.getByText("dari katalog", { exact: true }).first()).toBeVisible({
    timeout: 15_000,
  });

  await page.getByRole("link", { name: "Katalog Harga", exact: true }).click();
  await expect(page).toHaveURL(/\/catalog$/, { timeout: 20_000 });
  await expect(page.getByText("Semen Hapus QA", { exact: true }).first()).toBeVisible({
    timeout: 30_000,
  });
  await page.getByRole("button", { name: "Hapus Semen Hapus QA", exact: true }).click();
  const confirmCatalog = page.getByRole("dialog");
  await expect(
    confirmCatalog.getByRole("heading", { name: "Hapus item katalog ini?" }),
  ).toBeVisible({ timeout: 15_000 });
  await confirmCatalog.getByRole("button", { name: "Hapus item", exact: true }).click();
  await expect(confirmCatalog).toBeHidden({ timeout: 15_000 });
  await expect(page.getByText("Semen Hapus QA", { exact: true })).toHaveCount(0, {
    timeout: 15_000,
  });

  await page.getByRole("link", { name: "AHSP", exact: true }).click();
  await expect(page).toHaveURL(/\/ahsp$/, { timeout: 20_000 });
  await expect(hapusRow).toContainText("Rp 10.000", { timeout: 20_000 });
  await page.getByRole("link", { name: "Analisis Hapus QA", exact: true }).click();
  await expect(page).toHaveURL(/\/ahsp\/[0-9a-f-]{36}$/, { timeout: 20_000 });
  await expect(page.getByText("Batu Hapus QA", { exact: true }).first()).toBeVisible({
    timeout: 20_000,
  });
  await expect(page.getByText("dari katalog", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Rp 10.000").first()).toBeVisible({ timeout: 15_000 });

  /* Hapus komponen dengan konfirmasi */
  await page.getByRole("button", { name: "Hapus Batu Hapus QA", exact: true }).click();
  const confirmComponent = page.getByRole("dialog");
  await expect(
    confirmComponent.getByRole("heading", { name: "Hapus komponen ini?" }),
  ).toBeVisible({ timeout: 15_000 });
  await confirmComponent.getByRole("button", { name: "Hapus komponen", exact: true }).click();
  await expect(confirmComponent).toBeHidden({ timeout: 15_000 });
  await expect(page.getByText("Belum ada komponen", { exact: true })).toBeVisible({
    timeout: 15_000,
  });
  await page.reload();
  await expect(page.getByText("Belum ada komponen", { exact: true })).toBeVisible({
    timeout: 30_000,
  });
});

/* -------------------------------------------------------------------------- */
/* 4. Network error on save → explicit error + retry                          */
/* -------------------------------------------------------------------------- */

test("marathon-4: failed save shows error, keeps optimistic input, retry succeeds", async ({
  page,
}, testInfo) => {
  testInfo.setTimeout(180_000);
  const store = await installSupabaseMock(page);
  const ts = "2026-01-01T00:00:00.000Z";
  store.tables.projects.push({
    id: UUID.project,
    user_id: MOCK_USER_ID,
    name: PROJECT_NAME,
    client: null,
    location: null,
    date: null,
    status: "active",
    created_at: ts,
  });
  store.tables.rab_documents.push({
    id: UUID.document,
    project_id: UUID.project,
    title: "RAB Network QA",
    date: null,
    created_at: ts,
    ppn_enabled: false,
    ppn_rate: 11,
  });
  seedDocItem(store, {
    id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1",
    rab_id: UUID.document,
    description: "Item Network QA",
    volume: 2,
    unit_price: 5000,
    sort_order: 1,
  });

  let failNext = true;
  await page.route("**/rest/v1/rab_items**", async (route) => {
    if (route.request().method() === "PATCH" && failNext) {
      failNext = false;
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({
          code: "PGRST000",
          details: null,
          hint: null,
          message: "Koneksi database sedang terganggu (uji jaringan).",
        }),
      });
      return;
    }
    await route.fallback();
  });

  await page.goto(`/rab/${UUID.document}`);
  await expect(page.getByLabel("Uraian pekerjaan baris 1", { exact: true })).toHaveValue(
    "Item Network QA",
    { timeout: 30_000 },
  );

  const volume1 = page.getByLabel("Volume baris 1", { exact: true });
  await setNumberInput(volume1, "5");
  // Optimistic value & total langsung berubah (5 × 5.000 = 25.000)
  await expect(volume1).toHaveValue("5");
  await expect(grandTotalRow(page)).toContainText("Rp 25.000", { timeout: 10_000 });

  await expect(page.getByText("Gagal menyimpan", { exact: true })).toBeVisible({
    timeout: 20_000,
  });
  await expect(
    page.getByText(/Gagal memperbarui item pekerjaan\. Silakan coba lagi\./).first(),
  ).toBeVisible();
  await expect(volume1).toHaveValue("5");

  await page.getByRole("button", { name: "Coba lagi", exact: true }).click();
  await expect(
    page.getByText("Semua perubahan tersimpan", { exact: true }),
  ).toBeVisible({ timeout: 20_000 });
  await expect(grandTotalRow(page)).toContainText("Rp 25.000");

  // Server menerima nilai final setelah retry.
  const stored = store.tables.rab_items.find((item) => item.id === "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1");
  expect(stored?.volume).toBe(5);
});

/* -------------------------------------------------------------------------- */
/* 5. Dense 65-row table: virtualization, sticky header/footer, keyboard       */
/* -------------------------------------------------------------------------- */

test("marathon-5: 65-row table scroll, sticky header/footer, keyboard workflow, safe delete", async ({
  page,
}, testInfo) => {
  testInfo.setTimeout(240_000);
  const store = await installSupabaseMock(page);
  const ts = "2026-01-01T00:00:00.000Z";
  store.tables.projects.push({
    id: UUID.project,
    user_id: MOCK_USER_ID,
    name: PROJECT_NAME,
    client: null,
    location: null,
    date: null,
    status: "active",
    created_at: ts,
  });
  store.tables.rab_documents.push({
    id: UUID.document,
    project_id: UUID.project,
    title: "RAB Padat 65 Item",
    date: null,
    created_at: ts,
    ppn_enabled: false,
    ppn_rate: 11,
  });
  for (let index = 1; index <= 65; index += 1) {
    seedDocItem(store, {
      id: `cccccccc-cccc-4ccc-8ccc-${String(index).padStart(12, "0")}`,
      rab_id: UUID.document,
      description: `Item Padat ${index}`,
      volume: index,
      unit_price: 1000,
      sort_order: index,
      group_name: `GROUP ${String.fromCharCode(65 + Math.floor((index - 1) / 22))}`,
      subgroup_name: null,
      item_group_name: null,
    });
  }

  await page.goto(`/rab/${UUID.document}`);
  await expect(page.getByText("65 baris pekerjaan", { exact: true })).toBeVisible({
    timeout: 30_000,
  });
  // 1+2+…+65 = 2145 → 2.145.000
  await expect(grandTotalRow(page)).toContainText("Rp 2.145.000", { timeout: 15_000 });
  await expect(editorTable(page)).toContainText("GROUP A");

  const scrollBox = editorTable(page).locator("..");
  await expect
    .poll(async () => editorTable(page).locator("tr[data-item-id]").count(), {
      timeout: 15_000,
    })
    .toBeLessThan(65);

  // Scroll ke bawah: header & grand total tetap menempel dalam viewport tabel.
  await scrollBox.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect(page.getByLabel("Uraian pekerjaan baris 65", { exact: true })).toBeVisible({
    timeout: 15_000,
  });
  const geometry = await page.evaluate(() => {
    const section = document.querySelector("section[aria-labelledby='work-items-heading']");
    const tableEl = section?.querySelector("table");
    const scrollerEl = tableEl?.parentElement;
    const headerCell = section?.querySelector("thead th");
    const footerCell = section?.querySelector("tfoot tr:last-child td");
    if (!scrollerEl || !headerCell || !footerCell) return null;
    const scrollBox = scrollerEl.getBoundingClientRect();
    const headerBox = headerCell.getBoundingClientRect();
    const footerBox = footerCell.getBoundingClientRect();
    return {
      scrollTop: scrollerEl.scrollTop,
      headerDelta: headerBox.top - scrollBox.top,
      footerDelta: scrollBox.bottom - footerBox.bottom,
      headerVisible: headerBox.top >= scrollBox.top - 2 && headerBox.bottom <= scrollBox.bottom,
      footerVisible: footerBox.top >= scrollBox.top && footerBox.bottom <= scrollBox.bottom + 2,
    };
  });
  expect(geometry).toBeTruthy();
  expect(geometry!.scrollTop).toBeGreaterThan(100);
  expect(Math.abs(geometry!.headerDelta)).toBeLessThanOrEqual(2);
  expect(Math.abs(geometry!.footerDelta)).toBeLessThanOrEqual(2);
  expect(geometry!.headerVisible).toBe(true);
  expect(geometry!.footerVisible).toBe(true);

  // Kembali ke atas; uji Enter / Tab antar sel.
  await scrollBox.evaluate((element) => {
    element.scrollTop = 0;
  });
  await page.getByLabel("Volume baris 1", { exact: true }).click();
  await page.keyboard.press("Enter");
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.getAttribute("aria-label")))
    .toBe("Volume baris 2");
  await page.keyboard.press("Tab");
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.getAttribute("aria-label")))
    .toBe("Satuan baris 2");
  await page.keyboard.press("Tab");
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.getAttribute("aria-label")))
    .toBe("Harga satuan baris 2");
  await page.keyboard.press("Tab");
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.getAttribute("aria-label")))
    .toBe("Uraian pekerjaan baris 3");

  // Shift+F10 membuka menu aksi baris; Escape menutup.
  await page.keyboard.press("Shift+F10");
  await expect(page.getByRole("menuitem", { name: /Hapus/ }).first()).toBeVisible({
    timeout: 10_000,
  });
  await page.keyboard.press("Escape");

  // Hapus item harus lewat konfirmasi; Batal mempertahankan item.
  await page.getByRole("button", { name: "Aksi baris 1: Item Padat 1", exact: true }).click();
  await page.getByRole("menuitem", { name: /Hapus/ }).click();
  const confirmDelete = page.getByRole("dialog");
  await expect(
    confirmDelete.getByRole("heading", { name: "Hapus pekerjaan ini?" }),
  ).toBeVisible({ timeout: 15_000 });
  await confirmDelete.getByRole("button", { name: "Batal", exact: true }).click();
  await expect(page.getByText("65 baris pekerjaan", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Aksi baris 1: Item Padat 1", exact: true }).click();
  await page.getByRole("menuitem", { name: /Hapus/ }).click();
  const confirmDelete2 = page.getByRole("dialog");
  await confirmDelete2.getByRole("button", { name: "Hapus pekerjaan", exact: true }).click();
  await expect(page.getByText("64 baris pekerjaan", { exact: true })).toBeVisible({
    timeout: 15_000,
  });
  await expect(grandTotalRow(page)).toContainText("Rp 2.144.000", { timeout: 15_000 });

  // Collapse / expand all.
  await page.getByRole("button", { name: "Lipat semua", exact: true }).click();
  await expect(page.getByLabel("Uraian pekerjaan baris 1", { exact: true })).toHaveCount(0, {
    timeout: 10_000,
  });
  await page.getByRole("button", { name: "Buka semua", exact: true }).click();
  await expect(page.getByLabel("Uraian pekerjaan baris 1", { exact: true })).toBeVisible({
    timeout: 15_000,
  });
});
