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
| 7 | `d3731d5` | `docs(marathon): add deep-hardening handover report` |
| 8 | `665145f` | `test(math): opt-in 100,000-case heavy fuzz tier (100k RAB + 25k AHSP)` |
| 9 | `24af692` | `test(perf): add 10-minute heap/concurrency soak engine with bounded-growth assertions` |
| 10 | `4a6c453` | `test(mutation): zero-dep mutation runner + sharp kill suite (calc 93%, AHSP 91%, import 87%, save 90%, errors 100%)` |
| 11 | `ee633aa` | `fix(redteam-r1): canonicalize tiny subtotals, reject short header continuation rows, normalize zero diffs/percent` |
| 12 | `8ad4cea` | `fix(redteam-r2): own-property error lookup, persisted-memory legacy owner, isolated UI save handlers` |
| 13 | *(commit ini)* | `docs(marathon): append deep-extension phases A–E results to handover` |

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

---

# Deep Extension (Queued Continuation) — Phase A–E

Sections 9–14 melengkapi laporan Wave 1–7 di atas. Semua pekerjaan dilakukan pada branch yang sama `marathon/asta-rab-overnight-deep`, tanpa push/merge ke `main`, tanpa dependency baru, tanpa menyentuh `.env*` atau Supabase live, dan seluruh scratch berada di luar repo.

## 9. Phase A — Heavy 100,000-Case Fuzz Tier

- **Commit:** `665145f`.
- **File:** `scripts/marathon-financial-fuzz.test.mjs` — tier berat opt-in lewat `FUZZ_CASES=100000` (default suite tetap 10.000 RAB + 2.500 AHSP, cepat).
- **Eksekusi final:** `FUZZ_CASES=100000 node --test --test-reporter=spec scripts/marathon-financial-fuzz.test.mjs`
  - `fuzz RAB (100,000 seeded documents)` → **1483.68 ms**
  - `fuzz AHSP (25,000 seeded analyses)` → **533.53 ms**
  - `tests 4 | pass 4 | fail 0 | duration_ms 2357.83` (exit 0, wall ±3 s).
- **Cakupan:** paritas 8-desimal PPN, kombinasi overhead/profit, batas multi-triliun IDR, asosiativitas, round-trip tambah/hapus, nilai tidak valid.
- **Temuan:** tidak ada drift baru; tidak diperlukan perubahan engine pada Phase A.

## 10. Phase B — 10-Minute Sustained Concurrency & Heap Soak

- **Commit:** `24af692` (`scripts/soak-engine.mjs`, standalone; tidak masuk glob test cepat).
- **Command:** `node --expose-gc scripts/soak-engine.mjs` (default `SOAK_MS=600000`, sample tiap 30 s).
- **Hasil `SOAK_RESULT`:** seed `1352974558`, durasi **600061 ms** (10 menit wall-clock), `cycles: 17118`, `largeRecalcs: 17158`, `largeDisplayRecalcs: 4279`, `handlerGenerations: 71`, `changedCalls: 166399`, `itemUpdatedCalls: 42515`, `documentUpdatedCalls: 4240`, `boqChecksum: 118179230.90014648`, `samples: 22`.
- **Heap:** `heapStartMB 16.61` → checkpoint pertama 30 s `14.31` → terakhir `14.43` → final `14.39`; **growth +0.12 MB** dari checkpoint pertama (range 0.12 MB); semua queue map (`itemWrites/documentWrites/failedOps/activeOps/retrying`) = **0** di setiap sampel; **`unhandledRejections: 0`**; verdict **`SOAK_PASS`** (exit 0 → `SOAK_EXIT:0`).

| Detik | heapUsed MB | heapTotal MB | rss MB | external MB | Total antrean |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | 16.61 | 35.11 | 95.61 | 11.21 | 0 |
| 30 | 14.31 | 78.18 | 141.33 | 11.20 | 0 |
| 60 | 14.32 | 80.43 | 143.00 | 11.20 | 0 |
| 90 | 14.33 | 80.93 | 143.70 | 11.20 | 0 |
| 120 | 14.34 | 80.93 | 144.50 | 11.20 | 0 |
| 150 | 14.37 | 80.93 | 143.16 | 11.20 | 0 |
| 180 | 14.38 | 81.43 | 145.78 | 11.20 | 0 |
| 210 | 14.39 | 81.43 | 132.40 | 11.20 | 0 |
| 240 | 14.40 | 81.68 | 129.56 | 11.20 | 0 |
| 270 | 14.41 | 81.68 | 127.05 | 11.20 | 0 |
| 300 | 14.41 | 81.68 | 123.11 | 11.20 | 0 |
| 330 | 14.42 | 81.68 | 119.70 | 11.20 | 0 |
| 360 | 14.42 | 81.68 | 121.53 | 11.20 | 0 |
| 390 | 14.42 | 81.68 | 119.16 | 11.20 | 0 |
| 420 | 14.42 | 81.68 | 121.96 | 11.20 | 0 |
| 450 | 14.40 | 81.93 | 119.50 | 11.20 | 0 |
| 480 | 14.42 | 81.68 | 119.18 | 11.20 | 0 |
| 510 | 14.42 | 81.68 | 118.06 | 11.20 | 0 |
| 540 | 14.42 | 81.93 | 118.09 | 11.20 | 0 |
| 570 | 14.43 | 81.68 | 116.67 | 11.20 | 0 |
| 600 | 14.43 | 81.68 | 118.63 | 11.20 | 0 |
| 600 final | 14.39 | 81.68 | 118.64 | 11.20 | 0 |

