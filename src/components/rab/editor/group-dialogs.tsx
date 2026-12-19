"use client";

import {
  useRef,
  useState,
  type ComponentProps,
  type FormEvent,
} from "react";
import { FolderInput, FolderPlus, Loader2, Pencil } from "lucide-react";

import { Button } from "@/components/ui/button";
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
import { toErrorMessage } from "@/lib/errors";
import {
  effectiveHierarchyPath,
  type CreateGroupInput,
  type DisplayRow,
  type HeadingRow,
  type HierarchyContext,
  type HierarchyLevel,
  type RenameGroupTarget,
} from "@/lib/rab-hierarchy";
import { cn } from "@/lib/utils";
import type { RabWorkItem } from "@/types";

export interface CreateGroupDialogState {
  mode: "group" | "subgroup" | "item_group";
  /** Induk GROUP untuk mode `subgroup` / `item_group`. */
  groupName?: string | null;
  /** Induk SUBGROUP untuk mode `item_group`. */
  subgroupName?: string | null;
  /** Label heading induk untuk teks deskripsi. */
  parentLabel?: string;
  anchorItemId?: string;
  /** Heading pemicu agar GROUP induknya otomatis dibuka setelah dibuat. */
  expandHeadingKey?: string;
}

export interface RenameGroupDialogState {
  label: string;
  level: HierarchyLevel;
  target: RenameGroupTarget;
  anchorItemId?: string;
}

export interface MoveTargetOption {
  id: string;
  label: string;
  depth: 0 | 1 | 2;
  context: HierarchyContext;
}

export const UNGROUPED_OPTION_ID = "__ungrouped__";

