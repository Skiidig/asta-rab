import type {
  Alignment,
  Borders,
  Cell,
  Fill,
  Font,
  Workbook,
  Worksheet,
} from "exceljs";

import {
  calculateItemAmount,
  calculateRabTotal,
  calculateRabTotals,
  DEFAULT_PPN_RATE,
  normalizePercent,
  sanitizeNumber,
} from "./rab-calc";
import { formatDate, formatPercentLabel } from "./format";
import {
  companyContactLine,
  companyProfile,
  type CompanyProfile,
} from "./profile";
import {
  buildDisplayRows,
  hierarchyIndent,
  summarizeGroups,
  type GroupSummary,
} from "./rab-hierarchy";
import { slugifyFileName } from "./supabase/shared";
import type { RabDocumentDetail, RabWorkItem } from "../types";

/**
 * Ekspor RAB ke Excel (.xlsx) memakai ExcelJS yang dimuat dinamis.
 *
 * Struktur baris memakai `buildDisplayRows()` — sumber yang sama dengan editor
 * dan PDF — sehingga heading kelompok, urutan item, dan cakupan subtotal selalu
 * konsisten. Nilai volume, harga, jumlah, subtotal, dan grand total ditulis
 * sebagai angka dengan formula Excel agar hasil saat dibuka persis sama dengan
 * total aplikasi dan tidak ada risiko subtotal bertingkat terhitung dua kali.
 */

const SHEET_NAME = "RAB";
const RECAP_SHEET_NAME = "Rekapitulasi";

const COLOR = {
  navy: "FF21375C",
  navySoft: "FFDEE7F3",
  light: "FFF1F5F9",
  lighter: "FFF7FAFC",
  border: "FFCBD5E1",
  text: "FF1E293B",
  muted: "FF64748B",
  white: "FFFFFFFF",
};

const BORDER_SIDE = {
  style: "thin" as const,
  color: { argb: COLOR.border },
};

const BORDER_THIN: Partial<Borders> = {
  top: BORDER_SIDE,
  bottom: BORDER_SIDE,
  left: BORDER_SIDE,
  right: BORDER_SIDE,
};

function solidFill(argb: string): Fill {
  return { type: "pattern", pattern: "solid", fgColor: { argb } };
}

// Format uang bilangan bulat vs pecahan: menghindari koma desimal menggantung
// pada integer (format `#,##0.##` menampilkan pemisah desimal tanpa digit).
const MONEY_FORMAT_INTEGER = "#,##0";
const MONEY_FORMAT_DECIMAL = "#,##0.00";
const VOLUME_FORMAT_INTEGER = "#,##0";
const VOLUME_FORMAT_DECIMAL = "#,##0.######";

function moneyFormatFor(value: number) {
  return Number.isInteger(value) ? MONEY_FORMAT_INTEGER : MONEY_FORMAT_DECIMAL;
}

function volumeFormatFor(value: number) {
  return Number.isInteger(value) ? VOLUME_FORMAT_INTEGER : VOLUME_FORMAT_DECIMAL;
}

const MAX_SUM_ARGUMENTS = 250;

/**
 * Formula SUM yang aman untuk banyak rentang: Excel membatasi 255 argumen
 * per fungsi, jadi argumen dipecah menjadi beberapa SUM yang dijumlahkan.
 */
export function buildExcelSumFormula(ranges: string): string | null {
  const args = ranges.split(",").filter(Boolean);
  if (args.length === 0) return null;

  const chunks: string[] = [];
  for (let index = 0; index < args.length; index += MAX_SUM_ARGUMENTS) {
    chunks.push(`SUM(${args.slice(index, index + MAX_SUM_ARGUMENTS).join(",")})`);
  }
  return chunks.join("+");
}

const COLUMNS = [
  { wch: 6 },
  { wch: 52 },
  { wch: 12 },
  { wch: 13 },
  { wch: 18 },
  { wch: 20 },
];

const FORMULA_TRIGGER = /^[\s]*[=+\-@|%\t\r]/;

/**
 * Netralkan pemicu rumus spreadsheet (CWE-1236) pada sel teks bebas agar
 * nilai yang diawali `=`, `+`, `-`, `@`, `|`, `%`, tab, atau CR tidak
 * dievaluasi sebagai rumus saat berkas dibuka ulang atau dikonversi ke CSV.
 */
export function sanitizeExcelText(value: string): string {
  if (!value) return value;
  return FORMULA_TRIGGER.test(value) ? `'${value}` : value;
}

/** `RAB_Renovasi_Rumah_2026.xlsx` */
export function rabExcelFileName(detail: RabDocumentDetail): string {
  const source = detail.projectName || detail.title || "RAB";
  // Truncation on a separator boundary can leave a dangling "_" in the slug.
  const slug = slugifyFileName(source, "Dokumen", 60).replace(/_+$/, "") || "Dokumen";

  // A non-empty garbage `date` must not shadow a valid `createdAt` year.
  const dateYear = (detail.date || "").slice(0, 4);
  const createdYear = (detail.createdAt || "").slice(0, 4);
  const yearPart = /^\d{4}$/.test(dateYear)
    ? dateYear
    : /^\d{4}$/.test(createdYear)
      ? createdYear
      : String(new Date().getFullYear());

  return `RAB_${slug}_${yearPart}.xlsx`;
}

