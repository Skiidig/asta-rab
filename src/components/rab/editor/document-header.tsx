"use client";

import { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowLeftRight,
  Building2,
  CalendarDays,
  Copy,
  MapPin,
  UserRound,
} from "lucide-react";

import { ExportExcelButton } from "@/components/rab/export-excel-button";
import { ExportRabButton } from "@/components/rab/export-rab-button";
import { SaveStatusIndicator } from "@/components/rab/editor/save-status";
import { Button, ButtonLink } from "@/components/ui/button";
import { formatDate } from "@/lib/format";
import type { RabDocumentDetail } from "@/types";

/**
 * Editor document header: back link, editable title, and project context.
 *
 * The title is edited inline. Changes are committed on blur or Enter; an
 * empty title reverts to the previous value rather than saving blank text.
 */
export function DocumentHeader({
  document,
  title,
  onTitleChange,
  onDuplicate,
  onCompare,
}: {
  document: RabDocumentDetail;
  title: string;
  onTitleChange: (title: string) => void;
  /** Membuka dialog duplikat dokumen. */
  onDuplicate?: () => void;
  /** Membuka dialog perbandingan dengan dokumen lain di proyek yang sama. */
  onCompare?: () => void;
}) {
  const [draft, setDraft] = useState(title);
  const [editing, setEditing] = useState(false);
  const titleButtonRef = useRef<HTMLButtonElement | null>(null);
  const restoreFocusRef = useRef(false);
  const cancellingRef = useRef(false);
  const endingRef = useRef(false);

  useEffect(() => {
    if (!editing && restoreFocusRef.current) {
      restoreFocusRef.current = false;
      titleButtonRef.current?.focus();
    }
  }, [editing]);

  function beginEditing() {
    endingRef.current = false;
    cancellingRef.current = false;
    setDraft(title);
    setEditing(true);
  }

  function commit(restoreFocus: boolean) {
    if (endingRef.current) return;
    endingRef.current = true;
    if (cancellingRef.current) return;
    const next = draft.trim();
    const resolved = next.length > 0 ? next : title;
    if (resolved !== title) onTitleChange(resolved);
    setDraft(resolved);
    setEditing(false);
    if (restoreFocus) restoreFocusRef.current = true;
  }

  function cancel() {
    if (endingRef.current) return;
    endingRef.current = true;
    cancellingRef.current = true;
    setDraft(title);
    setEditing(false);
    restoreFocusRef.current = true;
  }

  return (
    <div className="space-y-4">
      <ButtonLink href="/rab" variant="ghost" size="sm" className="-ml-2 w-fit">
        <ArrowLeft />
        Kembali ke Dokumen RAB
      </ButtonLink>

      <div className="rounded-xl border border-border bg-surface p-5 shadow-card sm:p-6">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-[11px] tracking-wide text-muted-foreground">
                {document.number}
              </span>
            </div>

            {editing ? (
              <input
                autoFocus
                value={draft}
                maxLength={200}
                onChange={(event) => setDraft(event.target.value)}
                onBlur={() => commit(false)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    commit(true);
                  }
                  if (event.key === "Escape") {
                    event.preventDefault();
                    cancel();
                  }
                }}
                aria-label="Judul dokumen RAB"
                className="mt-2 w-full rounded-lg border border-primary bg-surface px-2 py-1 text-xl font-semibold tracking-tight text-foreground outline-none ring-2 ring-primary/20 sm:text-[22px]"
              />
            ) : (
              <button
                ref={titleButtonRef}
                type="button"
                onClick={beginEditing}
                title="Klik untuk mengubah judul"
                className="mt-2 block max-w-full rounded-md text-left text-xl font-semibold tracking-tight break-words text-foreground transition-colors hover:text-primary sm:text-[22px]"
              >
                {title}
                <span className="ml-2 align-middle text-xs font-normal text-muted-foreground">
                  ubah judul
                </span>
              </button>
            )}

            {document.projectName &&
            !title.toLowerCase().includes(document.projectName.toLowerCase()) ? (
              <p className="mt-1 text-[13px] text-muted-foreground">
                {document.projectName}
              </p>
            ) : null}
            <SaveStatusIndicator documentId={document.id} />
          </div>

          <div className="grid w-full grid-cols-2 gap-2 [&>*]:w-full sm:flex sm:w-auto sm:flex-wrap sm:items-center sm:[&>*]:w-auto">
            {onCompare ? (
              <Button variant="outline" size="sm" onClick={onCompare}>
                <ArrowLeftRight />
                Bandingkan
              </Button>
            ) : null}
            {onDuplicate ? (
              <Button variant="outline" size="sm" onClick={onDuplicate}>
                <Copy />
                Duplikat
              </Button>
            ) : null}
            <ExportRabButton documentId={document.id} />
            <ExportExcelButton documentId={document.id} />
          </div>
        </div>

        <dl className="mt-5 grid gap-x-6 gap-y-3 border-t border-border pt-4 text-[13px] sm:grid-cols-2 xl:grid-cols-[1.4fr_1fr_1fr_1fr]">
          <DetailItem icon={Building2} label="Proyek" value={document.projectName} />
          <DetailItem icon={UserRound} label="Klien" value={document.client} />
          <DetailItem icon={MapPin} label="Lokasi" value={document.location} />
          <DetailItem
            icon={CalendarDays}
            label={document.date ? "Tanggal dokumen" : "Tanggal dibuat"}
            value={formatDate(document.date || document.createdAt)}
          />
        </dl>
      </div>
    </div>
  );
}

function DetailItem({
  icon: Icon,
  label,
  value,
}: {
  icon: React.ComponentType<{ className?: string; strokeWidth?: number }>;
  label: string;
  value: string;
}) {
  return (
    <div className="flex min-w-0 items-start gap-2.5">
      <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" strokeWidth={1.8} />
      <div className="min-w-0">
        <dt className="text-[11px] text-muted-foreground">{label}</dt>
        <dd className="font-medium break-words text-foreground" title={value}>
          {value}
        </dd>
      </div>
    </div>
  );
}
