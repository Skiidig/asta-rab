/**
 * Pembuat dokumen PDF RAB (A4, siap cetak).
 *
 * Modul ini sengaja tidak memakai React dan tidak menyentuh Supabase: ia hanya
 * menerima data yang sudah dimuat aplikasi (dan sudah difilter RLS) lalu
 * menyusunnya menjadi PDF. Perhitungan memakai fungsi yang sama dengan UI
 * (`calculateItemAmount`, `calculateRabTotal`) agar angka PDF tidak pernah
 * berbeda dari aplikasi.
 *
 * jsPDF dan jspdf-autotable dimuat secara dinamis agar keduanya tidak masuk ke
 * bundel utama.
 */

import {
  companyContactLine,
  companyProfile,
  type CompanyProfile,
} from "./profile";
import {
  calculateItemAmount,
  calculateRabTotal,
  calculateRabTotals,
  DEFAULT_PPN_RATE,
  normalizePercent,
  sanitizeNumber,
} from "./rab-calc";
import { buildDisplayRows, hierarchyIndent, summarizeGroups } from "./rab-hierarchy";
import { formatVolumeForDisplay } from "./volume-format";
import { formatDate, formatPercentLabel } from "./format";
import { slugifyFileName } from "./supabase/shared";
import type { CellDef } from "jspdf-autotable";
import type { RabDocumentDetail } from "../types";

/* -------------------------------------------------------------------------- */
/*  Ukuran & format                                                           */
/* -------------------------------------------------------------------------- */

const PAGE_WIDTH = 595.28; // A4 portrait, satuan poin
const PAGE_HEIGHT = 841.89;
const MARGIN = { top: 40, right: 40, bottom: 56, left: 40 };
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN.left - MARGIN.right;
/** Ruang untuk header berjalan pada halaman kedua dan seterusnya. */
const CONTINUATION_TOP = 76;

const INK = { r: 23, g: 23, b: 23 };
const MUTED = { r: 100, g: 116, b: 139 };
const LINE = { r: 203, g: 213, b: 225 };
const ACCENT = { r: 30, g: 64, b: 120 };
const STRIPE = { r: 248, g: 250, b: 252 };

