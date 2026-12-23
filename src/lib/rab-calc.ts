import type { RabWorkItem, RabUnit } from "@/types";

/**
 * Pure RAB calculations and input parsing.
 *
 * Kept free of React and formatting so the rules are easy to read, reuse, and
 * test. All values are plain numbers (IDR), never formatted strings.
 */

/** Units offered in the editor's unit picker. */
export const RAB_UNITS: RabUnit[] = [
  "m2",
  "m3",
  "m",
  "m1",
  "kg",
  "unit",
  "ls",
  "titik",
  "set",
  "hari",
  "bh",
  "zak",
  "batang",
  "lembar",
];

/**
 * Amount for one line item: `volume × unitPrice`.
 *
 * Perkalian dilakukan pada bilangan bulat berskala 12 desimal (cukup untuk
 * presisi kolom DB volume 6 desimal + harga 2 desimal) lalu dibulatkan
 * half-up, sehingga artefak floating point (`0.1 × 3 = 0.30000000000000004`)
 * tidak pernah bocor ke nominal, ekspor, maupun rekapitulasi.
 * Invalid input (NaN, negative, Infinity) is treated as zero.
 */
export function calculateItemAmount(item: Pick<RabWorkItem, "volume" | "unitPrice">) {
  return scaledAmountToNumber(itemAmountScaled(item));
}

/**
 * Jumlah nominal satu baris dalam satuan bulat berskala `10^RAB_AMOUNT_SCALE`.
 * Titik desimal dihitung secara eksak dari representasi desimal angka masukan.
 */
export function itemAmountScaled(
  item: Pick<RabWorkItem, "volume" | "unitPrice">,
): bigint {
  const volume = sanitizeNumber(item.volume);
  const unitPrice = sanitizeNumber(item.unitPrice);
  if (volume === 0 || unitPrice === 0) return BIG_ZERO;

  const volumeScaled = decimalToScaledInteger(volume, RAB_AMOUNT_SCALE);
  const priceScaled = decimalToScaledInteger(unitPrice, RAB_AMOUNT_SCALE);
  if (volumeScaled === BIG_ZERO || priceScaled === BIG_ZERO) return BIG_ZERO;

  const product = volumeScaled * priceScaled;
  const divisor = AMOUNT_SCALE_DIVISOR;
  const quotient = product / divisor;
  const remainder = product % divisor;
  return remainder * BIG_TWO >= divisor ? quotient + BIG_ONE : quotient;
}

/** Konversi nominal berskala `10^RAB_AMOUNT_SCALE` menjadi Number. */
export function scaledAmountToNumber(scaled: bigint): number {
  if (scaled === BIG_ZERO) return 0;
  return Number(scaledIntegerToDecimal(scaled, RAB_AMOUNT_SCALE));
}

/** Jumlah seluruh baris dalam satuan bulat berskala `10^RAB_AMOUNT_SCALE`. */
export function calculateRabTotalScaled(
  items: Pick<RabWorkItem, "volume" | "unitPrice">[],
): bigint {
  let total = BIG_ZERO;
  for (const item of items) {
    total += itemAmountScaled(item);
  }
  return total;
}

/** Sum arbitrary non-negative amounts with the same exact decimal scale. */
export function amountToScaled(value: number): bigint {
  const safe = sanitizeNumber(value);
  return safe === 0 ? BIG_ZERO : decimalToScaledInteger(safe, RAB_AMOUNT_SCALE);
}

export function sumAmounts(values: number[]): number {
  let total = BIG_ZERO;
  for (const value of values) {
    total += amountToScaled(value);
  }
  return scaledAmountToNumber(total);
}

/** Sum of all line-item amounts — subtotal pra-PPN dokumen RAB. */
export function calculateRabTotal(items: Pick<RabWorkItem, "volume" | "unitPrice">[]) {
  return scaledAmountToNumber(calculateRabTotalScaled(items));
}

