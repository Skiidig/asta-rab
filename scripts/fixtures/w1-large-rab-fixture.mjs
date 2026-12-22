/**
 * Deterministic large-scale RAB fixture builder (Wave 1 hardening).
 *
 * Pure ESM module (`.mjs`, not `*.test.mjs`) so `node --test` does not execute
 * it directly. Produces realistic Indonesian construction RAB data with:
 *  - multi-level GROUP / SUBGROUP / ITEM GROUP hierarchy,
 *  - repeated group labels in separate contiguous blocks,
 *  - promoted legacy items (`itemGroupName` without `subgroupName`),
 *  - ungrouped items,
 *  - 6-decimal volumes, varied units including custom units (`m'`, `Point`),
 *  - long descriptions suitable for wrapping/pagination stress checks.
 *
 * No randomness, no clock reads: identical options always yield identical
 * output, so benchmark and parity assertions stay stable across machines.
 */

export const W1_DEFAULT_ITEM_COUNT = 248;
export const W1_LARGE_ITEM_COUNT = 520;

const SIX_DECIMAL_VOLUMES = [
  0.333333,
  1.141593,
  2.718282,
  0.166667,
  12.345678,
  0.083333,
  3.141593,
  0.066667,
];

const LONG_DESCRIPTION_SUFFIX =
  " termasuk penyiapan alat bantu, pembersihan sisa material, pengaturan elevasi dan kerataan, serta pemeriksaan mutu akhir bersama pengawas lapangan sesuai spesifikasi teknis";

const STANDARD_UNITS = new Set([
  "m2",
  "m3",
  "m",
  "m1",
  "kg",
  "unit",
  "ls",
  "titik",
  "set",
  "hari",
  "bh",
  "zak",
  "batang",
  "lembar",
]);

/**
 * Ring of realistic construction sections, cycled across document blocks.
 * Because the ring repeats, the same GROUP/SUBGROUP/ITEM GROUP labels appear
 * again in separate contiguous blocks after other groups in between.
 */