function normalizeLabel(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/**
 * Susun pilihan kelompok tujuan dari baris tampilan dokumen penuh.
 *
 * Setiap kemunculan heading (GROUP/SUBGROUP/ITEM GROUP) menjadi satu opsi
 * dengan `anchorItemId`-nya sendiri, sehingga label kelompok yang berulang di
 * blok terpisah tetap bisa dibedakan.
 */
export function buildMoveTargetOptions(rows: DisplayRow[]): MoveTargetOption[] {
  const headings = rows.filter(
    (row): row is HeadingRow => row.kind === "heading",
  );
  const pathKey = (row: HeadingRow) =>
    [
      row.depth,
      row.context.groupName ?? "",
      row.context.subgroupName ?? "",
      row.context.itemGroupName ?? "",
    ].join("\u0000");

  const totals = new Map<string, number>();
  for (const row of headings) {
    const key = pathKey(row);
    totals.set(key, (totals.get(key) ?? 0) + 1);
  }

  const occurrences = new Map<string, number>();
  return headings.map((row) => {
    const key = pathKey(row);
    const occurrence = (occurrences.get(key) ?? 0) + 1;
    occurrences.set(key, occurrence);
    const repeated = (totals.get(key) ?? 0) > 1;

    return {
      id: row.key,
      label: repeated
        ? `${row.label} (kemunculan ${occurrence})`
        : row.label,
      depth: row.depth,
      context: {
        groupName: row.context.groupName ?? null,
        subgroupName: row.context.subgroupName ?? null,
        itemGroupName: row.context.itemGroupName ?? null,
        anchorItemId: row.context.anchorItemId ?? null,
      },
    };
  });
}

/**
 * Dialog pembuatan kelompok/subkelompok/kelompok item beserta satu item
 * pertamanya. Nilai awal selalu kosong; validasi dan status sibuk dikelola di
 * sini, sedangkan penulisan data dilakukan oleh induk lewat `onSubmit`.
 */
export function CreateGroupDialog({
  state,
  onOpenChange,
  onSubmit,
  finalFocus,
}: {
  state: CreateGroupDialogState;
  onOpenChange: (open: boolean) => void;
  onSubmit: (input: CreateGroupInput) => Promise<unknown>;
  finalFocus?: ComponentProps<typeof DialogContent>["finalFocus"];
}) {
  const [name, setName] = useState("");
  const [subgroupName, setSubgroupName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);

  const title =
    state.mode === "group"
      ? "Tambah Kelompok"
      : state.mode === "subgroup"
        ? "Tambah Subkelompok"
        : "Tambah Kelompok Item";
  const primaryLabel =
    state.mode === "group"
      ? "Nama Kelompok"
      : state.mode === "subgroup"
        ? "Nama Subkelompok"
        : "Nama Kelompok Item";
  const primaryPlaceholder =
    state.mode === "group"
      ? "Contoh: I PEKERJAAN PERSIAPAN"
      : state.mode === "subgroup"
        ? "Contoh: A. Pekerjaan Tanah"
        : "Contoh: 1. Pekerjaan Galian";
  const description =
    state.mode === "group"
      ? "Kelompok baru berisi satu baris item pertama yang bisa langsung Anda isi."
      : state.mode === "subgroup"
        ? `Ditambahkan di dalam kelompok “${state.parentLabel ?? state.groupName ?? ""}” beserta satu baris item pertamanya.`
        : `Ditambahkan di dalam subkelompok “${state.parentLabel ?? state.subgroupName ?? ""}” beserta satu baris item pertamanya.`;
  const emptyNameError =
    state.mode === "group"
      ? "Nama kelompok wajib diisi."
      : state.mode === "subgroup"
        ? "Nama subkelompok wajib diisi."
        : "Nama kelompok item wajib diisi.";

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busyRef.current) return;

    const trimmed = name.trim();
    if (!trimmed) {
      setError(emptyNameError);
      document.getElementById("create-group-name")?.focus();
      return;
    }

    const input: CreateGroupInput =
      state.mode === "group"
        ? {
            groupName: trimmed,
            subgroupName: subgroupName.trim() || null,
          }
        : state.mode === "subgroup"
          ? {
              groupName: state.groupName ?? "",
              subgroupName: trimmed,
              anchorItemId: state.anchorItemId,
            }
          : {
              groupName: state.groupName ?? "",
              subgroupName: state.subgroupName ?? null,
              itemGroupName: trimmed,
              anchorItemId: state.anchorItemId,
            };

    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await onSubmit(input);
      onOpenChange(false);
    } catch (caught) {
      setError(toErrorMessage(caught));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (busy) return;
        onOpenChange(next);
      }}
    >
      <DialogContent
        className="max-w-md"
        aria-busy={busy || undefined}
        finalFocus={finalFocus}
      >
        <form onSubmit={handleSubmit} noValidate>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>

          <div className="space-y-4 px-6 pt-4 pb-5">
            <div className="grid gap-1.5">
              <Label htmlFor="create-group-name">{primaryLabel}</Label>
              <Input
                id="create-group-name"
                name="groupName"
                value={name}
                onChange={(event) => {
                  setName(event.target.value);
                  if (error) setError(null);
                }}
                placeholder={primaryPlaceholder}
                autoFocus
                autoComplete="off"
                maxLength={250}
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? "create-group-error" : undefined}
                disabled={busy}
              />
            </div>

            {state.mode === "group" ? (
              <div className="grid gap-1.5">
                <Label htmlFor="create-group-subgroup">Nama Subkelompok</Label>
                <Input
                  id="create-group-subgroup"
                  name="subgroupName"
                  value={subgroupName}
                  onChange={(event) => {
                    setSubgroupName(event.target.value);
                    if (error) setError(null);
                  }}
                  placeholder="Opsional, mis. A. Pekerjaan Tanah"
                  autoComplete="off"
                  maxLength={250}
                  disabled={busy}
                />
                <p className="text-xs text-muted-foreground">
                  Opsional. Kosongkan untuk membuat kelompok utama saja.
                </p>
              </div>
            ) : null}

            {error ? (
              <p
                id="create-group-error"
                role="alert"
                className="rounded-lg border border-danger-border bg-danger-soft px-3 py-2 text-[13px] text-danger"
              >
                {error}
              </p>
            ) : null}
          </div>

          <DialogFooter>
            <Button
              variant="secondary"
              onClick={() => onOpenChange(false)}
              disabled={busy}
            >
              Batal
            </Button>
            <Button type="submit" disabled={busy} aria-busy={busy || undefined}>
              {busy ? (
                <Loader2 className="animate-spin" aria-hidden />
              ) : (
                <FolderPlus aria-hidden />
              )}
              {busy ? "Menambahkan…" : title}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Dialog ganti nama satu kemunculan heading kelompok. Nama awal diisi dari
 * label heading; validasi non-kosong dan harus berbeda dilakukan sebelum
 * memanggil induk.
 */
