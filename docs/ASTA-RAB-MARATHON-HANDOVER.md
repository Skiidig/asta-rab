# ASTA-RAB — Laporan Handover Marathon Deep-Hardening

- **Repo:** `D:\GitHub\03-Software\asta-rab`
- **Branch kerja:** `marathon/asta-rab-overnight-deep` (dibuat dari `main` di `968cfc6`)
- **Status `main`:** tidak disentuh — tetap `968cfc6184f952cb18cccd93138315b8bd1a2232`
- **Tanggal sesi:** 23–24 Desember 2026
- **Mode:** unattended marathon; semua angka di bawah berasal dari eksekusi nyata di sesi ini.
  Item yang tidak dapat diverifikasi lokal ditandai **UNVERIFIED**, asumsi ditandai **ASSUMPTION**.

---

## 0. Skills, Safety Lock, dan Batasan yang Dipatuhi

### Skill global yang dimuat sebelum inspeksi/patch kode

Path persis yang dibaca dan diikuti:

1. `C:\Users\Skidig\.agents\skills\tdd\SKILL.md` — aturan RED → GREEN → REFACTOR, satu vertical slice per siklus, test melalui seam publik.
2. `C:\Users\Skidig\.agents\skills\systematic-debugging\SKILL.md` — tidak ada fix tanpa investigasi root cause (reproduce → isolasi bukti → hipotesis → fix minimal → verifikasi).
3. `C:\Users\Skidig\.agents\skills\supabase-postgres-best-practices\SKILL.md` — prioritas query perf, koneksi, keamanan/RLS, skema, locking, dan index.
4. `C:\Users\Skidig\.agents\skills\supabase\SKILL.md` — referensi statis read-only untuk RLS, grant eksplisit, migrasi, dan debugging.

### Safety lock & batasan yang diverifikasi

- **Tidak ada koneksi / DDL / DML ke Supabase live.** Tidak ada `supabase db push`, tidak ada seed/migrate/reset remote, tidak ada `.env*` yang dibaca atau dicetak. Semua temuan SQL hanya berupa proposal di `docs/ASTA-RAB-SUPABASE-AUDIT.md`.
- **Tidak ada push / force-push / deploy / commit ke `main`.** Semua perubahan ada di branch kerja lokal; `main` tetap di `968cfc6`.
- **Tidak ada dependency baru.** `package.json` hanya ditambah script `verify:marathon`; `package-lock.json` tidak berubah.
- **Tidak ada `LICENSE`, `.commandcode`, atau file config AI sementara** yang ditambahkan. Scratch `_marathon/` sudah dihapus; `git status` bersih.
- **UI guardrail:** tetap memakai palet/hierarki editorial yang ada (tanpa gradient/glow/dekorasi baru); perubahan CSS mobile hanya guard aksesibilitas (ukuran target sentuh dan anti-zoom input).

---

## 1. Daftar Commit di `marathon/asta-rab-overnight-deep`

| # | Commit | Ringkasan |
| --- | --- | --- |
| 1 | `ebfd8a8` | `test(math): deterministic 12,500-case RAB/AHSP fuzz suite for exact PPN and overhead parity` |
| 2 | `cb315ea` | `fix(import): sheet selection, header continuation, structural heading/round-trip fidelity; add Wave 2 stress suite` |
| 3 | `a60a94a` | `fix(save): suppress stale doc callback, session epoch guard, upstream error mapping; add Wave 3 resilience suite` |
| 4 | `626f484` | `fix(supabase): explicit column selects, DB-limit clamps/quantization, migration hardening; add static Supabase audit doc` |
| 5 | `8002489` | `fix(ui): resync inline PPN controls, mobile 16px inputs & 44px tap targets, noscript; add responsive/a11y/perf gates` |
| 6 | `b8f91be` | `chore(hygiene): enable strict unused checks, remove dead code, add unified verify:marathon gate` |
| 7 | *(commit dokumen ini)* | `docs(marathon): add handover report for deep-hardening run` |

`main` divergence check: `git log -1 --oneline main` → `968cfc6 chore: bump version to 1.2.0` (tidak berubah sepanjang sesi).

