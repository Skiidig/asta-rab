/**
 * Pemetaan error PostgreSQL / PostgREST ke pesan bahasa Indonesia yang aman
 * untuk pengguna akhir (tidak membocorkan nama tabel, constraint, atau path
 * migrasi internal di produksi).
 */

export interface SupabaseErrorLike {
  code?: string;
  message?: string;
  details?: string;
  hint?: string;
}

const CODE_MESSAGES: Record<string, string> = {
  "23505": "Data yang sama sudah terdaftar.",
  "23503": "Data referensi yang dipilih sudah tidak tersedia.",
  "23514": "Nilai yang dimasukkan tidak memenuhi batas atau ketentuan data.",
  "22001": "Teks yang dimasukkan terlalu panjang.",
  "22003": "Angka yang dimasukkan melebihi batas yang dapat disimpan.",
  "22P02": "Format data tidak valid.",
  "42501": "Anda tidak memiliki izin untuk mengakses atau mengubah data ini.",
  PGRST116: "Data tidak ditemukan.",
  PGRST205: "Layanan data belum tersedia. Silakan coba lagi nanti.",
  PGRST301: "Sesi Anda telah berakhir. Silakan masuk kembali.",
};

function isNetworkError(raw: string): boolean {
  return /failed to fetch|fetch failed|network|load failed|timeout|abort/i.test(raw);
}

function isAuthSessionError(raw: string): boolean {
  return /jwt expired|invalid jwt|not authenticated|session/i.test(raw);
}

function logDevError(context: string, error: SupabaseErrorLike | null) {
  if (process.env.NODE_ENV !== "development" || !error) return;
  console.error(`[supabase] ${context}:`, {
    code: error.code,
    message: error.message,
    details: error.details,
    hint: error.hint,
  });
}

/**
 * Ubah error Supabase mentah menjadi `Error` ramah pengguna dengan kode yang
 * dipetakan secara aman.
 */
export function mapSupabaseError(
  prefix: string,
  error: SupabaseErrorLike | null,
  overrides: Partial<Record<string, string>> = {},
): Error {
  logDevError(prefix, error);

  const code = error?.code?.trim();
  if (code) {
    const custom = overrides[code];
    if (custom) return new Error(custom);

    const mapped = CODE_MESSAGES[code];
    if (mapped) return new Error(`${prefix}. ${mapped}`);
  }

  const raw = [error?.message, error?.details, error?.hint]
    .filter((part): part is string => Boolean(part && part.trim()))
    .join(" ");

  if (raw && isNetworkError(raw)) {
    return new Error(
      `${prefix}. Tidak dapat menghubungi server — periksa koneksi internet Anda lalu coba lagi.`,
    );
  }

  if (raw && isAuthSessionError(raw)) {
    return new Error(`${prefix}. Sesi Anda telah berakhir. Silakan masuk kembali.`);
  }

  return new Error(`${prefix}. Silakan coba lagi.`);
}