export function RenameGroupDialog({
  state,
  onOpenChange,
  onSubmit,
  finalFocus,
}: {
  state: RenameGroupDialogState;
  onOpenChange: (open: boolean) => void;
  onSubmit: (nextName: string) => Promise<void>;
  finalFocus?: ComponentProps<typeof DialogContent>["finalFocus"];
}) {
  const [name, setName] = useState(state.label);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);

  const levelLabel =
    state.level === "group"
      ? "kelompok"
      : state.level === "subgroup"
        ? "subkelompok"
        : "kelompok item";
  const title =
    state.level === "group"
      ? "Ubah Nama Kelompok"
      : state.level === "subgroup"
        ? "Ubah Nama Subkelompok"
        : "Ubah Nama Kelompok Item";
  const currentName = state.label.trim();

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busyRef.current) return;

    const trimmed = name.trim();
    if (!trimmed) {
      setError(`Nama ${levelLabel} baru wajib diisi.`);
      document.getElementById("rename-group-name")?.focus();
      return;
    }
    if (trimmed === currentName) {
      setError("Nama baru sama dengan nama saat ini.");
      document.getElementById("rename-group-name")?.focus();
      return;
    }

    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await onSubmit(trimmed);
      onOpenChange(false);
    } catch (caught) {
      setError(toErrorMessage(caught));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (busy) return;
        onOpenChange(next);
      }}
    >
      <DialogContent
        className="max-w-md"
        aria-busy={busy || undefined}
        finalFocus={finalFocus}
      >
        <form onSubmit={handleSubmit} noValidate>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>
              Perubahan hanya berlaku untuk {levelLabel} ini beserta seluruh
              item di dalamnya.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 px-6 pt-4 pb-5">
            <div className="grid gap-1.5">
              <Label htmlFor="rename-group-name">
                Nama {levelLabel} baru
              </Label>
              <Input
                id="rename-group-name"
                name="groupName"
                value={name}
                onChange={(event) => {
                  setName(event.target.value);
                  if (error) setError(null);
                }}
                autoFocus
                autoComplete="off"
                maxLength={250}
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? "rename-group-error" : undefined}
                disabled={busy}
              />
            </div>

            {error ? (
              <p
                id="rename-group-error"
                role="alert"
                className="rounded-lg border border-danger-border bg-danger-soft px-3 py-2 text-[13px] text-danger"
              >
                {error}
              </p>
            ) : null}
          </div>

          <DialogFooter>
            <Button
              variant="secondary"
              onClick={() => onOpenChange(false)}
              disabled={busy}
            >
              Batal
            </Button>
            <Button type="submit" disabled={busy} aria-busy={busy || undefined}>
              {busy ? (
                <Loader2 className="animate-spin" aria-hidden />
              ) : (
                <Pencil aria-hidden />
              )}
              {busy ? "Menyimpan…" : "Simpan Nama"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function matchesCurrentOption(
  option: MoveTargetOption,
  current: {
    groupName: string | null;
    subgroupName: string | null;
    itemGroupName: string | null;
  },
): boolean {
  if (!current.groupName) return false;
  if (normalizeLabel(option.context.groupName) !== current.groupName) {
    return false;
  }
  if (option.depth === 0) return true;
  if (
    normalizeLabel(option.context.subgroupName) !== current.subgroupName
  ) {
    return false;
  }
  if (option.depth === 1) return true;
  if (!current.itemGroupName) return false;
  return (
    normalizeLabel(option.context.itemGroupName) === current.itemGroupName
  );
}

const MOVE_OPTION_INDENT: Record<0 | 1 | 2, string> = {
  0: "pl-2",
  1: "pl-6",
  2: "pl-10",
};

/**
 * Dialog pemindahan satu item ke kelompok/subkelompok/kelompok item lain
 * (atau keluar dari kelompok). Daftar tujuan berasal dari heading pada baris
 * tampilan penuh; kemunculan ganda dibedakan lewat `anchorItemId` masing-masing.
 */
export function MoveItemToGroupDialog({
  item,
  options,
  onOpenChange,
  onSubmit,
  finalFocus,
}: {
  item: RabWorkItem;
  options: MoveTargetOption[];
  onOpenChange: (open: boolean) => void;
  onSubmit: (targetPath: HierarchyContext) => Promise<void>;
  finalFocus?: ComponentProps<typeof DialogContent>["finalFocus"];
}) {
  const [selectedId, setSelectedId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);

  const ungroupedOption: MoveTargetOption = {
    id: UNGROUPED_OPTION_ID,
    label: "Tanpa kelompok",
    depth: 0,
    context: {
      groupName: null,
      subgroupName: null,
      itemGroupName: null,
    },
  };
  const allOptions = [ungroupedOption, ...options];

  const path = effectiveHierarchyPath(item);
  const currentPath = {
    groupName: normalizeLabel(path.groupName),
    subgroupName: normalizeLabel(path.subgroupName),
    itemGroupName: normalizeLabel(path.itemGroupName),
  };
  let currentOptionId: string | null =
    !currentPath.groupName &&
    !currentPath.subgroupName &&
    !currentPath.itemGroupName
      ? UNGROUPED_OPTION_ID
      : null;
  let currentMatchDepth = -1;
  for (const option of options) {
    if (
      option.depth > currentMatchDepth &&
      matchesCurrentOption(option, currentPath)
    ) {
      currentMatchDepth = option.depth;
      currentOptionId = option.id;
    }
  }

  const itemLabel = item.description.trim() || "Baris tanpa uraian";

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busyRef.current) return;

    const selected = allOptions.find((option) => option.id === selectedId);
    if (!selected) {
      setError("Pilih kelompok tujuan terlebih dahulu.");
      document
        .querySelector<HTMLInputElement>(
          'input[name="move-target-group"]:not([disabled])',
        )
        ?.focus();
      return;
    }

    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await onSubmit(selected.context);
      onOpenChange(false);
    } catch (caught) {
      setError(toErrorMessage(caught));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (busy) return;
        onOpenChange(next);
      }}
    >
      <DialogContent
        className="max-w-md"
        aria-busy={busy || undefined}
        finalFocus={finalFocus}
      >
        <form onSubmit={handleSubmit} noValidate>
          <DialogHeader>
            <DialogTitle>Pindah Kelompok</DialogTitle>
            <DialogDescription>
              Pindahkan “{itemLabel}” ke kelompok tujuan. Item akan
              ditempatkan di akhir kelompok yang dipilih.
            </DialogDescription>
          </DialogHeader>

          <div className="grid gap-2 px-6 pt-4 pb-5">
            <p className="text-[13px] font-medium text-foreground">
              Kelompok tujuan
            </p>
            <div
              role="radiogroup"
              aria-label="Kelompok tujuan"
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? "move-group-error" : undefined}
              className="max-h-64 space-y-0.5 overflow-y-auto rounded-lg border border-border bg-background/40 p-1.5"
            >
              {allOptions.map((option) => {
                const checked = selectedId === option.id;
                const isCurrent = currentOptionId === option.id;
                return (
                  <label
                    key={option.id}
                    className={cn(
                      "flex cursor-pointer items-start gap-2.5 rounded-md py-2 pr-2.5 text-[13px] transition-colors",
                      MOVE_OPTION_INDENT[option.depth],
                      checked
                        ? "bg-primary-soft text-foreground"
                        : "hover:bg-foreground/[0.04]",
                    )}
                  >
                    <input
                      type="radio"
                      name="move-target-group"
                      value={option.id}
                      checked={checked}
                      onChange={() => {
                        setSelectedId(option.id);
                        if (error) setError(null);
                      }}
                      disabled={busy}
                      className="mt-0.5 size-3.5 shrink-0 accent-primary"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block break-words">{option.label}</span>
                      {isCurrent ? (
                        <span className="mt-0.5 inline-block text-[11px] text-muted-foreground">
                          Saat ini
                        </span>
                      ) : null}
                    </span>
                  </label>
                );
              })}
            </div>

            {error ? (
              <p
                id="move-group-error"
                role="alert"
                className="rounded-lg border border-danger-border bg-danger-soft px-3 py-2 text-[13px] text-danger"
              >
                {error}
              </p>
            ) : null}
          </div>

          <DialogFooter>
            <Button
              variant="secondary"
              onClick={() => onOpenChange(false)}
              disabled={busy}
            >
              Batal
            </Button>
            <Button type="submit" disabled={busy} aria-busy={busy || undefined}>
              {busy ? (
                <Loader2 className="animate-spin" aria-hidden />
              ) : (
                <FolderInput aria-hidden />
              )}
              {busy ? "Memindahkan…" : "Pindahkan"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