---

## 2. Log RED → GREEN TDD & `systematic-debugging`

### Wave 1 — Math/PPN fuzz

- **RED/evidence:** harness generator awal sempat menghasilkan desimal dengan digit signifikan > 15 sehingga round-trip `String(number)` tidak eksak (false positive); diperbaiki dengan `randomFaithfulDecimal` (≤15 significant digits, 40 percobaan) dan reference dihitung ulang dari string desimal yang sama menggunakan `BigInt` terpisah dari helper produksi.
- **GREEN:** `node --test scripts/marathon-financial-fuzz.test.mjs` → 3 test lulus (10.000 dokumen RAB + 2.500 analisis AHSP + kasus ekstrem), exit 0.
- **Refactor:** helper `RATE_LABELS` yang tidak terpakai dihapus; suite di-commit. Tidak ada drift pada engine produksi `rab-calc.ts`/`ahsp.ts` yang perlu diubah setelah harness valid.

### Wave 2 — Import/Export

- **RED (probe + test):**
  - `_marathon/probe1.mjs`/`probe2.mjs` menunjukkan baris data pendek pertama ditelan sebagai header baris kedua; workbook hasil ekspor sendiri diimpor mulai dari sheet `Rekapitulasi`; heading struktural tanpa kolom kode (`"I PEKERJAAN PERSIAPAN"`) jatuh ke `note`; re-import kehilangan hierarki (`groupName` null).
  - Test existing `classifyImportMatrix WAVE2 FINDING: short first data row can be swallowed as header continuation` memang gagal pada perilaku lama.
- **GREEN:** patch `src/lib/excel-import.ts` (`isHeaderContinuationRow`, token header, numeric guard, `selectInitialSheet`, inferensi heading dari baris ringkasan) + `import-excel-dialog.tsx` memakai seleksi sheet; test lama diubah menjadi `W2 FIXED` dengan assertion lebih kuat (masalah baris 2 `"Uraian pekerjaan kosong"`, item valid tetap masuk). Suite baru `scripts/marathon-import-export-hardening.test.mjs` lulus 100%.
- **Fault-injection:** mengembalikan `excel-import.ts` ke versi `main` membuat test `selectInitialSheet picks the detail sheet...` dan `exported workbook re-imports with identical items...` gagal (exit 1; `selectInitialSheet is not a function` + assertion hierarchy).

### Wave 3 — Save-Queue/Concurrency

- **RED/fault-injection:**
  - `mapSupabaseError` dengan `errors.ts` versi `main` gagal pada `/Terlalu banyak permintaan/` (HTTP 429 belum dipetakan) — exit 1.
  - `save-queue.ts` versi `main` gagal pada test `document patch sends latest coalesced value and suppresses stale intermediate callbacks` — exit 1.
  - `data-provider.tsx` versi `main` gagal pada test `DataProvider: async mutation from previous account is not merged into new account's workspace` — exit 1 (project sesi lama bocor ke workspace user B).
- **GREEN:** callback `onDocumentUpdated` hanya dipancarkan saat tidak ada patch lebih baru yang menunggu; `mapSupabaseError` menambah penanganan status HTTP dan kode constraint/serialization/timeout; `DataProvider` memiliki `sessionEpochRef` yang dinaikkan di `reset()` dan dicek sebelum commit async (create/update/delete project, document, import, duplicate, operasi struktur); `appendWorkItem`/`onItemDeleted` menolak dokumen yang bukan milik workspace aktif.

### Wave 4 — Supabase/Postgres static & frontend hardening

- **Fault-injection:** `src/lib/supabase/data.ts` versi `main` gagal pada test static scan `data.ts still contains select("*")` — exit 1.
- **GREEN:** semua `.select("*")` di `data.ts`, `catalog.ts`, `ahsp.ts` diganti daftar kolom eksplisit; clamp `clampDbText` + `DB_LIMITS` dan kuantisasi `quantizeRabVolume`/`quantizeRabUnitPrice` diterapkan pada write project/catalog/AHSP/work-item/legacy migration; test baru `scripts/marathon-supabase-hardening.test.mjs` lulus.
- **Audit statis:** ditulis `docs/ASTA-RAB-SUPABASE-AUDIT.md` (592 baris, proposal-only, tanpa eksekusi SQL).

