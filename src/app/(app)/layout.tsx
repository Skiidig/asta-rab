import { HeaderOverrideProvider } from "@/components/layout/header-override";
import { ProtectedShell } from "@/components/layout/protected-shell";

/**
 * Semua rute di bawah grup `(app)` menunggu sesi lewat `AuthGate` agar data
 * pengguna tidak sempat tampil sebelum autentikasi pasti. Opt-out validasi
 * instant navigation khusus untuk grup ini.
 */
export const instant = false;

export default function AppLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <HeaderOverrideProvider>
      <ProtectedShell>{children}</ProtectedShell>
    </HeaderOverrideProvider>
  );
}