Tidak ditemukan kebocoran listener/queue/closure atau race baru; tidak ada patch produksi diperlukan pada Phase B.

## 11. Phase C — Zero-Dependency Mutation Testing Loop

- **Commit:** `4a6c453` — `scripts/mutation-runner.mjs` + `scripts/marathon-mutation-killers.test.mjs`.
- **Restore safety:** setiap mutant dieksekusi dalam `try/finally` yang memulihkan byte asli (Buffer) dan runner memverifikasi `git diff --quiet` pada file sumber; semua run diakhiri `MUTATION_SOURCE_CLEAN_OK`. Tidak ada byte termutasi yang tertinggal.
- **Scope module (high-risk):** `rab-calc.ts`, `ahsp.ts`, `excel-import.ts` + `rab-excel.ts` (top-level cosmetic constants dikecualikan), `save-queue.ts`, `supabase/errors.ts`.
- **Hasil eksekusi terakhir tiap module (pass log scratch):**

| Module | Total | Killed | Survived | Score | Pass |
| --- | ---: | ---: | ---: | ---: | --- |
| `calc` | 137 | 128 | 9 | **93.43%** | pass 2 (sebelum 2 assertion fallback non-number ditambahkan) |
| `ahsp` | 104 | 95 | 9 | **91.35%** | pass 2 |
| `import-export` | 236 | 206 | 30 | **87.29%** | pass 2 |
| `save-queue` | 101 | 91 | 10 | **90.10%** | pass 3 |
| `errors` | 13 | 13 | 0 | **100.00%** | pass 2 |

Semua modul memenuhi target ≥85% (math `calc` >90%; rerun `calc` tidak dijalankan setelah penambahan assertion fallback, sehingga skor yang dilaporkan adalah skor terukur 93.43%).

### 11.1 Mutan setara / unreachable yang terdokumentasi

- **`calc` (8 dari 9 survivor):** `50:7` guard nol redundan (hasil tetap 0), `148:20` dan `172:20` negasi nol tetap menghasilkan BigInt 0, `174:56` leading zero string tetap `Number` sama, `175:33`/`177:15` cabang `scale === 0` tidak pernah dipakai (skala 2/12), `220:7` berkat prioritas operator ekuivalen dengan shortcut (subtotal/rate nol tetap menghasilkan PPN 0), `299:34` `sanitizeNumber(0)` tetap +0. Satu survivor `196:47` (fallback non-number) ditutup oleh assertion tambahan di commit yang sama setelah run pass 2 (belum dihitung ulang).
- **`ahsp` (9 dari 9):** `90:35` nol tetap 0, `130:42` cabang negatif unreachable karena input dinormalisasi non-negatif, `140:7`/`140:16`/`141:17` cabang shift positif/zero unreachable atau identik untuk `shift = 0`, `153:7` nilai tepat `maxValue` dikonversi BigInt identik, `180:7` salah satu nol tetap produk 0, `188:20` nol/negatif tidak pernah mencapai `centsToNumber` lewat API publik, `190:48` `padStart(3/4)` menghasilkan `Number` yang sama.
- **`save-queue` (provably equivalent):** `378:22` nilai awal `retriedOnHide` selalu ditimpa `false` pada baris 383 sebelum dibaca. **Residual (8):** `116:26` batas `MAX_FLUSH_ROUNDS` (hanya teramati pada >6 putaran), `220:19` guard patch kosong, `335:22/25/60` batas loop `flushDocument`, `346:13` retry-wait swap (race timing test belum menangkapnya), `392:20/56` postcondition patch, `484:13` filter retry lintas dokumen. Skor 90.10% sudah di atas target; tidak ada yang diklaim setara tanpa bukti.
- **`import-export` (provably equivalent / unreachable):** `228:41` cabang angka unreachable karena helper menerima string; `230:21` dan `240:21` sel kosong sudah di-skip pemanggil; `241:21`/`241:31` batas >8 sudah dijaga `looksLikeHeaderContinuation`; `248:7`/`248:50` `%` menjadi string kosong dan keluar di baris 247; `278:24` iterasi ekstra `undefined` di-skip; `343:19`/`344:19`/`381:34`/`382:25`/`383:20` nilai awal loop selalu ditimpa; `394:59`, `395:31/38/57` bobot skor monotonik/bergeser seragam sehingga urutan sheet tidak berubah; `659:7` token ambiguous selalu `normalized === null`. **Residual (12):** antara lain `230:7`, `232:7` (2 mutan), `233:12`, `272:7`, `286:31`, `322:19` (headerScore hanya 0/30/60/100 sehingga threshold >1 ekuivalen praktis), `326:50`, `603:29/33`, `621:27`, `100:23` (hanya teramati pada kelipatan 250 argumen). Skor 87.29% memenuhi target.

