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
 * Invalid input (NaN, negative, Infinity) is treated as zero.
 */
export function calculateItemAmount(item: Pick<RabWorkItem, "volume" | "unitPrice">) {
  const volume = sanitizeNumber(item.volume);
  const unitPrice = sanitizeNumber(item.unitPrice);
  return volume * unitPrice;
}

/** Sum of all line-item amounts — the document's total RAB. */
export function calculateRabTotal(items: Pick<RabWorkItem, "volume" | "unitPrice">[]) {
  return items.reduce((total, item) => total + calculateItemAmount(item), 0);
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