export type ExcelJsModule = typeof import("exceljs");

/**
 * Muat ExcelJS secara dinamis agar tidak membebani bundle awal. Modul CJS
 * dapat datang sebagai `.default` atau namespace langsung tergantung bundler.
 */
export async function loadExcelJs(): Promise<ExcelJsModule> {
  const loaded = await import("exceljs");
  const candidate = (loaded as unknown as { default?: ExcelJsModule }).default;
  if (candidate && typeof candidate.Workbook === "function") return candidate;
  return loaded as unknown as ExcelJsModule;
}

/** Normalisasi Buffer/ArrayBuffer hasil `writeBuffer()` menjadi ArrayBuffer. */
export function excelBufferToArrayBuffer(
  output: ArrayBuffer | ArrayBufferView,
): ArrayBuffer {
  if (output instanceof ArrayBuffer) return output;
  if (ArrayBuffer.isView(output)) {
    const copy = new Uint8Array(output.byteLength);
    copy.set(new Uint8Array(output.buffer, output.byteOffset, output.byteLength));
    return copy.buffer as ArrayBuffer;
  }
  throw new TypeError("Keluaran buffer Excel tidak dikenali.");
}

export interface ExcelCellStyle {
  font?: Partial<Font>;
  fill?: Fill;
  border?: Partial<Borders>;
  alignment?: Partial<Alignment>;
}

export function styleExcelCell(cell: Cell, style: ExcelCellStyle) {
  if (style.font) cell.font = style.font;
  if (style.fill) cell.fill = style.fill;
  if (style.border) cell.border = style.border;
  if (style.alignment) cell.alignment = style.alignment;
}

/**
 * Rentang sel F yang hanya berisi baris item (dipadatkan bila berurutan).
 *
 * Dipakai agar subtotal/total hanya menjumlahkan item pada cakupannya — tidak
 * pernah menjumlahkan baris subtotal lain, sehingga tidak ada penghitungan dua
 * kali.
 */
function itemRanges(rows: number[]): string {
  if (rows.length === 0) return "";
  const parts: string[] = [];
  let start = rows[0];
  let previous = rows[0];

  for (let index = 1; index < rows.length; index += 1) {
    if (rows[index] === previous + 1) {
      previous = rows[index];
      continue;
    }
    parts.push(start === previous ? `F${start}` : `F${start}:F${previous}`);
    start = rows[index];
    previous = rows[index];
  }
  parts.push(start === previous ? `F${start}` : `F${start}:F${previous}`);

  return parts.join(",");
}

type TableRow =
  | { kind: "heading"; level: 0 | 1 | 2; label: string }
  | { kind: "item"; number: number; item: RabWorkItem }
  | { kind: "subtotal"; level: 0 | 1 | 2; label: string; amount: number }
  | { kind: "subtotal_total"; label: string; amount: number }
  | { kind: "ppn"; label: string; amount: number; rate: number }
  | { kind: "grand_total"; label: string; amount: number };

interface RecapSummaryConfig {
  /** Baris GRAND TOTAL pada sheet RAB. */
  grandTotalRow: number;
  /** Baris SUBTOTAL pada sheet RAB (hanya saat PPN aktif). */
  subtotalRow: number | null;
  /** Baris PPN pada sheet RAB (hanya saat PPN aktif). */
  ppnRow: number | null;
  ppnEnabled: boolean;
  rate: number;
  subtotal: number;
  ppnAmount: number;
  grandTotal: number;
}

export interface RabExcelHeaderLayout {
  /** Baris kop sampai header tabel (belum termasuk data). */
  rows: unknown[][];
  titleRow: number;
  nameRow: number | null;
  contactRow: number | null;
  projectRow: number;
  clientRow: number;
  locationRow: number;
  /** Baris header tabel (1-based). */
  headerRow: number;
  /** Baris pertama data setelah header tabel. */
  firstTableRow: number;
}

/**
 * Susun kop Excel dari identitas yang benar-benar diisi pengguna.
 *
 * Baris nama/kontak yang kosong tidak ditulis sama sekali sehingga tidak ada
 * baris kosong atau pemisah `·` menggantung. Posisi header tabel dihitung dari
 * jumlah baris aktual agar style, merge, freeze pane, dan formula tetap tepat.
 */
export function buildRabExcelHeader(
  detail: RabDocumentDetail,
  profile: CompanyProfile,
): RabExcelHeaderLayout {
  const name = sanitizeExcelText(profile.name.trim());
  const contact = sanitizeExcelText(companyContactLine(profile));
  const rows: unknown[][] = [["RENCANA ANGGARAN BIAYA"]];

  const nameRow = name ? rows.push([name]) : null;
  const contactRow = contact ? rows.push([contact]) : null;
  rows.push([]);
  const projectRow = rows.push([
    "Proyek",
    sanitizeExcelText(detail.projectName),
    "",
    "No. Dokumen",
    sanitizeExcelText(detail.number),
  ]);
  const clientRow = rows.push([
    "Klien",
    sanitizeExcelText(detail.client || "—"),
    "",
    "Tanggal",
    sanitizeExcelText(formatDate(detail.date || detail.createdAt)),
  ]);
  const locationRow = rows.push(["Lokasi", sanitizeExcelText(detail.location || "—")]);
  rows.push([]);
  rows.push([
    "No",
    "Uraian Pekerjaan",
    "Volume",
    "Satuan",
    "Harga Satuan (Rp)",
    "Jumlah Harga (Rp)",
  ]);

  return {
    rows,
    titleRow: 1,
    nameRow,
    contactRow,
    projectRow,
    clientRow,
    locationRow,
    headerRow: rows.length,
    firstTableRow: rows.length + 1,
  };
}

