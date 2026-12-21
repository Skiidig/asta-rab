"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { FolderKanban } from "lucide-react";
import { toast } from "sonner";

import { useData } from "@/components/providers/data-provider";
import { EmptyState } from "@/components/shared/empty-state";
import { Button, ButtonLink } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { DB_LIMITS } from "@/lib/db-limits";
import { toErrorMessage } from "@/lib/errors";
import { formatPercentLabel } from "@/lib/format";
import { DEFAULT_PPN_RATE, normalizePercent } from "@/lib/rab-calc";
import type { RabDocument } from "@/types";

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
 * Create or edit a RAB document's metadata. Controlled and mounted only while
 * open. New documents start with an empty work-items list.
 */
export function RabDocumentDialog({
  open,
  onOpenChange,
  document,
  initialProjectId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** When present, the dialog edits this document instead of creating one. */
  document?: RabDocument;
  /** Preselects a project when creating from a project page. */
  initialProjectId?: string;
}) {
  const { projects, status, error, refresh } = useData();
  const [saving, setSaving] = useState(false);

  if (!open) return null;

  function handleOpenChange(next: boolean) {
    // Tahan Esc/klik luar/tombol tutup selama penyimpanan berjalan.
    if (saving) return;
    onOpenChange(next);
  }

  return (
    <Dialog open onOpenChange={handleOpenChange}>
      <DialogContent aria-busy={status === "loading" || saving || undefined}>
        {status !== "ready" ? (
          <>
            <DialogHeader>
              <DialogTitle>
                {status === "error"
                  ? "Daftar proyek tidak tersedia"
                  : "Memuat daftar proyek…"}
              </DialogTitle>
              <DialogDescription>
                {status === "error"
                  ? (error ?? "Gagal memuat proyek dari Supabase.")
                  : "Tunggu sebentar, data proyek sedang diambil dari database."}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              {status === "error" ? (
                <Button variant="secondary" onClick={() => void refresh()}>
                  Coba lagi
                </Button>
              ) : null}
              <Button variant="secondary" onClick={() => handleOpenChange(false)}>
                Tutup
              </Button>
            </DialogFooter>
          </>
        ) : projects.length === 0 ? (
          <>
            <DialogHeader>
              <DialogTitle>Belum ada proyek</DialogTitle>
              <DialogDescription>
                Setiap dokumen RAB harus terhubung ke satu proyek. Buat proyek
                terlebih dahulu, lalu tambahkan dokumen RAB.
              </DialogDescription>
            </DialogHeader>
            <div className="px-6 py-5">
              <EmptyState
                icon={FolderKanban}
                title="Buat proyek dulu"
                description="Dokumen RAB tidak dapat berdiri sendiri tanpa proyek induk."
                compact
              />
            </div>
            <DialogFooter>
              <Button variant="secondary" onClick={() => handleOpenChange(false)}>
                Tutup
              </Button>
              <ButtonLink href="/projects" onClick={() => handleOpenChange(false)}>
                Ke halaman Proyek
              </ButtonLink>
            </DialogFooter>
          </>
        ) : (
          <DocumentForm
            key={document?.id ?? "new"}
            document={document}
            initialProjectId={initialProjectId}
            saving={saving}
            onSavingChange={setSaving}
            onCancel={() => handleOpenChange(false)}
            onSaved={() => onOpenChange(false)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function DocumentForm({
  document,
  initialProjectId,
  saving,
  onSavingChange,
  onCancel,
  onSaved,
}: {
  document?: RabDocument;
  initialProjectId?: string;
  saving: boolean;
  onSavingChange: (saving: boolean) => void;
  onCancel: () => void;
  onSaved: () => void;
}) {
  const router = useRouter();
  const { projects, createDocument, updateDocument } = useData();

  const projectOptions = projects.map((project) => ({
    value: project.id,
    label: project.name,
  }));

  const defaultProjectId =
    document?.projectId ??
    (initialProjectId &&
    projects.some((project) => project.id === initialProjectId)
      ? initialProjectId
      : projects[0]?.id) ??
    "";

  const [projectId, setProjectId] = useState(defaultProjectId);
  const [title, setTitle] = useState(document?.title ?? "");
  const [date, setDate] = useState(document?.date ?? "");
  const [ppnEnabled, setPpnEnabled] = useState(document?.ppnEnabled === true);
  const [ppnRate, setPpnRate] = useState(
    String(document?.ppnRate ?? DEFAULT_PPN_RATE),
  );
  const [ppnError, setPpnError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const editing = Boolean(document);
  const rateHint = formatPercentLabel(
    normalizePercent(
      parsePercentInput(ppnRate) ?? document?.ppnRate ?? DEFAULT_PPN_RATE,
      DEFAULT_PPN_RATE,
    ),
  );

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;

    const trimmedTitle = title.trim();
    if (!projectId) {
      setError("Pilih proyek untuk dokumen RAB ini.");
      return;
    }
    if (!trimmedTitle) {
      setError("Judul dokumen wajib diisi.");
      return;
    }
    if (trimmedTitle.length > DB_LIMITS.documentTitle) {
      setError(`Judul dokumen maksimal ${DB_LIMITS.documentTitle} karakter.`);
      return;
    }

    const parsedRate = parsePercentInput(ppnRate);
    if (ppnEnabled && parsedRate === null) {
      setPpnError(
        "Tarif PPN harus berupa angka 0–100 dengan maksimal 2 desimal.",
      );
      return;
    }
    const normalizedRate = normalizePercent(
      parsedRate ?? document?.ppnRate ?? DEFAULT_PPN_RATE,
      DEFAULT_PPN_RATE,
    );

    onSavingChange(true);
    setError(null);
    setPpnError(null);

    try {
      if (editing && document) {
        await updateDocument(document.id, {
          projectId,
          title: trimmedTitle,
          date,
          ppnEnabled,
          ppnRate: normalizedRate,
        });
        toast.success("Dokumen RAB diperbarui", { description: trimmedTitle });
        onSaved();
        return;
      }

      const created = await createDocument({
        projectId,
        title: trimmedTitle,
        date,
        ppnEnabled,
        ppnRate: normalizedRate,
      });
      toast.success("Dokumen RAB dibuat", {
        description: `${created.number} · ${created.title}`,
      });
      onSaved();
      router.push(`/rab/${created.id}`);
    } catch (caught) {
      setError(toErrorMessage(caught));
    } finally {
      onSavingChange(false);
    }
  }

  return (
    <form onSubmit={handleSubmit}>
      <DialogHeader>
        <DialogTitle>
          {editing ? "Edit Dokumen RAB" : "Dokumen RAB Baru"}
        </DialogTitle>
        <DialogDescription>
          {editing
            ? "Perbarui informasi dokumen. Rincian pekerjaan diubah dari halaman editor."
            : "Pilih proyek induk dan beri judul dokumen. Dokumen baru dimulai tanpa item pekerjaan."}
        </DialogDescription>
      </DialogHeader>

      <div className="grid gap-4 px-6 py-5">
        <div className="grid gap-1.5">
          <Label htmlFor="document-project">Proyek</Label>
          <Select
            items={projectOptions}
            value={projectId}
            onValueChange={(value) => {
              setProjectId((value as string) ?? "");
              setError(null);
            }}
            disabled={saving}
          >
            <SelectTrigger id="document-project">
              <SelectValue placeholder="Pilih proyek" />
            </SelectTrigger>
            <SelectContent>
              {projectOptions.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="grid gap-1.5">
          <Label htmlFor="document-title">Judul dokumen</Label>
          <Input
            id="document-title"
            name="title"
            value={title}
            maxLength={DB_LIMITS.documentTitle}
            onChange={(event) => {
              setTitle(event.target.value);
              setError(null);
            }}
            placeholder="Contoh: RAB Renovasi Lantai 2"
            autoComplete="off"
            aria-invalid={error ? true : undefined}
            disabled={saving}
            required
          />
        </div>

        <div className="grid gap-1.5">
          <Label htmlFor="document-date">Tanggal dokumen</Label>
          <Input
            id="document-date"
            name="date"
            type="date"
            value={date}
            onChange={(event) => setDate(event.target.value)}
            disabled={saving}
          />
          <p className="text-xs text-muted-foreground">
            Opsional. Dipakai sebagai tanggal dokumen di header editor.
          </p>
        </div>

        <div className="grid gap-3 rounded-lg border border-border bg-background/40 px-3 py-3">
          <div className="flex items-start gap-2">
            <input
              id="document-ppn-enabled"
              name="ppnEnabled"
              type="checkbox"
              checked={ppnEnabled}
              onChange={(event) => {
                setPpnEnabled(event.target.checked);
                setPpnError(null);
                setError(null);
              }}
              disabled={saving}
              className="mt-0.5 size-4 rounded border-border accent-primary outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:cursor-not-allowed disabled:opacity-50"
            />
            <div className="grid gap-0.5">
              <Label htmlFor="document-ppn-enabled">Aktifkan PPN</Label>
              <p className="text-xs text-muted-foreground">
                Hitung PPN dari subtotal pekerjaan pada dokumen ini.
              </p>
            </div>
          </div>

          <div className="grid gap-1.5">
            <Label htmlFor="document-ppn-rate">Tarif PPN (%)</Label>
            <Input
              id="document-ppn-rate"
              name="ppnRate"
              inputMode="decimal"
              value={ppnRate}
              onChange={(event) => {
                setPpnRate(event.target.value);
                setPpnError(null);
                setError(null);
              }}
              placeholder="11"
              autoComplete="off"
              aria-invalid={ppnError ? true : undefined}
              aria-describedby={
                ppnError ? "document-ppn-rate-error" : "document-ppn-rate-hint"
              }
              disabled={saving || !ppnEnabled}
            />
            {ppnError ? (
              <p
                id="document-ppn-rate-error"
                role="alert"
                className="text-[13px] text-danger"
              >
                {ppnError}
              </p>
            ) : (
              <p
                id="document-ppn-rate-hint"
                className="text-xs text-muted-foreground"
              >
                0–100%, maksimal 2 desimal. Ditampilkan sebagai PPN ({rateHint}).
              </p>
            )}
          </div>
        </div>

        {error ? (
          <p role="alert" className="text-[13px] text-danger">
            {error}
          </p>
        ) : null}
      </div>

      <DialogFooter>
        <Button variant="secondary" onClick={onCancel} disabled={saving}>
          Batal
        </Button>
        <Button type="submit" disabled={saving}>
          {saving
            ? "Menyimpan…"
            : editing
              ? "Simpan Perubahan"
              : "Buat Dokumen"}
        </Button>
      </DialogFooter>
    </form>
  );
}
