# Overnight Engineering Sprint — Executive Report

- **Repo:** `D:\GitHub\03-Software\asta-rab` (RAB Mini, Next.js 16 + Supabase)
- **Branch kerja:** `chore/overnight-hardening` (dibuat dari `main` @ `ab42031`)
- **Status branch:** 11 commit di atas `main` (10 commit perubahan + commit laporan ini); worktree bersih; **tidak ada `git push`**; `main` tidak disentuh (`ab42031`)
- **Tanggal (UTC):** 2026-12-21/22
- **Verdict:** **CONDITIONAL GO** — branch siap direview dan digabung setelah pemeriksaan manusia; tidak ada blocker Critical. Kondisi: migrasi Supabase diterapkan berurutan dan **jangan** menjalankan ulang `0007`/`0008` setelah `0009` (lihat M-17), dan item Medium/Low di bawah ditindaklanjuti sesuai prioritas.

---

## 1. Ringkasan eksekutif

Sprint dijalankan otonom dalam 5 fase berurutan di branch `chore/overnight-hardening`, tanpa menyentuh `main` dan tanpa `git push`.

- **Fase 1 (Audit read-only):** audit menyeluruh `src/**`, `supabase/**`, `scripts/**`, `tests/**` ditulis ke `docs/AUDIT_ASTARAB.md`. Hasil: **0 Critical**, **3 High**, **21 Medium**, **18 Low**. Tidak ditemukan `any`, `TODO/FIXME/HACK`, atau celah RLS kritis.
- **Fase 2 (Edge-case tests):** `scripts/overnight-edge-cases.test.mjs` ditambahkan; kini berisi **44 test** (39 pada commit awal, bertambah saat perbaikan dan review). Total suite Node naik dari **405 → 449 test**, seluruhnya lulus.
- **Fase 3 (Perbaikan High, atomic commits):** 3 bug High diperbaiki dengan test regresi lebih dulu (RED → GREEN): presisi PPN 8 desimal vs database, validasi batas numerik impor Excel, dan validasi/klamp panjang judul dokumen.
- **Sub-fase UI/UX Polish:** 2 commit terpisah yang menjaga estetika minimalis (feedback input invalid, state error dialog, kontras highlight menu, `break-words`, `tabular-nums`, tooltip, kartu proyek mobile di dashboard).
- **Fase 4 (Verifikasi):** `typecheck` PASS, `lint` PASS (0 error/warning), `npm test` **449/449**, `npm run test:ui` **77/77**, `npm run test:e2e` **2/2**, `npm run build` PASS.
- **Adversarial Diff Review:** subagent independen memberi verdict **CHANGES REQUESTED** dengan 4 temuan; 2 temuan valid diperbaiki dalam 2 commit tambahan (`7f9ae5c`, `dc89b34`), 1 catatan presisi didokumentasikan dan jalur PPN 0% diselaraskan, 1 catatan penamaan test diperbaiki. Semua gate dijalankan ulang dan tetap 0 error.

---

## 2. Skill dan subagent yang dipakai

- Skill dimuat dan diikuti: `ui-taste`, `no-ai-slop`, `systematic-debugging`, `test-driven-development`, `prelaunch-hardening-sprint`.
- Subagent paralel (read-only, tanpa mengubah file):
  1. Audit keamanan Supabase/RLS + konsistensi numerik/ekspor → tidak menemukan Critical/High baru; menambah temuan Medium/Low (M-17..M-21, L-11).
  2. Audit state UI/UX real-world & responsivitas 360px → menambah temuan polish (L-12..L-18).
- Subagent independen **Adversarial Senior Reviewer** memeriksa `git log --oneline main..HEAD` dan seluruh `git diff main..HEAD` sebelum Fase 5 → verdict `CHANGES REQUESTED`, ditindaklanjuti (lihat bagian 7).

---

## 3. Fase 1 — Hasil audit (`docs/AUDIT_ASTARAB.md`)

