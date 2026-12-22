import { test } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  MOCK_USER_ID,
  installSupabaseMock,
  type MockedSupabaseStore,
} from "./w1-supabase-mock";

/**
 * Screenshot & export artifacts for the marathon visual QA loop.
 * Skipped unless MARATHON_SCREENSHOTS=1 so the regular E2E suite stays fast.
 */
const ENABLED = process.env.MARATHON_SCREENSHOTS === "1";
const ROOT = path.resolve(process.cwd(), "_marathon");
const SHOTS = path.join(ROOT, "screenshots");
const EXPORTS = path.join(ROOT, "exports");

const IDS = {
  project1: "11111111-1111-4111-8111-111111111111",
  project2: "11111111-1111-4111-8111-111111111112",
  doc1: "22222222-2222-4222-8222-222222222221",
  doc2: "22222222-2222-4222-8222-222222222222",
  cat1: "33333333-3333-4333-8333-333333333331",
  cat2: "33333333-3333-4333-8333-333333333332",
  cat3: "33333333-3333-4333-8333-333333333333",
  cat4: "33333333-3333-4333-8333-333333333334",
  cat5: "33333333-3333-4333-8333-333333333335",
  cat6: "33333333-3333-4333-8333-333333333336",
  ahsp1: "44444444-4444-4444-8444-444444444441",
  ahsp2: "44444444-4444-4444-8444-444444444442",
};

const TS = "2026-01-01T00:00:00.000Z";

