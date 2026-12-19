"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ChevronsUpDown, LogOut, Settings } from "lucide-react";
import { toast } from "sonner";

import { useAuth } from "@/components/providers/auth-provider";
import { useData } from "@/components/providers/data-provider";
import { ConfirmDialog } from "@/components/shared/confirm-dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { toErrorMessage } from "@/lib/errors";
import { getInitials } from "@/lib/format";

/** Identitas pengguna yang sedang masuk, beserta aksi keluar. */
export function UserMenu() {
  const router = useRouter();
  const { user, displayName, signOut } = useAuth();
  const { flushAllPendingWrites } = useData();
  const [signingOut, setSigningOut] = useState(false);
  const [discardPrompt, setDiscardPrompt] = useState<string | null>(null);

  const email = user?.email ?? "Pengguna";

  async function finishSignOut() {
    try {
      await signOut();
      router.replace("/login");
      return true;
    } catch (caught) {
      toast.error("Gagal keluar", { description: toErrorMessage(caught) });
      return false;
    }
  }

  async function handleSignOut() {
    if (signingOut) return;
    setSigningOut(true);

    let flushError: string | null = null;
    try {
      await flushAllPendingWrites();
    } catch (caught) {
      flushError = toErrorMessage(
        caught,
        "Masih ada perubahan yang belum tersimpan.",
      );
    }

    if (flushError) {
      setSigningOut(false);
      setDiscardPrompt(flushError);
      return;
    }

    try {
      await finishSignOut();
    } finally {
      setSigningOut(false);
    }
  }

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          aria-label="Menu akun"
          className="flex items-center gap-2.5 rounded-lg py-1 pr-1.5 pl-1 transition-colors outline-none hover:bg-foreground/[0.04] focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-surface data-[popup-open]:bg-foreground/[0.04]"
        >
          <span className="flex size-8 items-center justify-center rounded-full bg-primary-soft text-[11px] font-semibold text-primary ring-1 ring-primary/10">
            {getInitials(displayName)}
          </span>
          <span className="hidden max-w-[160px] text-left leading-tight sm:flex sm:flex-col">
            <span className="truncate text-[13px] font-medium text-foreground">
              {displayName}
            </span>
            <span className="truncate text-[11px] text-muted-foreground">
              {email}
            </span>
          </span>
          <ChevronsUpDown className="hidden size-3.5 text-muted-foreground sm:block" />
        </DropdownMenuTrigger>

        <DropdownMenuContent align="end" className="w-60">
          <DropdownMenuLabel className="pb-2">
            <span className="block truncate text-[13px] font-medium text-foreground">
              {displayName}
            </span>
            <span className="block truncate text-xs font-normal text-muted-foreground">
              {email}
            </span>
          </DropdownMenuLabel>
          <DropdownMenuSeparator />
          <DropdownMenuItem render={<Link href="/settings" />}>
            <Settings />
            Pengaturan
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            variant="destructive"
            disabled={signingOut}
            onClick={() => void handleSignOut()}
          >
            <LogOut />
            {signingOut ? "Keluar…" : "Keluar"}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <ConfirmDialog
        open={discardPrompt !== null}
        onOpenChange={(open) => {
          if (!open) setDiscardPrompt(null);
        }}
        title="Keluar tanpa menyimpan perubahan?"
        description={
          <>
            {discardPrompt} Jika Anda tetap keluar, perubahan yang belum
            tersimpan akan hilang.
          </>
        }
        confirmLabel="Tetap keluar"
        cancelLabel="Batal"
        destructive
        onConfirm={async () => {
          setSigningOut(true);
          try {
            const ok = await finishSignOut();
            if (!ok) throw new Error("Gagal keluar");
          } finally {
            setSigningOut(false);
          }
        }}
      />
    </>
  );
}
