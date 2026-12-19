import type { Borders, Fill, Workbook } from "exceljs";

import type {
  ComparisonPpnSummary,
  ComparisonResult,
  ComparisonRow,
} from "@/lib/rab-compare";
import {
  excelBufferToArrayBuffer,
  loadExcelJs,
  sanitizeExcelText,
  styleExcelCell,
  type ExcelCellStyle,
} from "@/lib/rab-excel";

/**
 * Ekspor Excel untuk dialog perbandingan dua dokumen RAB (ExcelJS native).
 *
 * Sumber data adalah `ComparisonResult` dari `compareGroupSummaries()` — helper
 * yang sama dengan dialog. Tidak ada aturan pencocokan atau perhitungan kedua:
 * seluruh nominal, persentase, dan penanda status diambil dari hasil tersebut.
 */

export interface ComparisonExcelSide {
  title: string;
  number: string;
}

export interface ComparisonExcelInput {
  projectName: string;
  baseline: ComparisonExcelSide;
  comparison: ComparisonExcelSide;
  /** Snapshot hasil perbandingan saat tombol ditekan. */
  result: ComparisonResult;
  /** Ringkasan PPN kedua dokumen; baris rincian hanya ditambahkan saat anyEnabled. */
  ppn?: ComparisonPpnSummary;
  exportedAt?: Date;
  /** Zona waktu laporan; default WITA (Asia/Makassar). */
  timeZone?: string;
}

const SHEET_NAME = "Perbandingan";
const HEADER_ROW = 10;
const FIRST_TABLE_ROW = HEADER_ROW + 1;
const TITLE_ROW = 1;

const MONEY_FORMAT = '"Rp" #,##0.00';
const PERCENT_FORMAT = "0.00%";
const COUNT_FORMAT = "#,##0";

const BORDER_THIN = {
  style: "thin" as const,
  color: { argb: "FFD5DCE6" },
};
const HEADER_FILL: Fill = {
  type: "pattern",
  pattern: "solid",
  fgColor: { argb: "FFE8EEF7" },
};
const TOTAL_FILL: Fill = {
  type: "pattern",
  pattern: "solid",
  fgColor: { argb: "FFDCE7F5" },
};

const ALL_BORDERS: Partial<Borders> = {
  top: BORDER_THIN,
  bottom: BORDER_THIN,
  left: BORDER_THIN,
  right: BORDER_THIN,
};

export function comparisonExportTimestamp(
  date: Date = new Date(),
  timeZone = "Asia/Makassar",
): string {
  const formatted = new Intl.DateTimeFormat("id-ID", {
    timeZone,
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);

  let zoneLabel = timeZone;
  try {
    zoneLabel =
      new Intl.DateTimeFormat("id-ID", {
        timeZone,
        timeZoneName: "short",
      })
        .formatToParts(date)
        .find((part) => part.type === "timeZoneName")?.value ?? timeZone;
  } catch {
    zoneLabel = timeZone;
  }

  return `${formatted} ${zoneLabel} (${timeZone})`;
}

function markerOf(row: ComparisonRow): string {
  if (row.status === "baseline_only") return "Hanya di acuan";
  if (row.status === "comparison_only") return "Hanya di pembanding";
  if (row.status === "unpaired") return "Belum dapat dipasangkan";
  return "";
}

function labelOf(row: ComparisonRow): string {
  const marker = markerOf(row);
  return marker ? `${row.label} (${marker})` : row.label;
}

/** Rasio untuk format persen Excel (18,81% → 0,1881). */
function percentRatio(percent: number | null): number | null {
  return percent === null ? null : percent / 100;
}

function moneyOrBlank(value: number | null): number | string {
  return value === null ? "—" : value;
}

/** Nama berkas: `Perbandingan_<proyek>_<tanggal>.xlsx`. */
export function comparisonExcelFileName(
  input: ComparisonExcelInput,
  date: Date = new Date(),
): string {
  const source = input.projectName || input.baseline.title || "RAB";
  const slug = source
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 60);

  const stamp = new Date(date.getTime() - date.getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 10);

  return `Perbandingan_${slug || "RAB"}_${stamp}.xlsx`;
}