### Wave 5 — UI/UX, Responsive, A11y, Perf

- **RED (Vitest):** `tests/ui/marathon-ui-resilience.test.tsx` test pertama gagal sebelum perbaikan (`RabSummary` kontrol PPN inline tetap menampilkan draft lama saat props dokumen berganti); test kedua (draft tidak tertimpa saat item lain berubah) lulus sebagai pengaman regresi.
- **GREEN:** penyesuaian state saat render di `rab-summary.tsx` hanya bergantung pada props PPN (bukan `items`); `npm run lint` bersih dari `react-hooks/set-state-in-effect`.
- **Browser audit (Playwright):** 5 viewport × 8 halaman = 40 pemeriksaan; menemukan input 14px di mobile dan target sentuh < 44px; setelah perbaikan CSS/komponen, semua assertion nol temuan. Tidak ada console error, page error, overflow horizontal, atau angka rupiah non-`tabular-nums`.
- **GREEN:** `globals.css` guard mobile ≤1023px (font-size 16px, min-height 44px, min-width 44px untuk kontrol interaktif; lihat catatan unlayered), `project-card.tsx`/`project-table.tsx` link target ≥44px, `<noscript>` di `layout.tsx`.

### Wave 6 — Hygiene

- `npx tsc --noEmit --noUnusedLocals --noUnusedParameters` awal: 3 error (2 di `.next/dev/types` hasil generate, 1 unused `React` import di `src/components/ui/select.tsx`).
- **GREEN:** hapus import `React` tak terpakai; hapus dead interface `MigrationMarkerInput`; aktifkan `noUnusedLocals`/`noUnusedParameters` di `tsconfig.json` dan exclude `.next/dev`; tambah `scripts/verify-marathon.mjs` + script npm `verify:marathon`. `npm run typecheck` dan `npm run lint` bersih (0 warning).

### Wave 7 — Meta-verifikasi fault injection

Ringkasan hasil revert sementara ke `main` untuk file produksi (lalu dipulihkan ke HEAD; `git status` bersih):

| File yang di-revert ke `main` | Test yang dijalankan | Hasil RED |
| --- | --- | --- |
| `src/lib/supabase/errors.ts` | `marathon-save-queue-resilience` (`mapSupabaseError`) | **GAGAL** exit 1 — pesan 429 tidak cocok |
| `src/lib/save-queue.ts` | `marathon-save-queue-resilience` | **GAGAL** exit 1 — callback perantara bocor |
| `src/components/providers/data-provider.tsx` | `marathon-save-queue-resilience` (`async mutation...`) | **GAGAL** exit 1 — project sesi A masuk workspace B |
| `src/lib/supabase/data.ts` | `marathon-supabase-hardening` (`explicit columns`) | **GAGAL** exit 1 — `select("*")` terdeteksi |
| `src/lib/excel-import.ts` | `marathon-import-export-hardening` | **GAGAL** exit 1 — `selectInitialSheet` tidak ada + round-trip gagal |
| `src/components/rab/editor/rab-summary.tsx` | `vitest tests/ui/marathon-ui-resilience.test.tsx` | **GAGAL** (diamati saat RED sebelum patch) |

Tidak ditemukan `assert.ok(true)`, assertion placeholder, `.skip`, atau mock yang menggantikan logika produksi pada suite marathon baru (scan grep bersih).

---

## 3. Metrik Sebelum vs Sesudah

### 3.1 Test dan build