**Critical:** tidak ada temuan terverifikasi. Pemeriksaan: tidak ada service-role key di client, RLS aktif di 6 tabel + `anon` dicabut, view `security_invoker=true`, tidak ada `security definer`, `AuthGate` menahan render sebelum `authenticated`, tidak ada `dangerouslySetInnerHTML`/`eval`, formula Excel disanitasi, tidak ada crash pada data kosong/ekstrem.

**High (ketiganya diperbaiki di Fase 3):**

| ID | Temuan | Bukti utama |
| --- | --- | --- |
| H-1 | PPN dihitung dari subtotal yang sudah dikuantisasi 6 desimal, padahal Postgres menghitung dari subtotal exact 8 desimal (`numeric(18,6) × numeric(16,2)`) | Fixture 4 item: exact subtotal `208.675.407,77272743`; DB `ppn 22.954.294,86` vs client lama `22.954.294,85`; total DB `231.629.702,63` vs client `231.629.702,62`. Excel cached vs formula recalc juga bisa berbeda 1 sen. |
| H-2 | Impor Excel menerima volume/harga di luar batas `numeric(18,6)`/`numeric(16,2)` tanpa menandai masalah; insert gagal `22003` di tengah proses dan bergantung rollback best-effort | `src/lib/excel-import.ts` tidak punya guard batas atas; `data-provider.tsx:1618-1654` insert chunk lalu delete dokumen bila gagal |
| H-3 | Judul dokumen impor tanpa `maxLength`/validasi panjang (beda dengan `RabDocumentDialog`), gagal `22001` saat `createDocumentRecord` | `import-excel-dialog.tsx` input judul tanpa batas; `data.ts` hanya trim |

**Medium/Low** lengkap ada di `docs/AUDIT_ASTARAB.md` (21 Medium, 18 Low), termasuk temuan dari sub-audit independen: migrasi `0007`/`0008` yang dijalankan ulang setelah `0009` menurunkan view ringkasan (M-17), update struktur item non-atomik (M-19), kehilangan presisi `numeric` di ekstrem DB (M-20), dan item polish UI (L-12..L-18).

---

## 4. Fase 2 — Test suite edge cases

File: `scripts/overnight-edge-cases.test.mjs` (node:test, loader TypeScript in-memory yang sama dengan suite existing). Cakupan:

- Volume 0, harga 0, item kosong, operan NaN/negatif/Infinity.
- PPN 0%, 11%, 12%, 11,5%, 11,255% (normalisasi 11,26%), 100%, >100 clamp, tarif negatif, NaN fallback.
- Pembulatan half-up pada batas sen (0,05@11%, 0,10@5%), derau float 0,1+0,2, desimal panjang 123,456789, volume 6 desimal × harga 2 desimal.
- `parseNumberInput`, `normalizePercent`, `sanitizeNumber`, formatter rupiah/persen/volume.
- AHSP: overhead 0%/15%/100%/di luar rentang, overhead fraksional, koefisien/harga maksimum DB, preset analisis.
- Excel: dokumen kosong dengan/tanpa PPN, dokumen berkelompok + ungrouped (formula & cached result), tarif desimal, teks panjang 2000/250 karakter, netralisasi formula (`=SUM(...)`), nilai nol, batas numerik impor, klamp judul.
- PDF: dokumen kosong, uraian kosong → "Tanpa uraian", format sel fraksional, uraian panjang (klamp 900 karakter), persentase rekap nol/berkelompok, nilai negatif/NaN tidak pernah tampil.
- Ringkasan perbandingan PPN (disabled/campuran/tarif berbeda) dan hierarki `summarizeGroups`.
- Konsistensi total Excel cached vs data PDF vs `calculateRabTotals` dengan PPN 12%.

Hasil: **44/44 lulus** (pada commit awal 39/39; penambahan terjadi bersama perbaikan Fase 3 dan review).

---

## 5. Fase 3 — Perbaikan High (atomic commits)

