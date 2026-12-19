/**
 * Registry pembersih cache memori per-sesi (mis. Katalog & AHSP).
 *
 * Modul cache mendaftarkan fungsinya di sini agar AuthProvider dapat
 * mengosongkan cache secara langsung saat sign-out atau pergantian akun,
 * tanpa menunggu hook berikutnya di-mount dan tanpa circular import.
 */

type SessionCacheReset = () => void;

const resetters = new Set<SessionCacheReset>();

export function registerSessionCacheReset(reset: SessionCacheReset): () => void {
  resetters.add(reset);
  return () => {
    resetters.delete(reset);
  };
}

export function clearSessionCaches(): void {
  for (const reset of resetters) {
    try {
      reset();
    } catch {
      // Cache reset tidak boleh menggagalkan proses sign-out.
    }
  }
}