| Metrik | Baseline | Final |
| --- | --- | --- |
| `tsc --noEmit` | OK (~4,4 s) | OK (2,23–6,29 s; strict unused aktif) |
| `eslint` | OK (~9,9 s, 0 warning) | OK (7,96–10,04 s, 0 warning) |
| Node tests (`npm test`) | 460 pass / 0 fail (~5,96 s) | **488 pass / 0 fail** (6,47–16,05 s; cold run pertama termasuk kompilasi) |
| Fuzz baru | — | **12.500 kasus ter-seed** (10.000 RAB + 2.500 AHSP; 1 test masing-masing + 1 test ekstrem) |
| UI tests (`npm run test:ui`) | 77 pass / 5 file (~5,94 s) | **79 pass / 6 file** (5,77–8,17 s) |
| E2E Playwright | belum dijalankan di baseline | **10 pass, 1 skipped, 0 fail** (1,9 menit; spec screenshot di-skip tanpa `MARATHON_SCREENSHOTS=1`) |
| `next build` | OK 7,4 s, 16 route | OK 5,12–9,13 s, 16 route, **0 build warning** |
| New dependencies / `package-lock.json` | — | **0 / tidak berubah** |

Catatan jujur: log Node test sesekali memuat `ExperimentalWarning: localStorage is not available because --localstorage-file was not provided` dari Node v26.13.1 pada test environment jsdom/Node; ini warning environment test, bukan warning build dan tidak menggagalkan test.

### 3.2 Bundle static (gzip-9, level 9)

Diukur dengan `zlib.gzipSync(buffer, { level: 9 })` dari `.next/static` setelah `next build`:

| Bucket | Baseline | Final | Delta |
| --- | --- | --- | --- |
| Total static (51 file JS/CSS) | 3.503,6 KB raw / 1.024,8 KB gz9 | 3.511,7 KB raw / 1.026,9 KB gz9 | +8,1 KB raw / +2,1 KB gz9 |
| Root main JS (eager) | 434 KB raw / 128,7 KB gz9 | 434 KB raw / 128,7 KB gz9 | 0 |
| CSS global | ~11,0 KB gz9 | 61,5 KB raw / 11,2 KB gz9 | +0,2 KB gz9 |
| Lazy ExcelJS chunk terbesar | 248,0 KB gz9 | 248,0 KB gz9 | 0 (tetap lazy) |
| Lazy jsPDF chunk terbesar | 130,9 KB gz9 | 130,9 KB gz9 | 0 (tetap lazy) |

Verifikasi: `scripts/verify-marathon.mjs` memastikan tidak ada marker `exceljs|jspdf|pdfmake|sheetjs` di chunk eager root, dan memastikan chunk lazy export ada dengan budget regresi (root ≤180 KB gz9, CSS ≤30 KB gz9, total static ≤1400 KB gz9, Excel ≤350 KB gz9, PDF ≤200 KB gz9). Kenaikan 2,1 KB gz9 murni dari guard CSS mobile + `<noscript>`; **tidak ada library berat yang masuk initial bundle**.

### 3.3 Benchmark BOQ besar

**Baseline (Node probe 500/1.500 item):**

- 500 item: Excel build 438 ms / 52,1 KB; parse 67 ms; classify 12 ms; PDF data 7 ms (841 baris, total 18.287.646.869,795); PDF build 281 ms / 43 halaman / 1.017.151 byte.
- 1.500 item: Excel build 187 ms / 126,4 KB; parse 93 ms; classify 20 ms; PDF data 14 ms (2.251 baris, total 58.918.463.420,26125). Re-import hasil ekspor 1.500 baris berhenti di **1.000 item** karena truncation guard yang sudah ada (lihat bagian 6).

**Final — `scripts/marathon-perf-benchmark.test.mjs` (1.000 item, 15 kelompok, standalone):**

| Operasi | Waktu |
| --- | --- |
| `calculateRabTotals` (PPN 11,5%) | 3,03 ms |
| `calculateRabTotal` | 2,87 ms |
| `buildDisplayRows` → 1.520 baris tampilan | 5,70 ms |
| `summarizeDisplayRows` | 1,99 ms |
| `filterDisplayRows("pekerjaan 9")` → 111 match | 0,85 ms |
| `buildRabPdfData` | 11,00 ms |
| `buildRabWorkbook` | 608,13 ms (2.095 ms saat berjalan bersamaan dengan seluruh suite) |

**Final — browser E2E 1.000+ item:** editor terbuka dan menampilkan `"1008 pekerjaan"` dalam **490 ms** (final E2E) / 1.333 ms (run pertama sebelum pemanasan server dev); hanya **16 baris `tr[data-item-id]`** yang di-mount berkat virtualisasi. `Lipat semua` / `Buka semua` berfungsi setelahnya.