export const DEFAULT_PPN_RATE = 11;
/**
 * Skala internal nominal baris & total (12 desimal). Menampung seluruh presisi
 * hasil kali DB (maks. 8 desimal) sekaligus nilai pecahan sangat kecil dari
 * input pengguna tanpa pembulatan dini.
 */
export const RAB_AMOUNT_SCALE = 12;

export interface RabPpnConfig {
  ppnEnabled?: boolean;
  ppnRate?: number;
}

export interface RabTotals {
  subtotal: number;
  ppnAmount: number;
  grandTotal: number;
}

const BIG_ZERO = BigInt(0);
const BIG_ONE = BigInt(1);
const BIG_TWO = BigInt(2);
const BIG_TEN = BigInt(10);
const MAX_PERCENT = 100;

function pow10(exponent: number): bigint {
  let result = BIG_ONE;
  for (let index = 0; index < exponent; index += 1) {
    result *= BIG_TEN;
  }
  return result;
}

/**
 * 100 × 10^RAB_AMOUNT_SCALE: mengubah ticks berskala 10^12 × basis points
 * persen (× 100) menjadi sen (× 100 rupiah).
 */
const PPN_DENOMINATOR = BigInt(100) * pow10(RAB_AMOUNT_SCALE);
/** 10^(RAB_AMOUNT_SCALE - 2): mengubah sen ke skala nominal 12 desimal. */
const CENTS_TO_RAB_SCALE = pow10(RAB_AMOUNT_SCALE - 2);
const AMOUNT_SCALE_DIVISOR = pow10(RAB_AMOUNT_SCALE);

/**
 * Ubah angka desimal (termasuk notasi eksponen dari `String(number)`) menjadi
 * BigInt berskala `10^scale`, dibulatkan half-up. Non-negatif untuk pemakaian
 * persen/nominal; tanda negatif dipertahankan bila ada.
 */
function decimalToScaledInteger(value: number, scale: number): bigint {
  if (!Number.isFinite(value)) return BIG_ZERO;
  const negative = value < 0;
  const text = String(Math.abs(value));
  const [mantissa, exponentText] = text.split(/[eE]/);
  const exponent = exponentText === undefined ? 0 : Number(exponentText);
  const [integerPart, fractionPart = ""] = mantissa.split(".");
  const rawDigits = `${integerPart}${fractionPart}`.replace(/^0+(?=\d)/, "");
  const digits = BigInt(rawDigits || "0");
  const scaledDigits = digits * pow10(scale);
  const shift = exponent - fractionPart.length;

  let magnitude: bigint;
  if (shift >= 0) {
    magnitude = scaledDigits * pow10(shift);
  } else {
    const divisor = pow10(-shift);
    const quotient = scaledDigits / divisor;
    const remainder = scaledDigits % divisor;
    magnitude = remainder * BIG_TWO >= divisor ? quotient + BIG_ONE : quotient;
  }
  return negative ? -magnitude : magnitude;
}

/** Format BigInt berskala `10^scale` menjadi string desimal tanpa nol menggantung. */
function scaledIntegerToDecimal(value: bigint, scale: number): string {
  const negative = value < BIG_ZERO;
  const magnitude = negative ? -value : value;
  const digits = magnitude.toString().padStart(scale + 1, "0");
  const integerPart = scale === 0 ? digits : digits.slice(0, digits.length - scale);
  const fractionPart =
    scale === 0 ? "" : digits.slice(-scale).replace(/0+$/, "");
  const sign = negative && magnitude !== BIG_ZERO ? "-" : "";
  return `${sign}${integerPart}${fractionPart ? `.${fractionPart}` : ""}`;
}

function quantizePercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const clamped = Math.min(MAX_PERCENT, Math.max(0, value));
  return Number(
    scaledIntegerToDecimal(decimalToScaledInteger(clamped, 2), 2),
  );
}

/**
 * Normalisasi persen (0..100) ke maksimal 2 desimal half-up.
 * `null`/`undefined`/string kosong/non-finite memakai `fallback`.
 */
