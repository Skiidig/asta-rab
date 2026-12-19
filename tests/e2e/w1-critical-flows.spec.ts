import { expect, test, type Locator, type Page } from "@playwright/test";
import ExcelJS from "exceljs";
import { readFile } from "node:fs/promises";

import { installSupabaseMock } from "./w1-supabase-mock";

/**
 * Alur kritis pengguna (W8):
 * buat proyek -> buat dokumen RAB -> tambah kelompok & item -> edit ->
 * urut ulang -> pindah kelompok -> cek rekap -> ekspor Excel/PDF ->
 * muat ulang dan pastikan semuanya tetap konsisten.
 *
 * Semua data berjalan di mock Supabase in-memory
 * (`w1-supabase-mock.ts`); tidak ada panggilan ke proyek sungguhan.
 */

const PROJECT_NAME = "Proyek Uji E2E";
const DOCUMENT_TITLE = "RAB Uji E2E";
const GROUP_I = "I PEKERJAAN PERSIAPAN";
const GROUP_II = "II PEKERJAAN STRUKTUR";
const DESC_A = "Pembersihan lahan";
const DESC_B_DRAFT = "Galian tanah";
const DESC_B = "Galian tanah biasa";
const DESC_C = "Beton bertulang K-225";
const DESC_D = "Besi tulangan polos";

/** Urutan uraian setelah B dinaikkan lalu D dipindah ke kelompok I. */
const FINAL_ORDER = [DESC_B, DESC_A, DESC_D, DESC_C];

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function editorTable(page: Page): Locator {
  return page.locator("section[aria-labelledby='work-items-heading'] table");
}

async function rowDescriptions(page: Page): Promise<string[]> {
  return editorTable(page)
    .locator('tr[data-item-id] input[data-description-input="true"]')
    .evaluateAll((elements: Element[]) =>
      elements.map((element) =>
        element instanceof HTMLInputElement ? element.value : "",
      ),
    );
}

async function rowTextForDescription(
  page: Page,
  description: string,
): Promise<string> {
  const texts = await editorTable(page)
    .locator("tr[data-item-id]")
    .evaluateAll(
      (elements: Element[], target: string) =>
        elements
          .map((element) => {
            const input = element.querySelector(
              'input[data-description-input="true"]',
            );
            const value = input instanceof HTMLInputElement ? input.value : "";
            return value === target ? (element.textContent ?? "") : "";
          })
          .filter(Boolean),
      description,
    );
  return texts[0] ?? "";
}

/**
 * Isi `NumberInput` seperti pengguna mengetik: blokir terpilih diganti
 * per ketukan. `fill()` polos berisiko tidak memicu `onChange` React pada
 * input terkendali angka, jadi cara ketik dipakai di sini.
 */
async function setNumberInput(locator: Locator, text: string): Promise<void> {
  await locator.click();
  await locator.press("Control+A");
  await locator.pressSequentially(text);
  await locator.press("Tab");
}

async function expectSavedAfterEdit(page: Page): Promise<void> {
  // Debounce antrean simpan 500 ms: indikator sempat pending/saving lebih
  // dulu, jadi tunggu transisi itu agar tidak membaca status lama.
  await page
    .getByText(/Menunggu penyimpanan|Menyimpan…/)
    .first()
    .waitFor({ state: "attached", timeout: 5_000 })
    .catch(() => undefined);
  await expect(
    page.getByText("Semua perubahan tersimpan", { exact: true }),
  ).toBeVisible({ timeout: 20_000 });
}

async function fillItem(
  page: Page,
  rowNumber: number,
  description: string,
  volume: string,
  unitPrice: string,
): Promise<void> {
  await page
    .getByLabel(`Uraian pekerjaan baris ${rowNumber}`, { exact: true })
    .fill(description);
  await setNumberInput(
    page.getByLabel(`Volume baris ${rowNumber}`, { exact: true }),
    volume,
  );
  await setNumberInput(
    page.getByLabel(`Harga satuan baris ${rowNumber}`, { exact: true }),
    unitPrice,
  );
}

async function openCreateGroupDialog(page: Page): Promise<void> {
  await expect(page.getByRole("dialog")).toBeVisible({ timeout: 15_000 });
}

async function submitCreateGroup(page: Page, name: string): Promise<void> {
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Nama Kelompok", { exact: true }).fill(name);
  await dialog
    .getByRole("button", { name: "Tambah Kelompok", exact: true })
    .click();
  await expect(
    editorTable(page).getByText(name, { exact: true }).first(),
  ).toBeVisible({ timeout: 20_000 });
}

