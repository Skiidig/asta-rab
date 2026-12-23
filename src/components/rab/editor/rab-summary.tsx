"use client";

import { useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { toErrorMessage } from "@/lib/errors";
import {
  formatIDRMoney,
  formatPercent,
  formatPercentLabel,
} from "@/lib/format";
import {
  calculateRabTotalsFromSubtotal,
  DEFAULT_PPN_RATE,
  normalizePercent,
  type RabTotals,
} from "@/lib/rab-calc";
import {
  summarizeDisplayRows,
  summarizeGroups,
  type DisplayRow,
} from "@/lib/rab-hierarchy";
import { cn } from "@/lib/utils";
import type { RabWorkItem } from "@/types";

const PERCENT_INPUT_PATTERN = /^\d+(?:[.,]\d{1,2})?$/;

/** Parse persen 0..100 (maks. 2 desimal); `null` bila tidak valid. */
function parsePercentInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!PERCENT_INPUT_PATTERN.test(trimmed)) return null;
  const value = Number(trimmed.replace(",", "."));
  if (!Number.isFinite(value) || value < 0 || value > 100) return null;
  return value;
}

/**
 * Rekap anggaran per GROUP utama.
 *
 * Satu-satunya ringkasan dokumen di halaman editor: tabel per kelompok dengan
 * baris Total, sehingga tidak ada kartu ringkasan ganda. Angka dihitung dari
 * item (lewat `summarizeGroups` → `buildDisplayRows`), bukan dari subtotal
 * tersimpan, jadi tidak ada penghitungan dua kali dan langsung mengikuti edit.
 */
