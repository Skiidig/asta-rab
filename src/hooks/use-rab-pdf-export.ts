"use client";

import { useCallback, useState } from "react";
import { toast } from "sonner";

import { useAuth } from "@/components/providers/auth-provider";
import { useData } from "@/components/providers/data-provider";
import { toErrorMessage } from "@/lib/errors";

/**
 * Unduh dokumen RAB sebagai PDF.
 *
 * Data diambil dari workspace yang sudah dimuat lewat RLS, jadi pengguna hanya
 * bisa mengekspor dokumen miliknya — id milik pengguna lain tidak ada di state
 * dan berakhir pada pesan "tidak ditemukan".
 */
export function useRabPdfExport() {
  const { getExportSnapshot } = useData();
  const { user, companyProfile } = useAuth();
  const [exportingId, setExportingId] = useState<string | null>(null);

  const exportPdf = useCallback(
    async (documentId: string) => {
      setExportingId(documentId);

      try {
        let detail;
        try {
          detail = await getExportSnapshot(documentId);
        } catch (caught) {
          toast.error("Perubahan belum tersimpan", {
            description: `Ekspor dibatalkan. ${toErrorMessage(caught)}`,
          });
          return;
        }

        if (!detail) {
          toast.error("Dokumen RAB tidak ditemukan", {
            description: "Muat ulang halaman lalu coba lagi.",
          });
          return;
        }

        if (detail.items.length === 0) {
          toast.info("Belum ada item pekerjaan", {
            description:
              "Tambahkan minimal satu item pekerjaan sebelum mengekspor PDF.",
          });
          return;
        }

        const { downloadRabPdf, rabPdfFileName } = await import("@/lib/rab-pdf");
        const fileName = rabPdfFileName(detail);
        // Nama penanggung jawab dari metadata profil; jangan pernah mencetak
        // alamat email mentah atau placeholder ke dokumen resmi.
        const fullName = (
          user?.user_metadata as { full_name?: unknown } | undefined
        )?.full_name;
        const preparedBy =
          typeof fullName === "string" && fullName.trim()
            ? fullName.trim()
            : undefined;
        await downloadRabPdf(detail, {
          preparedBy,
          company: companyProfile,
        });
        toast.success("PDF berhasil dibuat", { description: fileName });
      } catch (caught) {
        toast.error("Gagal membuat PDF", {
          description: toErrorMessage(caught),
        });
      } finally {
        setExportingId(null);
      }
    },
    [getExportSnapshot, user, companyProfile],
  );

  return { exportPdf, exportingId };
}
