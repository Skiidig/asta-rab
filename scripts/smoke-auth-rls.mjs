#!/usr/bin/env node
/**
 * Uji isolasi data antar pengguna (RLS) untuk RAB Mini.
 *
 * Yang diuji:
 *   1. `projects.user_id` terisi otomatis dari sesi (default auth.uid()).
 *   2. Pengguna B tidak dapat MELIHAT proyek pengguna A.
 *   3. Pengguna B tidak dapat MENGUBAH atau MENGHAPUS proyek A.
 *   4. Pengguna B tidak dapat MENGUBAH atau MENGHAPUS dokumen & item A,
 *      dan tidak dapat menyisipkan dokumen ke proyek A.
 *   5. Pengguna B tidak dapat melihat/mengubah/menghapus komponen AHSP A,
 *      atau menautkan katalog A ke komponen AHSP miliknya.
 *   6. View `rab_document_summaries` mematuhi RLS (`security_invoker=true`)
 *      sehingga B tidak melihat ringkasan dokumen A.
 *   7. Tanpa sesi (anon) tidak ada data yang terbaca dan penulisan ditolak.
 *   8. Data A tetap utuh setelah percobaan B, lalu dibersihkan di blok
 *      `finally` sehingga exception tidak meninggalkan residu.
 *
 * Prasyarat:
 *   - Seluruh migrasi 0002–0008 sudah dijalankan.
 *   - Dua akun yang SUDAH terkonfirmasi (project ini mewajibkan konfirmasi
 *     email, jadi akun hasil signup belum bisa dipakai sebelum dikonfirmasi).
 *
 * Pemakaian (PowerShell):
 *   $env:RLS_EMAIL_A="a@contoh.com"; $env:RLS_PASSWORD_A="rahasia1"
 *   $env:RLS_EMAIL_B="b@contoh.com"; $env:RLS_PASSWORD_B="rahasia2"
 *   node scripts/smoke-auth-rls.mjs
 */

import { readFileSync } from "node:fs";

import { createClient } from "@supabase/supabase-js";