export function RabSummary({
  items,
  displayRows,
  total,
  totals,
  ppnEnabled,
  ppnRate,
  onPpnChange,
  className,
}: {
  items: RabWorkItem[];
  /** Baris tampilan terkomputasi bersama agar tidak membangun hierarki ganda. */
  displayRows?: DisplayRow[];
  /** Subtotal pra-PPN dari `calculateRabTotal` (sumber yang sama dengan tabel). */
  total: number;
  /** Total exact terkomputasi (skala 12 desimal) agar PPN tidak dihitung ulang dari
   * subtotal `number` yang sudah dibulatkan. */
  totals?: RabTotals;
  /** true bila PPN diterapkan pada dokumen; absen berarti nonaktif. */
  ppnEnabled?: boolean;
  /** Tarif PPN 0..100; absen berarti default 11%. */
  ppnRate?: number;
  /** Bila diisi, tampilkan kontrol PPN inline dan simpan lewat callback ini. */
  onPpnChange?: (config: {
    ppnEnabled: boolean;
    ppnRate: number;
  }) => Promise<void>;
  className?: string;
}) {
  const summary = useMemo(
    () => (displayRows ? summarizeDisplayRows(displayRows) : summarizeGroups(items)),
    [displayRows, items],
  );
  const ppnActive = ppnEnabled === true;
  const subtotal = (ppnActive && totals ? totals.subtotal : total) || 0;
  const ppnTotals = useMemo(
    () =>
      ppnActive
        ? (totals ??
          calculateRabTotalsFromSubtotal(subtotal, { ppnEnabled: true, ppnRate }))
        : null,
    [ppnActive, totals, subtotal, ppnRate],
  );
  const ppnRateLabel = formatPercentLabel(
    normalizePercent(ppnRate ?? DEFAULT_PPN_RATE, DEFAULT_PPN_RATE),
  );
  const ppnEnabledProp = ppnEnabled === true;
  const ppnRateProp = normalizePercent(
    ppnRate ?? DEFAULT_PPN_RATE,
    DEFAULT_PPN_RATE,
  );
  const [ppnEnabledInput, setPpnEnabledInput] = useState(ppnEnabledProp);
  const [ppnRateInput, setPpnRateInput] = useState(String(ppnRateProp));
  const [ppnConfigProps, setPpnConfigProps] = useState({
    enabled: ppnEnabledProp,
    rate: ppnRateProp,
  });
  const [ppnError, setPpnError] = useState<string | null>(null);
  const [ppnSaving, setPpnSaving] = useState(false);

  // Sesuaikan draf inline ketika dokumen aktif berganti atau server
  // mengembalikan konfigurasi PPN terbaru. Dependensi hanya properti PPN
  // (bukan `items`) agar draf pengguna tidak tertimpa saat item lain berubah.
  if (
    ppnConfigProps.enabled !== ppnEnabledProp ||
    ppnConfigProps.rate !== ppnRateProp
  ) {
    setPpnConfigProps({ enabled: ppnEnabledProp, rate: ppnRateProp });
    setPpnEnabledInput(ppnEnabledProp);
    setPpnRateInput(String(ppnRateProp));
    setPpnError(null);
  }

  const percentageOf = (amount: number) =>
    subtotal > 0 ? (amount / subtotal) * 100 : 0;

  async function handlePpnSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!onPpnChange || ppnSaving) return;

    const parsedRate = parsePercentInput(ppnRateInput);
    if (ppnEnabledInput && parsedRate === null) {
      setPpnError(
        "Tarif PPN harus berupa angka 0–100 dengan maksimal 2 desimal.",
      );
      return;
    }
    const normalizedRate = normalizePercent(
      parsedRate ?? ppnRate ?? DEFAULT_PPN_RATE,
      DEFAULT_PPN_RATE,
    );

    setPpnSaving(true);
    setPpnError(null);
    try {
      await onPpnChange({
        ppnEnabled: ppnEnabledInput,
        ppnRate: normalizedRate,
      });
    } catch (caught) {
      setPpnError(
        toErrorMessage(caught, "Gagal menyimpan pengaturan PPN."),
      );
    } finally {
      setPpnSaving(false);
    }
  }

  return (
    <section
      aria-labelledby="rab-recap-heading"
      className={cn(
        "overflow-hidden rounded-xl border border-border bg-surface shadow-card",
        className,
      )}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-border bg-background/40 px-4 py-3">
        <h3
          id="rab-recap-heading"
          className="text-[13px] font-semibold tracking-tight text-foreground"
        >
          Rekap Anggaran per Kelompok
        </h3>
        <p className="text-xs text-muted-foreground tabular-nums">
          {summary.rows.length} kelompok · {summary.itemCount} item pekerjaan
        </p>
      </div>

      <div className="hidden md:block">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[540px] border-collapse text-sm">
            <caption className="sr-only">
              Nilai anggaran tiap kelompok pekerjaan dan persentasenya terhadap
              subtotal (pra-PPN)
            </caption>
          <thead>
            <tr className="border-b border-border text-xs text-muted-foreground">
              <th scope="col" className="px-4 py-2 text-left font-medium">
                Kelompok Pekerjaan
              </th>
              <th scope="col" className="w-20 px-4 py-2 text-right font-medium">
                Item
              </th>
              <th scope="col" className="w-44 px-4 py-2 text-right font-medium">
                Nilai Anggaran
              </th>
              <th scope="col" className="w-24 px-4 py-2 text-right font-medium">
                %
              </th>
            </tr>
          </thead>
          <tbody>
            {summary.rows.length === 0 ? (
              <tr>
                <td
                  colSpan={4}
                  className="px-4 py-3 text-[13px] text-muted-foreground"
                >
                  Belum ada pekerjaan pada dokumen ini.
                </td>
              </tr>
            ) : (
              summary.rows.map((row) => (
                <tr key={row.key} className="border-b border-border/70 last:border-0">
                  <td className="max-w-[320px] px-4 py-2 text-[13px] break-words text-foreground">
                    {row.label}
                  </td>
                  <td className="px-4 py-2 text-right text-[13px] text-muted-foreground tabular-nums">
                    {row.itemCount}
                  </td>
                  <td className="px-4 py-2 text-right text-[13px] whitespace-nowrap text-foreground tabular-nums">
                    {formatIDRMoney(row.amount)}
                  </td>
                  <td className="px-4 py-2 text-right text-[13px] whitespace-nowrap text-muted-foreground tabular-nums">
                    {formatPercent(percentageOf(row.amount))}
                  </td>
                </tr>
              ))
            )}
          </tbody>
          <tfoot>
            {ppnActive && ppnTotals ? (
              <>
                <tr className="border-t border-border bg-primary-soft/40">
                  <td className="px-4 py-2.5 text-sm font-medium text-foreground">
                    Subtotal
                  </td>
                  <td className="px-4 py-2.5 text-right text-sm font-medium text-muted-foreground tabular-nums" />
                  <td className="px-4 py-2.5 text-right text-sm font-semibold whitespace-nowrap text-foreground tabular-nums">
                    {formatIDRMoney(ppnTotals.subtotal)}
                  </td>
                  <td className="px-4 py-2.5 text-right text-sm font-medium whitespace-nowrap text-muted-foreground tabular-nums">
                    {formatPercent(subtotal > 0 ? 100 : 0)}
                  </td>
                </tr>
                <tr className="border-t border-border/70 bg-primary-soft/40">
                  <td className="px-4 py-2.5 text-sm font-medium text-foreground">
                    PPN ({ppnRateLabel})
                  </td>
                  <td className="px-4 py-2.5 text-right text-sm font-medium text-muted-foreground tabular-nums" />
                  <td className="px-4 py-2.5 text-right text-sm font-semibold whitespace-nowrap text-foreground tabular-nums">
                    {formatIDRMoney(ppnTotals.ppnAmount)}
                  </td>
                  <td className="px-4 py-2.5 text-right text-sm font-medium whitespace-nowrap text-muted-foreground tabular-nums">
                    {formatPercent(
                      subtotal > 0
                        ? (ppnTotals.ppnAmount / subtotal) * 100
                        : 0,
                    )}
                  </td>
                </tr>
                <tr className="border-t border-border bg-primary-soft/60">
                  <td className="px-4 py-3 text-sm font-semibold text-foreground">
                    Grand Total
                  </td>
                  <td className="px-4 py-3 text-right text-sm font-semibold text-foreground tabular-nums">
                    {summary.itemCount}
                  </td>
                  <td className="px-4 py-3 text-right text-sm font-semibold whitespace-nowrap text-primary tabular-nums">
                    {formatIDRMoney(ppnTotals.grandTotal)}
                  </td>
                  <td className="px-4 py-3 text-right text-sm font-semibold whitespace-nowrap text-foreground tabular-nums">
                    {formatPercent(
                      subtotal > 0
                        ? (ppnTotals.grandTotal / subtotal) * 100
                        : 0,
                    )}
                  </td>
                </tr>
              </>
            ) : (
              <tr className="border-t border-border bg-primary-soft/60">
                <td className="px-4 py-3 text-sm font-semibold text-foreground">
                  Total
                </td>
                <td className="px-4 py-3 text-right text-sm font-semibold text-foreground tabular-nums">
                  {summary.itemCount}
                </td>
                <td className="px-4 py-3 text-right text-sm font-semibold whitespace-nowrap text-primary tabular-nums">
                  {formatIDRMoney(subtotal)}
                </td>
                <td className="px-4 py-3 text-right text-sm font-semibold whitespace-nowrap text-foreground tabular-nums">
                  {formatPercent(subtotal > 0 ? 100 : 0)}
                </td>
              </tr>
            )}
          </tfoot>
        </table>
        </div>
      </div>

      {/* Mobile: kartu ringkasan agar nominal, PPN, dan Grand Total selalu terlihat */}
      <div className="md:hidden">
        {summary.rows.length === 0 ? (
          <p className="px-4 py-3 text-[13px] text-muted-foreground">
            Belum ada pekerjaan pada dokumen ini.
          </p>
        ) : (
          <ul className="divide-y divide-border">
            {summary.rows.map((row) => (
              <li key={row.key} className="px-4 py-2.5">
                <div className="flex items-start justify-between gap-3">
                  <span className="min-w-0 text-[13px] break-words text-foreground">
                    {row.label}
                  </span>
                  <span className="shrink-0 text-right text-[13px] font-medium whitespace-nowrap tabular-nums text-foreground">
                    {formatIDRMoney(row.amount)}
                  </span>
                </div>
                <div className="mt-0.5 flex items-center justify-between gap-3 text-xs text-muted-foreground tabular-nums">
                  <span>{row.itemCount} item</span>
                  <span>{formatPercent(percentageOf(row.amount))}</span>
                </div>
              </li>
            ))}
          </ul>
        )}
        <dl className="space-y-1.5 border-t border-border bg-primary-soft/40 px-4 py-3 text-sm">
          {ppnActive && ppnTotals ? (
            <>
              <div className="flex items-baseline justify-between gap-3">
                <dt className="font-medium text-foreground">Subtotal</dt>
                <dd className="font-semibold whitespace-nowrap tabular-nums text-foreground">
                  {formatIDRMoney(ppnTotals.subtotal)}
                </dd>
              </div>
              <div className="flex items-baseline justify-between gap-3">
                <dt className="font-medium text-foreground">
                  PPN ({ppnRateLabel})
                </dt>
                <dd className="font-semibold whitespace-nowrap tabular-nums text-foreground">
                  {formatIDRMoney(ppnTotals.ppnAmount)}
                </dd>
              </div>
              <div className="flex items-baseline justify-between gap-3 border-t border-border pt-2">
                <dt className="text-sm font-semibold text-foreground">
                  Grand Total
                </dt>
                <dd className="text-[15px] font-semibold whitespace-nowrap tabular-nums text-primary">
                  {formatIDRMoney(ppnTotals.grandTotal)}
                </dd>
              </div>
            </>
          ) : (
            <div className="flex items-baseline justify-between gap-3">
              <dt className="font-semibold text-foreground">Total</dt>
              <dd className="text-[15px] font-semibold whitespace-nowrap tabular-nums text-primary">
                {formatIDRMoney(subtotal)}
              </dd>
            </div>
          )}
        </dl>
      </div>

      {onPpnChange ? (
        <form
          onSubmit={handlePpnSubmit}
          className="border-t border-border bg-background/40 px-4 py-3"
        >
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <label
              htmlFor="summary-ppn-enabled"
              className="flex items-center gap-2 text-[13px] font-medium text-foreground"
            >
              <input
                id="summary-ppn-enabled"
                type="checkbox"
                checked={ppnEnabledInput}
                onChange={(event) => {
                  setPpnEnabledInput(event.target.checked);
                  setPpnError(null);
                }}
                disabled={ppnSaving}
                className="size-4 rounded border-border accent-primary outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:cursor-not-allowed disabled:opacity-50"
              />
              Aktifkan PPN
            </label>
            <div className="flex items-center gap-2">
              <label
                htmlFor="summary-ppn-rate"
                className="text-[13px] text-muted-foreground"
              >
                Tarif PPN (%)
              </label>
              <Input
                id="summary-ppn-rate"
                inputMode="decimal"
                value={ppnRateInput}
                onChange={(event) => {
                  setPpnRateInput(event.target.value);
                  setPpnError(null);
                }}
                autoComplete="off"
                aria-invalid={ppnError ? true : undefined}
                aria-describedby={ppnError ? "summary-ppn-error" : undefined}
                disabled={ppnSaving || !ppnEnabledInput}
                className="h-8 w-20 text-right tabular-nums"
              />
            </div>
            <Button type="submit" size="sm" disabled={ppnSaving}>
              {ppnSaving ? "Menyimpan…" : "Simpan PPN"}
            </Button>
            {ppnError ? (
              <p
                id="summary-ppn-error"
                role="alert"
                className="w-full text-[13px] text-danger"
              >
                {ppnError}
              </p>
            ) : null}
          </div>
        </form>
      ) : null}
    </section>
  );
}