export function normalizePercent(value: unknown, fallback = 0): number {
  const fallbackValue = quantizePercent(
    typeof fallback === "number" ? fallback : 0,
  );
  if (value === null || value === undefined || value === "") return fallbackValue;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? quantizePercent(parsed) : fallbackValue;
}

/**
 * Hitung PPN dari subtotal yang sudah diketahui. `ppnAmount` dibulatkan
 * half-up ke 2 desimal (sen); `grandTotal` dijumlahkan dengan exact decimal
 * scaling 8 desimal agar tidak ada float noise (`0.1 + 0.2`) dan sama dengan
 * view Postgres (`round(subtotal * ppn_rate / 100, 2)`).
 */
export function calculateRabTotalsFromSubtotal(
  subtotal: number,
  config: RabPpnConfig = {},
): RabTotals {
  const safeSubtotal = sanitizeNumber(subtotal);
  const subtotalScaled = decimalToScaledInteger(safeSubtotal, RAB_AMOUNT_SCALE);
  const canonicalSubtotal = scaledAmountToNumber(subtotalScaled);
  const ppnEnabled = config.ppnEnabled === true;
  const ppnRate = normalizePercent(
    config.ppnRate ?? DEFAULT_PPN_RATE,
    DEFAULT_PPN_RATE,
  );

  if (!ppnEnabled || subtotalScaled === BIG_ZERO || ppnRate === 0) {
    return { subtotal: canonicalSubtotal, ppnAmount: 0, grandTotal: canonicalSubtotal };
  }

  const { ppnCents, grandScaled } = applyPpnToScaledSubtotal(
    subtotalScaled,
    ppnRate,
  );

  return {
    subtotal: canonicalSubtotal,
    ppnAmount: Number(scaledIntegerToDecimal(ppnCents, 2)),
    grandTotal: scaledAmountToNumber(grandScaled),
  };
}

function applyPpnToScaledSubtotal(subtotalScaled: bigint, ppnRate: number) {
  const rateBasisPoints = decimalToScaledInteger(ppnRate, 2);
  const ppnCents =
    (subtotalScaled * rateBasisPoints + PPN_DENOMINATOR / BIG_TWO) /
    PPN_DENOMINATOR;
  const grandScaled = subtotalScaled + ppnCents * CENTS_TO_RAB_SCALE;
  return { ppnCents, grandScaled };
}

/**
 * Hitung `subtotal`, `ppnAmount`, dan `grandTotal` RAB dari item + konfigurasi
 * PPN.
 *
 * Subtotal selalu dijumlahkan exact dari produk desimal tiap baris pada skala
 * 12 desimal (BigInt), sehingga `subtotal` sama dengan
 * `calculateRabTotal(items)` dan tidak ada akumulasi galat floating point.
 * Saat PPN aktif, `ppnAmount` dibulatkan half-up ke sen dan `grandTotal`
 * ditambahkan exact — identik dengan view Postgres
 * (`round(subtotal * ppn_rate / 100, 2)`) untuk input pada presisi kolom DB.
 */
export function calculateRabTotals(
  items: Pick<RabWorkItem, "volume" | "unitPrice">[],
  config: RabPpnConfig = {},
): RabTotals {
  const ppnEnabled = config.ppnEnabled === true;
  const ppnRate = normalizePercent(
    config.ppnRate ?? DEFAULT_PPN_RATE,
    DEFAULT_PPN_RATE,
  );

  const subtotalScaled = calculateRabTotalScaled(items);
  const subtotal = scaledAmountToNumber(subtotalScaled);

  if (!ppnEnabled || subtotalScaled === BIG_ZERO || ppnRate === 0) {
    return { subtotal, ppnAmount: 0, grandTotal: subtotal };
  }

  const { ppnCents, grandScaled } = applyPpnToScaledSubtotal(
    subtotalScaled,
    ppnRate,
  );

  return {
    subtotal,
    ppnAmount: Number(scaledIntegerToDecimal(ppnCents, 2)),
    grandTotal: scaledAmountToNumber(grandScaled),
  };
}

