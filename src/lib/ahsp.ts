import type { AhspAnalysisDetail, AhspComponent, AhspResourceCategory, RabUnit } from "@/types";
import { normalizePercent } from "./rab-calc";

/**
 * AHSP — konstanta, perhitungan, dan helper murni.
 *
 * Tidak ada koefisien maupun harga bawaan: seluruh angka berasal dari input
 * pengguna. Modul ini tidak menyentuh React maupun Supabase sehingga rumusnya
 * bisa diuji langsung.
 *
 * Perhitungan memakai bilangan bulat:
 *   - koefisien disimpan sebagai mikro (× 1e6, sesuai numeric(18,6)),
 *   - harga disimpan sebagai sen (× 100, sesuai numeric(16,2)),
 *   - biaya komponen = (koefisien_mikro × harga_sen) / 1e6, dibulatkan ke sen,
 *   - total = penjumlahan bilangan bulat sen (tanpa akumulasi galat).
 */

export const AHSP_CATEGORIES = [
  "Persiapan",
  "Tanah",
  "Pondasi",
  "Struktur",
  "Dinding",
  "Atap",
  "Plafon",
  "Lantai",
  "Finishing",
  "Instalasi",
  "Lainnya",
] as const;

export type AhspCategory = (typeof AHSP_CATEGORIES)[number];

export const DEFAULT_AHSP_CATEGORY: AhspCategory = "Lainnya";

export const AHSP_RESOURCE_CATEGORIES: AhspResourceCategory[] = [
  "Material",
  "Tenaga kerja",
  "Peralatan",
];

export const DEFAULT_AHSP_RESOURCE_CATEGORY: AhspResourceCategory = "Material";

export interface AhspAnalysisInput {
  name: string;
  category: string;
  unit: RabUnit;
  description: string;
  /** Overhead & Profit persen 0..100; absen = 0 (backward-compatible). */
  overheadProfitPercent?: number;
}

export interface AhspComponentInput {
  catalogItemId: string | null;
  resourceName: string;
  resourceCategory: AhspResourceCategory;
  unit: RabUnit;
  coefficient: number;
  unitPrice: number;
}

/* -------------------------------------------------------------------------- */
/*  Aritmetika bilangan bulat                                                 */
/* -------------------------------------------------------------------------- */

// Literal BigInt (`0n`) tidak tersedia pada target ES2017 di tsconfig, jadi
// konstanta dibuat lewat pemanggilan BigInt(). Nilai dan hasilnya identik.
const MICRO_PER_UNIT = BigInt(1_000_000);
const ZERO = BigInt(0);
const TWO = BigInt(2);
const OVERHEAD_HALF_BASIS_POINT = BigInt(5000);
const OVERHEAD_BASIS_POINT_DENOMINATOR = BigInt(10000);

export const DEFAULT_OVERHEAD_PROFIT_PERCENT = 0;

/**
 * Batas maksimum input sesuai presisi kolom Postgres:
 * - koefisien `numeric(18, 6)` → 12 digit bagian bulat,
 * - harga dasar `numeric(16, 2)` → 14 digit bagian bulat.
 *
 * Nilai di atas batas dijepit agar tidak memicu overflow saat disimpan atau
 * saat dikonversi ke BigInt.
 */
export const MAX_AHSP_COEFFICIENT = 999_999_999_999;
export const MAX_AHSP_UNIT_PRICE = 99_999_999_999_999;

/** Nilai non-negatif, `NaN`/negatif menjadi 0. */
export function normalizeNonNegative(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  // Normalize -0 to +0 so downstream scaling and displays stay clean.
  return parsed === 0 ? 0 : parsed;
}

/** Koefisien non-negatif yang aman untuk `numeric(18, 6)`. */
export function clampCoefficient(value: unknown): number {
  return Math.min(normalizeNonNegative(value), MAX_AHSP_COEFFICIENT);
}

/** Harga dasar non-negatif yang aman untuk `numeric(16, 2)`. */
export function clampUnitPrice(value: unknown): number {
  return Math.min(normalizeNonNegative(value), MAX_AHSP_UNIT_PRICE);
}