const RECAP_COLUMNS = [{ wch: 6 }, { wch: 52 }, { wch: 22 }];

interface LevelZeroGroupSubtotal {
  /** Baris sel subtotal level-0 (Total GROUP) pada sheet RAB. */
  excelRow: number;
  label: string;
  amount: number;
}

/**
 * Formula SUM untuk rentang kolom C pada sheet Rekapitulasi. Rentang dipecah
 * per 250 baris agar jumlah argumen tiap fungsi SUM tetap aman di Excel.
 */
function buildRecapGrandTotalFormula(firstRow: number, lastRow: number): string {
  const chunks: string[] = [];
  for (let start = firstRow; start <= lastRow; start += MAX_SUM_ARGUMENTS) {
    const end = Math.min(lastRow, start + MAX_SUM_ARGUMENTS - 1);
    chunks.push(`SUM(C${start}:C${end})`);
  }
  return chunks.join("+");
}

/**
 * Tulis sheet `Rekapitulasi` dengan formula lintas-sheet ke sel subtotal
 * level-0 (atau baris item tanpa kelompok / grand total untuk dokumen datar)
 * pada sheet `RAB`, sehingga nilainya selalu sinkron dengan detail.
 */
function writeRecapWorksheet(
  worksheet: Worksheet,
  detail: RabDocumentDetail,
  profile: CompanyProfile,
  groupSummary: GroupSummary,
  levelZeroSubtotals: LevelZeroGroupSubtotal[],
  ungroupedItemRows: number[],
  summary: RecapSummaryConfig,
) {
  const name = sanitizeExcelText(profile.name.trim());
  const contact = sanitizeExcelText(companyContactLine(profile));

  let cursor = 1;
  const titleRow = cursor;
  worksheet.getCell(cursor, 1).value = "REKAPITULASI RENCANA ANGGARAN BIAYA";
  cursor += 1;

  let nameRow: number | null = null;
  if (name) {
    nameRow = cursor;
    worksheet.getCell(cursor, 1).value = name;
    cursor += 1;
  }

  let contactRow: number | null = null;
  if (contact) {
    contactRow = cursor;
    worksheet.getCell(cursor, 1).value = contact;
    cursor += 1;
  }

  cursor += 1;

  const metadata: [string, string][] = [
    ["Proyek", sanitizeExcelText(detail.projectName)],
    ["No. Dokumen", sanitizeExcelText(detail.number)],
    ["Klien", sanitizeExcelText(detail.client || "—")],
    ["Tanggal", sanitizeExcelText(formatDate(detail.date || detail.createdAt))],
    ["Lokasi", sanitizeExcelText(detail.location || "—")],
  ];
  const metadataRows: number[] = [];
  for (const [label, value] of metadata) {
    const row = cursor;
    metadataRows.push(row);
    worksheet.getCell(row, 1).value = label;
    if (value) worksheet.getCell(row, 2).value = value;
    cursor += 1;
  }

  cursor += 1;

  const headerRow = cursor;
  worksheet.getCell(headerRow, 1).value = "No";
  worksheet.getCell(headerRow, 2).value = "Uraian Pekerjaan / Kelompok";
  worksheet.getCell(headerRow, 3).value = "Jumlah Harga (Rp)";
  const firstRecapRow = headerRow + 1;

  const bodyBorder = BORDER_THIN;
  const right: Partial<Alignment> = { horizontal: "right", vertical: "middle" };
  const center: Partial<Alignment> = { horizontal: "center", vertical: "middle" };
  const leftWrap: Partial<Alignment> = {
    horizontal: "left",
    vertical: "middle",
    wrapText: true,
  };

  styleExcelCell(worksheet.getCell(`A${titleRow}`), {
    font: { bold: true, size: 15, color: { argb: COLOR.navy } },
    alignment: { horizontal: "center", vertical: "middle" },
  });
  if (nameRow) {
    styleExcelCell(worksheet.getCell(`A${nameRow}`), {
      font: { bold: true, size: 11, color: { argb: COLOR.text } },
    });
  }
  if (contactRow) {
    styleExcelCell(worksheet.getCell(`A${contactRow}`), {
      font: { size: 9, color: { argb: COLOR.muted } },
    });
  }

  for (const row of metadataRows) {
    styleExcelCell(worksheet.getCell(row, 1), {
      font: { bold: true, size: 10, color: { argb: COLOR.muted } },
    });
    styleExcelCell(worksheet.getCell(row, 2), {
      font: { size: 10, color: { argb: COLOR.text } },
    });
  }

  for (const column of [1, 2, 3]) {
    styleExcelCell(worksheet.getCell(headerRow, column), {
      font: { bold: true, size: 10, color: { argb: COLOR.white } },
      fill: solidFill(COLOR.navy),
      border: bodyBorder,
      alignment: {
        horizontal: "center",
        vertical: "middle",
        wrapText: true,
      },
    });
  }

  const merges: string[] = [
    `A${titleRow}:C${titleRow}`,
  ];
  if (nameRow) merges.push(`A${nameRow}:C${nameRow}`);
  if (contactRow) merges.push(`A${contactRow}:C${contactRow}`);
  for (const row of metadataRows) merges.push(`B${row}:C${row}`);

  worksheet.getRow(titleRow).height = 24;
  worksheet.getRow(headerRow).height = 26;

  interface RecapEntry {
    excelRow: number;
    label: string;
    amount: number;
    formula: string | null;
  }
  const recapRows: RecapEntry[] = [];
  let namedSubtotalIndex = 0;

  for (const group of groupSummary.rows) {
    const isUngrouped = group.key === "ungrouped";
    let formula: string | null = null;

    if (isUngrouped) {
      const isFlatDocument =
        groupSummary.rows.length === 1 && levelZeroSubtotals.length === 0;
      if (isFlatDocument) {
        const targetRow =
          summary.ppnEnabled && summary.subtotalRow !== null
            ? summary.subtotalRow
            : summary.grandTotalRow;
        formula = `'RAB'!F${targetRow}`;
      } else {
        const crossSheetRanges = itemRanges(ungroupedItemRows)
          .split(",")
          .filter(Boolean)
          .map((part) => `'RAB'!${part}`)
          .join(",");
        formula = buildExcelSumFormula(crossSheetRanges);
      }
    } else {
      const subtotal = levelZeroSubtotals[namedSubtotalIndex];
      namedSubtotalIndex += 1;
      if (subtotal) formula = `'RAB'!F${subtotal.excelRow}`;
    }

    recapRows.push({
      excelRow: firstRecapRow + recapRows.length,
      label: group.label,
      amount: group.amount,
      formula,
    });
  }

  if (recapRows.length === 0) {
    const row = firstRecapRow;
    const mutedStyle: ExcelCellStyle = {
      font: { italic: true, size: 10, color: { argb: COLOR.muted } },
      border: bodyBorder,
      fill: solidFill(COLOR.lighter),
    };
    worksheet.getCell(row, 2).value = "Belum ada item pekerjaan";
    const amountCell = worksheet.getCell(row, 3);
    amountCell.value = 0;
    amountCell.numFmt = MONEY_FORMAT_INTEGER;
    styleExcelCell(worksheet.getCell(row, 1), { ...mutedStyle, alignment: center });
    styleExcelCell(worksheet.getCell(row, 2), { ...mutedStyle, alignment: leftWrap });
    styleExcelCell(amountCell, { ...mutedStyle, alignment: right });
    worksheet.getRow(row).height = 20;
  } else {
    recapRows.forEach((entry, index) => {
      const row = entry.excelRow;
      const fill = index % 2 === 1 ? solidFill(COLOR.lighter) : undefined;
      const base: ExcelCellStyle = {
        border: bodyBorder,
        font: { size: 10, color: { argb: COLOR.text }, bold: true },
      };
      const numberCell = worksheet.getCell(row, 1);
      numberCell.value = index + 1;
      styleExcelCell(numberCell, {
        ...base,
        ...(fill ? { fill } : {}),
        alignment: center,
      });

      const labelCell = worksheet.getCell(row, 2);
      labelCell.value = sanitizeExcelText(entry.label);
      styleExcelCell(labelCell, {
        ...base,
        ...(fill ? { fill } : {}),
        alignment: leftWrap,
      });

      const amountCell = worksheet.getCell(row, 3);
      amountCell.value = entry.formula
        ? { formula: entry.formula, result: entry.amount }
        : entry.amount;
      amountCell.numFmt = moneyFormatFor(entry.amount);
      styleExcelCell(amountCell, {
        ...base,
        ...(fill ? { fill } : {}),
        alignment: right,
      });
      worksheet.getRow(row).height = 20;
    });
  }

  const summaryStartRow = firstRecapRow + Math.max(recapRows.length, 1);
  const grandTotalStyle: ExcelCellStyle = {
    font: { bold: true, size: 11, color: { argb: COLOR.white } },
    fill: solidFill(COLOR.navy),
    border: bodyBorder,
    alignment: right,
  };

  if (!summary.ppnEnabled) {
    const grandTotalRow = summaryStartRow;
    const grandLabelCell = worksheet.getCell(grandTotalRow, 1);
    grandLabelCell.value = "GRAND TOTAL";
    styleExcelCell(grandLabelCell, grandTotalStyle);
    styleExcelCell(worksheet.getCell(grandTotalRow, 2), grandTotalStyle);

    const grandAmountCell = worksheet.getCell(grandTotalRow, 3);
    styleExcelCell(grandAmountCell, grandTotalStyle);
    if (recapRows.length > 0) {
      const first = recapRows[0].excelRow;
      const last = recapRows[recapRows.length - 1].excelRow;
      grandAmountCell.value = {
        formula: buildRecapGrandTotalFormula(first, last),
        result: groupSummary.total,
      };
    } else {
      grandAmountCell.value = {
        formula: `'RAB'!F${summary.grandTotalRow}`,
        result: 0,
      };
    }
    grandAmountCell.numFmt = moneyFormatFor(groupSummary.total);
    merges.push(`A${grandTotalRow}:B${grandTotalRow}`);
    worksheet.getRow(grandTotalRow).height = 24;
  } else {
    const subtotalRow = summaryStartRow;
    const ppnRow = subtotalRow + 1;
    const grandTotalRow = ppnRow + 1;

    const subtotalStyle: ExcelCellStyle = {
      font: { bold: true, size: 10, color: { argb: COLOR.text } },
      fill: solidFill(COLOR.navySoft),
      border: bodyBorder,
      alignment: right,
    };
    const ppnStyle: ExcelCellStyle = {
      font: { bold: true, size: 10, color: { argb: COLOR.text } },
      fill: solidFill(COLOR.light),
      border: bodyBorder,
      alignment: right,
    };
    const writeSummaryLabel = (
      row: number,
      label: string,
      style: ExcelCellStyle,
    ) => {
      worksheet.getCell(row, 1).value = label;
      styleExcelCell(worksheet.getCell(row, 1), style);
      styleExcelCell(worksheet.getCell(row, 2), style);
      merges.push(`A${row}:B${row}`);
    };

    writeSummaryLabel(subtotalRow, "SUBTOTAL", subtotalStyle);
    const subtotalAmountCell = worksheet.getCell(subtotalRow, 3);
    styleExcelCell(subtotalAmountCell, subtotalStyle);
    if (recapRows.length > 0) {
      const first = recapRows[0].excelRow;
      const last = recapRows[recapRows.length - 1].excelRow;
      subtotalAmountCell.value = {
        formula: buildRecapGrandTotalFormula(first, last),
        result: summary.subtotal,
      };
    } else if (summary.subtotalRow !== null) {
      subtotalAmountCell.value = {
        formula: `'RAB'!F${summary.subtotalRow}`,
        result: summary.subtotal,
      };
    } else {
      subtotalAmountCell.value = summary.subtotal;
    }
    subtotalAmountCell.numFmt = moneyFormatFor(summary.subtotal);
    worksheet.getRow(subtotalRow).height = 22;

    writeSummaryLabel(
      ppnRow,
      `PPN (${formatPercentLabel(summary.rate)})`,
      ppnStyle,
    );
    const ppnAmountCell = worksheet.getCell(ppnRow, 3);
    styleExcelCell(ppnAmountCell, ppnStyle);
    ppnAmountCell.value = {
      formula: `ROUND(C${subtotalRow}*${summary.rate}/100,2)`,
      result: summary.ppnAmount,
    };
    ppnAmountCell.numFmt = moneyFormatFor(summary.ppnAmount);
    worksheet.getRow(ppnRow).height = 22;

    writeSummaryLabel(grandTotalRow, "GRAND TOTAL", grandTotalStyle);
    const grandAmountCell = worksheet.getCell(grandTotalRow, 3);
    styleExcelCell(grandAmountCell, grandTotalStyle);
    grandAmountCell.value = {
      formula: `C${subtotalRow}+C${ppnRow}`,
      result: summary.grandTotal,
    };
    grandAmountCell.numFmt = moneyFormatFor(summary.grandTotal);
    worksheet.getRow(grandTotalRow).height = 24;
  }

  RECAP_COLUMNS.forEach((column, index) => {
    worksheet.getColumn(index + 1).width = column.wch;
  });

  for (const range of merges) {
    worksheet.mergeCells(range);
  }

  worksheet.views = [
    {
      state: "frozen",
      xSplit: 0,
      ySplit: headerRow,
      topLeftCell: `A${firstRecapRow}`,
      activeCell: `A${firstRecapRow}`,
    },
  ];

  worksheet.pageSetup.paperSize = 9;
  worksheet.pageSetup.orientation = "portrait";
  worksheet.pageSetup.fitToPage = true;
  worksheet.pageSetup.fitToWidth = 1;
  worksheet.pageSetup.fitToHeight = 0;
  worksheet.pageSetup.printTitlesRow = `${headerRow}:${headerRow}`;
  worksheet.pageSetup.margins = {
    left: 0.4,
    right: 0.4,
    top: 0.6,
    bottom: 0.6,
    header: 0.3,
    footer: 0.3,
  };
}

