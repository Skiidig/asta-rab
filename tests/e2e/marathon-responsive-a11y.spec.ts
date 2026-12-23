import { expect, test, type Page } from "@playwright/test";

import {
  MOCK_USER_ID,
  installSupabaseMock,
  type MockedSupabaseStore,
} from "./w1-supabase-mock";

/**
 * Wave 5 — responsive layout, mobile input zoom guard, tap targets, and
 * keyboard/focus verification across the required viewport matrix.
 */

const IDS = {
  project: "11111111-1111-4111-8111-111111111111",
  doc: "22222222-2222-4222-8222-222222222221",
  catalog: "33333333-3333-4333-8333-333333333331",
  ahsp: "44444444-4444-4444-8444-444444444441",
};

const TS = "2026-01-01T00:00:00.000Z";

function seed(store: MockedSupabaseStore): void {
  const { tables } = store;
  tables.projects.push({
    id: IDS.project,
    user_id: MOCK_USER_ID,
    name: "Pembangunan Rumah Tinggal 2 Lantai",
    client: "PT Contoh Konstruksi Nusantara",
    location: "Bandung, Jawa Barat",
    date: "2026-11-22",
    status: "active",
    created_at: TS,
  });
  tables.rab_documents.push({
    id: IDS.doc,
    project_id: IDS.project,
    title: "RAB Pembangunan Rumah Tinggal 2 Lantai",
    date: "2026-11-22",
    created_at: TS,
    ppn_enabled: true,
    ppn_rate: 11,
  });
  const items = [
    ["Pembersihan lahan", 1, "ls", 3500000, "I. PEKERJAAN PERSIAPAN"],
    ["Direksi keet", 1, "ls", 6500000, "I. PEKERJAAN PERSIAPAN"],
    ["Galian tanah pondasi", 18.5, "m3", 85000, "II. PEKERJAAN TANAH"],
    ["Pasangan pondasi batu kali", 12.25, "m3", 475000, "II. PEKERJAAN TANAH"],
    ["Cor beton kolom K-250", 12.8, "m3", 985000, "III. PEKERJAAN STRUKTUR"],
    ["Bekisting kolom", 96.75, "m2", 145000, "III. PEKERJAAN STRUKTUR"],
    ["Plesteran dan acian", 285, "m2", 75000, "IV. PEKERJAAN FINISHING"],
    ["Pengecatan dinding", 285, "m2", 42000, "IV. PEKERJAAN FINISHING"],
  ] as const;
  items.forEach(([description, volume, unit, unitPrice, group], index) => {
    tables.rab_items.push({
      id: `aaaaaaaa-aaaa-4aaa-8aaa-${String(index + 1).padStart(12, "0")}`,
      rab_id: IDS.doc,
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
  tables.price_catalog.push({
    id: IDS.catalog,
    user_id: MOCK_USER_ID,
    name: "Semen Portland 50 kg",
    category: "Material",
    unit: "zak",
    unit_price: 68000,
    description: null,
    created_at: TS,
    updated_at: TS,
  });
  tables.ahsp_analyses.push({
    id: IDS.ahsp,
    user_id: MOCK_USER_ID,
    name: "Pasangan Pondasi Batu Kali 1:4",
    category: "Pondasi",
    unit: "m3",
    description: "Analisis harga satuan",
    overhead_profit_percent: 15,
    created_at: TS,
    updated_at: TS,
  });
  tables.ahsp_components.push({
    id: "cccccccc-cccc-4ccc-8ccc-000000000001",
    analysis_id: IDS.ahsp,
    catalog_item_id: IDS.catalog,
    resource_name: "Batu kali belah",
    resource_category: "Material",
    unit: "m3",
    coefficient: 1.2,
    unit_price: 210000,
    created_at: TS,
    updated_at: TS,
  });
}

const VIEWPORTS = [
  { name: "360x800", width: 360, height: 800 },
  { name: "375x812", width: 375, height: 812 },
  { name: "768x1024", width: 768, height: 1024 },
  { name: "1440x900", width: 1440, height: 900 },
  { name: "3440x1440", width: 3440, height: 1440 },
];

const PAGES = [
  { name: "dashboard", path: "/dashboard", ready: /Dashboard|Ringkasan/i },
  { name: "projects", path: "/projects", ready: /Proyek/i },
  { name: "rab-list", path: "/rab", ready: /Dokumen RAB/i },
  { name: "editor", path: `/rab/${IDS.doc}`, ready: /Pembersihan lahan/i },
  { name: "catalog", path: "/catalog", ready: /Semen Portland/i },
  { name: "ahsp", path: "/ahsp", ready: /Pasangan Pondasi/i },
  { name: "ahsp-detail", path: `/ahsp/${IDS.ahsp}`, ready: /Batu kali belah|Pasangan Pondasi/i },
  { name: "settings", path: "/settings", ready: /Pengaturan|Profil/i },
];

type AuditReport = {
  viewport: string;
  page: string;
  overflow: number;
  scrollWidth: number;
  innerWidth: number;
  consoleErrors: string[];
  pageErrors: string[];
  smallInputs: { tag: string; fontSize: number; hint: string }[];
  smallTargets: { tag: string; width: number; height: number; hint: string }[];
  nonTabularCurrency: string[];
};

async function auditPage(page: Page, viewport: string, width: number, path: string): Promise<AuditReport> {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const onConsole = (message: { type: () => string; text: () => string }) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  };
  const onPageError = (error: Error) => pageErrors.push(error.message);
  page.on("console", onConsole);
  page.on("pageerror", onPageError);
  try {
    await page.goto(path, { waitUntil: "domcontentloaded" });
    await page.waitForLoadState("networkidle").catch(() => undefined);
    await page.waitForTimeout(400);

    const metrics = await page.evaluate((width: number) => {
      const viewportWidth = window.innerWidth;
      const scrollWidth = Math.max(
        document.documentElement.scrollWidth,
        document.body.scrollWidth,
      );
      const isMobile = width <= 1023;
      const isInteractive = (el: Element): boolean => {
        const tag = el.tagName.toLowerCase();
        if (tag === "button") return true;
        if (tag === "a") return Boolean(el.getAttribute("href"));
        const role = el.getAttribute("role");
        return (
          role === "button" ||
          role === "combobox" ||
          role === "tab" ||
          role === "menuitem" ||
          el.getAttribute("data-slot") === "select-trigger" ||
          (tag === "summary")
        );
      };
      const describe = (el: Element) => {
        const tag = el.tagName.toLowerCase();
        const aria = el.getAttribute("aria-label") || el.textContent?.trim().slice(0, 40) || "";
        const slot = el.getAttribute("data-slot") || "";
        const cls = typeof el.className === "string" ? el.className.split(" ").slice(0, 4).join(" ") : "";
        return `${tag}${slot ? `[${slot}]` : ""}:${aria || cls}`;
      };
      const smallInputs: { tag: string; fontSize: number; hint: string }[] = [];
      const smallTargets: { tag: string; width: number; height: number; hint: string }[] = [];
      const nonTabularCurrency: string[] = [];

      if (isMobile) {
        for (const el of Array.from(document.querySelectorAll("input, textarea, select, [data-slot='input'], [data-slot='select-trigger']"))) {
          const style = getComputedStyle(el);
          const rect = el.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0 || style.visibility === "hidden") continue;
          if (el.getAttribute("type") === "checkbox" || el.getAttribute("type") === "radio") continue;
          const fontSize = parseFloat(style.fontSize);
          if (Number.isFinite(fontSize) && fontSize < 16) {
            smallInputs.push({ tag: describe(el), fontSize, hint: `${Math.round(rect.width)}x${Math.round(rect.height)}` });
          }
        }
      }

      if (isMobile) {
        for (const el of Array.from(document.querySelectorAll("*"))) {
          if (!isInteractive(el)) continue;
          const style = getComputedStyle(el);
          const rect = el.getBoundingClientRect();
          if (rect.width <= 1 || rect.height <= 1 || style.visibility === "hidden") continue;
          if (style.pointerEvents === "none") continue;
          if ((el as HTMLButtonElement).disabled) continue;
          const tag = el.tagName.toLowerCase();
          if (tag === "a" && el.getAttribute("role") === "presentation") continue;
          if (rect.width < 44 || rect.height < 44) {
            smallTargets.push({
              tag: describe(el),
              width: Math.round(rect.width * 10) / 10,
              height: Math.round(rect.height * 10) / 10,
              hint: el.closest("nav, header, main, section, table")?.tagName.toLowerCase() ?? "",
            });
          }
        }
      }

      const currencyPattern = /Rp\s?[\d.,]+/;
      for (const el of Array.from(document.querySelectorAll("td, th, p, span, div"))) {
        if (el.children.length > 0) continue;
        const text = el.textContent?.trim() ?? "";
        if (!currencyPattern.test(text)) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        const style = getComputedStyle(el);
        if (!style.fontVariantNumeric.includes("tabular-nums")) {
          nonTabularCurrency.push(describe(el) + ` = ${text.slice(0, 30)}`);
        }
      }

      return {
        overflow: scrollWidth - viewportWidth,
        scrollWidth,
        innerWidth: viewportWidth,
        smallInputs,
        smallTargets,
        nonTabularCurrency,
      };
    }, width);

    return {
      viewport,
      page: path,
      ...metrics,
      consoleErrors,
      pageErrors,
    };
  } finally {
    page.off("console", onConsole);
    page.off("pageerror", onPageError);
  }
}

test("responsive, console, mobile input zoom, tap target & tabular audit", async ({ browser }, testInfo) => {
  testInfo.setTimeout(300_000);
  const reports: AuditReport[] = [];
  for (const viewport of VIEWPORTS) {
    const context = await browser.newContext({
      viewport: { width: viewport.width, height: viewport.height },
    });
    const page = await context.newPage();
    const store = await installSupabaseMock(page);
    seed(store);
    for (const entry of PAGES) {
      const report = await auditPage(page, viewport.name, viewport.width, entry.path);
      reports.push(report);
      if (report.overflow > 1) {
        console.log(`OVERFLOW ${viewport.name} ${entry.path}: +${report.overflow}px`);
      }
      if (report.consoleErrors.length) {
        console.log(`CONSOLE ${viewport.name} ${entry.path}:`, report.consoleErrors.slice(0, 3));
      }
      if (report.pageErrors.length) {
        console.log(`PAGEERROR ${viewport.name} ${entry.path}:`, report.pageErrors.slice(0, 2));
      }
      if (report.smallInputs.length) {
        console.log(`SMALL_INPUT ${viewport.name} ${entry.path}:`, report.smallInputs.slice(0, 8));
      }
      if (report.smallTargets.length) {
        console.log(`SMALL_TARGET ${viewport.name} ${entry.path}:`, report.smallTargets.length, report.smallTargets.slice(0, 10));
      }
      if (report.nonTabularCurrency.length) {
        console.log(`NONTABULAR ${viewport.name} ${entry.path}:`, report.nonTabularCurrency.length, report.nonTabularCurrency.slice(0, 8));
      }
    }
    await context.close();
  }
  const overflowPages = reports.filter((r) => r.overflow > 1);
  const consoleErrors = reports.flatMap((r) => r.consoleErrors.map((m) => `${r.viewport} ${r.page}: ${m}`));
  const pageErrors = reports.flatMap((r) => r.pageErrors.map((m) => `${r.viewport} ${r.page}: ${m}`));
  const smallInputs = reports.flatMap((r) =>
    r.smallInputs.map((entry) => `${r.viewport} ${r.page}: ${entry.tag} @${entry.fontSize}px`),
  );
  const smallTargets = reports.flatMap((r) =>
    r.smallTargets.map((entry) => `${r.viewport} ${r.page}: ${entry.tag} ${entry.width}x${entry.height}`),
  );
  const nonTabular = reports.flatMap((r) =>
    r.nonTabularCurrency.map((entry) => `${r.viewport} ${r.page}: ${entry}`),
  );
  expect(consoleErrors, "browser console errors").toEqual([]);
  expect(pageErrors, "uncaught page errors").toEqual([]);
  expect(overflowPages.map((r) => `${r.viewport} ${r.page} +${r.overflow}px`), "page-level horizontal overflow").toEqual([]);
  expect(smallInputs, "mobile inputs must be >= 16px (anti-zoom)").toEqual([]);
  expect(smallTargets, "mobile tap targets must be >= 44x44px").toEqual([]);
  expect(nonTabular, "currency values must use tabular-nums").toEqual([]);
});

test("large BOQ (1,000 items) renders quickly with row virtualization", async ({ browser }, testInfo) => {
  testInfo.setTimeout(180_000);
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const store = await installSupabaseMock(page);
  seed(store);
  for (let index = 0; index < 1000; index += 1) {
    const groupIndex = Math.floor((index * 15) / 1000);
    store.tables.rab_items.push({
      id: `dddddddd-dddd-4ddd-8ddd-${String(index + 1).padStart(12, "0")}`,
      rab_id: IDS.doc,
      description: `Pekerjaan besar ${index}`,
      volume: 1 + (index % 50),
      unit: "m2",
      unit_price: 1000 + index * 2,
      created_at: TS,
      sort_order: 100 + index,
      group_name: `Kelompok ${groupIndex} Pekerjaan`,
      subgroup_name: null,
      item_group_name: null,
    });
  }
  const started = Date.now();
  await page.goto(`/rab/${IDS.doc}`, { waitUntil: "domcontentloaded" });
  await page
    .getByText("1008 pekerjaan", { exact: true })
    .first()
    .waitFor({ timeout: 30_000 });
  const elapsed = Date.now() - started;
  const renderedRows = await page.locator("tr[data-item-id]").count();
  console.log("LARGE_BOQ_RENDER", JSON.stringify({ elapsedMs: elapsed, renderedRows }));
  expect(elapsed).toBeLessThan(15_000);
  expect(renderedRows).toBeGreaterThan(0);
  expect(renderedRows).toBeLessThan(120);

  await page.getByRole("button", { name: "Lipat semua", exact: true }).click();
  await page.getByRole("button", { name: "Buka semua", exact: true }).click();
  await context.close();
});

test("keyboard focus indicators, dialog focus containment, and noscript fallback", async ({ browser }, testInfo) => {
  testInfo.setTimeout(120_000);
  const context = await browser.newContext({ viewport: { width: 375, height: 812 } });
  const page = await context.newPage();
  const store = await installSupabaseMock(page);
  seed(store);
  await page.goto(`/rab/${IDS.doc}`, { waitUntil: "domcontentloaded" });
  await page
    .getByLabel("Uraian pekerjaan baris 1", { exact: true })
    .waitFor({ timeout: 30_000 });
  await page.waitForTimeout(300);

  // Every keyboard-focused control must expose a visible focus indicator.
  const focusSamples: { tag: string; name: string; outline: string; shadow: string }[] = [];
  for (let index = 0; index < 18; index += 1) {
    await page.keyboard.press("Tab");
    const sample = await page.evaluate(() => {
      const el = document.activeElement;
      if (!el || el === document.body) return null;
      const style = getComputedStyle(el);
      return {
        tag: el.tagName.toLowerCase(),
        name:
          el.getAttribute("aria-label") ||
          el.textContent?.trim().slice(0, 32) ||
          el.getAttribute("name") ||
          "",
        outline: `${style.outlineStyle} ${style.outlineWidth}`,
        shadow: style.boxShadow,
      };
    });
    if (sample) focusSamples.push(sample);
  }
  expect(focusSamples.length).toBeGreaterThan(5);
  for (const sample of focusSamples) {
    const hasOutline =
      !sample.outline.startsWith("none") && parseFloat(sample.outline.split(" ")[1]) > 0;
    const hasShadow = sample.shadow !== "none";
    expect(
      hasOutline || hasShadow,
      `focused ${sample.tag} "${sample.name}" lacks visible focus ring (outline=${sample.outline}, shadow=${sample.shadow})`,
    ).toBe(true);
  }

  // Modal: focus moves inside, Tab stays trapped, Escape closes.
  await page.getByRole("button", { name: "Tambah Kelompok", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible({ timeout: 10_000 });
  const focusInside = await page.evaluate(() => {
    const active = document.activeElement;
    const popup = document.querySelector('[role="dialog"]');
    return Boolean(active && popup && popup.contains(active));
  });
  expect(focusInside, "dialog should receive initial focus").toBe(true);
  for (let index = 0; index < 14; index += 1) {
    await page.keyboard.press("Tab");
    await page.waitForTimeout(30);
    const inside = await page.evaluate(() => {
      const popup = document.querySelector('[role="dialog"]');
      return Boolean(popup && document.activeElement && popup.contains(document.activeElement));
    });
    expect(inside, "Tab must stay inside the open dialog").toBe(true);
  }
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  // Noscript fallback exists for JS-disabled visitors.
  const noscriptText = await page.locator("noscript").first().textContent();
  expect(noscriptText ?? "").toMatch(/JavaScript/i);
  await context.close();
});