| Commit | Perbaikan | File |
| --- | --- | --- |
| `85ca26b` | `fix(calc): align PPN rounding with database 8-decimal precision` — `RAB_DECIMAL_SCALE=8`, konstanta `PPN_DENOMINATOR=1e10` & `CENTS_TO_RAB_SCALE=1e6`, `scaledLineAmount` BigInt per baris, `applyPpnToScaledSubtotal`; jalur PPN nonaktif tidak berubah. Test regresi fixture H-1 ditambahkan lebih dulu (merah: `.85` vs `.86`). | `src/lib/rab-calc.ts`, `scripts/overnight-edge-cases.test.mjs` |
| `ef7a152` | `fix(import): reject out-of-range volume and price before DB commit` — `DB_NUMERIC_BOUNDS` (`<1e12` volume, `<1e14` harga, batas eksklusif aman terhadap pembulatan double) dan `rangeReasons` di `classifyImportMatrix`; baris menjadi `problem` sebelum bisa diimpor. Test merah lebih dulu (baris di luar batas sebelumnya lolos sebagai item). | `src/lib/db-limits.ts`, `src/lib/excel-import.ts`, test |
| `abecd20` | `fix(import): validate and clamp document title to DB length limit` — `maxLength`, pesan inline, guard `titleTooLong` + disable tombol Impor di dialog; `createDocumentRecord`/`updateDocumentRecord` memakai `clampDbText(..., DB_LIMITS.documentTitle)`. Test merah lebih dulu (judul 250 karakter terkirim utuh). | `src/components/rab/import-excel-dialog.tsx`, `src/lib/supabase/data.ts`, test |

Setelah setiap commit: `npm run typecheck`, `npm run lint`, `npm test`, `npm run test:ui` dijalankan dan hijau.

---

## 6. Sub-fase Surgical UI/UX Polish (atomic commits terpisah)

Estetika minimalis dipertahankan; tidak ada redesign, gradien, atau animasi baru.

| Commit | Perubahan |
| --- | --- |
| `e1ac95f` | `style(ui): sharpen invalid-input, menu highlight, and project-load error states` — `NumberInput` kini punya gaya `aria-invalid` (border/ring danger) sehingga draft angka tidak valid terlihat; highlight keyboard menu/select dinaikkan dari 5% ke 8% (`data-[highlighted]`); `RabDocumentDialog` menampilkan `aria-busy` saat memuat dan tombol **Coba lagi** pada state error daftar proyek. |
| `84b5fa0` | `style(ui): polish wrapping, tabular numbers, tooltips, and dashboard mobile cards` — `break-words` pada judul dokumen/proyek/AHSP; `tabular-nums` pada hitungan dokumen/item/komponen/kelompok dan jumlah salinan; `title` tooltip pada sel proyek yang terpotong dan nilai ringkasan RAB; garis pemisah baris pada strip ringkasan RAB mobile; dashboard memakai `ProjectCard` di bawah `md` alih-alih tabel `min-w-[760px]`. |

Sebelum/sesudah ringkas: dashboard mobile (tabel scroll horizontal → kartu proyek), dialog dokumen RAB (error buntu → ada retry + busy state), input angka (draft invalid tanpa umpan balik → border danger), menu/select (highlight tipis → lebih jelas), judul panjang (bisa melebarkan halaman → `break-words`).

---

## 7. Adversarial Diff Review & tindak lanjut

Reviewer independen: **CHANGES REQUESTED**.

1. **Medium — PPN editor masih bisa beda Rp 0,01 dari DB/PDF/Excel** karena `RabSummary` dan `WorkItemsTable` menghitung ulang PPN dari `total` bertipe `number` yang sudah dibulatkan. Contoh: `[{1, 208675407.49}, {0.000001, 9999.99}]` → exact `ppn 22.954.294,82`, tetapi `calculateRabTotalsFromSubtotal(208675407.5)` → `22.954.294,83`.
   - **Diperbaiki** di `7f9ae5c`: `RabEditor` meneruskan objek `totals` exact ke `RabSummary` dan `WorkItemsTable` (prop opsional `totals`, fallback lama dipertahankan untuk pemanggil/test lama); test Node + UI ditambahkan.
2. **Low/Medium — dashboard mobile kehilangan empty state "Proyek Terbaru"** saat tidak ada proyek.
   - **Diperbaiki** di `dc89b34`: pesan empty state tampil di cabang mobile.
