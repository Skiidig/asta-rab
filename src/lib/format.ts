/**
 * Formatting helpers for Indonesian Rupiah and dates.
 *
 * The app is Indonesia-first, so formatting is fixed to the `id-ID` locale
 * and the Asia/Jakarta timezone. When a real backend arrives, these helpers
 * are the single place to adjust.
 */

const idrCurrency = new Intl.NumberFormat("id-ID", {
  style: "currency",
  currency: "IDR",
  minimumFractionDigits: 0,
  maximumFractionDigits: 0,
});

const shortDate = new Intl.DateTimeFormat("id-ID", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "Asia/Jakarta",
});

/** `Rp 1.250.000.000` */
export function formatIDR(value: number) {
  const safe = Number.isFinite(value) ? value : 0;
  return idrCurrency.format(safe).replace(/\u00A0/g, " ");
}

const idrCurrencyPrecise = new Intl.NumberFormat("id-ID", {
  style: "currency",
  currency: "IDR",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

/**
 * `Rp 3.694.397.805,92` — selalu dua desimal.
 *
 * Dipakai saat nilai pecahan harus terlihat apa adanya (mis. total preview
 * import), karena `formatIDR` membulatkan ke rupiah penuh.
 */
export function formatIDRPrecise(value: number) {
  const safe = Number.isFinite(value) ? value : 0;
  return idrCurrencyPrecise.format(safe).replace(/\u00A0/g, " ");
}

/**
 * Rupiah adaptif: dua desimal hanya bila nilainya memang pecahan.
 *
 * `Rp 3.694.397.805,92` untuk total berdesimal, `Rp 150.000` untuk nilai bulat.
 * Dipakai di editor agar presisi nilai asli tidak hilang.
 */
export function formatIDRMoney(value: number) {
  const formatted = formatIDRPrecise(value);
  return formatted.endsWith(",00") ? formatted.slice(0, -3) : formatted;
}

const percentFormatter = new Intl.NumberFormat("id-ID", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

/** `43,75%` — dua desimal, dibulatkan hanya untuk tampilan. */
export function formatPercent(value: number) {
  const safe = Number.isFinite(value) ? value : 0;
  return `${percentFormatter.format(safe)}%`;
}

const tariffPercentFormatter = new Intl.NumberFormat("id-ID", {
  maximumFractionDigits: 2,
});

/**
 * Label tarif persen ringkas dan konsisten untuk UI, Excel, dan PDF:
 * `11` → `"11%"`, `11.5` → `"11,5%"` (locale id-ID, tanpa nol menggantung).
 * Nilai non-finite/negatif/>100 dinormalisasi ke rentang 0..100.
 */
export function formatPercentLabel(rate: number) {
  const safe = Number.isFinite(rate)
    ? Math.min(100, Math.max(0, rate))
    : 0;
  return `${tariffPercentFormatter.format(safe)}%`;
}

/** `14 Nov 2026` — corrupt/empty input renders `—` instead of throwing. */
export function formatDate(value: string | Date) {
  if (typeof value === "string" && value.trim() === "") return "—";
  const date = typeof value === "string" ? new Date(value) : value;
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) return "—";
  try {
    return shortDate.format(date);
  } catch {
    return "—";
  }
}

/**
 * `2026-11-14` — today's date in the browser's local time zone.
 *
 * `Date#toISOString()` would return the UTC date, which is a day behind between
 * 00:00 and the UTC offset (WIB is UTC+7, WITA UTC+8), so form defaults must not
 * use it.
 */
export function todayLocalISO(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** `Astaworks Nusantara` → `AN` */
export function getInitials(name: string) {  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("");
}