/** Number of line items that contain any content. */
export function countFilledItems(items: RabWorkItem[]) {
  return items.filter(
    (item) =>
      typeof item.description === "string" && item.description.trim().length > 0,
  ).length;
}

/**
 * Clamp a numeric input to a safe, non-negative number.
 * `NaN`/`Infinity`/negative values become `0`.
 */
export function sanitizeNumber(value: number) {
  if (!Number.isFinite(value) || value < 0) return 0;
  // Normalize -0 to +0 so amounts and displays never show "-0".
  return value === 0 ? 0 : value;
}

/**
 * Batas aman angka kolom DB RAB (lihat `DB_NUMERIC_BOUNDS`): nilai di bawah
 * batas eksklusif `numeric(18,6)` / `numeric(16,2)` sehingga dapat disimpan
 * tanpa overflow.
 */
export const RAB_VOLUME_MAX = 999_999_999_999.999;
export const RAB_UNIT_PRICE_MAX = 99_999_999_999_999.9;

function quantizeNonNegative(
  value: unknown,
  decimals: number,
  max: number,
): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  const clamped = Math.min(parsed, max);
  const scaled = decimalToScaledInteger(clamped, decimals);
  return Number(scaledIntegerToDecimal(scaled, decimals));
}

/**
 * Normalisasi volume RAB ke `numeric(18,6)`: non-negatif, half-up 6 desimal,
 * dibatasi ke batas atas aman. Menjaga state optimistis identik dengan nilai
 * yang benar-benar disimpan Postgres (tanpa pembulatan diam-diam di server).
 */
export function quantizeRabVolume(value: unknown): number {
  return quantizeNonNegative(value, 6, RAB_VOLUME_MAX);
}

/** Normalisasi harga satuan RAB ke `numeric(16,2)` (non-negatif, half-up). */
export function quantizeRabUnitPrice(value: unknown): number {
  return quantizeNonNegative(value, 2, RAB_UNIT_PRICE_MAX);
}

/**
 * Parse a user-entered numeric string.
 *
 * Accepts Indonesian-style formatting (`1.500`, `2,5`) as well as plain
 * numbers (`1500`, `2.5`). Returns `null` for empty input so callers can
 * distinguish "not filled yet" from a real zero.
 *
 * Rules:
 *  - `,` is always a decimal separator.
 *  - A single `.` followed by 1–2 digits is a decimal separator (`2.5`);
 *    otherwise dots are thousands separators (`1.500` → 1500).
 *  - `dotAsDecimal` untuk volume/koefisien: satu titik selalu desimal, jadi
 *    `0.333333` / `169.423201` / `12.345` tidak berubah menjadi angka ribuan.
 *    Pola ribuan multi-titik (`1.500.000`) tetap dikenali agar nilai tempelan
 *    dari format Indonesia tidak terbaca `1.5`. Titik-titik berikutnya sesudah
 *    titik desimal pertama dibuang (perilaku lama yang dipin `calc-core`:
 *    `1.2.3` → `1.23` dalam mode ini).
 *  - Negative values are rejected (return `null`), including accounting
 *    parentheses (`(500)`), Unicode minus/dash signs, and any `-` sign.
 *  - Scientific notation (`1e3`) is rejected instead of stripping the `e`.
 *  - Indonesian trailing currency dash (`Rp 150.000,-`) is stripped first.
 *  - Lone, repeated, leading, or trailing separators (`"."`, `".."`, `","`,
 *    `",,"`, `"123."`, `".5"`) are rejected, never parsed as `0`.
 *  - Mixed separators: the rightmost one is the decimal mark only when the
 *    integer part before it is a valid thousands grouping
 *    (`1,500.50` / `1.500,50` → `1500.5`); malformed groupings return `null`.
 *    Multiple commas without a dot are likewise rejected (`1,500,500`).
 */
