// Taxonomy v0.5 — the FROZEN, owner-approved 49-bucket production taxonomy
// (issue #373, sealed 2026-11-01 at v0.2). The criteria text below is the
// canonical text sent AS-IS as the decision wire's `questions.kategori.criteria`
// record (slug → description; OpenRouter keys the criteria BY the allowed
// choice) — no creative edits, no rewording, no bucket renames. Any change
// here is a taxonomy version bump (v0.6+) with a replay-backfill, never an
// in-place edit; the verbatim-suite pins this text by hash so drift fails CI.
//
// v0.3 (2026-11-09) resolves the three boundary conflicts the v0.2 text
// carried, without renaming, renumbering or reordering a single bucket: a car
// air freshener is a freshener (pewangi-ruangan), baby bath/shampoo is baby
// care (popok-perlengkapan-bayi), and paper was parked in the catch-all
// (lainnya). Each loser carried an explicit `BUKAN` clause naming the winner.
//
// v0.4 (2026-11-09) replaces the v0.3 stationery negation with a real bucket:
// `alat-tulis-kantor` positively claims paper, notebooks, writing tools and
// office supplies. The owner's reasoning is that a negation only moves the
// decision to a catch-all — tissue-towel stops claiming paper, but something
// still has to own it, and `lainnya` is not a category the app can show. A
// positive bucket gives the model a place to put the name and the app a
// category to display. So `tissue-towel` loses its
// `BUKAN kertas HVS/kertas printer/alat tulis (lainnya)` clause, `lainnya`
// returns to its honest catch-all one-liner, and `alat-tulis-kantor` needs no
// `BUKAN` at all: no other bucket lists stationery, so the claim cannot race.
// The bump invalidates category-cache.json wholesale by design: an answer
// decided against v0.3 text must never masquerade as a v0.4 one.
//
// v0.5 (2026-11-11) closes three criteria-level edges the v0.3/v0.4 text left
// open; **no rule moves**, because the sealed rules head already answers them
// this way. `alat-mandi` gains `BUKAN sampo mobil/sabun mobil (otomotif)` and
// `BUKAN handuk kertas (tissue-towel)`, and `popok-perlengkapan-bayi`
// positively claims baby shampoo (`sabun mandi/sampo bayi`) — the v0.3
// exclusion pointed there while the receiving bucket never named shampoo. The
// bump invalidates category-cache.json wholesale by design: an answer decided
// against v0.4 text must never masquerade as a v0.5 one.

/** The sealed taxonomy version — stamped on observations and the run report. */
export const TAXO_VERSION = 'v0.5'

/**
 * Bucket slug → canonical criteria. VERBATIM from #373 (the sealed block);
 * the verbatim snapshot test pins the exact text by hash.
 */