async function openRowMenu(page: Page, description: string): Promise<void> {
  await page
    .getByRole("button", {
      name: new RegExp(`Aksi baris \\d+: ${escapeRegExp(description)}`),
    })
    .click();
}

function grandTotalRow(page: Page): Locator {
  return page.locator("tfoot tr", { hasText: "Grand Total" });
}

function groupMetaText(itemCount: number, amount: string): string {
  return `${itemCount} item · Rp ${amount}`;
}

async function expectGroupMeta(
  page: Page,
  itemCount: number,
  formattedAmount: string,
): Promise<void> {
  await expect(
    editorTable(page).getByText(groupMetaText(itemCount, formattedAmount), {
      exact: true,
    }),
  ).toBeVisible({ timeout: 15_000 });
}

function cellScalar(value: ExcelJS.CellValue): unknown {
  if (value === null || typeof value !== "object") return value;
  const record = value as unknown as Record<string, unknown>;
  if ("result" in record) return record.result;
  if (Array.isArray(record.richText)) {
    return (record.richText as { text: string }[])
      .map((part) => part.text)
      .join("");
  }
  if (typeof record.text === "string") return record.text;
  return undefined;
}

function sheetValues(worksheet: ExcelJS.Worksheet): unknown[] {
  const values: unknown[] = [];
  worksheet.eachRow({ includeEmpty: false }, (row) => {
    row.eachCell({ includeEmpty: false }, (cell) => {
      const scalar = cellScalar(cell.value);
      if (scalar !== undefined && scalar !== "") values.push(scalar);
    });
  });
  return values;
}

