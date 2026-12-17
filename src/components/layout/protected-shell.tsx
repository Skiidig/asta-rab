"use client";

import { usePathname } from "next/navigation";

import { AuthGate } from "@/components/auth/auth-gate";
import { AppShell } from "@/components/layout/app-shell";
import { useAuth } from "@/components/providers/auth-provider";
import { routeTitles } from "@/lib/navigation";

/**
 * Kerangka halaman yang hanya boleh dilihat pengguna yang sudah masuk.
 * Membungkus `AppShell` supaya seluruh navigasi tetap sama persis dengan
 * sebelumnya — yang ditambahkan hanya gerbang sesi di luarnya.
 */
export function ProtectedShell({
  title,
  children,
}: {
  title?: string;
  children: React.ReactNode;
}) {
  const { user } = useAuth();
  const pathname = usePathname();
  const segment = `/${pathname.split("/")[1] ?? ""}`;
  const resolvedTitle = title ?? routeTitles[segment] ?? "RAB Mini";

  return (
    <AuthGate>
      <AppShell key={user?.id ?? "anonymous"} title={resolvedTitle}>
        {children}
      </AppShell>
    </AuthGate>
  );
}
