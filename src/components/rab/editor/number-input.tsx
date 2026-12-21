"use client";

import { useState } from "react";

import { formatNumberInput, parseNumberInput } from "@/lib/rab-calc";
import {
  formatNumberForEditing,
  formatQuantityForEditingComma,
} from "@/lib/volume-format";
import { cn } from "@/lib/utils";

/**
 * Numeric text input for RAB quantities and prices.
 *
 * Keeps the user's raw text while editing (so "2," and "1.500" behave
 * naturally) and reports a plain number to the parent. Empty input reports
 * `null`. Negative values are rejected outright.
 *
 * Ada dua mode tampilan:
 * - tidak fokus: memakai `formatDisplay` (default 2 desimal; volume memakai
 *   formatter yang konsisten dengan jumlah harga);
 * - fokus: memakai `formatEditing` (nilai penuh tanpa artefak floating point,
 *   besaran memakai koma desimal tanpa pemisah ribuan), supaya pengguna tidak
 *   mengedit angka yang sudah dibulatkan.
 *
 * Fokus lalu blur tanpa perubahan tidak memanggil `onChange`, sehingga tidak
 * ada penyimpanan maupun perubahan total. Prop `disabled` menonaktifkan input
 * dan mengembalikan tampilan ke `formatDisplay`.
 */
export function NumberInput({
  value,
  onChange,
  ariaLabel,
  allowDecimal = true,
  className,
  id,
  placeholder = "0",
  formatDisplay,
  formatEditing,
  dotAsDecimal = false,
  disabled = false,
}: {
  value: number;
  onChange: (value: number | null) => void;
  ariaLabel: string;
  allowDecimal?: boolean;
  className?: string;
  id?: string;
  placeholder?: string;
  /** Nonaktifkan interaksi dan mode edit angka. */
  disabled?: boolean;
  /** Format angka saat tidak fokus. Default: 2 desimal. */
  formatDisplay?: (value: number) => string;
  /** Format angka saat fokus. Default: nilai asli tanpa pembulatan. */
  formatEditing?: (value: number) => string;
  /** Untuk volume/koefisien: titik selalu dianggap desimal. */
  dotAsDecimal?: boolean;
}) {
  // `null` means "not editing" — display the formatted value.
  const [draft, setDraft] = useState<string | null>(null);

  const formatValue = formatDisplay ?? formatNumberInput;
  const formatEdit =
    formatEditing ??
    (dotAsDecimal ? formatQuantityForEditingComma : formatNumberForEditing);

  const display =
    disabled
      ? value === 0
        ? ""
        : formatValue(value)
      : (draft ?? (value === 0 ? "" : formatValue(value)));

  const isInvalidDraft =
    !disabled &&
    draft !== null &&
    draft.trim() !== "" &&
    parseNumberInput(draft, { dotAsDecimal }) === null;

  function handleFocus() {
    if (disabled || draft !== null) return;
    setDraft(value === 0 ? "" : formatEdit(value));
  }

  function handleChange(raw: string) {
    if (disabled) return;
    // Keep digits, separators, and a leading minus so pasting "Rp 1.000"
    // still works and negative input ("-5") stays visible for validation.
    const withoutSign = raw.replace(/[^\d.,-]/g, "");
    const negative = withoutSign.startsWith("-");
    const unsigned = negative
      ? withoutSign.slice(1).replace(/-/g, "")
      : withoutSign.replace(/-/g, "");
    const cleaned = negative ? `-${unsigned}` : unsigned;
    if (!allowDecimal && cleaned.includes(",")) return;

    setDraft(cleaned);

    const parsed = parseNumberInput(cleaned, { dotAsDecimal });

    if (cleaned === "") {
      // Hanya bidang yang benar-benar dikosongkan yang dianggap kosong.
      if (raw.trim() === "" && value !== 0) onChange(null);
      return;
    }

    // Draft non-kosong yang tidak valid (mis. "-", "-5", "1.2.3") ditolak
    // tanpa memanggil onChange(null) supaya nilai tersimpan tidak menjadi 0.
    if (parsed === null) return;
    // Nilai yang sama tidak perlu memicu penyimpanan (mis. mengetik ulang
    // angka yang identik dengan nilai tersimpan).
    if (parsed === value) return;
    onChange(parsed);
  }

  function handleBlur() {
    // Tanpa perubahan, tidak ada `onChange` — hanya kembali ke mode tampilan.
    setDraft(null);
  }

  return (
    <input
      id={id}
      type="text"
      inputMode={allowDecimal ? "decimal" : "numeric"}
      autoComplete="off"
      aria-label={ariaLabel}
      aria-invalid={isInvalidDraft || undefined}
      placeholder={placeholder}
      value={display}
      onFocus={handleFocus}
      onChange={(event) => handleChange(event.target.value)}
      onBlur={handleBlur}
      disabled={disabled}
      className={cn(
        "h-9 w-full rounded-md border border-transparent bg-transparent px-2 text-right text-[13px] text-foreground tabular-nums outline-none transition-colors",
        "hover:border-border focus-visible:border-primary focus-visible:bg-surface focus-visible:ring-2 focus-visible:ring-primary/20",
        "aria-invalid:border-danger aria-invalid:ring-2 aria-invalid:ring-danger/20",
        "placeholder:text-muted-foreground",
        "disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:border-transparent",
        className,
      )}
    />
  );
}