/**
 * Susun workbook RAB.
 *
 * Baris tabel: heading GROUP/SUBGROUP/ITEM GROUP, item bernomor, subtotal tiap
 * section, lalu GRAND TOTAL. Semua angka ditulis sebagai nilai numerik dengan
 * formula Excel; format, merge, freeze pane, dan pengaturan cetak memakai fitur
 * native ExcelJS.
 */
export async function buildRabWorkbook(
  detail: RabDocumentDetail,
  profile: CompanyProfile = companyProfile,
): Promise<Workbook> {
  const ExcelJS = await loadExcelJs();
  const workbook = new ExcelJS.Workbook();
  workbook.calcProperties.fullCalcOnLoad = true;
  const recapWorksheet = workbook.addWorksheet(RECAP_SHEET_NAME);
  const worksheet = workbook.addWorksheet(SHEET_NAME);

  const header = buildRabExcelHeader(detail, profile);
  const headerRow = header.headerRow;
  const firstTableRow = header.firstTableRow;

  const total = calculateRabTotal(detail.items);
  const ppnEnabled = detail.ppnEnabled === true;
  const ppnRate = normalizePercent(
    detail.ppnRate ?? DEFAULT_PPN_RATE,
    DEFAULT_PPN_RATE,
  );
  const totals = ppnEnabled
    ? calculateRabTotals(detail.items, { ppnEnabled: true, ppnRate })
    : { subtotal: total, ppnAmount: 0, grandTotal: total };
  const displayRows = buildDisplayRows(detail.items);

  const table: TableRow[] = [];
  for (const row of displayRows) {
    if (row.kind === "heading") {
      table.push({ kind: "heading", level: row.depth, label: row.label });
    } else if (row.kind === "subtotal") {
      table.push({
        kind: "subtotal",
        level: row.depth,
        label: row.label,
        amount: row.amount,
      });
    } else {
      table.push({
        kind: "item",
        number: row.number,
        item: row.item,
      });
    }
  }
  const terminalStartIndex = table.length;
  if (ppnEnabled) {
    table.push({
      kind: "subtotal_total",
      label: "SUBTOTAL",
      amount: totals.subtotal,
    });
    table.push({
      kind: "ppn",
      label: `PPN (${formatPercentLabel(ppnRate)})`,
      amount: totals.ppnAmount,
      rate: ppnRate,
    });
    table.push({ kind: "grand_total", label: "GRAND TOTAL", amount: totals.grandTotal });
  } else {
    table.push({ kind: "grand_total", label: "GRAND TOTAL", amount: total });
  }
  const grandTotalExcelRow = firstTableRow + table.length - 1;
  const rabSubtotalExcelRow = ppnEnabled ? firstTableRow + terminalStartIndex : null;
  const rabPpnExcelRow = ppnEnabled ? firstTableRow + terminalStartIndex + 1 : null;

  // Baris item per cakupan (untuk formula SUM yang tidak menghitung subtotal).
  const subtotalItemRows = new Map<number, number[]>();
  const allItemRows: number[] = [];
  const levelZeroSubtotals: LevelZeroGroupSubtotal[] = [];
  const ungroupedItemRows: number[] = [];
  const scopes: { level: number; items: number[] }[] = [];

  table.forEach((row, index) => {
    const excelRow = firstTableRow + index;

    if (row.kind === "heading") {
      while (scopes.length > 0 && scopes[scopes.length - 1].level >= row.level) {
        scopes.pop();
      }
      scopes.push({ level: row.level, items: [] });
      return;
    }

    if (row.kind === "item") {
      allItemRows.push(excelRow);
      for (const scope of scopes) scope.items.push(excelRow);
      if (!row.item.groupName) ungroupedItemRows.push(excelRow);
      return;
    }

    if (row.kind === "subtotal") {
      while (scopes.length > 0 && scopes[scopes.length - 1].level > row.level) {
        scopes.pop();
      }
      const scope = scopes.pop();
      subtotalItemRows.set(index, scope?.items ?? []);
      if (row.level === 0) {
        levelZeroSubtotals.push({
          excelRow,
          label: row.label,
          amount: row.amount,
        });
      }
    }
  });

  const grandTotalFormula = buildExcelSumFormula(itemRanges(allItemRows));

  /* --- Kop & identitas -------------------------------------------------- */
  header.rows.forEach((values, rowIndex) => {
    values.forEach((value, columnIndex) => {
      if (value === null || value === undefined || value === "") return;
      worksheet.getCell(rowIndex + 1, columnIndex + 1).value = value as string;
    });
  });

  const bodyFont: Partial<Font> = { size: 10, color: { argb: COLOR.text } };
  const bodyBorder = BORDER_THIN;
  const leftWrap: Partial<Alignment> = {
    horizontal: "left",
    vertical: "middle",
    wrapText: true,
  };
  const right: Partial<Alignment> = {
    horizontal: "right",
    vertical: "middle",
  };
  const center: Partial<Alignment> = {
    horizontal: "center",
    vertical: "middle",
  };

  styleExcelCell(worksheet.getCell("A1"), {
    font: { bold: true, size: 15, color: { argb: COLOR.navy } },
    alignment: { horizontal: "center", vertical: "middle" },
  });
  if (header.nameRow) {
    styleExcelCell(worksheet.getCell(`A${header.nameRow}`), {
      font: { bold: true, size: 11, color: { argb: COLOR.text } },
    });
  }
  if (header.contactRow) {
    styleExcelCell(worksheet.getCell(`A${header.contactRow}`), {
      font: { size: 9, color: { argb: COLOR.muted } },
    });
  }

  for (const address of [
    `A${header.projectRow}`,
    `D${header.projectRow}`,
    `A${header.clientRow}`,
    `D${header.clientRow}`,
    `A${header.locationRow}`,
  ]) {
    styleExcelCell(worksheet.getCell(address), {
      font: { bold: true, size: 10, color: { argb: COLOR.muted } },
    });
  }
  for (const address of [
    `B${header.projectRow}`,
    `B${header.clientRow}`,
    `B${header.locationRow}`,
    `E${header.projectRow}`,
    `E${header.clientRow}`,
  ]) {
    styleExcelCell(worksheet.getCell(address), {
      font: { size: 10, color: { argb: COLOR.text } },
    });
  }

  /* --- Header tabel ------------------------------------------------------ */
  for (const column of ["A", "B", "C", "D", "E", "F"]) {
    styleExcelCell(worksheet.getCell(`${column}${headerRow}`), {
      font: { bold: true, size: 10, color: { argb: COLOR.white } },
      fill: solidFill(COLOR.navy),
      border: bodyBorder,
      alignment: {
        horizontal: "center",
        vertical: "middle",
        wrapText: true,
      },
    });
  }

  /* --- Merge & tinggi baris kop ------------------------------------------ */
  const merges: string[] = [];
  const mergeFullRow = (row: number) => {
    merges.push(`A${row}:F${row}`);
  };

  mergeFullRow(header.titleRow);
  if (header.nameRow) mergeFullRow(header.nameRow);
  if (header.contactRow) mergeFullRow(header.contactRow);
  for (const row of [header.projectRow, header.clientRow]) {
    merges.push(`B${row}:C${row}`);
    merges.push(`E${row}:F${row}`);
  }
  merges.push(`B${header.locationRow}:F${header.locationRow}`);

  worksheet.getRow(header.titleRow).height = 24;
  worksheet.getRow(headerRow).height = 26;

  /* --- Baris tabel ------------------------------------------------------- */
  table.forEach((row, index) => {
    const excelRow = firstTableRow + index;

    if (row.kind === "heading") {
      const fill =
        row.level === 0 ? COLOR.navy : row.level === 1 ? COLOR.navySoft : COLOR.light;
      const fontColor = row.level === 0 ? COLOR.white : COLOR.text;
      const style: ExcelCellStyle = {
        font: { bold: true, size: row.level === 0 ? 11 : 10, color: { argb: fontColor } },
        fill: solidFill(fill),
        border: bodyBorder,
        alignment: {
          horizontal: "left",
          vertical: "middle",
          indent: row.level,
        },
      };
      worksheet.getCell(`A${excelRow}`).value = sanitizeExcelText(row.label);
      for (const column of ["A", "B", "C", "D", "E", "F"]) {
        styleExcelCell(worksheet.getCell(`${column}${excelRow}`), style);
      }
      merges.push(`A${excelRow}:F${excelRow}`);
      worksheet.getRow(excelRow).height = row.level === 0 ? 24 : 21;
      return;
    }

    if (row.kind === "subtotal") {
      const fill =
        row.level === 0 ? COLOR.navySoft : row.level === 1 ? COLOR.light : COLOR.lighter;
      const style: ExcelCellStyle = {
        font: {
          bold: row.level <= 1,
          size: row.level === 0 ? 10 : 9.5,
          color: { argb: row.level === 2 ? COLOR.muted : COLOR.text },
        },
        fill: solidFill(fill),
        border: bodyBorder,
      };
      worksheet.getCell(`A${excelRow}`).value = sanitizeExcelText(row.label);
      for (const column of ["A", "B", "C", "D", "E"]) {
        styleExcelCell(worksheet.getCell(`${column}${excelRow}`), {
          ...style,
          alignment: right,
        });
      }
      const amountCell = worksheet.getCell(`F${excelRow}`);
      styleExcelCell(amountCell, { ...style, alignment: right });
      const ranges = itemRanges(subtotalItemRows.get(index) ?? []);
      const formula = buildExcelSumFormula(ranges);
      amountCell.value = formula ? { formula, result: row.amount } : row.amount;
      amountCell.numFmt = moneyFormatFor(row.amount);
      merges.push(`A${excelRow}:E${excelRow}`);
      worksheet.getRow(excelRow).height = 17;
      return;
    }

    if (row.kind === "subtotal_total") {
      const style: ExcelCellStyle = {
        font: { bold: true, size: 11, color: { argb: COLOR.white } },
        fill: solidFill(COLOR.navy),
        border: bodyBorder,
        alignment: right,
      };
      worksheet.getCell(`A${excelRow}`).value = sanitizeExcelText(row.label);
      for (const column of ["A", "B", "C", "D", "E"]) {
        styleExcelCell(worksheet.getCell(`${column}${excelRow}`), style);
      }
      const amountCell = worksheet.getCell(`F${excelRow}`);
      styleExcelCell(amountCell, style);
      amountCell.value = grandTotalFormula
        ? { formula: grandTotalFormula, result: row.amount }
        : row.amount;
      amountCell.numFmt = moneyFormatFor(row.amount);
      merges.push(`A${excelRow}:E${excelRow}`);
      worksheet.getRow(excelRow).height = 24;
      return;
    }

    if (row.kind === "ppn") {
      const style: ExcelCellStyle = {
        font: { bold: true, size: 10, color: { argb: COLOR.text } },
        fill: solidFill(COLOR.navySoft),
        border: bodyBorder,
        alignment: right,
      };
      worksheet.getCell(`A${excelRow}`).value = sanitizeExcelText(row.label);
      for (const column of ["A", "B", "C", "D", "E"]) {
        styleExcelCell(worksheet.getCell(`${column}${excelRow}`), style);
      }
      const amountCell = worksheet.getCell(`F${excelRow}`);
      styleExcelCell(amountCell, style);
      const subtotalRow = excelRow - 1;
      amountCell.value = {
        formula: `ROUND(F${subtotalRow}*${row.rate}/100,2)`,
        result: row.amount,
      };
      amountCell.numFmt = moneyFormatFor(row.amount);
      merges.push(`A${excelRow}:E${excelRow}`);
      worksheet.getRow(excelRow).height = 22;
      return;
    }

    if (row.kind === "grand_total") {
      const style: ExcelCellStyle = {
        font: { bold: true, size: 11, color: { argb: COLOR.white } },
        fill: solidFill(COLOR.navy),
        border: bodyBorder,
        alignment: right,
      };
      worksheet.getCell(`A${excelRow}`).value = sanitizeExcelText(row.label);
      for (const column of ["A", "B", "C", "D", "E"]) {
        styleExcelCell(worksheet.getCell(`${column}${excelRow}`), style);
      }
      const amountCell = worksheet.getCell(`F${excelRow}`);
      styleExcelCell(amountCell, style);
      const formula = ppnEnabled
        ? `F${excelRow - 2}+F${excelRow - 1}`
        : grandTotalFormula;
      amountCell.value = formula
        ? { formula, result: row.amount }
        : row.amount;
      amountCell.numFmt = moneyFormatFor(row.amount);
      merges.push(`A${excelRow}:E${excelRow}`);
      worksheet.getRow(excelRow).height = 24;
      return;
    }

    const item = row.item;
    const volume = sanitizeNumber(item.volume);
    const unitPrice = sanitizeNumber(item.unitPrice);
    const amount = calculateItemAmount(item);

    const base: ExcelCellStyle = {
      border: bodyBorder,
      font: bodyFont,
    };

    const numberCell = worksheet.getCell(`A${excelRow}`);
    numberCell.value = row.number;
    styleExcelCell(numberCell, { ...base, alignment: center });

    const descriptionCell = worksheet.getCell(`B${excelRow}`);
    descriptionCell.value = sanitizeExcelText(item.description || "Tanpa uraian");
    styleExcelCell(descriptionCell, {
      ...base,
      alignment: { ...leftWrap, indent: Math.min(hierarchyIndent(item), 3) },
    });

    const volumeCell = worksheet.getCell(`C${excelRow}`);
    volumeCell.value = volume;
    volumeCell.numFmt = volumeFormatFor(volume);
    styleExcelCell(volumeCell, { ...base, alignment: right });

    const unitCell = worksheet.getCell(`D${excelRow}`);
    unitCell.value = sanitizeExcelText(item.unit);
    styleExcelCell(unitCell, { ...base, alignment: center });

    const priceCell = worksheet.getCell(`E${excelRow}`);
    priceCell.value = unitPrice;
    priceCell.numFmt = moneyFormatFor(unitPrice);
    styleExcelCell(priceCell, { ...base, alignment: right });

    const amountCell = worksheet.getCell(`F${excelRow}`);
    amountCell.value = {
      formula: `C${excelRow}*E${excelRow}`,
      result: amount,
    };
    amountCell.numFmt = moneyFormatFor(amount);
    styleExcelCell(amountCell, {
      ...base,
      font: { ...bodyFont, bold: true },
      alignment: right,
    });

    const lines = Math.ceil((item.description?.length ?? 0) / 52) || 1;
    worksheet.getRow(excelRow).height = Math.max(18, Math.min(lines, 20) * 13);
  });

  /* --- Tata letak, merge, freeze, cetak ---------------------------------- */
  COLUMNS.forEach((column, index) => {
    worksheet.getColumn(index + 1).width = column.wch;
  });

  for (const range of merges) {
    worksheet.mergeCells(range);
  }

  worksheet.views = [
    {
      state: "frozen",
      xSplit: 0,
      ySplit: headerRow,
      topLeftCell: `A${firstTableRow}`,
      activeCell: `A${firstTableRow}`,
    },
  ];

  worksheet.pageSetup.paperSize = 9;
  worksheet.pageSetup.orientation = "landscape";
  worksheet.pageSetup.fitToPage = true;
  worksheet.pageSetup.fitToWidth = 1;
  worksheet.pageSetup.fitToHeight = 0;
  worksheet.pageSetup.printTitlesRow = `${headerRow}:${headerRow}`;
  worksheet.pageSetup.margins = {
    left: 0.4,
    right: 0.4,
    top: 0.6,
    bottom: 0.6,
    header: 0.3,
    footer: 0.3,
  };

  writeRecapWorksheet(
    recapWorksheet,
    detail,
    profile,
    summarizeGroups(detail.items),
    levelZeroSubtotals,
    ungroupedItemRows,
    {
      grandTotalRow: grandTotalExcelRow,
      subtotalRow: rabSubtotalExcelRow,
      ppnRow: rabPpnExcelRow,
      ppnEnabled,
      rate: ppnRate,
      subtotal: totals.subtotal,
      ppnAmount: totals.ppnAmount,
      grandTotal: totals.grandTotal,
    },
  );

  return workbook;
}

/** Unduh RAB sebagai .xlsx. Mengembalikan nama berkas yang dipakai. */
export async function downloadRabExcel(
  detail: RabDocumentDetail,
  profile: CompanyProfile = companyProfile,
): Promise<string> {
  const fileName = rabExcelFileName(detail);
  const buffer = await rabExcelBuffer(detail, profile);

  const blob = new Blob([buffer], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);

  return fileName;
}

/** Dipakai pengujian: hasilkan buffer xlsx tanpa mengunduh. */
export async function rabExcelBuffer(
  detail: RabDocumentDetail,
  profile: CompanyProfile = companyProfile,
): Promise<ArrayBuffer> {
  const workbook = await buildRabWorkbook(detail, profile);
  return excelBufferToArrayBuffer(await workbook.xlsx.writeBuffer());
}