// Uang ditampilkan tanpa sen bila nilainya bulat, dan dengan dua desimal bila
// memang ada pecahan. Strategi ini sama dengan `formatIDRMoney` (format lewat
// Intl lalu buang akhiran ",00") agar pembulatan tidak berbeda dari layar.
const rupiahPrecise = new Intl.NumberFormat("id-ID", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
/**
 * Volume PDF memakai formatter yang sama dengan editor
 * (`src/lib/volume-format.ts`) supaya angka PDF dan layar tidak berbeda.
 * Nama diekspor dipertahankan untuk kebutuhan pengujian lama.
 */
export function formatPdfVolume(
  volume: number,
  unitPrice: number,
  amount: number,
): string {
  return formatVolumeForDisplay(volume, unitPrice, amount);
}

/**
 * Rupiah untuk tabel: bilangan bulat tanpa desimal, pecahan selalu dua desimal
 * (`6.973.312,50`), sehingga nilai sen tidak tampil sebagai satu desimal.
 */
function formatRupiah(value: number): string {
  const formatted = rupiahPrecise.format(sanitizeNumber(value));
  return formatted.endsWith(",00") ? formatted.slice(0, -3) : formatted;
}

const percentFormatter = new Intl.NumberFormat("id-ID", {
  maximumFractionDigits: 1,
});

function formatRecapPercent(value: number, total: number): string {
  const safeTotal = sanitizeNumber(total);
  if (safeTotal <= 0) return "0%";
  const percentage = (sanitizeNumber(value) / safeTotal) * 100;
  return `${percentFormatter.format(Math.round(percentage * 10) / 10)}%`;
}

/**
 * Batas panjang teks di dokumen.
 *
 * `rowPageBreak: "avoid"` mencegah baris terpotong, sehingga satu baris yang
 * lebih tinggi dari halaman akan meluber keluar batas cetak. Uraian yang sangat
 * panjang karena itu dipotong; data aslinya tetap utuh di database.
 */
const MAX_DESCRIPTION = 900;
const MAX_HEADER_TEXT = 160;
const MAX_CLIENT = 120;

function clampText(value: string, limit: number) {
  const text = value.trim();
  if (text.length <= limit) return text;
  return `${text.slice(0, limit - 1).trimEnd()}…`;
}

/* -------------------------------------------------------------------------- */
/*  Data tabel (dipisah agar bisa diuji tanpa PDF)                            */
/* -------------------------------------------------------------------------- */

export interface RabPdfRow {
  kind:
    | "heading"
    | "item"
    | "subtotal"
    | "subtotal_total"
    | "ppn"
    | "grand_total";
  /** 0 = GROUP, 1 = SUBGROUP, 2 = ITEM GROUP (heading & subtotal). */
  level?: 0 | 1 | 2;
  /** Nomor urut pekerjaan — hanya untuk baris item. */
  index?: number;
  /** Label heading/subtotal, atau uraian pekerjaan untuk item. */
  text: string;
  volume?: number;
  unit?: string;
  unitPrice?: number;
  amount?: number;
  /** Indentasi uraian item (0 = rata kiri). */
  indent: number;
  /** Baris heading sintetis "(lanjutan)" yang disisipkan saat pindah halaman. */
  continuation?: boolean;
}

export interface RabPdfRecapRow {
  key: string;
  label: string;
  itemCount: number;
  amount: number;
  /** Persentase terhadap total RAB (0 bila total 0). */
  percent: number;
}

export interface RabPdfRecap {
  rows: RabPdfRecapRow[];
  itemCount: number;
  total: number;
}

export interface RabPdfData {
  rows: RabPdfRow[];
  itemCount: number;
  total: number;
  /** Subtotal per GROUP, dipakai ringkasan & pengujian. */
  groupTotals: { label: string; amount: number }[];
  /** Rekap per kelompok utama untuk blok Rekapitulasi per Kelompok. */
  recap: RabPdfRecap;
  /** Field PPN hanya disertakan saat PPN aktif (agar output disabled identik). */
  subtotal?: number;
  ppnEnabled?: boolean;
  ppnRate?: number;
  ppnAmount?: number;
  grandTotal?: number;
}

/**
 * Rekap per kelompok utama memakai `summarizeGroups` — sumber yang sama dengan
 * panel ringkasan aplikasi — sehingga label, jumlah item, dan nilainya konsisten.
 */
export function buildRabPdfRecapData(detail: RabDocumentDetail): RabPdfRecap {
  const summary = summarizeGroups(detail.items);
  return {
    rows: summary.rows.map((row) => ({
      key: row.key,
      label: clampText(row.label, MAX_HEADER_TEXT),
      itemCount: row.itemCount,
      amount: row.amount,
      percent: summary.total > 0 ? (row.amount / summary.total) * 100 : 0,
    })),
    itemCount: summary.itemCount,
    total: summary.total,
  };
}

/**
 * Susun baris PDF dari item dokumen.
 *
 * Memakai `buildDisplayRows` — sumber yang sama dengan editor — sehingga
 * heading, urutan, dan subtotal PDF tidak mungkin berbeda dari aplikasi.
 * Subtotal tidak dihitung ulang di sini dan tidak pernah menjadi item biaya.
 */
export function buildRabPdfData(detail: RabDocumentDetail): RabPdfData {
  const displayRows = buildDisplayRows(detail.items);
  const rows: RabPdfRow[] = [];
  const groupTotals: { label: string; amount: number }[] = [];

  for (const row of displayRows) {
    if (row.kind === "heading") {
      rows.push({
        kind: "heading",
        level: row.depth,
        text: clampText(row.label, MAX_HEADER_TEXT),
        indent: row.depth,
      });
      continue;
    }

    if (row.kind === "subtotal") {
      rows.push({
        kind: "subtotal",
        level: row.depth,
        text: clampText(row.label, MAX_HEADER_TEXT),
        amount: row.amount,
        indent: row.depth,
      });
      if (row.depth === 0) {
        groupTotals.push({
          label: clampText(row.label.replace(/^Total\s+/, ""), MAX_HEADER_TEXT),
          amount: row.amount,
        });
      }
      continue;
    }

    rows.push({
      kind: "item",
      index: row.number,
      text: clampText(row.item.description, MAX_DESCRIPTION) || "Tanpa uraian",
      volume: sanitizeNumber(row.item.volume),
      unit: row.item.unit,
      unitPrice: sanitizeNumber(row.item.unitPrice),
      amount: calculateItemAmount(row.item),
      indent: hierarchyIndent(row.item),
    });
  }

  const itemCount = displayRows.filter((row) => row.kind === "item").length;
  const recap = buildRabPdfRecapData(detail);

  if (detail.ppnEnabled === true) {
    const ppnRate = normalizePercent(
      detail.ppnRate ?? DEFAULT_PPN_RATE,
      DEFAULT_PPN_RATE,
    );
    const totals = calculateRabTotals(detail.items, {
      ppnEnabled: true,
      ppnRate,
    });
    rows.push({
      kind: "subtotal_total",
      text: "SUBTOTAL",
      amount: totals.subtotal,
      indent: 0,
    });
    rows.push({
      kind: "ppn",
      text: `PPN (${formatPercentLabel(ppnRate)})`,
      amount: totals.ppnAmount,
      indent: 0,
    });
    rows.push({
      kind: "grand_total",
      text: "GRAND TOTAL",
      amount: totals.grandTotal,
      indent: 0,
    });

    return {
      rows,
      itemCount,
      total: totals.grandTotal,
      groupTotals,
      recap,
      subtotal: totals.subtotal,
      ppnEnabled: true,
      ppnRate,
      ppnAmount: totals.ppnAmount,
      grandTotal: totals.grandTotal,
    };
  }

  const total = calculateRabTotal(detail.items);
  rows.push({
    kind: "grand_total",
    text: "GRAND TOTAL",
    amount: total,
    indent: 0,
  });

  return {
    rows,
    itemCount,
    total,
    groupTotals,
    recap,
  };
}

/** `RAB_Renovasi_Rumah_2026.pdf` */
export function rabPdfFileName(detail: RabDocumentDetail): string {
  const source = detail.projectName || detail.title || "RAB";
  const slug = slugifyFileName(source, "Dokumen", 60);

  // A non-empty garbage `date` must not shadow a valid `createdAt` year.
  const dateYear = (detail.date || "").slice(0, 4);
  const createdYear = (detail.createdAt || "").slice(0, 4);
  const yearPart = /^\d{4}$/.test(dateYear)
    ? dateYear
    : /^\d{4}$/.test(createdYear)
      ? createdYear
      : String(new Date().getFullYear());

  return `RAB_${slug}_${yearPart}.pdf`;
}

/* -------------------------------------------------------------------------- */
/*  Tipe internal                                                             */
/* -------------------------------------------------------------------------- */

type PdfDocument = import("jspdf").jsPDF;
type JsPdfModule = typeof import("jspdf");
type AutoTableModule = typeof import("jspdf-autotable");

interface PdfLibraries {
  jsPDF: JsPdfModule["jsPDF"];
  autoTable: AutoTableModule["autoTable"];
}

async function loadPdfLibraries(): Promise<PdfLibraries> {
  const [jspdf, autotable] = await Promise.all([
    import("jspdf"),
    import("jspdf-autotable"),
  ]);

  return {
    jsPDF: jspdf.jsPDF ?? jspdf.default,
    autoTable: autotable.autoTable,
  };
}

export interface RabPdfOptions {
  /** Nama/email pengguna yang membuat dokumen, untuk blok tanda tangan. */
  preparedBy?: string;
  /** Identitas perusahaan pada kop dan footer; default profil workspace. */
  company?: CompanyProfile;
  /** Nonaktifkan kompresi stream (dipakai pengujian untuk membaca teks). */
  compress?: boolean;
}

/* -------------------------------------------------------------------------- */
/*  Penggambar bagian dokumen                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Kop identitas perusahaan. Mengembalikan Y dasar baris terakhir yang digambar
 * (atau Y awal bila identitas kosong) agar tinggi kop mengikuti isinya.
 *
 * Tidak ada nilai contoh atau email akun yang ditambahkan di sini: hanya nilai
 * yang benar-benar tersimpan pada profil perusahaan pengguna.
 */
function drawCompanyIdentity(doc: PdfDocument, profile: CompanyProfile): number {
  const name = profile.name.trim();
  const contact = companyContactLine(profile);
  // Sisakan ruang untuk nomor dokumen di kanan atas.
  const maxWidth = CONTENT_WIDTH - 110;
  let y = MARGIN.top + 2;

  if (!name && !contact) return y;

  if (name) {
    doc.setFont("helvetica", "bold");
    doc.setFontSize(10.5);
    doc.setTextColor(INK.r, INK.g, INK.b);
    const nameLines = doc.splitTextToSize(name, maxWidth);
    doc.text(nameLines, MARGIN.left, y, { maxWidth });
    y += Math.max(14, (nameLines.length - 1) * 12 + 14);
  }

  if (contact) {
    doc.setFont("helvetica", "normal");
    doc.setFontSize(7.8);
    doc.setTextColor(MUTED.r, MUTED.g, MUTED.b);
    const contactLines = doc.splitTextToSize(contact, maxWidth);
    doc.text(contactLines, MARGIN.left, y, { maxWidth });
    y += Math.max(11, (contactLines.length - 1) * 9.5 + 11);
  }

  return y;
}

/** Kop dokumen pada halaman pertama. Mengembalikan Y awal tabel. */
function drawDocumentHeader(
  doc: PdfDocument,
  detail: RabDocumentDetail,
  profile: CompanyProfile,
) {
  const identityBottom = drawCompanyIdentity(doc, profile);

  doc.setFont("helvetica", "normal");
  doc.setFontSize(8);
  doc.setTextColor(MUTED.r, MUTED.g, MUTED.b);
  doc.text(detail.number, PAGE_WIDTH - MARGIN.right, MARGIN.top + 2, {
    align: "right",
  });

  // Kop lengkap tetap memakai jarak lama; kop kosong/sebagian tidak
  // menyisakan ruang kosong berlebih di atas judul.
  let y = Math.max(MARGIN.top + 28, identityBottom + 12);

  doc.setFont("helvetica", "bold");
  doc.setFontSize(15);
  doc.setTextColor(INK.r, INK.g, INK.b);
  doc.text("RENCANA ANGGARAN BIAYA", PAGE_WIDTH / 2, y, {
    align: "center",
    charSpace: 0.4,
  });

  y += 16;
  doc.setFont("helvetica", "normal");
  doc.setFontSize(10.5);
  const titleLines = doc.splitTextToSize(
    clampText(detail.title, MAX_HEADER_TEXT),
    CONTENT_WIDTH - 60,
  );
  doc.text(titleLines.slice(0, 3), PAGE_WIDTH / 2, y, { align: "center" });
  y += Math.min(titleLines.length, 3) * 13;

  y += 6;
  doc.setDrawColor(LINE.r, LINE.g, LINE.b);
  doc.setLineWidth(0.8);
  doc.line(MARGIN.left, y, PAGE_WIDTH - MARGIN.right, y);

  y += 16;

  const columnGap = 20;
  const columnWidth = (CONTENT_WIDTH - columnGap) / 2;
  const leftX = MARGIN.left;
  // Teks rata kanan harus berakhir di tepi kanan isi halaman, bukan di awal
  // kolom — jika tidak, nilai panjang dari kolom kiri akan menabraknya.
  const rightX = PAGE_WIDTH - MARGIN.right;

  const cells: {
    label: string;
    value: string;
    x: number;
    align: "left" | "right";
  }[] = [
    {
      label: "PROYEK",
      value: clampText(detail.projectName || "—", MAX_HEADER_TEXT),
      x: leftX,
      align: "left",
    },
    { label: "NOMOR DOKUMEN", value: detail.number, x: rightX, align: "right" },
    {
      label: "KLIEN",
      value: clampText(detail.client || "—", MAX_CLIENT),
      x: leftX,
      align: "left",
    },
    {
      label: "TANGGAL",
      // Both empty: render the same em dash used by the other empty header
      // cells (formatDate itself also falls back to "—" on invalid input).
      value:
        detail.date || detail.createdAt
          ? formatDate(detail.date || detail.createdAt)
          : "—",
      x: rightX,
      align: "right",
    },
    {
      label: "LOKASI",
      value: clampText(detail.location || "—", MAX_HEADER_TEXT),
      x: leftX,
      align: "left",
    },
    {
      label: "JUMLAH ITEM",
      value: `${detail.items.length} pekerjaan`,
      x: rightX,
      align: "right",
    },
  ];

  for (let index = 0; index < cells.length; index += 2) {
    const row = cells.slice(index, index + 2);
    let rowHeight = 0;

    for (const cell of row) {
      doc.setFont("helvetica", "normal");
      doc.setFontSize(7);
      doc.setTextColor(MUTED.r, MUTED.g, MUTED.b);
      doc.text(cell.label, cell.x, y, { align: cell.align });

      doc.setFont("helvetica", "normal");
      doc.setFontSize(9.5);
      doc.setTextColor(INK.r, INK.g, INK.b);
      const lines = doc.splitTextToSize(cell.value, columnWidth);
      doc.text(lines, cell.x, y + 11, { align: cell.align });

      rowHeight = Math.max(rowHeight, lines.length * 12);
    }

    y += 11 + rowHeight + 9;
  }

  return y + 4;
}

/** Header kecil pada halaman lanjutan. */
function drawRunningHeader(doc: PdfDocument, detail: RabDocumentDetail) {
  doc.setFont("helvetica", "bold");
  doc.setFontSize(8);
  doc.setTextColor(MUTED.r, MUTED.g, MUTED.b);
  doc.text("RENCANA ANGGARAN BIAYA", MARGIN.left, MARGIN.top - 10);

  doc.setFont("helvetica", "normal");
  const project = doc.splitTextToSize(
    detail.projectName || detail.title,
    CONTENT_WIDTH - 180,
  )[0];
  doc.text(project, PAGE_WIDTH - MARGIN.right, MARGIN.top - 10, {
    align: "right",
  });

  doc.setDrawColor(LINE.r, LINE.g, LINE.b);
  doc.setLineWidth(0.5);
  doc.line(MARGIN.left, MARGIN.top - 4, PAGE_WIDTH - MARGIN.right, MARGIN.top - 4);
}

function drawFooter(
  doc: PdfDocument,
  page: number,
  totalPages: number,
  profile: CompanyProfile,
) {
  const y = PAGE_HEIGHT - MARGIN.bottom + 22;

  doc.setDrawColor(LINE.r, LINE.g, LINE.b);
  doc.setLineWidth(0.5);
  doc.line(MARGIN.left, y - 12, PAGE_WIDTH - MARGIN.right, y - 12);

  doc.setFont("helvetica", "normal");
  doc.setFontSize(7.5);
  doc.setTextColor(MUTED.r, MUTED.g, MUTED.b);
  // Branding aplikasi selalu tampil; identitas perusahaan hanya ditambahkan
  // bila diisi, tanpa pemisah menggantung.
  const footerText = [profile.name.trim(), "Dibuat dengan RAB Mini"]
    .filter(Boolean)
    .join("  ·  ");
  doc.text(footerText, MARGIN.left, y);
  doc.text(`Halaman ${page} dari ${totalPages}`, PAGE_WIDTH - MARGIN.right, y, {
    align: "right",
  });
}

function recapBoxHeight(data: RabPdfData): number {
  return data.ppnEnabled === true ? 120 : 58;
}

/** Kotak rekapitulasi total. */
function drawRecap(
  doc: PdfDocument,
  data: RabPdfData,
  startY: number,
): number {
  const boxWidth = 260;
  const boxHeight = recapBoxHeight(data);
  const x = PAGE_WIDTH - MARGIN.right - boxWidth;
  const y = startY;

  doc.setFillColor(ACCENT.r, ACCENT.g, ACCENT.b);
  doc.rect(x, y, boxWidth, 22, "F");

  doc.setFont("helvetica", "bold");
  doc.setFontSize(8.5);
  doc.setTextColor(255, 255, 255);
  doc.text("RINGKASAN TOTAL", x + 10, y + 14.5);

  doc.setFont("helvetica", "normal");
  doc.setFontSize(8);
  doc.text(`${data.itemCount} item pekerjaan`, x + boxWidth - 10, y + 14.5, {
    align: "right",
  });

  doc.setDrawColor(LINE.r, LINE.g, LINE.b);
  doc.setLineWidth(0.5);
  doc.rect(x, y + 22, boxWidth, boxHeight - 22, "S");

  if (data.ppnEnabled === true) {
    const subtotal = data.subtotal ?? 0;
    const ppnAmount = data.ppnAmount ?? 0;
    const grandTotal = data.grandTotal ?? data.total;
    const ppnRate = data.ppnRate ?? 0;

    doc.setFont("helvetica", "bold");
    doc.setFontSize(8.5);
    doc.setTextColor(INK.r, INK.g, INK.b);
    doc.text("Subtotal", x + 10, y + 38);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(9);
    doc.text(`Rp ${formatRupiah(subtotal)}`, x + boxWidth - 10, y + 49, {
      align: "right",
    });

    doc.setFont("helvetica", "bold");
    doc.setFontSize(8.5);
    doc.text(`PPN (${formatPercentLabel(ppnRate)})`, x + 10, y + 62);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(9);
    doc.text(`Rp ${formatRupiah(ppnAmount)}`, x + boxWidth - 10, y + 73, {
      align: "right",
    });

    doc.setDrawColor(LINE.r, LINE.g, LINE.b);
    doc.setLineWidth(0.5);
    doc.line(x + 10, y + 80, x + boxWidth - 10, y + 80);

    doc.setFont("helvetica", "bold");
    doc.setFontSize(9.5);
    doc.setTextColor(INK.r, INK.g, INK.b);
    doc.text("GRAND TOTAL", x + 10, y + 94);
    doc.setFontSize(12.5);
    doc.text(`Rp ${formatRupiah(grandTotal)}`, x + boxWidth - 10, y + 106, {
      align: "right",
    });

    return y + boxHeight;
  }

  doc.setFont("helvetica", "bold");
  doc.setFontSize(9);
  doc.setTextColor(INK.r, INK.g, INK.b);
  doc.text("TOTAL BIAYA RAB", x + 10, y + 38);

  doc.setFontSize(12.5);
  doc.text(`Rp ${formatRupiah(data.total)}`, x + boxWidth - 10, y + 49, {
    align: "right",
  });

  return y + boxHeight;
}

const RECAP_COLUMN_WIDTHS = {
  no: 28,
  group: 267.28,
  item: 42,
  amount: 118,
  percent: 60,
};

/** Ruang minimum agar tabel detail tidak dimulai dengan 1 baris yatim. */
const DETAIL_MIN_START_SPACE = 120;

/**
 * Blok "Rekapitulasi per Kelompok" di atas tabel detail.
 * Mengembalikan Y akhir blok (finalY autoTable) untuk menentukan posisi tabel
 * detail berikutnya.
 */
function drawGroupRecapTable(
  doc: PdfDocument,
  autoTable: AutoTableModule["autoTable"],
  data: RabPdfData,
  sectionTopY: number,
): number {
  const recap = data.recap;
  const total = recap.total;

  const body: CellDef[][] =
    recap.rows.length > 0
      ? recap.rows.map((row, index) => [
          { content: String(index + 1), styles: { halign: "center" } },
          { content: row.label, styles: { halign: "left" } },
          { content: String(row.itemCount), styles: { halign: "center" } },
          { content: formatRupiah(row.amount), styles: { halign: "right" } },
          {
            content: formatRecapPercent(row.amount, total),
            styles: { halign: "right" },
          },
        ])
      : [
          [
            {
              content: "Belum ada item pekerjaan",
              colSpan: 5,
              styles: {
                halign: "center",
                fontStyle: "italic",
                textColor: [MUTED.r, MUTED.g, MUTED.b],
              },
            },
          ],
        ];

  const startY = sectionTopY + 16;

  autoTable(doc, {
    startY,
    margin: {
      left: MARGIN.left,
      right: MARGIN.right,
      top: CONTINUATION_TOP,
      bottom: MARGIN.bottom,
    },
    head: [["No", "Uraian Kelompok Pekerjaan", "Item", "Jumlah Harga (Rp)", "%"]],
    body,
    foot: [
      [
        {
          content: data.ppnEnabled === true ? "SUBTOTAL" : "GRAND TOTAL",
          colSpan: 3,
          styles: { halign: "right" },
        },
        { content: formatRupiah(total), styles: { halign: "right" } },
        {
          content: total > 0 ? "100%" : "0%",
          styles: { halign: "right" },
        },
      ],
    ],
    theme: "grid",
    showHead: "everyPage",
    showFoot: "lastPage",
    rowPageBreak: "avoid",
    styles: {
      font: "helvetica",
      fontSize: 8.2,
      cellPadding: { top: 4, right: 5, bottom: 4, left: 5 },
      lineColor: [LINE.r, LINE.g, LINE.b],
      lineWidth: 0.4,
      textColor: [INK.r, INK.g, INK.b],
      overflow: "linebreak",
      valign: "middle",
    },
    headStyles: {
      fillColor: [ACCENT.r, ACCENT.g, ACCENT.b],
      textColor: [255, 255, 255],
      fontStyle: "bold",
      fontSize: 8.2,
      halign: "center",
      lineColor: [ACCENT.r, ACCENT.g, ACCENT.b],
    },
    footStyles: {
      fillColor: [ACCENT.r, ACCENT.g, ACCENT.b],
      textColor: [255, 255, 255],
      fontStyle: "bold",
      fontSize: 8.4,
      lineColor: [ACCENT.r, ACCENT.g, ACCENT.b],
    },
    alternateRowStyles: { fillColor: [STRIPE.r, STRIPE.g, STRIPE.b] },
    columnStyles: {
      0: { cellWidth: RECAP_COLUMN_WIDTHS.no, halign: "center" },
      1: { cellWidth: RECAP_COLUMN_WIDTHS.group, halign: "left" },
      2: { cellWidth: RECAP_COLUMN_WIDTHS.item, halign: "center" },
      3: { cellWidth: RECAP_COLUMN_WIDTHS.amount, halign: "right" },
      4: { cellWidth: RECAP_COLUMN_WIDTHS.percent, halign: "right" },
    },
  });

  const state = doc as unknown as { lastAutoTable?: { finalY: number } };
  return state.lastAutoTable?.finalY ?? startY;
}

/** Blok tanda tangan tiga kolom. */
function drawSignatureBlock(
  doc: PdfDocument,
  startY: number,
  preparedBy?: string,
) {
  const labels = ["Dibuat oleh", "Diperiksa oleh", "Disetujui oleh"];
  const columnWidth = CONTENT_WIDTH / labels.length;
  const lineY = startY + 62;

  doc.setFont("helvetica", "normal");
  doc.setFontSize(8.5);
  doc.setTextColor(INK.r, INK.g, INK.b);

  labels.forEach((label, index) => {
    const centerX = MARGIN.left + columnWidth * index + columnWidth / 2;
    doc.text(label, centerX, startY + 10, { align: "center" });

    doc.setDrawColor(160, 170, 185);
    doc.setLineWidth(0.5);
    doc.setLineDashPattern([1.5, 1.5], 0);
    doc.line(centerX - 62, lineY, centerX + 62, lineY);
    doc.setLineDashPattern([], 0);

    const prepared = preparedBy?.trim();
    if (index === 0 && prepared) {
      doc.setFontSize(7.5);
      doc.setTextColor(MUTED.r, MUTED.g, MUTED.b);
      const lines = doc.splitTextToSize(prepared, columnWidth - 24);
      doc.text(lines, centerX, lineY + 11, { align: "center" });
    }
    doc.setFontSize(8.5);
    doc.setTextColor(INK.r, INK.g, INK.b);
  });

  return lineY + 30;
}

/* -------------------------------------------------------------------------- */
/*  Gaya baris tabel (heading, item, subtotal)                                */
/* -------------------------------------------------------------------------- */

const COLUMN_WIDTHS = {
  no: 30,
  description: 189.28,
  volume: 54,
  unit: 44,
  price: 94,
  amount: 104,
};

const DESCRIPTION_PADDING = 10;
const INDENT_STEP = 9;
const MAX_INDENT = 3;
const ITEM_FONT_SIZE = 8.6;
const ITEM_LINE_HEIGHT = ITEM_FONT_SIZE * 1.15;
const CELL_PADDING_Y = 9;
/** Perkiraan tinggi header tabel (dipakai perhitungan pagination). */
const HEAD_ROW_HEIGHT = 22;

const HEADING_STYLES: Record<0 | 1 | 2, CellDef["styles"]> = {
  0: {
    fontStyle: "bold",
    fontSize: 9.6,
    fillColor: [ACCENT.r, ACCENT.g, ACCENT.b],
    textColor: [255, 255, 255],
    cellPadding: { top: 5.5, right: 5, bottom: 5.5, left: 5 },
  },
  1: {
    fontStyle: "bold",
    fontSize: 9.2,
    fillColor: [232, 238, 247],
    textColor: [30, 41, 59],
    cellPadding: { top: 4.5, right: 5, bottom: 4.5, left: 12 },
  },
  2: {
    fontStyle: "bold",
    fontSize: 8.8,
    fillColor: [243, 246, 250],
    textColor: [30, 41, 59],
    cellPadding: { top: 4, right: 5, bottom: 4, left: 22 },
  },
};

const SUBTOTAL_STYLES: Record<0 | 1 | 2, CellDef["styles"]> = {
  0: {
    fontStyle: "bold",
    fontSize: 9,
    fillColor: [222, 231, 243],
    textColor: [23, 23, 23],
  },
  1: {
    fontStyle: "bold",
    fontSize: 8.6,
    fillColor: [241, 245, 250],
    textColor: [30, 41, 59],
  },
  2: {
    fontStyle: "normal",
    fontSize: 8.4,
    fillColor: [250, 251, 253],
    textColor: [MUTED.r, MUTED.g, MUTED.b],
  },
};

const GRAND_TOTAL_STYLES: CellDef["styles"] = {
  fontStyle: "bold",
  fontSize: 9.6,
  fillColor: [ACCENT.r, ACCENT.g, ACCENT.b],
  textColor: [255, 255, 255],
};

const SUMMARY_SUBTOTAL_STYLES: CellDef["styles"] = {
  fontStyle: "bold",
  fontSize: 9,
  fillColor: [222, 231, 243],
  textColor: [23, 23, 23],
};

const PPN_STYLES: CellDef["styles"] = {
  fontStyle: "normal",
  fontSize: 8.8,
  fillColor: [232, 238, 247],
  textColor: [23, 23, 23],
};

/** Ubah baris PDF menjadi sel autoTable (heading & subtotal memakai colSpan). */
export function buildPdfBodyRows(rows: RabPdfRow[]): CellDef[][] {
  return rows.map((row) => {
    if (row.kind === "heading") {
      const level = row.level ?? 0;
      return [
        {
          content: row.text,
          colSpan: 6,
          styles: { ...HEADING_STYLES[level], halign: "left" },
        },
      ];
    }

    if (row.kind === "subtotal") {
      const level = row.level ?? 0;
      return [
        {
          content: row.text,
          colSpan: 5,
          styles: { ...SUBTOTAL_STYLES[level], halign: "right" },
        },
        {
          content: formatRupiah(row.amount ?? 0),
          styles: { ...SUBTOTAL_STYLES[level], halign: "right" },
        },
      ];
    }

    if (row.kind === "subtotal_total") {
      return [
        {
          content: row.text,
          colSpan: 5,
          styles: { ...SUMMARY_SUBTOTAL_STYLES, halign: "right" },
        },
        {
          content: formatRupiah(row.amount ?? 0),
          styles: { ...SUMMARY_SUBTOTAL_STYLES, halign: "right" },
        },
      ];
    }

    if (row.kind === "ppn") {
      return [
        {
          content: row.text,
          colSpan: 5,
          styles: { ...PPN_STYLES, halign: "right" },
        },
        {
          content: formatRupiah(row.amount ?? 0),
          styles: { ...PPN_STYLES, halign: "right" },
        },
      ];
    }

    if (row.kind === "grand_total") {
      return [
        {
          content: row.text,
          colSpan: 5,
          styles: { ...GRAND_TOTAL_STYLES, halign: "right" },
        },
        {
          content: formatRupiah(row.amount ?? 0),
          styles: { ...GRAND_TOTAL_STYLES, halign: "right" },
        },
      ];
    }

    return [
      { content: String(row.index ?? ""), styles: { halign: "center" } },
      {
        content: row.text,
        styles: {
          cellPadding: {
            top: 4.5,
            right: 5,
            bottom: 4.5,
            left: DESCRIPTION_PADDING + Math.min(row.indent, MAX_INDENT) * INDENT_STEP,
          },
        },
      },
      {
        content: formatPdfVolume(
          row.volume ?? 0,
          row.unitPrice ?? 0,
          row.amount ?? 0,
        ),
        styles: { halign: "right" },
      },
      { content: row.unit ?? "", styles: { halign: "center" } },
      { content: formatRupiah(row.unitPrice ?? 0), styles: { halign: "right" } },
      { content: formatRupiah(row.amount ?? 0), styles: { halign: "right" } },
    ];
  });
}

function measureLineCount(doc: PdfDocument, text: string, width: number): number {
  const value = text || " ";
  return Math.max(1, doc.splitTextToSize(value, Math.max(12, width)).length);
}

const SUBTOTAL_SPAN_WIDTH =
  COLUMN_WIDTHS.no +
  COLUMN_WIDTHS.description +
  COLUMN_WIDTHS.volume +
  COLUMN_WIDTHS.unit +
  COLUMN_WIDTHS.price;

/** Perkiraan tinggi satu baris tabel (untuk memutus halaman). */
export function estimatePdfRowHeight(doc: PdfDocument, row: RabPdfRow): number {
  if (row.kind === "heading") {
    const level = row.level ?? 0;
    const fontSize = level === 0 ? 9.6 : level === 1 ? 9.2 : 8.8;
    const leftPadding = level === 0 ? 5 : level === 1 ? 12 : 22;
    const base = level === 0 ? 24 : level === 1 ? 22 : 20;
    const lines = measureLineCount(
      doc,
      row.text,
      CONTENT_WIDTH - leftPadding - 5,
    );
    return base + (lines - 1) * fontSize * 1.15;
  }

  if (row.kind === "subtotal") {
    const level = row.level ?? 0;
    const fontSize = level === 0 ? 9 : level === 1 ? 8.6 : 8.4;
    const lines = Math.max(
      measureLineCount(doc, row.text, SUBTOTAL_SPAN_WIDTH - 10),
      measureLineCount(doc, formatRupiah(row.amount ?? 0), COLUMN_WIDTHS.amount - 10),
    );
    return 17 + (lines - 1) * fontSize * 1.15;
  }

  if (row.kind === "subtotal_total" || row.kind === "ppn") {
    const fontSize = row.kind === "subtotal_total" ? 9 : 8.8;
    const lines = Math.max(
      measureLineCount(doc, row.text, SUBTOTAL_SPAN_WIDTH - 10),
      measureLineCount(doc, formatRupiah(row.amount ?? 0), COLUMN_WIDTHS.amount - 10),
    );
    return 17 + (lines - 1) * fontSize * 1.15;
  }

  if (row.kind === "grand_total") {
    const lines = Math.max(
      measureLineCount(doc, row.text, SUBTOTAL_SPAN_WIDTH - 10),
      measureLineCount(doc, formatRupiah(row.amount ?? 0), COLUMN_WIDTHS.amount - 10),
    );
    return 22 + (lines - 1) * 9.6 * 1.15;
  }

  const descriptionWidth = Math.max(
    40,
    COLUMN_WIDTHS.description -
      DESCRIPTION_PADDING -
      Math.min(row.indent, MAX_INDENT) * INDENT_STEP,
  );
  const lines = Math.max(
    measureLineCount(doc, row.text, descriptionWidth),
    measureLineCount(
      doc,
      formatPdfVolume(row.volume ?? 0, row.unitPrice ?? 0, row.amount ?? 0),
      COLUMN_WIDTHS.volume - 10,
    ),
    measureLineCount(doc, String(row.index ?? ""), COLUMN_WIDTHS.no - 10),
    measureLineCount(doc, row.unit ?? "", COLUMN_WIDTHS.unit - 10),
    measureLineCount(
      doc,
      formatRupiah(row.unitPrice ?? 0),
      COLUMN_WIDTHS.price - 10,
    ),
    measureLineCount(
      doc,
      formatRupiah(row.amount ?? 0),
      COLUMN_WIDTHS.amount - 10,
    ),
  );

  return lines * ITEM_LINE_HEIGHT + CELL_PADDING_Y + 2.5;
}

/**
 * Pecah baris menjadi halaman.
 *
 * Aturan yang dijaga:
 * - Heading tidak ditinggal sendirian di dasar halaman (disediakan ruang untuk
 *   baris berikutnya).
 * - Subtotal selalu menempel pada item terakhir cakupannya: item + subtotal
 *   diperlakukan sebagai satu blok, sehingga subtotal tidak membuka halaman
 *   sendirian dan tidak terpisah dari angkanya.
 * - Satu baris tidak pernah dibelah dua halaman (`rowPageBreak: "avoid"`).
 * - Bila blok pertama sekalipun tidak muat di `firstStartY` (mis. sangat dekat
 *   dasar halaman), blok itu ditunda ke halaman baru: hasil berupa chunk
 *   kosong di depan, yang dilewati penyusun dokumen.
 */
export function paginatePdfRows(
  doc: PdfDocument,
  rows: RabPdfRow[],
  firstStartY: number,
): RabPdfRow[][] {
  const pageBottom = PAGE_HEIGHT - MARGIN.bottom;

  // Blok: satu baris, satu item yang langsung diikuti subtotal beruntun,
  // atau blok ringkasan akhir (SUBTOTAL/PPN/GRAND TOTAL) yang tidak dipisah.
  const blocks: {
    rows: RabPdfRow[];
    height: number;
    kind: RabPdfRow["kind"];
    groupLabel: string | null;
  }[] = [];
  const isSummaryKind = (kind: RabPdfRow["kind"]) =>
    kind === "subtotal_total" || kind === "ppn" || kind === "grand_total";
  const isDetailKind = (kind: RabPdfRow["kind"]) =>
    kind === "item" || kind === "subtotal";

  let activeGroup: string | null = null;
  for (let index = 0; index < rows.length; index += 1) {
    const rowsInBlock = [rows[index]];
    let last = index;

    if (rows[index].kind === "item") {
      while (last + 1 < rows.length && rows[last + 1].kind === "subtotal") {
        last += 1;
        rowsInBlock.push(rows[last]);
      }
    } else if (isSummaryKind(rows[index].kind)) {
      while (last + 1 < rows.length && isSummaryKind(rows[last + 1].kind)) {
        last += 1;
        rowsInBlock.push(rows[last]);
      }
    }

    if (rows[index].kind === "heading" && (rows[index].level ?? 0) === 0) {
      activeGroup = rows[index].text;
    }

    blocks.push({
      rows: rowsInBlock,
      height: rowsInBlock.reduce(
        (total, row) => total + estimatePdfRowHeight(doc, row),
        0,
      ),
      kind: rows[index].kind,
      groupLabel: isDetailKind(rows[index].kind) ? activeGroup : null,
    });
    index = last;
  }

  const chunks: RabPdfRow[][] = [];
  let current: RabPdfRow[] = [];
  const freshPageTopY = CONTINUATION_TOP + HEAD_ROW_HEIGHT;
  let y = firstStartY + HEAD_ROW_HEIGHT;

  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index];
    let required = block.height;

    // Heading butuh ruang untuk heading lanjutan + blok isi pertama, agar tidak
    // menggantung sendirian di dasar halaman.
    if (block.kind === "heading") {
      let look = index + 1;
      while (look < blocks.length && blocks[look].kind === "heading") {
        required += blocks[look].height;
        look += 1;
      }
      if (look < blocks.length) required += blocks[look].height;
    }

    // Break before this block when it does not fit. The fresh-page-top guard
    // prevents an endless defer of a block taller than a page, and also
    // covers an extreme firstStartY: with an empty current chunk the first
    // block defers to a fresh page (leading empty chunk) instead of
    // stranding its heading at the bottom of the current page.
    if (y + required > pageBottom && y > freshPageTopY) {
      chunks.push(current);
      current = [];
      y = freshPageTopY;
    }

    // Bila halaman baru dimulai di tengah kelompok, sisipkan heading
    // "(lanjutan)" agar item pertama di halaman lanjutan tetap punya konteks
    // kelompok yang jelas.
    if (
      current.length === 0 &&
      block.groupLabel &&
      isDetailKind(block.kind) &&
      chunks.length > 0
    ) {
      const continuationRow: RabPdfRow = {
        kind: "heading",
        level: 0,
        text: `${block.groupLabel} (lanjutan)`,
        indent: 0,
        continuation: true,
      };
      current.push(continuationRow);
      y += estimatePdfRowHeight(doc, continuationRow);
    }

    current.push(...block.rows);
    y += block.height;
  }

  if (current.length > 0) chunks.push(current);
  return chunks.length > 0 ? chunks : [[]];
}