const RING_SECTIONS = [
  {
    group: "I. PEKERJAAN PERSIAPAN",
    subgroup: "A. Pembersihan & Persiapan",
    itemGroup: "1. Pembersihan Lahan",
    tasks: [
      ["Pembersihan lahan dari rumput, semak, dan sampah ringan", "m2", 12500],
      ["Pembersihan puing dan sisa material bekas bangunan lama", "m3", 87500],
      ["Penyemprotan herbisida pada area kerja", "m2", 6500],
      ["Penebangan pohon kecil dan pembersihan akar", "unit", 350000],
    ],
  },
  {
    group: "I. PEKERJAAN PERSIAPAN",
    subgroup: "A. Pembersihan & Persiapan",
    itemGroup: "2. Mobilisasi & Demobilisasi",
    tasks: [
      ["Mobilisasi peralatan kerja dan alat berat ringan", "ls", 4500000],
      ["Pembuatan direksi keet dan gudang material sementara", "m2", 1250000],
      ["Pemasangan papan nama proyek dan pagar pengaman sementara", "m1", 185000],
      ["Demobilisasi peralatan dan pembersihan akhir lokasi", "ls", 2750000],
    ],
  },
  {
    group: "I. PEKERJAAN PERSIAPAN",
    subgroup: "B. Pengukuran",
    itemGroup: "1. Uitzet, Bowplank & Marking",
    tasks: [
      ["Pengukuran dan pemasangan bowplank kayu keliling bangunan", "m", 95000],
      ["Uitzet as bangunan dan pemasangan patok elevasi", "titik", 275000],
      ["Marking dinding dan kolom dengan cat dan benang", "m2", 8500],
      ["Pemeriksaan ulang elevasi dan as bangunan", "ls", 750000],
    ],
  },
  {
    group: "II. PEKERJAAN TANAH & PONDASI",
    subgroup: "A. Galian & Urugan",
    itemGroup: "1. Galian Tanah Pondasi",
    tasks: [
      ["Galian tanah pondasi menerus sedalam 80 cm", "m3", 67500],
      ["Galian tanah pondasi setempat untuk footplat", "m3", 82500],
      ["Galian saluran drainase dan resapan air", "m3", 72500],
      ["Perapihan dan perkuatan dinding galian sementara", "m2", 45000],
    ],
  },
  {
    group: "II. PEKERJAAN TANAH & PONDASI",
    subgroup: "A. Galian & Urugan",
    itemGroup: "2. Urugan Pasir & Pemadatan",
    tasks: [
      ["Urugan pasir bawah pondasi tebal 10 cm", "m3", 245000],
      ["Urugan pasir bawah lantai tebal 5 cm", "m3", 235000],
      ["Urugan kembali tanah bekas galian dan pemadatan", "m3", 38500],
      ["Pemadatan tanah dasar lantai dengan stamper", "m2", 12500],
    ],
  },
  {
    group: "II. PEKERJAAN TANAH & PONDASI",
    subgroup: "B. Pondasi Batu Kali",
    itemGroup: "1. Pondasi Batu Kali",
    tasks: [
      ["Pasangan pondasi batu kali campuran 1:4", "m3", 685000],
      ["Pasangan pondasi batu gunung kali untuk teras", "m3", 625000],
      ["Aanstamping batu kosong tebal 10 cm", "m3", 285000],
      ["Siaran pondasi campuran 1:3", "m2", 42500],
    ],
  },
  {
    group: "III. PEKERJAAN STRUKTUR BETON",
    subgroup: "A. Kolom & Sloof",
    itemGroup: "1. Beton Bertulang K-250",
    tasks: [
      ["Beton bertulang sloof 15x20 cm K-250", "m3", 1150000],
      ["Beton bertulang kolom praktis 12x12 cm K-250", "m3", 1250000],
      ["Beton bertulang kolom utama 20x30 cm K-250", "m3", 1125000],
      ["Beton bertulang ring balk 15x20 cm K-250", "m3", 1175000],
    ],
  },
  {
    group: "III. PEKERJAAN STRUKTUR BETON",
    subgroup: "A. Kolom & Sloof",
    itemGroup: "2. Pembesian Besi Tulangan",
    tasks: [
      ["Pembesian sloof besi ulir D13", "kg", 24500],
      ["Pembesian kolom utama besi ulir D16", "kg", 25250],
      ["Pembesian kolom praktis besi polos D10", "kg", 22800],
      ["Pembesian ring balk besi ulir D12", "kg", 24100],
    ],
  },
  {
    group: "III. PEKERJAAN STRUKTUR BETON",
    subgroup: "B. Balok & Plat",
    itemGroup: "1. Bekisting & Cor Balok Lantai",
    tasks: [
      ["Bekisting balok dan plat lantai multiplex 12 mm", "m2", 165000],
      ["Beton bertulang plat lantai tebal 12 cm K-250", "m3", 1195000],
      ["Beton bertulang balok induk 25x40 cm K-250", "m3", 1115000],
      ["Pembesian plat lantai dua lapis wiremesh", "m2", 185000],
    ],
  },
  {
    group: "IV. PEKERJAAN DINDING & PLESTERAN",
    subgroup: "A. Pasangan Bata",
    itemGroup: "1. Pasangan Bata Merah",
    tasks: [
      ["Pasangan bata merah 1/2 bata campuran 1:4", "m2", 98500],
      ["Pasangan bata merah 1 bata untuk dinding toilet", "m2", 152500],
      ["Pasangan bata ringan AAC tebal 10 cm", "m2", 128000],
      ["Pasangan rooster ventilasi udara", "m2", 165000],
    ],
  },
  {
    group: "IV. PEKERJAAN DINDING & PLESTERAN",
    subgroup: "B. Plesteran & Acian",
    itemGroup: "1. Plesteran & Acian",
    tasks: [
      ["Plesteran dinding campuran 1:4 tebal 15 mm", "m2", 62500],
      ["Acian semen permukaan dinding dalam dan luar", "m2", 42500],
      ["Plesteran kolom dan balok struktur", "m2", 68500],
      ["Benangan sudut dan tali air beton", "m1", 32500],
    ],
  },
  {
    group: "V. PEKERJAAN ATAP",
    subgroup: "A. Rangka Atap",
    itemGroup: "1. Rangka Baja Ringan",
    tasks: [
      ["Rangka atap baja ringan C75 tebal 0,75 mm", "m2", 185000],
      ["Rangka atap kanopi baja ringan", "m2", 165000],
      ["Pemasangan gording dan reng baja ringan", "m2", 72500],
      ["Pemasangan talang air seng plat 30 cm", "m1", 115000],
    ],
  },
  {
    group: "V. PEKERJAAN ATAP",
    subgroup: "B. Penutup Atap",
    itemGroup: "1. Genteng & Nok",
    tasks: [
      ["Penutupan atap genteng keramik glazur", "m2", 145000],
      ["Pemasangan nok genteng keramik", "m1", 68500],
      ["Pemasangan listplank kayu jati profil", "m1", 125000],
      ["Pemasangan genteng kaca transparan", "bh", 185000],
    ],
  },
  {
    group: "VI. PEKERJAAN LANTAI & KERAMIK",
    subgroup: "A. Lantai Keramik",
    itemGroup: "1. Keramik Lantai 60x60",
    tasks: [
      ["Pemasangan keramik lantai 60x60 cm pola lurus", "m2", 165000],
      ["Pemasangan keramik lantai 40x40 cm area teras", "m2", 145000],
      ["Pemasangan plin keramik tinggi 10 cm", "m1", 42500],
      ["Pemasangan lantai batu alam kasar area carport", "m2", 285000],
    ],
  },
  {
    group: "VII. PEKERJAAN KUSEN, PINTU & JENDELA",
    subgroup: "A. Kusen Aluminium",
    itemGroup: "1. Kusen & Daun Pintu",
    tasks: [
      ["Kusen aluminium powder coating 3 inci", "m1", 215000],
      ["Daun pintu panel kayu solid 90x210 cm", "unit", 2850000],
      ["Kusen kayu jati pintu utama", "unit", 3450000],
      ["Pemasangan kaca tempered tebal 8 mm", "m2", 585000],
    ],
  },
  {
    group: "VIII. PEKERJAAN PLAFON & CAT",
    subgroup: "A. Plafon Gypsum",
    itemGroup: "1. Plafon Gypsum Board",
    tasks: [
      ["Rangka plafon hollow galvanis 40x40", "m2", 72500],
      ["Penutup plafon gypsum board 9 mm", "m2", 98500],
      ["Plafon PVC panel area dapur dan kamar mandi", "m2", 135000],
      ["Lis plafon gypsum profil minimalis", "m1", 32500],
    ],
  },
  {
    group: "VIII. PEKERJAAN PLAFON & CAT",
    subgroup: "B. Pengecatan",
    itemGroup: "1. Cat Interior & Eksterior",
    tasks: [
      ["Pengecatan interior cat tembok emulsion 2 lapis", "m2", 38500],
      ["Pengecatan eksterior cat weathershield 2 lapis", "m2", 52500],
      ["Pengecatan plafon cat emulsion putih", "m2", 34500],
      ["Pengecatan kayu kusen dan daun pintu", "m2", 68500],
    ],
  },
  {
    group: "IX. PEKERJAAN MEP",
    subgroup: "A. Instalasi Listrik",
    itemGroup: "1. Titik Lampu & Saklar",
    tasks: [
      ["Instalasi titik lampu downlight lengkap kabel", "titik", 385000],
      ["Instalasi titik saklar tunggal dan ganda", "titik", 265000],
      ["Instalasi titik stop kontak dinding", "titik", 325000],
      ["Pemasangan panel listrik dan MCB pembagi", "set", 2450000],
    ],
  },
  {
    group: "IX. PEKERJAAN MEP",
    subgroup: "B. Instalasi Air & Sanitasi",
    itemGroup: "1. Pipa & Sanitair",
    tasks: [
      ["Instalasi pipa air bersih PPR PN10", "m1", 68500],
      ["Instalasi pipa air kotor PVC 4 inci", "m1", 89500],
      ["Pemasangan closet duduk mono blok", "unit", 2350000],
      ["Pemasangan bak cuci piring stainless steel", "unit", 1250000],
    ],
  },
  {
    group: "X. PEKERJAAN TAMBAHAN",
    subgroup: "A. Pekerjaan Luar",
    itemGroup: "1. Carport & Pagar",
    tasks: [
      ["Paving block carport tebal 8 cm K-250", "m2", 125000],
      ["Pemasangan pagar besi hollow powder coating", "m1", 425000],
      ["Pintu pagar besi sliding rel bawah", "unit", 3850000],
      ["Pembersihan dan finishing akhir seluruh area", "ls", 950000],
    ],
  },
];