function readEnvLocal() {
  const env = {};
  let text = "";

  try {
    text = readFileSync(new URL("../.env.local", import.meta.url), "utf8");
  } catch {
    console.error("Tidak dapat membaca .env.local");
    process.exit(2);
  }

  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (!match) continue;
    env[match[1]] = match[2].replace(/^["']|["']$/g, "").trim();
  }

  return env;
}

const env = readEnvLocal();
const url = env.NEXT_PUBLIC_SUPABASE_URL;
const key = env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;

const emailA = process.env.RLS_EMAIL_A;
const passwordA = process.env.RLS_PASSWORD_A;
const emailB = process.env.RLS_EMAIL_B;
const passwordB = process.env.RLS_PASSWORD_B;

if (!url || !key) {
  console.error("NEXT_PUBLIC_SUPABASE_URL / PUBLISHABLE_KEY belum diisi.");
  process.exit(2);
}
if (!emailA || !passwordA || !emailB || !passwordB) {
  console.error(
    [
      "Kredensial uji belum diset. Isi variabel berikut lalu jalankan ulang:",
      "  RLS_EMAIL_A, RLS_PASSWORD_A, RLS_EMAIL_B, RLS_PASSWORD_B",
      "",
      "Gunakan dua akun berbeda yang sudah dikonfirmasi emailnya.",
    ].join("\n"),
  );
  process.exit(2);
}

const MARK = "[rls]";
let passed = 0;
const failures = [];

function ok(label, detail = "") {
  passed += 1;
  console.log(`  OK   ${label}${detail ? ` — ${detail}` : ""}`);
}

function fail(label, detail) {
  failures.push(`${label}: ${detail}`);
  console.log(`  FAIL ${label} — ${detail}`);
}

function newClient() {
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

async function signIn(client, email, password, who) {
  const { data, error } = await client.auth.signInWithPassword({
    email,
    password,
  });

  if (error) {
    throw new Error(
      `Gagal masuk sebagai ${who}: ${error.message}` +
        (/email not confirmed/i.test(error.message)
          ? " (konfirmasi email akun ini lebih dulu)"
          : ""),
    );
  }

  return data.user;
}

async function expectNoRows(client, table, id, label) {
  const { data, error } = await client.from(table).select("id").eq("id", id);
  if (error) fail(label, error.message);
  else if (data.length !== 0) fail(label, `bocor: ${data.length} baris terlihat`);
  else ok(label, "0 baris");
}

async function expectNoMutation(result, label, action = "mengubah") {
  if (result.error) {
    ok(label, `ditolak: ${result.error.code ?? "error"}`);
  } else if (result.data.length !== 0) {
    fail(label, `${result.data.length} baris ${action}`);
  } else {
    ok(label, "0 baris terpengaruh");
  }
}

async function expectRejectedInsert(result, label, cleanup) {
  if (result.error) {
    ok(label, `ditolak: ${result.error.code ?? "error"}`);
  } else if (result.data.length === 0) {
    ok(label, "ditolak: 0 baris");
  } else {
    fail(label, "berhasil — policy INSERT bocor");
    if (cleanup) await cleanup(result.data);
  }
}

async function main() {
  console.log(`Supabase: ${url}`);
  console.log(`A = ${emailA}\nB = ${emailB}\n`);

  const stamp = new Date().toISOString();
  let clientA = null;
  let clientB = null;
  let anon = null;
  let signedInB = false;

  const cleanup = {
    projectId: null,
    docId: null,
    catalogId: null,
    analysisId: null,
    bAnalysisId: null,
  };

  async function cleanupAll() {
    console.log("Cleanup (finally)");
    const tryDelete = async (client, table, id, label) => {
      if (!client || !id) return;
      const { data, error } = await client
        .from(table)
        .delete()
        .eq("id", id)
        .select("id");
      if (error) {
        fail(`cleanup ${label}`, error.message);
      } else if ((data?.length ?? 0) !== 1) {
        fail(`cleanup ${label}`, `${data?.length ?? 0} baris terhapus`);
      } else {
        ok(`cleanup ${label}`, "terhapus");
      }
    };

    try {
      await tryDelete(clientB, "ahsp_analyses", cleanup.bAnalysisId, "AHSP B");
      await tryDelete(clientA, "projects", cleanup.projectId, "proyek A");
      await tryDelete(clientA, "ahsp_analyses", cleanup.analysisId, "AHSP A");
      await tryDelete(clientA, "price_catalog", cleanup.catalogId, "katalog A");

      if (clientA && cleanup.projectId) {
        const docs = await clientA
          .from("rab_documents")
          .select("id")
          .eq("project_id", cleanup.projectId);
        if (docs.error || docs.data.length !== 0) {
          fail(
            "cleanup cascade dokumen",
            docs.error?.message ?? `${docs.data.length} tersisa`,
          );
        } else {
          ok("cleanup cascade dokumen", "0 tersisa");
        }
      }
      if (clientA && cleanup.docId) {
        const items = await clientA
          .from("rab_items")
          .select("id")
          .eq("rab_id", cleanup.docId);
        if (items.error || items.data.length !== 0) {
          fail(
            "cleanup cascade item",
            items.error?.message ?? `${items.data.length} tersisa`,
          );
        } else {
          ok("cleanup cascade item", "0 tersisa");
        }
      }
    } catch (error) {
      fail("cleanup error tak terduga", error?.message ?? String(error));
    } finally {
      try {
        if (clientB && signedInB) await clientB.auth.signOut();
      } catch {
        // Abaikan kegagalan sign-out saat cleanup.
      }
    }
  }

  try {
    clientA = newClient();
    const userA = await signIn(clientA, emailA, passwordA, "A");
    ok("login pengguna A", userA.id);

    // ----------------------------------------------------------------------
    console.log("1) A membuat proyek — user_id harus terisi otomatis");
    // ----------------------------------------------------------------------
    const projectName = `${MARK} Proyek A ${stamp}`;
    const created = await clientA
      .from("projects")
      .insert({ name: projectName, status: "planning" })
      .select("*")
      .single();

    if (created.error) {
      fail("insert proyek A", created.error.message);
      if (created.error.code === "PGRST204" || /user_id/.test(created.error.message)) {
        console.error(
          "\nKolom user_id tampaknya belum ada. Jalankan supabase/migrations/0002_auth_ownership.sql lebih dulu.\n",
        );
      }
      return;
    }

    cleanup.projectId = created.data.id;
    if (created.data.user_id !== userA.id) {
      fail("user_id otomatis", `dapat ${created.data.user_id}, harusnya ${userA.id}`);
    } else {
      ok("user_id terisi otomatis", created.data.user_id);
    }

    // ----------------------------------------------------------------------
    console.log("2) A membuat dokumen RAB + item + katalog/AHSP");
    // ----------------------------------------------------------------------
    const doc = await clientA
      .from("rab_documents")
      .insert({ project_id: cleanup.projectId, title: `${MARK} Dokumen A` })
      .select("*")
      .single();
    if (doc.error) {
      fail("insert dokumen A", doc.error.message);
      return;
    }
    cleanup.docId = doc.data.id;
    ok("insert dokumen A", cleanup.docId);

    const item = await clientA
      .from("rab_items")
      .insert({
        rab_id: cleanup.docId,
        description: `${MARK} Pekerjaan A`,
        volume: 2,
        unit: "m3",
        unit_price: 500000,
      })
      .select("*")
      .single();
    if (item.error) {
      fail("insert item A", item.error.message);
      return;
    }
    const itemId = item.data.id;
    ok("insert item A", itemId);

    const catalog = await clientA
      .from("price_catalog")
      .insert({
        name: `${MARK} Katalog A ${stamp}`,
        category: "Material",
        unit: "kg",
        unit_price: 1500,
      })
      .select("*")
      .single();
    if (catalog.error) {
      fail("insert katalog A", catalog.error.message);
      return;
    }
    cleanup.catalogId = catalog.data.id;
    ok("insert katalog A", cleanup.catalogId);

    const analysis = await clientA
      .from("ahsp_analyses")
      .insert({
        name: `${MARK} AHSP A ${stamp}`,
        category: "Lainnya",
        unit: "m3",
      })
      .select("*")
      .single();
    if (analysis.error) {
      fail("insert AHSP A", analysis.error.message);
      return;
    }
    cleanup.analysisId = analysis.data.id;
    ok("insert AHSP A", cleanup.analysisId);

    const component = await clientA
      .from("ahsp_components")
      .insert({
        analysis_id: cleanup.analysisId,
        catalog_item_id: cleanup.catalogId,
        resource_name: `${MARK} Komponen A`,
        resource_category: "Material",
        unit: "kg",
        coefficient: 1.5,
        unit_price: 1500,
      })
      .select("*")
      .single();
    if (component.error) {
      fail("insert komponen AHSP A", component.error.message);
      return;
    }
    const componentId = component.data.id;
    ok("insert komponen AHSP A", componentId);

    // ----------------------------------------------------------------------
    console.log("3) A membaca datanya sendiri");
    // ----------------------------------------------------------------------
    const ownRead = await clientA
      .from("projects")
      .select("id,name", { count: "exact" })
      .eq("id", cleanup.projectId);
    if (ownRead.error || ownRead.data.length !== 1) {
      fail("A melihat proyeknya", ownRead.error?.message ?? `${ownRead.data.length} baris`);
    } else {
      ok("A melihat proyeknya", `${ownRead.count ?? ownRead.data.length} baris`);
    }

    const ownSummary = await clientA
      .from("rab_document_summaries")
      .select("id,item_count,total")
      .eq("id", cleanup.docId);
    if (
      ownSummary.error ||
      ownSummary.data.length !== 1 ||
      Number(ownSummary.data[0].item_count) !== 1 ||
      Number(ownSummary.data[0].total) !== 1000000
    ) {
      fail(
        "A melihat ringkasan dokumennya",
        ownSummary.error?.message ??
          JSON.stringify(ownSummary.data),
      );
    } else {
      ok("A melihat ringkasan dokumennya", "1 item, total 1000000");
    }

    const ownComponent = await clientA
      .from("ahsp_components")
      .select("id")
      .eq("id", componentId);
    if (ownComponent.error || ownComponent.data.length !== 1) {
      fail(
        "A melihat komponen AHSP-nya",
        ownComponent.error?.message ?? `${ownComponent.data.length} baris`,
      );
    } else {
      ok("A melihat komponen AHSP-nya", "1 baris");
    }

    // ----------------------------------------------------------------------
    console.log("4) B tidak boleh melihat data A");
    // ----------------------------------------------------------------------
    clientB = newClient();
    const userB = await signIn(clientB, emailB, passwordB, "B");
    signedInB = true;
    ok("login pengguna B", userB.id);

    await expectNoRows(
      clientB,
      "projects",
      cleanup.projectId,
      "B tidak melihat proyek A",
    );
    await expectNoRows(
      clientB,
      "rab_documents",
      cleanup.docId,
      "B tidak melihat dokumen A",
    );
    await expectNoRows(
      clientB,
      "rab_items",
      itemId,
      "B tidak melihat item A",
    );
    await expectNoRows(
      clientB,
      "ahsp_components",
      componentId,
      "B tidak melihat komponen AHSP A",
    );

    const summaryByB = await clientB
      .from("rab_document_summaries")
      .select("id")
      .eq("id", cleanup.docId);
    if (summaryByB.error) {
      fail("B tidak melihat ringkasan dokumen A", summaryByB.error.message);
    } else if (summaryByB.data.length !== 0) {
      fail(
        "B tidak melihat ringkasan dokumen A",
        `bocor: ${summaryByB.data.length} baris terlihat`,
      );
    } else {
      ok("B tidak melihat ringkasan dokumen A", "0 baris");
    }

    // ----------------------------------------------------------------------
    console.log("5) B tidak boleh mengubah/menghapus data A");
    // ----------------------------------------------------------------------
    await expectNoMutation(
      await clientB
        .from("projects")
        .update({ name: `${MARK} DIBUAT OLEH B` })
        .eq("id", cleanup.projectId)
        .select("id"),
      "B tidak dapat UPDATE proyek A",
    );

    await expectNoMutation(
      await clientB
        .from("rab_items")
        .update({ unit_price: 1 })
        .eq("id", itemId)
        .select("id"),
      "B tidak dapat UPDATE item A",
    );

    await expectNoMutation(
      await clientB
        .from("ahsp_components")
        .update({ resource_name: `${MARK} DIBUAT OLEH B` })
        .eq("id", componentId)
        .select("id"),
      "B tidak dapat UPDATE komponen AHSP A",
    );

    await expectNoMutation(
      await clientB
        .from("ahsp_components")
        .delete()
        .eq("id", componentId)
        .select("id"),
      "B tidak dapat DELETE komponen AHSP A",
      "terhapus",
    );

    await expectRejectedInsert(
      await clientB
        .from("rab_documents")
        .insert({ project_id: cleanup.projectId, title: `${MARK} Sisipan B` })
        .select("id"),
      "B tidak dapat menyisipkan dokumen ke proyek A",
      async () => {},
    );

    await expectRejectedInsert(
      await clientB
        .from("ahsp_components")
        .insert({
          analysis_id: cleanup.analysisId,
          resource_name: `${MARK} Komponen B`,
          resource_category: "Material",
          unit: "kg",
          coefficient: 1,
          unit_price: 1,
        })
        .select("id"),
      "B tidak dapat menyisipkan komponen ke AHSP A",
      async () => {},
    );

    // B membuat analisis miliknya lalu mencoba menautkan katalog milik A.
    const bAnalysis = await clientB
      .from("ahsp_analyses")
      .insert({
        name: `${MARK} AHSP B ${stamp}`,
        category: "Lainnya",
        unit: "m3",
      })
      .select("*")
      .single();
    if (bAnalysis.error) {
      fail("insert AHSP B", bAnalysis.error.message);
    } else {
      cleanup.bAnalysisId = bAnalysis.data.id;
      await expectRejectedInsert(
        await clientB
          .from("ahsp_components")
          .insert({
            analysis_id: cleanup.bAnalysisId,
            catalog_item_id: cleanup.catalogId,
            resource_name: `${MARK} Komponen tautan lintas akun`,
            resource_category: "Material",
            unit: "kg",
            coefficient: 1,
            unit_price: 1,
          })
          .select("id"),
        "B tidak dapat menautkan katalog A ke komponen AHSP B",
        async () => {},
      );
    }

    await expectNoMutation(
      await clientB
        .from("projects")
        .delete()
        .eq("id", cleanup.projectId)
        .select("id"),
      "B tidak dapat DELETE proyek A",
      "terhapus",
    );

    // ----------------------------------------------------------------------
    console.log("6) Data A harus tetap utuh");
    // ----------------------------------------------------------------------
    const stillThere = await clientA
      .from("projects")
      .select("id,name,user_id")
      .eq("id", cleanup.projectId)
      .single();
    if (stillThere.error) {
      fail("data A masih ada", stillThere.error.message);
    } else if (stillThere.data.name !== projectName) {
      fail("data A tidak berubah", `nama jadi "${stillThere.data.name}"`);
    } else {
      ok("data A utuh setelah percobaan B", stillThere.data.name);
    }

    const componentStillThere = await clientA
      .from("ahsp_components")
      .select("id,resource_name")
      .eq("id", componentId)
      .single();
    if (componentStillThere.error) {
      fail("komponen AHSP A utuh", componentStillThere.error.message);
    } else if (componentStillThere.data.resource_name !== `${MARK} Komponen A`) {
      fail(
        "komponen AHSP A tidak berubah",
        `nama jadi "${componentStillThere.data.resource_name}"`,
      );
    } else {
      ok("komponen AHSP A utuh setelah percobaan B");
    }

    // ----------------------------------------------------------------------
    console.log("7) Tanpa sesi (anon) ditolak");
    // ----------------------------------------------------------------------
    anon = newClient();
    const anonRead = await anon
      .from("projects")
      .select("id")
      .eq("id", cleanup.projectId);
    if (!anonRead.error && anonRead.data.length !== 0) {
      fail("anon membaca proyek", `bocor: ${anonRead.data.length} baris`);
    } else if (anonRead.error) {
      ok("anon tidak dapat membaca", `ditolak: ${anonRead.error.code ?? "error"}`);
    } else {
      ok("anon tidak dapat membaca", "0 baris");
    }

    const anonSummary = await anon
      .from("rab_document_summaries")
      .select("id")
      .eq("id", cleanup.docId);
    if (!anonSummary.error && anonSummary.data.length !== 0) {
      fail("anon membaca ringkasan", `bocor: ${anonSummary.data.length} baris`);
    } else if (anonSummary.error) {
      ok("anon tidak dapat membaca ringkasan", `ditolak: ${anonSummary.error.code ?? "error"}`);
    } else {
      ok("anon tidak dapat membaca ringkasan", "0 baris");
    }

    const anonInsert = await anon
      .from("projects")
      .insert({ name: `${MARK} anon` })
      .select("id");
    if (!anonInsert.error && anonInsert.data.length > 0) {
      fail("anon menyisipkan proyek", "berhasil — policy INSERT bocor");
      await anon.from("projects").delete().eq("id", anonInsert.data[0].id);
    } else {
      ok(
        "anon tidak dapat menyisipkan",
        `ditolak: ${anonInsert.error?.code ?? "0 baris"}`,
      );
    }
  } finally {
    await cleanupAll();
  }

  console.log(`\nHasil: ${passed} lulus, ${failures.length} gagal`);
  if (failures.length > 0) {
    for (const line of failures) console.log(`  - ${line}`);
    process.exit(1);
  }
  console.log("Isolasi data antar pengguna (RLS) terverifikasi.");
  process.exit(0);
}

main().catch((error) => {
  console.error("\nError tak terduga:", error.message ?? error);
  process.exit(1);
});