Scratch backup mutator dihapus setelah run; `git status` bersih; source clean sebelum commit.

## 12. Phase D — 3 Consecutive Rounds Red-Team QA (PoC-First)

### Round 1 — Financial, Rounding & Import/Export Attacker — commit `ee633aa`

- **PoC file:** `scripts/marathon-redteam-round1.test.mjs` (4 test). RED sebelum fix: 4 gagal dengan alasan tepat:
  1. `calculateRabTotalsFromSubtotal(1e-13, PPN 11%)` mengembalikan `subtotal 1e-13, grandTotal 0` → melanggar `grandTotal >= subtotal`.
  2. Baris pendek non-standar setelah header (`["Uraian"]`, `["Harga","m2"]`) dianggap header continuation (baris 2 hilang dari review/import).
  3. `compareGroupSummaries` baris `baseline_only` bernilai nol memberi `percent 0` (seharusnya `null` sesuai kontrak dokumentasi).
  4. Baris `unpaired` nol menghasilkan `difference -0` (`Object.is`), bukan `+0`.
- **Fix:** kanonisialisasi subtotal ke skala 12dp di `rab-calc.ts` sebelum early-return; tolak sel kolom uraian pada `isHeaderContinuationRow` (`excel-import.ts`); helper `normalizeZero` + `percent null` untuk baseline nol di `rab-compare.ts`.
- **GREEN:** 4/4 test lulus; full node suite 529 pass / 0 fail; typecheck & lint bersih; commit.

### Round 2 — Concurrency, Auth/RLS & State Corruption Attacker — commit `8ad4cea`

- **PoC file:** `scripts/marathon-redteam-round2.test.mjs` (5 test). RED sebelum fix: 5/5 gagal:
  1. `mapSupabaseError` dengan `code: "constructor"/"toString"/…` membocorkan `function Object() { [native code] }` melalui prototype chain.
  2. `legacy-migration` saat `localStorage.setItem(owner)` gagal (quota) tetap menampilkan snapshot ke akun berikutnya di tab yang sama.
  3. `onItemUpdated` yang throw membuat `flushItem` reject dan antrean tampak gagal.
  4. `onDocumentUpdated` yang throw dianggap kegagalan tulis metadata, `updateDocument` reject, patch macet.
  5. `onChanged`/`onItemDeleted`/`onItemRecovered` yang throw meng-escape ke pemanggil.
- **Fix:** lookup own-property untuk override/CODE_MESSAGES (`errors.ts`); fallback `memoryOwnerUserId` per-tab yang dibersihkan `clearLegacySnapshot` (`legacy-migration.ts`); helper `safelyInvoke` untuk semua handler UI di `save-queue.ts`; hapus komentar duplikat `legacy-migration.ts`.
- **GREEN:** 5/5 test lulus; full node suite **534 pass / 0 fail**; typecheck & lint bersih; commit.

### Round 3 — Staff Engineer Diff & Strictness Audit

- `git diff --check main...HEAD` → exit 0 (tidak ada whitespace/CRLF error); `git status --short` bersih.
- Branch `marathon/asta-rab-overnight-deep`; `main` tetap `968cfc6`; tidak ada push/merge.
- `package-lock.json` tidak berubah; `package.json` hanya menambah script `verify:marathon`; tidak ada dependency baru.
- Scan diff: tidak ada credential/secret, tidak ada `.env*`, `LICENSE`, `.commandcode`, `_marathon/`, `.tmp/`, `test-results/`, atau `playwright-report/` yang di-commit; `console.log` hanya ada di scripts gate/test (bukan `src/`); tidak ada `eslint-disable`, `as any`, atau `@ts-ignore` baru.
- Residu `test-results/` dari e2e dihapus; scratch backup mutator dihapus; audit tidak menemukan defect kode tersisa setelah Round 1–2 (komentar duplikat `legacy-migration.ts` sudah dibersihkan di Round 2). Commit dokumen ini adalah commit terakhir.