export const CRITERIA: Readonly<Record<string, string>> = {
  sayuran:
    'Sayuran segar atau kemasan: cabe, paprika, wortel, bayam, kol, jamur, tauge, bawang, kentang, ubi, tahu/tempe; BUKAN cabe bubuk/bumbu masak (bumbu-bahan-masak), BUKAN snack rasa sayur (snack)',
  buah: 'Buah segar atau kemasan: apel, jeruk, pisang, mangga, melon, anggur, pear/pir; BUKAN jus/minuman (minuman-lain), BUKAN sabun rasa jeruk (alat-mandi)',
  telur: 'Telur ayam/puyuh segar kemasan; BUKAN snack bertelur (kacang telur → snack)',
  'susu-uht':
    'Susu minum non-bayi: UHT, susu segar/pasteurisasi, susu bubuk dewasa/keluarga (DANCOW), kental manis, evaporasi; BUKAN susu formula/pertumbuhan bayi (susu-formula)',
  'susu-formula':
    "Susu formula & pertumbuhan bayi (BEBELAC, SGM, NUTRILON, ENFAGROW, MORINAGA), termasuk format bubuk/UHT bayi; BUKAN susu bubuk dewasa (DANCOW → susu-uht), BUKAN pasta gigi ('FORMULA sikat gigi')",
  'makanan-bayi':
    'Makanan/snack bayi: bubur bayi, Cerelac, MILNA puff; BUKAN susu formula (susu-formula)',
  'popok-perlengkapan-bayi':
    'Popok bayi & dewasa, minyak telon, babypowder, baby bath (ZWITSAL), sabun mandi/sampo bayi, botol susu, dot, pencuci botol susu, tisu bayi/baby wipes',
  'ayam-unggas':
    'Ayam/unggas segar atau olahan: dada, paha, utuh, organ/dalaman (ampela, ati, kaki/ceker), bebek; BUKAN nugget/sosis beku (makanan-beku)',
  'sapi-beef': 'Daging sapi segar/olahan (giling, wagyu, kornet)',
  'ikan-seafood': 'Ikan/seafood segar atau olahan; BUKAN produk beku (makanan-beku)',
  'makanan-beku':
    'Makanan beku siap olah: sosis, bakso, nugget, dimsum, kentang goreng beku/french fries, udang lapis tepung, crab stick',
  'makanan-siap-saji': 'Makanan siap saji / READY TO EAT: nasi ayam geprek, nasi goreng, onigiri',
  'makanan-hewan': 'Makanan hewan, litter, pakan',
  beras: 'Beras semua merek/kemasan',
  'minyak-goreng': 'Minyak goreng kemasan (sawit, kelapa, jagung)',
  'mi-instan-pasta':
    'Mi instan/cup, bihun, sohun, kwetiau, spaghetti & makaroni kering (Indomie, Pop Mie, Barilla)',
  'tepung-bahan-kue':
    'Tepung terigu/beras/maizena/tapioka/sagu, tepung bumbu, soda kue, baking powder, agar-agar',
  'kacang-bijian':
    'Kacang untuk masak & biji-bijian: kacang hijau/merah/tanah, kedelai, chia, oat/havermut, muesli, granola; BUKAN kacang snack kemasan (snack — MR.P, GARUDA ATOM, DUA KELINCI), BUKAN minuman sari kacang (minuman-lain)',
  'bumbu-bahan-masak':
    'Bumbu masak, kaldu, penyedap, santan, kari, cabe bubuk, gula, garam, pemanis',
  'saus-kecap': 'Saus, kecap, sambal, mayones',
  'keju-yogurt': 'Keju, cheese slice, yogurt, butter, margarine',
  snack: 'Snack, biskuit, wafer, cokelat, keripik, kerupuk/crackers, emping, kacang snack kemasan',
  'es-krim-dessert': 'Es krim, gelato, puding (Walls, Campina, AICE)',
  'roti-bakery-cake':
    'Roti tawar, kue/cake, bolu, kue tradisional Indonesia (risol, lemper, getuk, nagasari), pastry; BUKAN snack kemasan (snack)',
  'suplemen-herbal-obat':
    'Vitamin, suplemen, obat bebas, herbal/jamu, minyak angin, madu, antiseptik (SANGOBION, BETADINE, CAP KAPAK); BUKAN susu/kacang rasa madu, BUKAN teh herbal kemasan minuman (teh-kopi)',
  'teh-kopi': 'Teh, kopi, minuman bubuk/sachet',
  'minuman-lain': 'Jus, isotonic, soda, sirup, minuman energi, air mineral',
  kosmetik: 'Serum, sunscreen, moisturizer, bedak, skincare (SKINTIFIC, AZARINE, CETAPHIL)',
  'alat-mandi':
    'Sabun mandi, sampo, conditioner, lotion badan, handuk mandi/handuk; BUKAN sabun mandi/sampo bayi (popok-perlengkapan-bayi), BUKAN sampo mobil/sabun mobil (otomotif), BUKAN handuk kertas (tissue-towel), BUKAN pewangi ruangan/mobil (pewangi-ruangan), BUKAN parfum badan (parfum-deodoran), BUKAN skincare (kosmetik)',
  'parfum-deodoran':
    'Parfum badan/manusia: parfum, eau de parfum, deodoran, body mist, cologne (BRAVEN, EVANGELINE, NIVEA, DOVE); BUKAN pewangi ruangan/mobil (pewangi-ruangan), BUKAN pewangi pakaian (cuci-baju)',
  'pewangi-ruangan':
    'Pengharum ruangan & mobil: air freshener spray/elektrik/refill, hanging paper, pewangi mobil (GLADE, STELLA, DAHLIA, DORFREE, LITTLE TREES); BUKAN parfum/deodoran badan (parfum-deodoran), BUKAN anti-nyamuk (pembasmi-serangga)',
  'perawatan-mulut': 'Pasta gigi, sikat gigi, mouthwash',
  pembalut: 'Pembalut & pantiliner (KOTEX, SOFTEX, CHARM)',
  'alat-tulis-kantor':
    'Alat tulis & kertas kantor: kertas HVS/printer (A4, F4), buku tulis, pulpen/pensil/spidol, map/ordner/plastik map, staples/klip/isolasi, tinta/toner printer, amplop, nota/kwitansi',
  'tissue-towel':
    'Tissue, kitchen towel, tisu basah, handuk kertas; BUKAN baby wipes/tisu bayi (popok-perlengkapan-bayi), BUKAN handuk mandi (alat-mandi)',
  'cuci-baju': 'Deterjen, pelembut, pewangi pakaian, pemutih (RINSO, MOLTO, DOWNY)',
  'cuci-piring':
    'Sabun cuci piring, sponge/sabut spons (SUNLIGHT, MAMA LEMON, 3M); BUKAN snack sponge (OISHI), BUKAN sikat lantai (perlengkapan-rumah)',
  'pembersih-rumah': 'Pembersih lantai, kamar mandi, toilet (HARPIC), karbol wangi, porselen',
  elektronik: 'Lampu, baterai, rice cooker, blender, kipas, charger, kabel',
  'alat-makan': 'Piring, gelas, tumbler, sendok, garpu, kotak makan/lunch box',
  'perlengkapan-rumah':
    'Sapu, kantong sampah, keset, keranjang, gantungan, tempat sampah; BUKAN elektronik, BUKAN alat makan',
  pakaian: 'Baju, vest, kaos, celana, topi',
  'pakaian-dalam': 'Pakaian dalam, celana dalam, celana menstruasi',
  'alas-kaki': 'Sandal, sepatu, slipper',
  mainan: 'Mainan anak (diecast, puzzle)',
  otomotif:
    'Perawatan mobil & motor: car shampoo, tire gel; BUKAN pengharum mobil (pewangi-ruangan)',
  'cocok-tanam':
    'Kebutuhan cocok tanam: bibit/benih tanaman, tanaman hias, pupuk, media tanam; BUKAN sayuran segar (sayuran)',
  'pembasmi-serangga':
    'Pembasmi serangga & anti-nyamuk: spray/elektrik/bakar (BAYGON, HIT, VAPE, FUMAKILLA); BUKAN air freshener (pewangi-ruangan)',
  lainnya: 'Tidak cocok dengan kategori mana pun di atas',
}

/** The 49 sealed bucket slugs, in the CRITERIA declaration order. */
export const BUCKETS: readonly string[] = Object.keys(CRITERIA)

/**
 * The exact decision question for one product name: a single choice-type
 * question keyed `kategori`. OpenRouter's decisions wire takes `criteria` as a
 * RECORD keyed by the allowed choice — so the sealed CRITERIA map IS the
 * answer vocabulary, values verbatim (slug → sealed text, declaration order;
 * no wording is touched). The caller wraps this in the decisions envelope with
 * the product name in `state` (an array).
 */
export function kategoriQuestion(): {
  kategori: { type: 'choice'; instructions: string; criteria: Record<string, string> }
} {
  return {
    kategori: {
      type: 'choice',
      instructions:
        'Klasifikasikan nama produk berikut ke dalam tepat satu kategori dari daftar. Jawab dengan slug kategori.',
      criteria: { ...CRITERIA },
    },
  }
}