/** Promoted legacy items: `groupName` + `itemGroupName`, no `subgroupName`. */
const PROMOTED_SECTIONS = [
  {
    group: "XI. PEKERJAAN KHUSUS",
    itemGroup: "1. Pekerjaan Promosi Tanpa Subkelompok",
    tasks: [
      ["Pekerjaan waterproofing membran bakar area atap", "m2", 215000],
      ["Pekerjaan injeksi perbaikan retak struktur beton", "Point", 750000],
    ],
  },
  {
    group: "II. PEKERJAAN TANAH & PONDASI",
    itemGroup: "3. Perbaikan Promosi Tanpa Subkelompok",
    tasks: [
      ["Perbaikan saluran dan normalisasi drainase", "m'", 185000],
      ["Galian tambahan untuk septictank dan peresapan", "m3", 78500],
    ],
  },
  {
    group: "XI. PEKERJAAN KHUSUS",
    itemGroup: "2. Pekerjaan Promosi Lain",
    tasks: [
      ["Pemasangan rumah kucing dan instalasi kawat nyamuk", "m'", 165000],
      ["Pengujian beban dan komisioning instalasi air", "Point", 485000],
    ],
  },
];

const UNGROUPED_TASKS = [
  ["Transportasi pengangkutan material ke lokasi proyek", "ls", 1850000],
  ["Sewa scaffolding dan perancah tambahan", "set", 750000],
  ["Biaya pengelolaan sampah konstruksi di luar lokasi", "m3", 145000],
  [
    "Pekerjaan pengecatan ulang dan perbaikan minor setelah serah terima",
    "Point",
    385000,
  ],
];