3. **Low — klaim "identik database" hanya berlaku untuk input pada presisi kolom (volume ≤6 desimal, harga ≤2 desimal); PPN 0% masih jalur float.**
   - **Ditindaklanjuti** di `7f9ae5c`: komentar diluruskan; dokumen PPN aktif dengan tarif 0% kini memakai jalur exact (test ditambahkan). Input harga >2 desimal tetap dipertahankan sesuai kontrak test lama `w1-calc-precision` dan didokumentasikan sebagai batasan.
4. **Low — penamaan test & jumlah test di pesan commit awal (39 vs isi kini 44), plus cabang UI `titleTooLong` belum punya UI test.**
   - Nama test PDF panjang diperbaiki; jumlah test dilaporkan akurat di laporan ini; UI branch `titleTooLong` hanya diuji lewat clamp data-layer (dicatat sebagai residual).

Verifikasi ulang setelah perbaikan: `typecheck` PASS, `lint` PASS, `npm test` **449/449**, `npm run test:ui` **77/77**, `npm run test:e2e` **2/2**, `npm run build` PASS.

---

## 8. Fase 4 — Verifikasi before/after

| Gate | Sebelum (baseline) | Sesudah (final) |
| --- | --- | --- |
| `npm run typecheck` | PASS | PASS |
| `npm run lint` | PASS (0 error, 0 warning) | PASS (0 error, 0 warning) |
| `npm test` | 405 pass, 0 fail | **449 pass, 0 fail** |
| `npm run test:ui` | 76 pass (5 file) | **77 pass (5 file)** |
| `npm run test:e2e` | tidak dijalankan di baseline | **2 pass** (chromium, dev server mock) |
| `npm run build` | tidak dijalankan di baseline | **PASS** (16 rute, Next 16.4.6) |
| Static scan `src/**/*.{ts,tsx}` | 0 `any`, 0 TODO/FIXME, 1 eslint-disable, 2 console.*, 6 double-cast | tidak berubah (tidak ada tambahan) |

---

## 9. Daftar commit (branch `chore/overnight-hardening`, `main..HEAD`)

10 commit perubahan di bawah ini, ditambah commit laporan ini (`OVERNIGHT_REPORT.md`) sebagai commit ke-11:

1. `41b33cf` `docs(audit): add overnight hardening audit for asta-rab` — `docs/AUDIT_ASTARAB.md`
2. `6a8c064` `test(calc): add 39 overnight edge-case tests for RAB, AHSP, and exports` — `scripts/overnight-edge-cases.test.mjs`
3. `805719c` `docs(audit): record independent sub-audit findings and addendum` — `docs/AUDIT_ASTARAB.md`
4. `85ca26b` `fix(calc): align PPN rounding with database 8-decimal precision` — `src/lib/rab-calc.ts`, test
5. `ef7a152` `fix(import): reject out-of-range volume and price before DB commit` — `src/lib/db-limits.ts`, `src/lib/excel-import.ts`, test
6. `abecd20` `fix(import): validate and clamp document title to DB length limit` — `src/components/rab/import-excel-dialog.tsx`, `src/lib/supabase/data.ts`, test
7. `e1ac95f` `style(ui): sharpen invalid-input, menu highlight, and project-load error states` — `number-input.tsx`, `dropdown-menu.tsx`, `select.tsx`, `rab-document-dialog.tsx`
8. `84b5fa0` `style(ui): polish wrapping, tabular numbers, tooltips, and dashboard mobile cards` — `ahsp-editor.tsx`, `dashboard-view.tsx`, `recent-documents-card.tsx`, `project-detail-view.tsx`, `project-table.tsx`, `duplicate-document-dialog.tsx`, `document-header.tsx`, `rab-summary.tsx`, `rab-view.tsx`
9. `7f9ae5c` `fix(editor): use exact 8-decimal totals for PPN summary and table footer` — `rab-calc.ts`, `rab-editor.tsx`, `rab-summary.tsx`, `work-items-table.tsx`, `scripts/overnight-edge-cases.test.mjs`, `tests/ui/w4-ahsp-ppn-ui.test.tsx`
10. `dc89b34` `fix(dashboard): show empty state for recent projects on mobile` — `src/components/dashboard/dashboard-view.tsx`