---

## 4. Bug Kunci & Perbaikan per Wave

### Wave 1 — Math / PPN / AHSP

- Dibangun suite fuzz deterministik `scripts/marathon-financial-fuzz.test.mjs` (seed `0x57a2_1a2c`): paritas 12 desimal subtotal & 8 desimal PPN, half-up cents, overhead/profit (0%, 1%, 5%, 15%, 25%, 50%, 100%, pecahan seperti 12,5%), order-independence/associativity, add-then-remove round-trip, nilai negatif/NaN/Infinity/empty, batas numeric DB, dan triliun IDR.
- Engine produksi `rab-calc.ts` dan `ahsp.ts` lulus seluruh invarian tanpa perlu perubahan rumus; bug yang ditemukan ada di generator harness dan diperbaiki agar tidak false-positive.

### Wave 2 — Import / Export

- **Sheet salah saat re-import ekspor sendiri:** `selectInitialSheet` memilih sheet dengan mapping detail terbaik (`RAB`) dan dialog memakai `headerIndex` hasil seleksi, bukan selalu `sheetNames[0]`/`Rekapitulasi`.
- **Baris data pendek ditelan sebagai header lanjutan:** deteksi lanjutan header kini lexical + numeric guard (`isHeaderContinuationRow`, kosakata `HEADER_CONTINUATION_TOKENS`), sehingga baris seperti `["", 1, "m2", 1000]` menjadi problem `Uraian pekerjaan kosong` dan item berikutnya tetap masuk.
- **Heading struktural & hierarki hilang saat round-trip:** inferensi level heading dari baris `Subtotal X`/`Total X` dan dukungan heading dengan prefix struktural; ekspor → impor ulang mempertahankan judul, unit, volume, harga, grup/subgrup/item-group, dan total eksak.
- **Hardening lain yang ditest:** payload kosong/rusak/ekstensi palsu, header duplikat/terbalik, format angka Indonesia vs US, prefix `Rp`/`IDR`, notasi ilmiah, negatif, `NaN`/`Infinity`, karakter kontrol/emoji, formula injection (`=`, `+`, `-`, `@`, tab/CR) dinetralkan saat ekspor dan tetap teks biasa saat impor, ekspor 500/1.500 baris dengan rumus & pagination PDF, serta batas panjang teks DB.

### Wave 3 — Save-Queue / Concurrency / Storage

- **Callback dokumen basi:** `SaveQueue` tidak lagi memanggil `onDocumentUpdated` untuk respons perantara saat masih ada patch dokumen lebih baru; callback hanya setelah patch habis (respons final).
- **Error network/HTTP tidak ramah:** `mapSupabaseError` memetakan 429, 408/504, ≥500, kode `23502`, `40001`, `40P01`, `57014`, `PGRST202`, `PGRST204` ke pesan Indonesia yang jelas; error mentah tidak bocor ke UI.
- **Kebocoran sesi akun:** `DataProvider` memakai `sessionEpochRef` + guard dokumen di callbacks; respons async akun lama tidak lagi menempel ke workspace akun baru (project, dokumen, item, struktur, duplicate, rollback resync).
- **Resilience yang ditest:** respons out-of-order tanpa stale overwrite, kegagalan parsial + retry hanya yang gagal, zero-row/null diterjemahkan jadi error, failed-add mempertahankan client ID dan pulih lewat `retry` tanpa insert ganda, `localStorage` rusak/skema lama/kuota penuh tidak melempar exception, `beforeunload`/lifecycle flush.

### Wave 4 — Frontend Supabase & Audit SQL