/* -------------------------------------------------------------------------- */
/*  Susun dokumen                                                             */
/* -------------------------------------------------------------------------- */

export async function buildRabPdf(
  detail: RabDocumentDetail,
  options: RabPdfOptions = {},
): Promise<PdfDocument> {
  const { jsPDF, autoTable } = await loadPdfLibraries();
  const data = buildRabPdfData(detail);
  const profile = options.company ?? companyProfile;

  const doc = new jsPDF({
    orientation: "portrait",
    unit: "pt",
    format: "a4",
    compress: options.compress ?? true,
  }) as PdfDocument;

  doc.setProperties({
    title: `RAB ${detail.projectName}`.trim(),
    subject: detail.title,
    author: profile.name.trim() || "RAB Mini",
    creator: "RAB Mini",
  });

  const headerBottomY = drawDocumentHeader(doc, detail, profile);

  // Blok Rekapitulasi per Kelompok di atas tabel detail.
  doc.setFont("helvetica", "bold");
  doc.setFontSize(9.4);
  doc.setTextColor(ACCENT.r, ACCENT.g, ACCENT.b);
  doc.text("REKAPITULASI PER KELOMPOK", MARGIN.left, headerBottomY + 2);

  const recapEndY = drawGroupRecapTable(
    doc,
    autoTable,
    data,
    headerBottomY + 2,
  );
  let tableStartY = recapEndY + 16;
  if (PAGE_HEIGHT - MARGIN.bottom - tableStartY < DETAIL_MIN_START_SPACE) {
    doc.addPage();
    tableStartY = CONTINUATION_TOP;
  }

  // Ukuran font tabel harus aktif sebelum paginasi agar splitTextToSize
  // mengukur tinggi baris dengan skala yang benar.
  doc.setFont("helvetica", "normal");
  doc.setFontSize(ITEM_FONT_SIZE);
  const chunks = paginatePdfRows(doc, data.rows, tableStartY);
  let tableEndY = tableStartY;

  // paginatePdfRows dapat memimpin dengan chunk kosong bila blok pertama
  // harus ditunda ke halaman baru (firstStartY ekstrem). Chunk kosong itu
  // dilewati dan chunk nyata pertama dimulai di halaman baru; bila semua
  // chunk kosong (baris kosong), perilaku lama dipertahankan apa adanya.
  const firstChunkDeferred = chunks.length > 1 && chunks[0].length === 0;
  const renderableChunks = chunks.filter((chunk) => chunk.length > 0);
  const effectiveChunks = renderableChunks.length > 0 ? renderableChunks : chunks;

  effectiveChunks.forEach((chunk, index) => {
    if (index > 0 || (index === 0 && firstChunkDeferred)) doc.addPage();
    const chunkStartY =
      index === 0 && !firstChunkDeferred ? tableStartY : CONTINUATION_TOP;

    autoTable(doc, {
      startY: chunkStartY,
      margin: {
        left: MARGIN.left,
        right: MARGIN.right,
        top: CONTINUATION_TOP,
        bottom: MARGIN.bottom,
      },
      head: [
        [
          "No.",
          "Uraian Pekerjaan",
          "Volume",
          "Satuan",
          "Harga Satuan (Rp)",
          "Jumlah Harga (Rp)",
        ],
      ],
      body: buildPdfBodyRows(chunk),
      theme: "grid",
      showHead: "everyPage",
      rowPageBreak: "avoid",
      styles: {
        font: "helvetica",
        fontSize: ITEM_FONT_SIZE,
        cellPadding: { top: 4.5, right: 5, bottom: 4.5, left: 5 },
        lineColor: [214, 222, 232],
        lineWidth: 0.4,
        textColor: [30, 41, 59],
        overflow: "linebreak",
        valign: "middle",
      },
      headStyles: {
        fillColor: [33, 55, 92],
        textColor: [255, 255, 255],
        fontStyle: "bold",
        fontSize: 8.4,
        halign: "center",
        lineColor: [33, 55, 92],
      },
      alternateRowStyles: { fillColor: [STRIPE.r, STRIPE.g, STRIPE.b] },
      columnStyles: {
        0: { cellWidth: COLUMN_WIDTHS.no, halign: "center" },
        1: { cellWidth: COLUMN_WIDTHS.description, halign: "left" },
        2: { cellWidth: COLUMN_WIDTHS.volume, halign: "right" },
        3: { cellWidth: COLUMN_WIDTHS.unit, halign: "center" },
        4: { cellWidth: COLUMN_WIDTHS.price, halign: "right" },
        5: { cellWidth: COLUMN_WIDTHS.amount, halign: "right" },
      },
    });

    const state = doc as unknown as { lastAutoTable?: { finalY: number } };
    tableEndY = state.lastAutoTable?.finalY ?? chunkStartY;
  });

  let y = tableEndY + 20;

  // Rekapitulasi tidak boleh terpisah dari totalnya.
  if (y + recapBoxHeight(data) + 16 > PAGE_HEIGHT - MARGIN.bottom) {
    doc.addPage();
    y = CONTINUATION_TOP;
  }
  y = drawRecap(doc, data, y);

  // Blok tanda tangan butuh ~130 pt; pindahkan ke halaman baru bila sempit.
  if (y + 130 > PAGE_HEIGHT - MARGIN.bottom) {
    doc.addPage();
    y = CONTINUATION_TOP;
  }
  drawSignatureBlock(doc, y + 34, options.preparedBy);

  // Header halaman lanjutan + footer nomor halaman.
  const totalPages = doc.getNumberOfPages();
  for (let page = 1; page <= totalPages; page += 1) {
    doc.setPage(page);
    if (page > 1) drawRunningHeader(doc, detail);
    drawFooter(doc, page, totalPages, profile);
  }

  return doc;
}

/** Buat PDF lalu unduh. Mengembalikan nama file yang dipakai. */
export async function downloadRabPdf(
  detail: RabDocumentDetail,
  options: RabPdfOptions = {},
): Promise<string> {
  const fileName = rabPdfFileName(detail);
  const doc = await buildRabPdf(detail, options);
  doc.save(fileName);
  return fileName;
}