function seed(store: MockedSupabaseStore): void {
  const { tables } = store;
  tables.projects.push(
    {
      id: IDS.project1,
      user_id: MOCK_USER_ID,
      name: "Pembangunan Rumah Tinggal 2 Lantai",
      client: "PT Contoh Konstruksi Nusantara",
      location: "Bandung, Jawa Barat",
      date: "2026-11-22",
      status: "active",
      created_at: "2026-01-03T00:00:00.000Z",
    },
    {
      id: IDS.project2,
      user_id: MOCK_USER_ID,
      name: "Renovasi Kantor Cabang",
      client: "CV Maju Bersama",
      location: "Jakarta Selatan",
      date: null,
      status: "planning",
      created_at: "2026-01-02T00:00:00.000Z",
    },
  );

  tables.rab_documents.push(
    {
      id: IDS.doc1,
      project_id: IDS.project1,
      title: "RAB Pembangunan Rumah Tinggal 2 Lantai",
      date: "2026-11-22",
      created_at: "2026-01-04T00:00:00.000Z",
      ppn_enabled: true,
      ppn_rate: 11,
    },
    {
      id: IDS.doc2,
      project_id: IDS.project2,
      title: "RAB Renovasi Kantor Cabang",
      date: null,
      created_at: "2026-01-03T00:00:00.000Z",
      ppn_enabled: false,
      ppn_rate: 11,
    },
  );

  const items: Array<[string, number, string, number, string]> = [
    ["Pembersihan lahan dan pekerjaan persiapan", 1, "ls", 3500000, "I. PEKERJAAN PERSIAPAN"],
    ["Direksi keet dan pagar sementara", 1, "ls", 6500000, "I. PEKERJAAN PERSIAPAN"],
    ["Galian tanah pondasi", 18.5, "m3", 85000, "II. PEKERJAAN TANAH & PONDASI"],
    ["Pasangan pondasi batu kali", 12.25, "m3", 475000, "II. PEKERJAAN TANAH & PONDASI"],
    ["Cor beton lantai kerja K-175", 4.8, "m3", 875000, "II. PEKERJAAN TANAH & PONDASI"],
    ["Pembesian kolom struktur", 1850.5, "kg", 19500, "III. PEKERJAAN STRUKTUR"],
    ["Bekisting kolom", 96.75, "m2", 145000, "III. PEKERJAAN STRUKTUR"],
    ["Cor beton kolom K-250", 12.8, "m3", 985000, "III. PEKERJAAN STRUKTUR"],
    ["Pasangan bata merah 1/2 bata", 142.5, "m2", 185000, "IV. PEKERJAAN FINISHING"],
    ["Plesteran dan acian dinding", 285, "m2", 75000, "IV. PEKERJAAN FINISHING"],
    ["Pengecatan dinding interior dan eksterior", 285, "m2", 42000, "IV. PEKERJAAN FINISHING"],
    ["Pemasangan keramik lantai 60x60", 96.5, "m2", 245000, "IV. PEKERJAAN FINISHING"],
  ];
  items.forEach(([description, volume, unit, unitPrice, group], index) => {
    tables.rab_items.push({
      id: `aaaaaaaa-aaaa-4aaa-8aaa-${String(index + 1).padStart(12, "0")}`,
      rab_id: IDS.doc1,
      description,
      volume,
      unit,
      unit_price: unitPrice,
      created_at: TS,
      sort_order: index + 1,
      group_name: group,
      subgroup_name: null,
      item_group_name: null,
    });
  });

  tables.rab_items.push(
    {
      id: "bbbbbbbb-bbbb-4bbb-8bbb-000000000001",
      rab_id: IDS.doc2,
      description: "Pembongkaran partisi lama",
      volume: 45,
      unit: "m2",
      unit_price: 35000,
      created_at: TS,
      sort_order: 1,
      group_name: "PEKERJAAN PEMBONGKARAN",
      subgroup_name: null,
      item_group_name: null,
    },
    {
      id: "bbbbbbbb-bbbb-4bbb-8bbb-000000000002",
      rab_id: IDS.doc2,
      description: "Pemasangan partisi gypsum",
      volume: 52,
      unit: "m2",
      unit_price: 165000,
      created_at: TS,
      sort_order: 2,
      group_name: "PEKERJAAN PEMBONGKARAN",
      subgroup_name: null,
      item_group_name: null,
    },
  );

  const catalogs = [
    [IDS.cat1, "Semen Portland 50 kg", "Material", "zak", 68000],
    [IDS.cat2, "Pasir beton", "Material", "m3", 245000],
    [IDS.cat3, "Batu kali belah", "Material", "m3", 210000],
    [IDS.cat4, "Pekerja harian", "Upah", "hari", 150000],
    [IDS.cat5, "Tukang batu", "Upah", "hari", 220000],
    [IDS.cat6, "Mesin molen", "Alat", "hari", 350000],
  ] as const;
  for (const [id, name, category, unit, price] of catalogs) {
    tables.price_catalog.push({
      id,
      user_id: MOCK_USER_ID,
      name,
      category,
      unit,
      unit_price: price,
      description: null,
      created_at: TS,
      updated_at: TS,
    });
  }

  tables.ahsp_analyses.push(
    {
      id: IDS.ahsp1,
      user_id: MOCK_USER_ID,
      name: "Pasangan Pondasi Batu Kali 1:4",
      category: "Pondasi",
      unit: "m3",
      description: "Analisis harga satuan pasangan batu kali dengan campuran 1:4",
      overhead_profit_percent: 15,
      created_at: TS,
      updated_at: TS,
    },
    {
      id: IDS.ahsp2,
      user_id: MOCK_USER_ID,
      name: "Plesteran dan Acian Dinding",
      category: "Finishing",
      unit: "m2",
      description: "",
      overhead_profit_percent: 10,
      created_at: TS,
      updated_at: TS,
    },
  );

  const components = [
    [IDS.ahsp1, IDS.cat3, "Batu kali belah", "Material", "m3", 1.2, 210000],
    [IDS.ahsp1, IDS.cat1, "Semen Portland 50 kg", "Material", "zak", 2.25, 68000],
    [IDS.ahsp1, IDS.cat2, "Pasir beton", "Material", "m3", 0.65, 245000],
    [IDS.ahsp1, IDS.cat4, "Pekerja harian", "Tenaga kerja", "hari", 0.85, 150000],
    [IDS.ahsp1, IDS.cat5, "Tukang batu", "Tenaga kerja", "hari", 0.35, 220000],
    [IDS.ahsp2, IDS.cat1, "Semen Portland 50 kg", "Material", "zak", 0.12, 68000],
    [IDS.ahsp2, IDS.cat2, "Pasir beton", "Material", "m3", 0.025, 245000],
    [IDS.ahsp2, IDS.cat4, "Pekerja harian", "Tenaga kerja", "hari", 0.15, 150000],
  ] as const;
  components.forEach(([analysisId, catalogId, name, category, unit, coefficient, price], index) => {
    tables.ahsp_components.push({
      id: `cccccccc-cccc-4ccc-8ccc-${String(index + 1).padStart(12, "0")}`,
      analysis_id: analysisId,
      catalog_item_id: catalogId,
      resource_name: name,
      resource_category: category,
      unit,
      coefficient,
      unit_price: price,
      created_at: TS,
      updated_at: TS,
    });
  });
}