function roundMoney(value) {
  return Math.round(value * 100) / 100;
}

function volumeFor(ordinal) {
  if (ordinal % 5 === 0) {
    return SIX_DECIMAL_VOLUMES[Math.floor(ordinal / 5) % SIX_DECIMAL_VOLUMES.length];
  }
  const whole = (ordinal % 9) + 1;
  const fraction = [0, 0.25, 0.5, 0.75, 1.5, 2.5][ordinal % 6];
  return whole + fraction;
}

function customUnitFor(ordinal, fallback) {
  if (ordinal % 17 === 3) return "m'";
  if (ordinal % 23 === 5) return "Point";
  if (ordinal % 29 === 7) return "Mtr'";
  return fallback;
}

function unitPriceFor(ordinal, basePrice) {
  const multiplier = 1 + (ordinal % 5) * 0.05;
  return roundMoney(basePrice * multiplier + (ordinal % 7) * 250);
}

function decimalPlaces(value) {
  if (!Number.isFinite(value)) return 0;
  const text = String(value);
  const dot = text.indexOf(".");
  return dot === -1 ? 0 : text.length - dot - 1;
}

function hierarchyFields(section) {
  const fields = { groupName: section.group };
  if (section.subgroup) fields.subgroupName = section.subgroup;
  if (section.itemGroup) fields.itemGroupName = section.itemGroup;
  return fields;
}

/**
 * Build a deterministic large RAB document detail fixture.
 *
 * @param {{ itemCount?: number, items?: number, count?: number, perVisit?: number }} [options]
 * @returns {{
 *   id: string, number: string, title: string, projectId: string,
 *   projectName: string, client: string, location: string, date: string,
 *   createdAt: string, total: number, itemCount: number,
 *   items: import("../../src/types").RabWorkItem[],
 *   meta: Record<string, unknown>
 * }}
 */