Total diff vs `main`: 24 file (audit, test, perbaikan, polish UI, dan laporan ini); lihat `git diff --stat main..HEAD`.

---

## 10. Temuan Medium/Low yang sengaja belum disentuh

Seluruh detail + lokasi ada di `docs/AUDIT_ASTARAB.md` (tabel Medium M-1..M-21, Low L-1..L-18). Ringkasan prioritas:

- **M-17 (perlu tindakan operator):** `0007_workspace_summary.sql` dan `0008_privilege_and_schema_reconcile.sql` membuat ulang view `rab_document_summaries` tanpa kolom PPN; menjalankannya ulang setelah `0009` akan menurunkan view. Jangan edit migrasi lama; tambahkan migrasi maju atau patuhi urutan sekali jalan. Client punya fallback sehingga tidak crash, tetapi PPN kembali dihitung lokal.
- **M-18:** preflight guard `0008` belum memeriksa 20 constraint panjang teks sebelum `validate constraint`.
- **M-19:** `updateWorkItemsStructureRecord` chunk 25 baris tanpa transaksi → DB bisa parsial bila satu baris gagal; state lokal tidak ikut berubah sampai reload.
- **M-20:** `asNonNegativeNumber` mengubah `numeric` ekstrem (~1e12 volume / ~1e14 harga) ke double sehingga digit terakhir bisa hilang saat read-modify-write.
- **M-21:** delete helper tidak memverifikasi baris benar-benar terhapus (delete 0 baris dianggap sukses).
- **M-1..M-16, L-1..L-18:** state PPN `RabSummary` tidak re-sync dari props, duplikasi logika ringkasan kelompok, race refresh cache katalog/AHSP, race parse file impor, batas teks data-layer selain judul, input angka manual di luar batas DB, dll.
- **Residual review:** input harga >2 desimal tetap dipertahankan sesuai kontrak test lama (DB akan membulatkan saat disimpan); cabang UI `titleTooLong` hanya diuji di lapisan data; migrasi tidak dijalankan ke Supabase production (tidak ada akses).

---

## 11. Rekomendasi langkah selanjutnya

1. Review diff branch `chore/overnight-hardening` lalu merge sesuai kebijakan repo (sprint ini tidak melakukan push/merge).
2. Buat migrasi maju (mis. `0010`) untuk menyelaraskan ulang view `rab_document_summaries` dengan kolom PPN dan menambah pre-check panjang teks, atau minimal catat di runbook: migrasi dijalankan berurutan sekali; jangan rerun `0007`/`0008` setelah `0009`.
3. Prioritaskan M-19 (RPC transaksional untuk update struktur) dan M-21 (verifikasi delete) pada sprint berikutnya.
4. Pertimbangkan validasi batas numerik juga di editor inline (`NumberInput`/`updateWorkItem`) dan penanganan race `useCatalog`/`useAhsp` (M-3).
5. Jalankan smoke test Supabase nyata (`scripts/smoke-*.mjs` sesuai README) di environment staging sebelum rilis; sprint ini hanya memverifikasi lewat mock/test lokal.
6. Tambahkan UI test untuk cabang `titleTooLong` di `ImportExcelDialog` bila ingin cakupan UI penuh.

---

## 12. Batasan & status verifikasi

**Terverifikasi (bukti tool output):** baseline dan final typecheck/lint/test/test:ui/test:e2e/build; angka fixture H-1 dan regresi reviewer; 449 test Node & 77 test UI lulus; e2e 2 lulus; build 16 rute sukses; `git status` bersih; `main` tetap `ab42031`; tidak ada push.

**Tidak diverifikasi / diasumsikan:** perilaku RLS terhadap Supabase production (hanya audit statis SQL + test mock); tidak ada koneksi jaringan ke Supabase; tampilan visual tidak diperiksa lewat screenshot (diverifikasi lewat test komponen/e2e); migrasi `0007`–`0009` tidak dijalankan; file `.env.local` tidak dibaca/diubah.