const TEN = BigInt(10);

function pow10(exponent: number): bigint {
  let result = BigInt(1);
  for (let i = 0; i < exponent; i += 1) result *= TEN;
  return result;
}

/**
 * Skalakan nilai non-negatif ke bilangan bulat `value × scale`, dibulatkan
 * setengah ke atas, dari representasi desimal terpendeknya (`String(value)`).
 *
 * Memakai string desimal — bukan `Math.round(value * scale)` float — karena
 * perkalian float merusak batas setengah sen: `1.005 * 100 ===
 * 100.49999999999999` akan membulatkan ke 100 sen, padahal desimal `1.005`
 * harus menjadi 101. Di atas 2^53 hasil float juga kehilangan digit bulat
 * (mis. mikro untuk 999999999998.5). `String(value)` adalah representasi
 * terpendek yang round-trip, jadi digit desimal aslinya tetap utuh di sini.
 * Pemanggil hanya meneruskan nilai ternormalisasi (`>= 0`, sudah dijepit
 * di bawah `maxValue`), jadi bentuk eksponen hanya muncul untuk nilai
 * yang sangat kecil (mis. `1e-7`, `5e-324`).
 */
function decimalToScaledInteger(value: number, scale: number): bigint {
  const text = String(value);
  const negative = text.startsWith("-");
  const unsigned = negative ? text.slice(1) : text;
  const [mantissa, exponentText] = unsigned.split(/[eE]/);
  const exponent = exponentText === undefined ? 0 : Number(exponentText);
  const [integerPart, fractionPart = ""] = mantissa.split(".");
  const digits = (integerPart + fractionPart).replace(/^0+(?=\d)/, "");

  const scaledDigits = BigInt(digits) * BigInt(scale);
  const shift = exponent - fractionPart.length;

  let magnitude: bigint;
  if (shift >= 0) {
    magnitude = scaledDigits * pow10(shift);
  } else {
    const divisor = pow10(-shift);
    const quotient = scaledDigits / divisor;
    const remainder = scaledDigits % divisor;
    magnitude = remainder * TWO >= divisor ? quotient + BigInt(1) : quotient;
  }
  return negative ? -magnitude : magnitude;
}

function toScaled(value: number, scale: number, maxValue: number): bigint {
  const normalized = normalizeNonNegative(value);
  if (normalized >= maxValue) {
    // Hitung batas atas dengan BigInt agar nilai maksimum persis (tidak
    // terpengaruh pembulatan floating point di atas 2^53).
    return BigInt(maxValue) * BigInt(scale);
  }
  return decimalToScaledInteger(normalized, scale);
}

/** Koefisien → bilangan bulat mikro (× 1e6). */
export function coefficientToMicro(value: number): bigint {
  return toScaled(value, 1_000_000, MAX_AHSP_COEFFICIENT);
}

/** Harga dasar → bilangan bulat sen (× 100). */
export function priceToCents(value: number): bigint {
  return toScaled(value, 100, MAX_AHSP_UNIT_PRICE);
}

/**
 * Biaya satu komponen dalam sen: round(koefisien × harga × 100).
 *
 * Dibulatkan ke sen terdekat (setengah ke atas) memakai aritmetika BigInt,
 * sehingga `0,1 × 3` menghasilkan tepat 0,30 dan bukan 0,30000000000000004.
 */
export function componentCostCents(coefficient: number, unitPrice: number): bigint {
  const micro = coefficientToMicro(coefficient);
  const cents = priceToCents(unitPrice);
  if (micro === ZERO || cents === ZERO) return ZERO;

  return (micro * cents + MICRO_PER_UNIT / TWO) / MICRO_PER_UNIT;
}

/** Konversi bilangan bulat sen ke rupiah (2 desimal) lewat string desimal. */
function centsToNumber(cents: bigint): number {
  if (cents === ZERO) return 0;
  const negative = cents < ZERO;
  const magnitude = negative ? -cents : cents;
  const digits = magnitude.toString().padStart(3, "0");
  const whole = digits.slice(0, digits.length - 2);
  const fraction = digits.slice(-2);
  return Number(`${negative ? "-" : ""}${whole}.${fraction}`);
}

