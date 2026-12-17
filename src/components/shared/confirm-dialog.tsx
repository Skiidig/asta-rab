"use client";

import { useState } from "react";
import { Loader2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

/**
 * Small confirmation dialog for destructive actions.
 *
 * Controlled: the parent owns `open` state and supplies the confirm handler.
 * `destructive` switches the confirm button to the red variant.
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel = "Hapus",
  cancelLabel = "Batal",
  onConfirm,
  destructive = true,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: React.ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  onConfirm: () => void | Promise<void>;
  destructive?: boolean;
}) {
  const [pending, setPending] = useState(false);

  // Unmount immediately when closed instead of waiting for the dialog's exit
  // transition, which some browsers (background tabs, reduced animation
  // settings) never finish — leaving an invisible overlay over the page.
  if (!open) return null;

  function handleOpenChange(next: boolean) {
    // Tahan Esc/klik luar/tombol tutup selama aksi async berjalan.
    if (pending) return;
    onOpenChange(next);
  }

  async function handleConfirm() {
    if (pending) return;
    setPending(true);
    try {
      await onConfirm();
      onOpenChange(false);
    } catch {
      // Caller bertanggung jawab menampilkan toast; dialog tetap terbuka agar
      // pengguna bisa mencoba lagi tanpa unhandled rejection.
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog open onOpenChange={handleOpenChange}>
      <DialogContent className="max-w-md" aria-busy={pending || undefined}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description ? <DialogDescription>{description}</DialogDescription> : null}
        </DialogHeader>

        <DialogFooter className="mt-6">
          <Button
            variant="secondary"
            onClick={() => handleOpenChange(false)}
            disabled={pending}
          >
            {cancelLabel}
          </Button>
          <Button
            variant={destructive ? "destructive" : "default"}
            onClick={() => void handleConfirm()}
            disabled={pending}
            aria-busy={pending || undefined}
          >
            {pending ? (
              <Loader2 className="size-4 animate-spin" aria-hidden />
            ) : null}
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