/** Susun workbook "Perbandingan" (satu sheet). */
export async function buildComparisonWorkbook(
  input: ComparisonExcelInput,
): Promise<Workbook> {
  const ExcelJS = await loadExcelJs();
  const workbook = new ExcelJS.Workbook();
  workbook.calcProperties.fullCalcOnLoad = true;
  const worksheet = workbook.addWorksheet(SHEET_NAME);

  const { result } = input;
  const timestamp = comparisonExportTimestamp(
    input.exportedAt ?? new Date(),
    input.timeZone ?? "Asia/Makassar",
  );

  const rows: unknown[][] = [
    ["Perbandingan Dokumen RAB", "", "", "", ""],
    ["Proyek", sanitizeExcelText(input.projectName), "", "", ""],
    [
      "Dokumen acuan",
      sanitizeExcelText(`${input.baseline.title} · ${input.baseline.number}`),
      "",
      "",
      "",
    ],
    [
      "Dokumen pembanding",
      sanitizeExcelText(`${input.comparison.title} · ${input.comparison.number}`),
      "",
      "",
      "",
    ],
    ["Waktu ekspor", sanitizeExcelText(timestamp), "", "", ""],
    [
      "Catatan",
      "Laporan pada waktu ekspor — nilai mengikuti data tersimpan saat tombol Ekspor ditekan.",
      "",
      "",
      "",
    ],
    ["Jumlah item", "", "", "", ""],
    ["Total anggaran", "", "", "", ""],
    ["", "", "", "", ""],
    ["Kelompok", "Nilai Acuan", "Nilai Pembanding", "Selisih", "Selisih %"],
  ];

  for (const row of result.rows) {
    rows.push([
      sanitizeExcelText(labelOf(row)),
      moneyOrBlank(row.baseline),
      moneyOrBlank(row.comparison),
      row.difference,
      percentRatio(row.percent) ?? "—",
    ]);
  }

  rows.push([
    "Total",
    result.baselineTotal,
    result.comparisonTotal,
    result.difference,
    percentRatio(result.percent) ?? "—",
  ]);

  const totalRow = FIRST_TABLE_ROW + result.rows.length;

  // Tulis nilai teks/metadata lebih dulu; sel angka ditulis ulang di bawah
  // dengan nomor format yang tepat. Sel kosong tidak dibuat agar merge bersih.
  rows.forEach((values, rowIndex) => {
    values.forEach((value, columnIndex) => {
      if (value === null || value === undefined || value === "") return;
      worksheet.getCell(rowIndex + 1, columnIndex + 1).value = value as
        | string
        | number;
    });
  });

  const titleStyle: ExcelCellStyle = {
    font: { bold: true, size: 16, color: { argb: "FF1F2A37" } },
    alignment: { vertical: "middle" },
  };
  styleExcelCell(worksheet.getCell("A1"), titleStyle);

  const labelStyle: ExcelCellStyle = {
    font: { bold: true, color: { argb: "FF374151" } },
    alignment: { vertical: "middle" },
  };
  for (const address of ["A2", "A3", "A4", "A5", "A6", "A7", "A8"]) {
    styleExcelCell(worksheet.getCell(address), labelStyle);
  }

  // Label metadata sejajar atas agar tidak mengambang saat nilai membungkus.
  for (const address of ["A3", "A4", "A5"]) {
    styleExcelCell(worksheet.getCell(address), {
      ...labelStyle,
      alignment: { vertical: "top" },
    });
  }

  // Nilai metadata memakai rentang B:E dengan wrap text.
  const metaValueStyle: ExcelCellStyle = {
    alignment: { wrapText: true, vertical: "top" },
  };
  for (const address of ["B3", "B4", "B5"]) {
    styleExcelCell(worksheet.getCell(address), metaValueStyle);
  }

  const noteStyle: ExcelCellStyle = {
    font: { italic: true, color: { argb: "FF6B7280" }, size: 10 },
    alignment: { wrapText: true, vertical: "top" },
  };
  styleExcelCell(worksheet.getCell("B6"), noteStyle);

  const headerStyle: ExcelCellStyle = {
    font: { bold: true, color: { argb: "FF1F2A37" } },
    fill: HEADER_FILL,
    border: ALL_BORDERS,
    alignment: { vertical: "middle", wrapText: true },
  };
  for (const column of ["A", "B", "C", "D", "E"]) {
    styleExcelCell(worksheet.getCell(`${column}${HEADER_ROW}`), {
      ...headerStyle,
      alignment: {
        ...headerStyle.alignment,
        horizontal: column === "A" ? "left" : "right",
      },
    });
  }
  styleExcelCell(worksheet.getCell(`A${HEADER_ROW}`), {
    ...headerStyle,
    alignment: { ...headerStyle.alignment, horizontal: "left" },
  });

  // Angka pada blok ringkasan.
  const baselineItemsCell = worksheet.getCell("B7");
  baselineItemsCell.value = result.baselineItems;
  baselineItemsCell.numFmt = COUNT_FORMAT;

  const comparisonItemsCell = worksheet.getCell("C7");
  comparisonItemsCell.value = result.comparisonItems;
  comparisonItemsCell.numFmt = COUNT_FORMAT;

  const baselineTotalCell = worksheet.getCell("B8");
  baselineTotalCell.value = result.baselineTotal;
  baselineTotalCell.numFmt = MONEY_FORMAT;

  const comparisonTotalCell = worksheet.getCell("C8");
  comparisonTotalCell.value = result.comparisonTotal;
  comparisonTotalCell.numFmt = MONEY_FORMAT;

  const differenceCell = worksheet.getCell("D8");
  differenceCell.value = result.difference;
  differenceCell.numFmt = MONEY_FORMAT;

  const summaryPercent = percentRatio(result.percent);
  const summaryPercentCell = worksheet.getCell("E8");
  if (summaryPercent === null) {
    summaryPercentCell.value = "—";
  } else {
    summaryPercentCell.value = summaryPercent;
    summaryPercentCell.numFmt = PERCENT_FORMAT;
  }

  const bodyStyle: ExcelCellStyle = {
    alignment: { vertical: "top", wrapText: true },
    border: { bottom: BORDER_THIN },
  };
  const numberStyle: ExcelCellStyle = {
    alignment: { vertical: "top", horizontal: "right" },
    border: { bottom: BORDER_THIN },
  };

  result.rows.forEach((row, index) => {
    const excelRow = FIRST_TABLE_ROW + index;

    styleExcelCell(worksheet.getCell(`A${excelRow}`), bodyStyle);

    if (row.baseline !== null) {
      const cell = worksheet.getCell(`B${excelRow}`);
      cell.value = row.baseline;
      cell.numFmt = MONEY_FORMAT;
    }
    if (row.comparison !== null) {
      const cell = worksheet.getCell(`C${excelRow}`);
      cell.value = row.comparison;
      cell.numFmt = MONEY_FORMAT;
    }
    const differenceCellRow = worksheet.getCell(`D${excelRow}`);
    differenceCellRow.value = row.difference;
    differenceCellRow.numFmt = MONEY_FORMAT;

    const ratio = percentRatio(row.percent);
    if (ratio !== null) {
      const percentCell = worksheet.getCell(`E${excelRow}`);
      percentCell.value = ratio;
      percentCell.numFmt = PERCENT_FORMAT;
    }

    for (const column of ["B", "C", "D", "E"]) {
      styleExcelCell(worksheet.getCell(`${column}${excelRow}`), numberStyle);
    }
  });

  const totalStyle: ExcelCellStyle = {
    font: { bold: true, color: { argb: "FF1F2A37" } },
    fill: TOTAL_FILL,
    border: { top: BORDER_THIN, bottom: BORDER_THIN },
    alignment: { vertical: "middle" },
  };

  // Baris Total juga harus numerik berformat, bukan General.
  const totalBaselineCell = worksheet.getCell(`B${totalRow}`);
  totalBaselineCell.value = result.baselineTotal;
  totalBaselineCell.numFmt = MONEY_FORMAT;

  const totalComparisonCell = worksheet.getCell(`C${totalRow}`);
  totalComparisonCell.value = result.comparisonTotal;
  totalComparisonCell.numFmt = MONEY_FORMAT;

  const totalDifferenceCell = worksheet.getCell(`D${totalRow}`);
  totalDifferenceCell.value = result.difference;
  totalDifferenceCell.numFmt = MONEY_FORMAT;

  const totalPercentRatio = percentRatio(result.percent);
  const totalPercentCell = worksheet.getCell(`E${totalRow}`);
  if (totalPercentRatio === null) {
    totalPercentCell.value = "—";
  } else {
    totalPercentCell.value = totalPercentRatio;
    totalPercentCell.numFmt = PERCENT_FORMAT;
  }

  for (const column of ["A", "B", "C", "D", "E"]) {
    styleExcelCell(worksheet.getCell(`${column}${totalRow}`), {
      ...totalStyle,
      alignment: {
        ...totalStyle.alignment,
        horizontal: column === "A" ? "left" : "right",
      },
    });
  }

  [55, 22, 22, 22, 14].forEach((width, index) => {
    worksheet.getColumn(index + 1).width = width;
  });

  // Tinggi baris dihitung dari perkiraan jumlah baris teks pada rentang B:E
  // (total ±80 karakter). Autofit tidak dipakai untuk sel gabungan.
  const metaWidth = 80;
  const metaHeight = (text: string) => {
    const lines = Math.max(1, Math.ceil(text.length / metaWidth));
    return Math.max(18, lines * 15 + 3);
  };
  worksheet.getRow(1).height = 24;
  worksheet.getRow(3).height = metaHeight(
    `${input.baseline.title} · ${input.baseline.number}`,
  );
  worksheet.getRow(4).height = metaHeight(
    `${input.comparison.title} · ${input.comparison.number}`,
  );
  worksheet.getRow(5).height = metaHeight(timestamp);
  worksheet.getRow(6).height = 30;

  const extraMerges: string[] = [];
  const ppn = input.ppn?.anyEnabled ? input.ppn : null;
  if (ppn) {
    const breakdownStartRow = totalRow + 1;
    const addBreakdownValueRow = (
      row: number,
      label: string,
      column: "B" | "C",
      value: number,
      emphasized = false,
    ) => {
      const labelCell = worksheet.getCell(row, 1);
      labelCell.value = sanitizeExcelText(label);
      styleExcelCell(labelCell, {
        font: { bold: emphasized, color: { argb: "FF374151" } },
        ...(emphasized ? { fill: TOTAL_FILL } : {}),
        border: { bottom: BORDER_THIN },
        alignment: { vertical: "middle" },
      });

      const valueCell = worksheet.getCell(`${column}${row}`);
      valueCell.value = value;
      valueCell.numFmt = MONEY_FORMAT;
      styleExcelCell(valueCell, {
        font: { bold: emphasized, color: { argb: "FF1F2A37" } },
        ...(emphasized ? { fill: TOTAL_FILL } : {}),
        border: { bottom: BORDER_THIN },
        alignment: { vertical: "middle", horizontal: "right" },
      });
      worksheet.getRow(row).height = 18;
    };

    addBreakdownValueRow(
      breakdownStartRow,
      "Subtotal acuan (pra-PPN)",
      "B",
      ppn.baseline.subtotal,
    );
    addBreakdownValueRow(
      breakdownStartRow + 1,
      "PPN acuan",
      "B",
      ppn.baseline.ppnAmount,
    );
    addBreakdownValueRow(
      breakdownStartRow + 2,
      "Grand Total acuan",
      "B",
      ppn.baseline.grandTotal,
      true,
    );
    addBreakdownValueRow(
      breakdownStartRow + 3,
      "Subtotal pembanding (pra-PPN)",
      "C",
      ppn.comparison.subtotal,
    );
    addBreakdownValueRow(
      breakdownStartRow + 4,
      "PPN pembanding",
      "C",
      ppn.comparison.ppnAmount,
    );
    addBreakdownValueRow(
      breakdownStartRow + 5,
      "Grand Total pembanding",
      "C",
      ppn.comparison.grandTotal,
      true,
    );

    const noteRow = breakdownStartRow + 6;
    const noteLabelCell = worksheet.getCell(noteRow, 1);
    noteLabelCell.value = "Catatan PPN";
    styleExcelCell(noteLabelCell, {
      font: { bold: true, color: { argb: "FF374151" } },
      alignment: { vertical: "top" },
    });
    const noteText = ppn.note ? sanitizeExcelText(ppn.note) : "—";
    const noteCell = worksheet.getCell(noteRow, 2);
    noteCell.value = noteText;
    styleExcelCell(noteCell, noteStyle);
    worksheet.getRow(noteRow).height = metaHeight(noteText);
    extraMerges.push(`B${noteRow}:E${noteRow}`);
  }

  for (const range of [
    `A${TITLE_ROW}:E${TITLE_ROW}`,
    "B2:E2",
    "B3:E3",
    "B4:E4",
    "B5:E5",
    "B6:E6",
    ...extraMerges,
  ]) {
    worksheet.mergeCells(range);
  }

  worksheet.views = [
    {
      state: "frozen",
      xSplit: 0,
      ySplit: HEADER_ROW,
      topLeftCell: `A${FIRST_TABLE_ROW}`,
      activeCell: `A${FIRST_TABLE_ROW}`,
    },
  ];

  worksheet.pageSetup.paperSize = 9;
  worksheet.pageSetup.orientation = "landscape";
  worksheet.pageSetup.fitToPage = true;
  worksheet.pageSetup.fitToWidth = 1;
  worksheet.pageSetup.fitToHeight = 0;
  worksheet.pageSetup.printTitlesRow = `${HEADER_ROW}:${HEADER_ROW}`;
  worksheet.pageSetup.margins = {
    left: 0.7,
    right: 0.7,
    top: 0.75,
    bottom: 0.75,
    header: 0.3,
    footer: 0.3,
  };

  return workbook;
}

/** Hasilkan buffer xlsx (dipakai pengujian dan unduhan). */
export async function comparisonExcelBuffer(
  input: ComparisonExcelInput,
): Promise<ArrayBuffer> {
  const workbook = await buildComparisonWorkbook(input);
  return excelBufferToArrayBuffer(await workbook.xlsx.writeBuffer());
}

/** Unduh workbook perbandingan. Mengembalikan nama berkas. */
export async function downloadComparisonExcel(
  input: ComparisonExcelInput,
): Promise<string> {
  const fileName = comparisonExcelFileName(input, input.exportedAt ?? new Date());
  const buffer = await comparisonExcelBuffer(input);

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