## 13. Phase E — Final 5x Consecutive Soak & Final Checks

`npm run verify:marathon` dijalankan **5 kali berturut-turut** setelah seluruh fix Phase D (masing-masing: typecheck + lint + 534 node tests + 79 UI tests + production build + static bundle/hygiene):

| Run | Wall | typecheck | lint | node tests | UI tests | build | TOTAL | Exit |
| ---: | ---: | ---: | ---: | --- | --- | ---: | ---: | ---: |
| 1 | 30 s | 2.15 s | 7.69 s | 534 pass / 0 fail (6.39 s) | 79 pass / 6 file (5.62 s) | 7.30 s | **29.28 s** | 0 |
| 2 | 27 s | 2.10 s | 7.74 s | 534 pass / 0 fail (6.31 s) | 79 pass / 6 file (5.68 s) | 4.67 s | **26.62 s** | 0 |
| 3 | 28 s | 2.14 s | 7.76 s | 534 pass / 0 fail (6.26 s) | 79 pass / 6 file (5.71 s) | 4.72 s | **26.71 s** | 0 |
| 4 | 27 s | 2.14 s | 7.72 s | 534 pass / 0 fail (6.30 s) | 79 pass / 6 file (5.84 s) | 4.75 s | **26.87 s** | 0 |
| 5 | 28 s | 2.14 s | 7.66 s | 534 pass / 0 fail (6.45 s) | 79 pass / 6 file (5.54 s) | 4.71 s | **26.62 s** | 0 |

- **Bundle identik di semua run:** root main JS 434 KB raw / 128.7 KB gzip-9; CSS 61.5 KB raw / 11.2 KB gzip-9; total static 3512 KB raw / 1027 KB gzip-9; lazy ExcelJS terbesar 909.1/248 KB, lazy jsPDF terbesar 409.9/130.9 KB; static assertions & repository hygiene OK; 0 build warning (hanya `ExperimentalWarning` environment Node pada test).
- **E2E final terpisah:** `npx playwright test --reporter=line` → **10 passed, 1 skipped, 0 fail (1.7 m)**; spec screenshot opt-in tetap skip; audit responsive/a11y 5×8 tetap nol temuan; benchmark 1000-row **448 ms**, 16 baris ter-mount.
- **100k fuzz final:** 100,000 RAB **1483.68 ms**, 25,000 AHSP **533.53 ms**, 4 pass, 2357.83 ms.
- **Kebersihan akhir:** port `4196` dan `4195` tertutup (tidak ada preview server); tidak ada proses Node/browser sisa dari soak; `test-results/` dihapus; `git status` bersih setelah commit dokumen ini; `main` tetap `968cfc6`; `package-lock.json` tidak berubah.

## 14. Status Blocker / UNVERIFIED Deep Extension

- **`[BLOCKED/ROLLED-BACK]`:** tidak ada pada Phase A–E. Satu insiden operator saat menjalankan mutation pass 2 (proses dihentikan) sudah dipulihkan dengan `git checkout --` dan diverifikasi `MUTATION_SOURCE_CLEAN_OK`; tidak ada mutasi yang tersisa.
- **UNVERIFIED:** skor mutasi diukur pada commit Phase C `4a6c453`; fix Round 1–2 setelahnya menambah baris guard kecil yang tidak dihitung ulang dalam skor mutation (target sudah terlampaui). Rerun `calc` setelah 2 assertion fallback non-number ditambahkan juga tidak dijalankan; skor `calc` yang dilaporkan adalah 93.43% terukur.
- **UNVERIFIED:** tes E2E tidak dijalankan di dalam tiap 5x soak (tetap terpisah; 10 pass/1 skip setelah fix); screenshot spec tetap opt-in skip.
- **Tidak diuji live:** Supabase/RLS tetap proposal-only; tidak ada koneksi/DDL/DML live; tidak ada `.env*` dibaca.

Checklist merge tambahan: review commit `665145f`, `24af692`, `4a6c453`, `ee633aa`, `8ad4cea` + dokumen ini; opsional rerun `node scripts/mutation-runner.mjs --output=...`; pastikan `git status` bersih dan `main` tak tersentuh sebelum PR.