/** Biaya satu komponen dalam rupiah (2 desimal). */
export function componentCost(coefficient: number, unitPrice: number): number {
  return centsToNumber(componentCostCents(coefficient, unitPrice));
}

export interface AhspCostInput {
  coefficient: number;
  unitPrice: number;
}

/** Total biaya seluruh komponen dalam sen. */
export function totalCostCents(components: AhspCostInput[]): bigint {
  return components.reduce(
    (sum, component) => sum + componentCostCents(component.coefficient, component.unitPrice),
    ZERO,
  );
}

/** Total biaya seluruh komponen dalam rupiah. */
export function totalCost(components: AhspCostInput[]): number {
  return centsToNumber(totalCostCents(components));
}

/** Normalisasi Overhead & Profit: 0..100, 2 desimal, default 0. */
export function normalizeOverheadProfitPercent(value: unknown): number {
  return normalizePercent(value, DEFAULT_OVERHEAD_PROFIT_PERCENT);
}

/** Nominal overhead/profit dalam sen: round half-up(subtotalSen × persen / 100). */
export function overheadProfitCents(
  components: AhspCostInput[],
  overheadProfitPercent = DEFAULT_OVERHEAD_PROFIT_PERCENT,
): bigint {
  const subtotal = totalCostCents(components);
  if (subtotal === ZERO) return ZERO;

  // Persen 2 desimal → basis point (× 100). Contoh 11,50% → 1150n.
  const basisPoints = decimalToScaledInteger(
    normalizeOverheadProfitPercent(overheadProfitPercent),
    100,
  );
  if (basisPoints === ZERO) return ZERO;

  return (
    (subtotal * basisPoints + OVERHEAD_HALF_BASIS_POINT) /
    OVERHEAD_BASIS_POINT_DENOMINATOR
  );
}

export interface AhspCostAnalysis {
  components: AhspComponent[];
  overheadProfitPercent?: number;
}

/** Subtotal komponen sebelum overhead & profit, dalam sen. */
export function analysisSubtotalCents(analysis: { components: AhspComponent[] }): bigint {
  return totalCostCents(analysis.components);
}

/** Subtotal komponen sebelum overhead & profit, dalam rupiah. */
export function analysisSubtotal(analysis: { components: AhspComponent[] }): number {
  return centsToNumber(analysisSubtotalCents(analysis));
}

/** Nominal overhead & profit analisis dalam sen. */
export function analysisOverheadCents(analysis: AhspCostAnalysis): bigint {
  return overheadProfitCents(
    analysis.components,
    normalizeOverheadProfitPercent(analysis.overheadProfitPercent),
  );
}

/** Nominal overhead & profit analisis dalam rupiah. */
export function analysisOverhead(analysis: AhspCostAnalysis): number {
  return centsToNumber(analysisOverheadCents(analysis));
}

/** Total harga satuan analisis (subtotal komponen + overhead & profit), dalam sen. */
export function analysisTotalCents(analysis: AhspCostAnalysis): bigint {
  return analysisSubtotalCents(analysis) + analysisOverheadCents(analysis);
}

export interface AhspGroup {
  category: AhspResourceCategory;
  components: AhspComponent[];
  subtotalCents: bigint;
  subtotal: number;
}

/** Kelompokkan komponen per kategori dengan subtotal, urut tetap. */
export function groupComponents(components: AhspComponent[]): AhspGroup[] {
  return AHSP_RESOURCE_CATEGORIES.map((category) => {
    const members = components.filter(
      (component) => component.resourceCategory === category,
    );

    return {
      category,
      components: members,
      subtotalCents: totalCostCents(members),
      subtotal: totalCost(members),
    };
  }).filter((group) => group.components.length > 0);
}

/* -------------------------------------------------------------------------- */
/*  Helper tampilan & pemilihan                                               */
/* -------------------------------------------------------------------------- */