- **Query eksplisit:** seluruh `.select("*")` di `data.ts`, `catalog.ts`, `ahsp.ts` diganti konstanta kolom eksplisit (`PROJECT_COLUMNS`, `DOCUMENT_COLUMNS`, `DOCUMENT_SUMMARY_COLUMNS`, `RAB_ITEM_COLUMNS`, `CATALOG_COLUMNS`, `AHSP_ANALYSIS_COLUMNS`, `AHSP_COMPONENT_COLUMNS`).
- **Batas DB di write boundary:** `clampDbText` + `DB_LIMITS` untuk project, catalog, AHSP analysis/component, work-item, dan migrasi legacy; kuantisasi `quantizeRabVolume` (6dp) dan `quantizeRabUnitPrice` (2dp) untuk volume/harga/koefisien sebelum insert/update.
- **Audit statis proposal-only** di `docs/ASTA-RAB-SUPABASE-AUDIT.md` (592 baris): tidak ada defect RLS selain rekomendasi performa F1; rinciannya di bagian 5.

### Wave 5 — Perf / UI / A11y

- **State PPN inline basi:** `RabSummary` menyinkronkan ulang kontrol PPN saat props `ppnEnabled`/`ppnRate` berubah (ganti dokumen/after save) tanpa menimpa draft saat item lain berubah.
- **Anti-zoom & target sentuh mobile:** aturan CSS tak-berlayer untuk ≤1023px — input/textarea/select/select-trigger `font-size: 16px; min-height: 44px`; button/role button/combobox/menuitem/option/tab/summary/nav link minimal 44px; link judul/panah kartu proyek minimal 44px di mobile.
- **Aksesibilitas & fallback:** focus ring terverifikasi untuk 18 Tab stop; dialog perangkap fokus 14 Tab + Escape berfungsi; `<noscript>` ditambahkan di root layout.
- **Audit 40 kombinasi viewport×halaman** (360×800, 375×812, 768×1024, 1440×900, 3440×1440 pada dashboard/projects/rab-list/editor/catalog/ahsp/ahsp-detail/settings): nol overflow, nol console/page error, nol input <16px di ≤1023px, nol target <44px di ≤1023px, semua nominal rupiah memakai `tabular-nums`.
- **Perf:** benchmark 1.000 item/15 grup dan E2E virtualisasi (16 baris DOM) ditambahkan; tidak ada library berat yang eager.

### Wave 6 — Hygiene

- `noUnusedLocals` + `noUnusedParameters` diaktifkan di `tsconfig.json` (dengan exclude `.next/dev` agar tipe generated dev tidak memblokir).
- `src/components/ui/select.tsx`: import `React` tak terpakai dihapus.
- `src/lib/legacy-migration.ts`: interface `MigrationMarkerInput` yang tidak punya referensi dihapus.
- Tidak ditemukan modul yatim atau CSS mati (scan path/kelas).
- Ditambahkan `scripts/verify-marathon.mjs` + `npm run verify:marathon`: typecheck → lint → node tests → UI tests → build → assertion bundle (root/CSS/total/lazy budgets, tidak ada heavy lib di root) → hygiene (forbidden files, TODO/FIXME, debugger, console log/warn/debug di `src`, file wajib, cek handover). Opsi `--with-e2e` menjalankan Playwright.
- `git diff --check main...HEAD` bersih; tidak ada perubahan lockfile.

---

## 5. Ringkasan `docs/ASTA-RAB-SUPABASE-AUDIT.md`

Dokumen **proposal-only**, belum ada SQL yang dijalankan ke Supabase live. Isi utama:

- **Baseline skema & keamanan:** 6 tabel (`projects`, `rab_documents`, `rab_items`, `price_catalog`, `ahsp_analyses`, `ahsp_components`) semuanya mengaktifkan RLS; `anon` tidak punya privilege tabel; `rab_document_summaries` memakai `security_invoker = true` dan hanya grant `SELECT` ke `authenticated`; policy UPDATE `rab_documents`/`rab_items` memakai `USING` + `WITH CHECK`; policy `ahsp_components` memverifikasi kepemilikan `catalog_item_id`; trigger `set_updated_at` dan cascade harga katalog memakai `search_path = ''`/`SECURITY DEFINER` dengan join ownership sebagai batas keamanan.
- **F1 (P1, performa/RLS):** bungkus `auth.uid()` menjadi `(select auth.uid())` di policy agar Postgres dapat memakai initPlan caching; disertai draft `ALTER POLICY`/`DROP`+`CREATE POLICY` per tabel yang reversible.
- **F2 (P1, index):** tambah index sesuai bentuk query — FK/RLS filter (`projects.user_id`, `rab_documents.project_id`, `rab_items.rab_id`, `price_catalog.user_id`, `ahsp_analyses.user_id`, `ahsp_components.analysis_id`, `ahsp_components.catalog_item_id`) dan kolom urutan/filter (`created_at`, `sort_order`, nama); disertai rationale `EXPLAIN`-ready.
- **F3 (P2, view plan):** `rab_document_summaries` sebaiknya menghitung agregat item sekali (bukan subquery berkorelasi per dokumen) dengan draft `CREATE OR REPLACE VIEW` yang mempertahankan kolom/tipe/semantik PPN (`ppn_amount = round(subtotal * ppn_rate/100, 2)` saat enabled, selain itu 0; `total = subtotal + ppn_amount`).
- **F4 (P2, privilege hygiene):** `REVOKE EXECUTE ON FUNCTION public.set_updated_at() FROM PUBLIC/authenticated/anon` (trigger tidak perlu dipanggil langsung).
- **F5 (P3, drift reconciliation):** verifikasi constraint/index pada DB yang sudah termigrasi 0002–0011; draft pengecekan katalog `pg_constraint`/`pg_indexes` dan rekonsiliasi `NOT VALID` → `VALIDATE`.
- **F6 (P3, trigger edge notes):** catatan cascade harga memakai `NEW.user_id`; perubahan `user_id` langsung tidak didukung aplikasi; `updated_at` pada `ahsp_components` ikut ter-update oleh cascade (intended); join ownership adalah batas keamanan `SECURITY DEFINER`.
- **RLS review:** tidak ditemukan defect RLS lain di luar F1; tidak disarankan `FORCE ROW LEVEL SECURITY` karena migrasi/service_role memang perlu bypass.
- **Frontend hardening (sudah diterapkan di Wave 4):** explicit columns, clamp/quantize, error mapping; tidak ada `.rpc()`; tidak ada loop N+1; abort-on-unmount sengaja tidak diterapkan pada request yang di-dedupe/berbagi antar-komponen (dijelaskan di dokumen).
- **Syarat sebelum apply:** backup/snapshot, uji F1–F5 di staging, bandingkan hasil view/RLS/`EXPLAIN (ANALYZE, BUFFERS)`, rollback jika ada selisih, baru tambah migrasi bernomor baru dan update `schema.sql`; migrasi lama tidak diubah.

---

## 6. Item `[BLOCKED/ROLLED-BACK]`, `UNVERIFIED`, dan Catatan

### Blocked / rolled-back

- **Tidak ada `[BLOCKED/ROLLED-BACK]`** yang diperlukan; semua wave selesai dan di-commit. Tidak ada revert permanen; revert sementara hanya dipakai untuk fault-injection lalu dipulihkan (`git status` bersih).

### UNVERIFIED / ASSUMPTION

- **SQL live & planner:** seluruh rekomendasi F1–F6 hanya analisis statis; `EXPLAIN (ANALYZE, BUFFERS)`, pengukuran RLS/plan, dan perilaku Supabase sesungguhnya **UNVERIFIED** (dilarang menyentuh live DB). Perlu staging approval owner.
- **Browser non-Chromium:** E2E hanya Chromium (konfigurasi repo); verifikasi visual/perilaku Firefox/Safari/WebKit **UNVERIFIED**.
- **Screenshot E2E:** spec `tests/e2e/marathon-screenshots.spec.ts` di-skip pada run final (butuh `MARATHON_SCREENSHOTS=1` dan menulis artefak `_marathon/`); verifikasi visual screenshot **UNVERIFIED** di sesi ini.
- **Re-import >1.000 item:** probe 1.500 item menunjukkan hasil 1.000 item; test `large export re-import caps at 1000 items via the truncation guard without errors` mengunci perilaku guard yang sudah ada. Apakah batas ini produk yang diinginkan atau perlu dinaikkan adalah keputusan owner (**catatan produk, bukan bug baru**).
- **Format file nyata di Excel/LibreOffice:** formula injection dan kompatibilitas workbook diuji dengan ExcelJS di Node, bukan dibuka di aplikasi Excel/Google Sheets sungguhan; perilaku aplikasi spreadsheet aktual **UNVERIFIED** di sesi ini.
- **Baseline E2E:** angka baseline Playwright tidak tersedia di log awal; baseline yang terverifikasi adalah typecheck/lint/Node 460/UI 77/build Next 16.4.6. E2E final terverifikasi 10 pass/1 skip.