test("critical flow: project, document, items, reorder, move, recap, exports, reload persistence", async ({
  page,
}, testInfo) => {
  testInfo.setTimeout(300_000);
  await installSupabaseMock(page);

  /* ------------------------------------------------------------------ */
  /* 1. Buat proyek                                                      */
  /* ------------------------------------------------------------------ */
  await page.goto("/projects");
  // Judul halaman (h2) dibedakan dari judul header aplikasi (h1) yang sama.
  await expect(
    page.getByRole("heading", { name: "Proyek", exact: true, level: 2 }),
  ).toBeVisible({ timeout: 30_000 });

  await page.getByRole("button", { name: "Buat Proyek", exact: true }).first().click();
  const projectDialog = page.getByRole("dialog");
  await expect(projectDialog).toBeVisible({ timeout: 15_000 });
  await projectDialog.getByLabel("Nama proyek", { exact: true }).fill(PROJECT_NAME);
  await projectDialog.getByLabel("Nama klien", { exact: true }).fill("PT Klien Uji");
  await projectDialog.getByLabel("Lokasi", { exact: true }).fill("Jakarta");
  await projectDialog.getByRole("button", { name: "Simpan Proyek", exact: true }).click();

  await expect(page.getByText(PROJECT_NAME).first()).toBeVisible({ timeout: 20_000 });

  /* ------------------------------------------------------------------ */
  /* 1. Buat dokumen RAB terhubung ke proyek, buka editor                */
  /* ------------------------------------------------------------------ */
  await page.goto("/rab");
  await expect(
    page.getByRole("heading", { name: "Dokumen RAB", exact: true, level: 2 }),
  ).toBeVisible({ timeout: 30_000 });

  await page.getByRole("button", { name: "Buat RAB", exact: true }).click();
  const documentDialog = page.getByRole("dialog");
  await expect(
    documentDialog.getByRole("heading", { name: "Dokumen RAB Baru" }),
  ).toBeVisible({ timeout: 15_000 });

  await documentDialog.locator("#document-project").click();
  await page.getByRole("option", { name: PROJECT_NAME }).click();
  await documentDialog.getByLabel("Judul dokumen", { exact: true }).fill(DOCUMENT_TITLE);
  await documentDialog.getByRole("button", { name: "Buat Dokumen", exact: true }).click();

  await expect(page).toHaveURL(
    /\/rab\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/,
    { timeout: 30_000 },
  );
  await expect(page.getByText("Belum ada pekerjaan", { exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await expect(
    page.getByRole("button", { name: new RegExp(escapeRegExp(DOCUMENT_TITLE)) }),
  ).toBeVisible({ timeout: 15_000 });

  /* ------------------------------------------------------------------ */
  /* 2. Kelompok I + dua item                                            */
  /* ------------------------------------------------------------------ */
  await page.getByRole("button", { name: "Tambah Kelompok", exact: true }).click();
  await openCreateGroupDialog(page);
  await submitCreateGroup(page, GROUP_I);

  // Harga awal sengaja "salah" (40.000) untuk dibuktikan lewat edit nanti.
  await fillItem(page, 1, DESC_A, "10", "40000");
  await expectSavedAfterEdit(page);
  await expectGroupMeta(page, 1, "400.000");

  await page
    .getByRole("button", { name: `Tambah item di ${GROUP_I}`, exact: true })
    .click();
  await fillItem(page, 2, DESC_B_DRAFT, "7.5", "200000");
  await expectSavedAfterEdit(page);
  await expectGroupMeta(page, 2, "1.900.000");

  /* ------------------------------------------------------------------ */
  /* 2. Kelompok II + dua item                                           */
  /* ------------------------------------------------------------------ */
  await page.getByRole("button", { name: "Tambah Kelompok", exact: true }).click();
  await openCreateGroupDialog(page);
  await submitCreateGroup(page, GROUP_II);

  await fillItem(page, 3, DESC_C, "8", "750000");
  await expectSavedAfterEdit(page);
  await expectGroupMeta(page, 1, "6.000.000");

  await page
    .getByRole("button", { name: `Tambah item di ${GROUP_II}`, exact: true })
    .click();
  // Volume awal 2 untuk dibuktikan lewat edit volume nanti.
  await fillItem(page, 4, DESC_D, "2", "500000");
  await expectSavedAfterEdit(page);
  await expectGroupMeta(page, 2, "7.000.000");

  await expect(grandTotalRow(page)).toContainText("Rp 8.900.000", { timeout: 15_000 });

  /* ------------------------------------------------------------------ */
  /* 2. Edit uraian, harga satuan, dan volume                            */
  /* ------------------------------------------------------------------ */
  await page.getByLabel("Uraian pekerjaan baris 2", { exact: true }).fill(DESC_B);
  await setNumberInput(
    page.getByLabel("Harga satuan baris 1", { exact: true }),
    "50000",
  );
  await setNumberInput(
    page.getByLabel("Volume baris 4", { exact: true }),
    "4",
  );
  await expectSavedAfterEdit(page);

  await expect.poll(async () => rowTextForDescription(page, DESC_A), {
    timeout: 15_000,
  }).toContain("Rp 500.000");
  expect(await rowTextForDescription(page, DESC_B)).toContain("Rp 1.500.000");
  expect(await rowTextForDescription(page, DESC_D)).toContain("Rp 2.000.000");

  await expectGroupMeta(page, 2, "2.000.000");
  await expectGroupMeta(page, 2, "8.000.000");
  await expect(grandTotalRow(page)).toContainText("Rp 10.000.000", { timeout: 15_000 });

  /* ------------------------------------------------------------------ */
  /* 3. Urut ulang di dalam kelompok I (B naik ke atas A)                */
  /* ------------------------------------------------------------------ */
  await openRowMenu(page, DESC_B);
  await page.getByRole("menuitem", { name: "Naik" }).click();

  await expect
    .poll(() => rowDescriptions(page), { timeout: 20_000 })
    .toEqual([DESC_B, DESC_A, DESC_C, DESC_D]);

  /* ------------------------------------------------------------------ */
  /* 3. Pindah item D dari kelompok II ke kelompok I                     */
  /* ------------------------------------------------------------------ */
  await openRowMenu(page, DESC_D);
  await page.getByRole("menuitem", { name: "Pindah Kelompok…" }).click();

  const moveDialog = page.getByRole("dialog");
  await expect(moveDialog).toBeVisible({ timeout: 15_000 });
  const targetRadio = moveDialog.getByRole("radio", { name: GROUP_I, exact: true });
  await targetRadio.click();
  await expect(targetRadio).toBeChecked({ timeout: 10_000 });
  await moveDialog.getByRole("button", { name: "Pindahkan", exact: true }).click();

  await expect
    .poll(() => rowDescriptions(page), { timeout: 20_000 })
    .toEqual(FINAL_ORDER);

  /* ------------------------------------------------------------------ */
  /* 4. Konsistensi subtotal, grand total, dan rekap                     */
  /* ------------------------------------------------------------------ */
  await expectGroupMeta(page, 3, "4.000.000");
  await expectGroupMeta(page, 1, "6.000.000");

  await expect(
    editorTable(page).locator("tr", { hasText: `Total ${GROUP_I}` }),
  ).toContainText("Rp 4.000.000", { timeout: 15_000 });
  await expect(
    editorTable(page).locator("tr", { hasText: `Total ${GROUP_II}` }),
  ).toContainText("Rp 6.000.000", { timeout: 15_000 });
  await expect(grandTotalRow(page)).toContainText("Rp 10.000.000", { timeout: 15_000 });

  const recap = page.locator("section[aria-labelledby='rab-recap-heading']");
  await expect(
    recap.getByRole("heading", { name: "Rekap Anggaran per Kelompok" }),
  ).toBeVisible({ timeout: 15_000 });
  const recapRows = recap.locator("tbody tr");
  await expect(recapRows.nth(0)).toContainText(GROUP_I);
  await expect(recapRows.nth(0)).toContainText("Rp 4.000.000");
  await expect(recapRows.nth(0)).toContainText("40,00%");
  await expect(recapRows.nth(1)).toContainText(GROUP_II);
  await expect(recapRows.nth(1)).toContainText("Rp 6.000.000");
  await expect(recapRows.nth(1)).toContainText("60,00%");
  await expect(recap.locator("tfoot tr")).toContainText("Rp 10.000.000");
  await expect(recap.locator("tfoot tr")).toContainText("100,00%");

  /* ------------------------------------------------------------------ */
  /* 5. Ekspor Excel                                                     */
  /* ------------------------------------------------------------------ */
  await expectSavedAfterEdit(page).catch(() => undefined);
  const [excelDownload] = await Promise.all([
    page.waitForEvent("download", { timeout: 60_000 }),
    page.getByRole("button", { name: "Ekspor Excel", exact: true }).click(),
  ]);
  expect(excelDownload.suggestedFilename()).toMatch(/\.xlsx$/);
  const excelPath = await excelDownload.path();
  expect(excelPath).toBeTruthy();

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(excelPath as string);
  expect(workbook.worksheets.map((sheet) => sheet.name)).toEqual([
    "Rekapitulasi",
    "RAB",
  ]);

  const rabValues = sheetValues(workbook.getWorksheet("RAB") as ExcelJS.Worksheet);
  expect(rabValues).toEqual(
    expect.arrayContaining([
      DESC_B,
      DESC_A,
      DESC_D,
      DESC_C,
      1_500_000,
      500_000,
      2_000_000,
      6_000_000,
      4_000_000,
      10_000_000,
    ]),
  );

  const recapValues = sheetValues(
    workbook.getWorksheet("Rekapitulasi") as ExcelJS.Worksheet,
  );
  expect(recapValues).toEqual(
    expect.arrayContaining([GROUP_I, GROUP_II, 4_000_000, 6_000_000, 10_000_000]),
  );

  /* ------------------------------------------------------------------ */
  /* 5. Ekspor PDF                                                       */
  /* ------------------------------------------------------------------ */
  const [pdfDownload] = await Promise.all([
    page.waitForEvent("download", { timeout: 90_000 }),
    page.getByRole("button", { name: "Ekspor PDF", exact: true }).click(),
  ]);
  expect(pdfDownload.suggestedFilename()).toMatch(/\.pdf$/);
  const pdfPath = await pdfDownload.path();
  expect(pdfPath).toBeTruthy();

  const pdfBytes = await readFile(pdfPath as string);
  expect(pdfBytes.length).toBeGreaterThan(1_000);
  expect(pdfBytes.subarray(0, 5).toString("ascii")).toBe("%PDF-");

  /* ------------------------------------------------------------------ */
  /* 6. Konsistensi setelah reload                                       */
  /* ------------------------------------------------------------------ */
  await expectSavedAfterEdit(page);
  await page.reload();

  await expect(
    page.getByRole("button", { name: new RegExp(escapeRegExp(DOCUMENT_TITLE)) }),
  ).toBeVisible({ timeout: 30_000 });

  await expect
    .poll(() => rowDescriptions(page), { timeout: 30_000 })
    .toEqual(FINAL_ORDER);

  await expectGroupMeta(page, 3, "4.000.000");
  await expectGroupMeta(page, 1, "6.000.000");
  await expect(grandTotalRow(page)).toContainText("Rp 10.000.000", { timeout: 15_000 });

  const recapAfterReload = page.locator(
    "section[aria-labelledby='rab-recap-heading']",
  );
  await expect(recapAfterReload.locator("tbody tr").nth(0)).toContainText(GROUP_I);
  await expect(recapAfterReload.locator("tbody tr").nth(0)).toContainText("40,00%");
  await expect(recapAfterReload.locator("tbody tr").nth(1)).toContainText(GROUP_II);
  await expect(recapAfterReload.locator("tbody tr").nth(1)).toContainText("60,00%");
  await expect(page.getByText(PROJECT_NAME).first()).toBeVisible({ timeout: 15_000 });
});

test("redirects unauthenticated users from protected pages to login", async ({
  page,
}, testInfo) => {
  testInfo.setTimeout(120_000);
  await installSupabaseMock(page, { seedAuth: false });

  await page.goto("/projects");
  await expect(page).toHaveURL(/\/login/, { timeout: 30_000 });
  await expect(page.getByLabel("Email", { exact: true })).toBeVisible({
    timeout: 15_000,
  });
});