export interface AhspFilter {
  query?: string;
  category?: string;
}

/** Filter analisis berdasarkan nama pekerjaan dan kategori. */
export function filterAhspAnalyses<T extends { name: string; category: string }>(
  analyses: T[],
  filter: AhspFilter = {},
): T[] {
  const needle = (filter.query ?? "").trim().toLowerCase();
  const category = (filter.category ?? "").trim();

  return analyses.filter((analysis) => {
    const matchesCategory =
      category === "" || category === "all" || analysis.category === category;
    const matchesQuery =
      needle.length === 0 || analysis.name.toLowerCase().includes(needle);

    return matchesCategory && matchesQuery;
  });
}

/** Kategori untuk filter/formulir: bawaan + yang sudah dipakai data. */
export function ahspCategoryOptions(
  analyses: { category: string }[] = [],
): string[] {
  const options: string[] = [...AHSP_CATEGORIES];

  for (const analysis of analyses) {
    const category = analysis.category.trim();
    if (category && !options.includes(category)) options.push(category);
  }

  return options;
}

export function normalizeAhspCategory(value: unknown): string {
  const text = typeof value === "string" ? value.trim() : "";
  return text || "Lainnya";
}

export function normalizeResourceCategory(value: unknown): AhspResourceCategory {
  return AHSP_RESOURCE_CATEGORIES.includes(value as AhspResourceCategory)
    ? (value as AhspResourceCategory)
    : DEFAULT_AHSP_RESOURCE_CATEGORY;
}

/**
 * Tebakan awal kategori komponen AHSP dari kategori item katalog.
 *
 * Hanya nilai awal yang bisa diubah pengguna; katalog memakai kategori bebas
 * (Material/Pekerjaan/Upah/Alat/Lainnya) sedangkan AHSP memakai tiga kelompok
 * biaya.
 */
export function resourceCategoryFromCatalogCategory(
  category: string,
): AhspResourceCategory {
  const text = category.trim().toLowerCase();

  if (text === "upah" || text.includes("tenaga") || text.includes("buruh")) {
    return "Tenaga kerja";
  }
  if (text === "alat" || text.includes("peralatan") || text.includes("mesin")) {
    return "Peralatan";
  }
  return "Material";
}

/**
 * Terapkan harga katalog terbaru ke seluruh komponen AHSP yang tertaut ke item
 * katalog tersebut (cascade harga master → analisa AHSP).
 *
 * Murni: tidak memutasi masukan. Analisis yang tidak memakai item katalog ini
 * dikembalikan dengan referensi yang sama sehingga pemanggil bisa mendeteksi
 * perubahan lewat perbandingan identitas.
 */
export function applyCatalogPriceToAnalyses<T extends { components: AhspComponent[] }>(
  analyses: T[],
  catalogItemId: string,
  unitPrice: number,
): T[] {
  const nextPrice = clampUnitPrice(unitPrice);
  let changedAny = false;

  const next = analyses.map((analysis) => {
    let changed = false;
    const components = analysis.components.map((component) => {
      if (component.catalogItemId !== catalogItemId) return component;
      if (component.unitPrice === nextPrice) return component;
      changed = true;
      return { ...component, unitPrice: nextPrice };
    });
    if (!changed) return analysis;
    changedAny = true;
    return { ...analysis, components };
  });

  return changedAny ? next : analyses;
}

/**
 * Nilai yang disalin ke item RAB saat memilih pekerjaan dari AHSP.
 *
 * Harga satuan = total analisis (hasil perhitungan komponen). Setelah masuk RAB,
 * nilainya independen: perubahan analisis tidak mengubah item RAB tersebut.
 */
export function ahspAnalysisToWorkItemPreset(analysis: AhspAnalysisDetail) {
  return {
    description: analysis.name,
    unit: analysis.unit,
    unitPrice: analysisTotal(analysis),
  };
}

/** Total harga satuan sebuah analisis (subtotal komponen + overhead & profit). */
export function analysisTotal(analysis: AhspCostAnalysis): number {
  return centsToNumber(analysisTotalCents(analysis));
}