export function createLargeRabFixture(options = {}) {
  const requested =
    options.itemCount ?? options.items ?? options.count ?? W1_DEFAULT_ITEM_COUNT;
  const itemCount = Math.max(1, Math.floor(Number(requested) || 0));
  const perVisit = Math.max(1, Math.floor(Number(options.perVisit) || 4));

  const items = [];
  let ordinal = 0;
  let groupedCount = 0;
  let promotedCount = 0;
  let ungroupedCount = 0;

  const includeSpecials = itemCount >= 40;
  const promotedTarget = includeSpecials ? PROMOTED_SECTIONS.reduce((sum, s) => sum + s.tasks.length, 0) : 0;
  const ungroupedTarget = includeSpecials ? UNGROUPED_TASKS.length : 0;
  const groupedTarget = Math.max(0, itemCount - promotedTarget - ungroupedTarget);

  const pushItem = ({ section, task, round, promoted = false, ungrouped = false }) => {
    const [baseDescription, baseUnit, basePrice] = task;
    const suffixParts = [];
    if (round > 0) suffixParts.push(`Tahap ${round + 1}`);
    if ((ordinal + 1) % 11 === 0) suffixParts.push(LONG_DESCRIPTION_SUFFIX);
    const description =
      suffixParts.length > 0
        ? `${baseDescription} — ${suffixParts.join("; ")}`
        : baseDescription;

    const volume = volumeFor(ordinal);
    const unit = ungrouped ? baseUnit : customUnitFor(ordinal, baseUnit);
    const unitPrice = unitPriceFor(ordinal, basePrice);

    const item = {
      id: `w1-item-${String(ordinal + 1).padStart(4, "0")}`,
      description,
      volume,
      unit,
      unitPrice,
      sortOrder: ordinal + 1,
    };

    if (!ungrouped && section) {
      Object.assign(item, hierarchyFields(section));
    }

    items.push(item);
    ordinal += 1;
    if (ungrouped) ungroupedCount += 1;
    else if (promoted) promotedCount += 1;
    else groupedCount += 1;
  };

  // Grouped ring blocks: each visit renders a contiguous block of one section.
  let round = 0;
  while (groupedCount < groupedTarget) {
    for (const section of RING_SECTIONS) {
      const remaining = groupedTarget - groupedCount;
      if (remaining <= 0) break;
      const visitCount = Math.min(perVisit, remaining);
      for (let index = 0; index < visitCount; index += 1) {
        const taskIndex = (round * perVisit + index) % section.tasks.length;
        pushItem({ section, task: section.tasks[taskIndex], round });
      }
    }
    round += 1;
  }

  // Promoted legacy items (no subgroupName, only itemGroupName) appended after
  // grouped blocks so they never merge into the preceding contiguous block.
  if (includeSpecials) {
    for (const section of PROMOTED_SECTIONS) {
      for (const task of section.tasks) {
        pushItem({ section, task, round: 0, promoted: true });
      }
    }

    for (const task of UNGROUPED_TASKS) {
      pushItem({ task, round: 0, ungrouped: true });
    }
  }

  // Exact decimal total (skala 12 desimal, half-up) — sama dengan engine
  // produksi sehingga tidak ada selisih float pada parity lintas-engine.
  const total = (() => {
    const scale = 12;
    const divisor = BigInt(10) ** BigInt(scale);
    const pow10 = (n) => BigInt(10) ** BigInt(n);
    const toScaled = (value) => {
      const text = String(value);
      const [mantissa, exponentText] = text.split(/[eE]/);
      const exponent = exponentText === undefined ? 0 : Number(exponentText);
      const [integerPart, fractionPart = ""] = mantissa.split(".");
      const digits = BigInt(`${integerPart}${fractionPart}`.replace(/^0+(?=\d)/, ""));
      const scaled = digits * divisor;
      const shift = exponent - fractionPart.length;
      if (shift >= 0) return scaled * pow10(shift);
      const div = pow10(-shift);
      const remainder = scaled % div;
      return remainder * 2n >= div ? scaled / div + 1n : scaled / div;
    };
    let sum = 0n;
    for (const item of items) {
      const product = toScaled(item.volume) * toScaled(item.unitPrice);
      const remainder = product % divisor;
      sum += remainder * 2n >= divisor ? product / divisor + 1n : product / divisor;
    }
    const digits = sum.toString().padStart(scale + 1, "0");
    const integer = digits.slice(0, digits.length - scale);
    const fraction = digits.slice(-scale).replace(/0+$/, "");
    return Number(`${integer}${fraction ? `.${fraction}` : ""}`);
  })();

  const meta = {
    requestedItemCount: itemCount,
    groupedCount,
    promotedCount,
    ungroupedCount,
    longDescriptionCount: items.filter((item) => item.description.length >= 140).length,
    sixDecimalVolumeCount: items.filter((item) => decimalPlaces(item.volume) >= 6).length,
    customUnitCount: items.filter((item) => !STANDARD_UNITS.has(item.unit)).length,
    customUnits: Array.from(
      new Set(items.map((item) => item.unit).filter((unit) => !STANDARD_UNITS.has(unit))),
    ),
    blockRounds: round,
  };

  return {
    id: "doc-w1-large-rab",
    number: "RAB-W1-2026-001",
    title: `RAB Pembangunan Rumah Tinggal 2 Lantai (${items.length} Item)`,
    projectId: "proj-w1-001",
    projectName: "Pembangunan Rumah Tinggal 2 Lantai",
    client: "PT Contoh Konstruksi Nusantara",
    location: "Jl. Merdeka No. 10, Bandung, Jawa Barat",
    date: "2026-11-22",
    createdAt: "2026-11-22T08:00:00.000Z",
    total,
    itemCount: items.length,
    items,
    meta,
  };
}