export function parseNumberInput(
  raw: string,
  options: { dotAsDecimal?: boolean } = {},
): number | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;

  // Accounting negatives, Unicode minus/dash signs, and scientific notation
  // must never lose their sign/meaning when junk characters are stripped.
  if (/[()]/.test(trimmed)) return null;
  if (/[\u2212\u2013\u2014]/.test(trimmed)) return null;
  if (/[eE]/.test(trimmed)) return null;

  // Indonesian currency trailing dash: `Rp 150.000,-` / `150.000,-`.
  const withoutTrailingDash = trimmed.replace(/,-\s*$/, "");

  // Keep digits and separators; a minus survives only to be rejected below.
  const cleaned = withoutTrailingDash.replace(/[^\d.,-]/g, "");
  if (cleaned === "" || cleaned.includes("-")) return null;
  if (!/\d/.test(cleaned)) return null;
  if (/^[.,]/.test(cleaned) || /[.,]$/.test(cleaned)) return null;
  if (cleaned.includes("..") || cleaned.includes(",,")) return null;

  let normalized: string;

  const hasComma = cleaned.includes(",");
  const hasDot = cleaned.includes(".");

  if (hasComma && hasDot) {
    // Mixed separators: the rightmost separator is the decimal mark, but
    // only if everything before it is a valid thousands grouping with the
    // other separator (`^\d{1,3}(?:<sep>\d{3})+$`, first group `0` alone).
    const decimalPos = Math.max(cleaned.lastIndexOf(","), cleaned.lastIndexOf("."));
    const decimalSep = cleaned[decimalPos];
    const thousandsSep = decimalSep === "," ? "." : ",";
    const intPart = cleaned.slice(0, decimalPos);
    const fracPart = cleaned.slice(decimalPos + 1);
    if (!/^\d+$/.test(fracPart)) return null;
    const groups = intPart.split(thousandsSep);
    const validGrouping =
      groups.length >= 2 &&
      /^(?:0|[1-9]\d{0,2})$/.test(groups[0]) &&
      groups.slice(1).every((group) => /^\d{3}$/.test(group));
    if (!validGrouping) return null;
    normalized = `${groups.join("")}.${fracPart}`;
  } else if (hasComma) {
    // Comma alone is the decimal mark; more than one comma is malformed.
    if ((cleaned.match(/,/g) ?? []).length !== 1) return null;
    normalized = cleaned.replace(",", ".");
  } else if (options.dotAsDecimal) {
    // Besaran (volume/koefisien): pola ribuan multi-titik Indonesia
    // (`1.500.000`) dibaca sebagai ribuan, bukan `1.5`. Satu titik tetap
    // desimal agar `12.345` / `0.333333` tidak berubah menjadi ribuan.
    if (/^[1-9]\d{0,2}(\.\d{3}){2,}$/.test(cleaned)) {
      normalized = cleaned.replace(/\./g, "");
    } else {
      const first = cleaned.indexOf(".");
      normalized =
        first === -1
          ? cleaned
          : `${cleaned.slice(0, first)}.${cleaned.slice(first + 1).replace(/\./g, "")}`;
    }
  } else {
    const dotCount = (cleaned.match(/\./g) ?? []).length;
    const looksDecimal = dotCount === 1 && /\.\d{1,2}$/.test(cleaned);
    normalized = looksDecimal ? cleaned : cleaned.replace(/\./g, "");
  }

  const value = Number(normalized);
  if (!Number.isFinite(value) || value < 0) return null;
  return value;
}

const numberInputFormatter = new Intl.NumberFormat("id-ID", {
  maximumFractionDigits: 2,
});

/** Format a number the way Indonesian users write it: `1.500`, `2,5`. */
export function formatNumberInput(value: number) {
  if (!Number.isFinite(value)) return "";
  const formatted = numberInputFormatter.format(value);
  // Negative values that round to zero (including -0) display as "0".
  return formatted === "-0" ? "0" : formatted;
}