const VIEWPORTS = [
  { name: "1280x800", width: 1280, height: 800 },
  { name: "1440x900", width: 1440, height: 900 },
  { name: "390x844", width: 390, height: 844 },
];

test("marathon screenshots & exports", async ({ browser }, testInfo) => {
  test.skip(!ENABLED, "Set MARATHON_SCREENSHOTS=1 to capture visual QA artifacts");
  testInfo.setTimeout(300_000);
  await mkdir(SHOTS, { recursive: true });
  await mkdir(EXPORTS, { recursive: true });

  for (const viewport of VIEWPORTS) {
    const context = await browser.newContext({
      viewport: { width: viewport.width, height: viewport.height },
    });
    const page = await context.newPage();
    const store = await installSupabaseMock(page);
    seed(store);

    const shot = async (name: string, options: { fullPage?: boolean } = {}) => {
      await page.screenshot({
        path: path.join(SHOTS, `${viewport.name}-${name}.png`),
        fullPage: options.fullPage ?? true,
      });
    };

    const gotoAndWait = async (url: string) => {
      await page.goto(url, { waitUntil: "networkidle" });
      await page.waitForTimeout(400);
    };

    await gotoAndWait("/dashboard");
    await shot("dashboard");

    await gotoAndWait("/projects");
    await shot("projects");

    await gotoAndWait("/rab");
    await shot("rab-list");

    await gotoAndWait("/catalog");
    await shot("catalog");

    await gotoAndWait("/ahsp");
    await shot("ahsp-list");

    await gotoAndWait(`/ahsp/${IDS.ahsp1}`);
    await shot("ahsp-editor");

    await gotoAndWait(`/rab/${IDS.doc1}`);
    await shot("rab-editor");

    // Modal pemilih AHSP
    await page.getByRole("button", { name: "Pilih dari AHSP", exact: true }).click();
    const picker = page.getByRole("dialog");
    await picker.waitFor({ state: "visible", timeout: 10_000 });
    await page.waitForTimeout(300);
    await shot("rab-ahsp-modal", { fullPage: false });
    await page.keyboard.press("Escape");
    await picker.waitFor({ state: "hidden", timeout: 5_000 }).catch(() => undefined);

    // Dialog komponen AHSP (dari editor AHSP)
    await gotoAndWait(`/ahsp/${IDS.ahsp1}`);
    await page.getByRole("button", { name: "Tambah Manual", exact: true }).click();
    const compDialog = page.getByRole("dialog");
    await compDialog.waitFor({ state: "visible", timeout: 10_000 });
    await page.waitForTimeout(200);
    await shot("ahsp-component-modal", { fullPage: false });
    await page.keyboard.press("Escape");
    await compDialog.waitFor({ state: "hidden", timeout: 5_000 }).catch(() => undefined);

    // Ekspor PDF + Excel hanya sekali (viewport desktop 1440)
    if (viewport.name === "1440x900") {
      await gotoAndWait(`/rab/${IDS.doc1}`);
      const [pdfDownload] = await Promise.all([
        page.waitForEvent("download", { timeout: 60_000 }),
        page.getByRole("button", { name: "Ekspor PDF", exact: true }).click(),
      ]);
      const pdfPath = await pdfDownload.path();
      if (pdfPath) {
        const { readFile } = await import("node:fs/promises");
        await writeFile(
          path.join(EXPORTS, "rab-preview.pdf"),
          await readFile(pdfPath),
        );
      }
      const [xlsxDownload] = await Promise.all([
        page.waitForEvent("download", { timeout: 60_000 }),
        page.getByRole("button", { name: "Ekspor Excel", exact: true }).click(),
      ]);
      const xlsxPath = await xlsxDownload.path();
      if (xlsxPath) {
        const { readFile } = await import("node:fs/promises");
        await writeFile(
          path.join(EXPORTS, "rab-export.xlsx"),
          await readFile(xlsxPath),
        );
      }
    }

    await context.close();
  }
});
