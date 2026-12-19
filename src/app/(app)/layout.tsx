import { HeaderOverrideProvider } from "@/components/layout/header-override";
import { ProtectedShell } from "@/components/layout/protected-shell";
import { DataProvider } from "@/components/providers/data-provider";

/**
 * Semua rute di bawah grup `(app)` menunggu sesi lewat `AuthGate` agar data
 * pengguna tidak sempat tampil sebelum autentikasi pasti. Opt-out validasi
 * instant navigation khusus untuk grup ini.
 *
 * `DataProvider` (workspace pengguna) hanya dimount di grup terautentikasi
 * ini, bukan di root layout, supaya rute publik (`/`, `/login`, `/register`)
 * tidak memuat lapisan data workspace.
 */
export const instant = false;

export default function AppLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <DataProvider>
      <HeaderOverrideProvider>
        <ProtectedShell>{children}</ProtectedShell>
      </HeaderOverrideProvider>
    </DataProvider>
  );
}