---

## 7. Morning Merge & Review Checklist

- [ ] Review `git log --oneline main..marathon/asta-rab-overnight-deep` dan `git diff main...HEAD --stat` (29 file, +4.686/−108 baris; 6 commit kode + 1 commit handover).
- [ ] Pastikan `main` tetap `968cfc6` dan **belum ada push** dari branch marathon.
- [ ] Jalankan `npm run verify:marathon` (sudah 5× soak lulus) dan opsional `npm run verify:marathon -- --with-e2e`.
- [ ] Review manual perubahan UI mobile (`globals.css` guard ≤1023px, target 44px, input 16px, `<noscript>`) di browser nyata; pastikan estetika editorial tetap sesuai.
- [ ] Review `docs/ASTA-RAB-SUPABASE-AUDIT.md` dan putuskan F1–F6; **jangan apply SQL ke production langsung**—uji staging dulu, lalu buat migrasi bernomor baru (mis. `0012_*.sql`) tanpa mengubah migrasi lama.
- [ ] Putuskan apakah truncation guard 1.000 item saat re-import ekspor >1.000 perlu dinaikkan/diinformasikan ke pengguna.
- [ ] Review commit `src/lib/excel-import.ts` dan test round-trip dengan sample workbook nyata bila ada.
- [ ] Verifikasi tidak ada `.env*`/secret di diff, tidak ada perubahan `package-lock.json`, dan `git status` bersih sebelum merge.
- [ ] Merge melalui PR setelah approval owner; hapus branch lokal/remote sesuai kebijakan repo.

---

## 8. Ringkasan File Baru/Diubah

**Baru (test, gate, dokumen):**

- `scripts/marathon-financial-fuzz.test.mjs` (560 baris)
- `scripts/marathon-import-export-hardening.test.mjs` (661 baris)
- `scripts/marathon-save-queue-resilience.test.mjs` (803 baris)
- `scripts/marathon-supabase-hardening.test.mjs` (507 baris)
- `scripts/marathon-perf-benchmark.test.mjs` (182 baris)
- `scripts/verify-marathon.mjs` (246 baris)
- `tests/ui/marathon-ui-resilience.test.tsx` (98 baris)
- `tests/e2e/marathon-responsive-a11y.spec.ts` (417 baris)
- `docs/ASTA-RAB-SUPABASE-AUDIT.md` (592 baris)
- `docs/ASTA-RAB-MARATHON-HANDOVER.md` (dokumen ini)

**Diubah (produksi/konfigurasi):**

- `src/lib/excel-import.ts`, `src/components/rab/import-excel-dialog.tsx`
- `src/lib/save-queue.ts`, `src/components/providers/data-provider.tsx`, `src/lib/supabase/errors.ts`
- `src/lib/supabase/data.ts`, `catalog.ts`, `ahsp.ts`, `migrate.ts`
- `src/lib/legacy-migration.ts`, `src/components/ui/select.tsx`
- `src/components/rab/editor/rab-summary.tsx`, `src/components/projects/project-card.tsx`, `project-table.tsx`
- `src/app/globals.css`, `src/app/layout.tsx`
- `tsconfig.json`, `package.json`
- Test existing disesuaikan bukti: `scripts/w1-input-sanitization.test.mjs` (WAVE2 FINDING → W2 FIXED), `scripts/w4-data-layer-ppn.test.mjs` (ekspektasi kolom eksplisit).

**Catatan penutup:** semua angka di atas berasal dari eksekusi nyata; tidak ada klaim "compiles = done". Yang belum dapat diverifikasi tanpa akses live/staging sudah ditandai eksplisit di bagian 6.
