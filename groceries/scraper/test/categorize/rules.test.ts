// The verbatim pins for the sealed taxonomy (issue #373). The canon lives in
// the issue; any edit here — a reworded criteria line, a renamed bucket, a
// reordered rule — is a taxonomy version bump with an owner-approved eval,
// never an in-place tweak. The hash pins make that drift CI-visible.

import { describe, expect, it } from 'vite-plus/test'
import { createHash } from 'node:crypto'

import { BUCKETS, CRITERIA, TAXO_VERSION, kategoriQuestion } from '../../src/categorize/taxonomy.js'
import { classifyByRules, rulesBucketsKnown, RULES } from '../../src/categorize/rules.js'

// sha-256 of the canonical JSON of the 48-bucket criteria dict, in the sealed
// declaration order. Computed from the sealed #373 block when this module was
// written (the criteria diffed VERBATIM against the issue text, entry by
// entry); a single character of drift changes the hash and fails this test.
const SEALED_CRITERIA_SHA256 = 'd6faa3045e924c17377b5f476461a7fa6b0b53877c80c9af37eafb9c675797aa'

describe('taxonomy v0.2 — the sealed 48 buckets (#373)', () => {
  it('stays on the sealed version and bucket count', () => {
    expect(TAXO_VERSION).toBe('v0.2')
    expect(BUCKETS).toHaveLength(48)
    expect(new Set(BUCKETS).size).toBe(48)
  })

  it('carries the criteria verbatim — pinned by hash', () => {
    const canonical = JSON.stringify(CRITERIA)
    expect(createHash('sha256').update(canonical).digest('hex')).toBe(SEALED_CRITERIA_SHA256)
  })

  it('every criteria text is a non-empty string naming its own bucket context', () => {
    for (const [slug, text] of Object.entries(CRITERIA)) {
      expect(slug).toMatch(/^[a-z-]+$/)
      expect(text.length).toBeGreaterThan(10)
    }
    // The catch-all is exactly the sealed one-liner.
    expect(CRITERIA.lainnya).toBe('Tidak cocok dengan kategori mana pun di atas')
  })

  it('the decision question carries the sealed criteria as a choice-keyed record', () => {
    const question = kategoriQuestion()
    expect(question.kategori.type).toBe('choice')
    expect(question.kategori.instructions).toMatch(/kategori/)
    // The decisions wire takes `criteria` as a record keyed by the allowed
    // choice — the taxonomy map verbatim, no `- slug:` string serialization.
    expect(question.kategori.criteria).toEqual({ ...CRITERIA })
    expect(Object.keys(question.kategori.criteria)).toEqual([...BUCKETS])
    expect(Object.values(question.kategori.criteria)).toHaveLength(48)
    for (const slug of BUCKETS) {
      expect(question.kategori.criteria[slug]).toBe(CRITERIA[slug])
    }
  })
})

describe('fallback rules head v0.2 — sealed behavior', () => {
  it('every rule targets a sealed bucket', () => {
    expect(rulesBucketsKnown()).toBe(true)
    expect(RULES).toHaveLength(49)
  })

  it('first hit wins — the sealed week-0 orderings hold', () => {
    // kacang telur → snack BEFORE the telur rule
    expect(classifyByRules('KACANG TELUR PEDAS 200GR')).toBe('snack')
    // susu rules BEFORE sapi (TIGA SAPI SUSU must not ride the cow)
    expect(classifyByRules('SUSU UHT TIGA SAPI 1 L')).toBe('susu-uht')
    // cabe bubuk (bumbu) BEFORE cabe (sayuran)
    expect(classifyByRules('BUKAN CABE BUBUK — Cabai Rawit Segar'.replace('BUKAN ', ''))).toBe(
      'bumbu-bahan-masak'
    )
    // \bteri\b never substring-matches terigu
    expect(classifyByRules('Tepung Terigu Segitiga Biru 1 kg')).toBe('tepung-bahan-kue')
    expect(classifyByRules('Teri Kering Medan 100gr')).toBe('ikan-seafood')
    // nugget/beku head beats ayam (a frozen chicken nugget is not poultry)
    expect(classifyByRules('Nugget Ayam Frambo 500gr')).toBe('makanan-beku')
  })

  it('strips PACK tokens before matching', () => {
    // BTL would otherwise leave a stray token; the susu rule still hits.
    expect(classifyByRules('SUSU BTL 1L Ultra')).toBe('susu-uht')
    expect(classifyByRules('indomie goreng pck')).toBe('mi-instan-pasta')
  })

  it('returns null for names no sealed rule claims — never a guessed bucket', () => {
    expect(classifyByRules('ZZZX QWXY Unknown Gadget Pro')).toBeNull()
    expect(classifyByRules('')).toBeNull()
  })

  it('frozen output table — the sealed regression pins', () => {
    // The exact (name → bucket) answers the sealed head must keep giving.
    // Names chosen to cover the week-0 bugfix list from #373 plus one
    // representative per head-adjacent bucket.
    const table: Array<[string, string | null]> = [
      ['Beras Ramos 5 kg', 'beras'],
      ['Minyak Goreng Bimoli 2L', 'minyak-goreng'],
      ['Indomie Mi Goreng 85g', 'mi-instan-pasta'],
      ['Pop Mie Kuah Ayam 75gr', 'mi-instan-pasta'],
      ['Sosis Sapi So Nice 370gr', 'makanan-beku'],
      ['Bakso Sapi 500gr', 'makanan-beku'],
      ['French Fries Shoestring 1kg', 'makanan-beku'],
      ['Nasi Goreng Rendang Ready to Eat', 'makanan-siap-saji'],
      ['Onigiri Tuna Mayo', 'makanan-siap-saji'],
      ['Telur Ayam Negeri 1 kg', 'telur'],
      ['Ayam Broiler Utuh 1kg', 'ayam-unggas'],
      ['Daging Sapi Giling 250gr', 'sapi-beef'],
      ['Ikan Kembung Segar', 'ikan-seafood'],
      ['Udang Vaname 500gr', 'ikan-seafood'],
      ['Wortel Segar 500gr', 'sayuran'],
      ['Tahu Putih 10 pcs', 'sayuran'],
      ['Apel Fuji 1 kg', 'buah'],
      ['Pisang Cavendish', 'buah'],
      ['Bumbu Racik Ayam Goreng', 'bumbu-bahan-masak'],
      ['Gula Pasir Kristal 1kg', 'teh-kopi'],
      ['Kecap Manis Bango 520ml', 'saus-kecap'],
      ['Saus Sambal ABC 340ml', 'saus-kecap'],
      ['Keju Cheddar Slice 200gr', 'keju-yogurt'],
      ['Butter Margarine Palmia 200gr', 'keju-yogurt'],
      // Sealed order: the sapi rule (17) sits before snack (30), so a beef-
      // flavored chip rides sapi-beef in the head — exactly the class of
      // answers the rules↔model disagreement guard exists for.
      ['Chitato Sapi Panggang 68g', 'sapi-beef'],
      ['Oreo Vanilla 133gr', 'snack'],
      ['Kacang Telur Aroma 200gr', 'snack'],
      ['Kacang Hijau 500gr', 'kacang-bijian'],
      ['Granola Oat Honey 500gr', 'kacang-bijian'],
      ['Es Krim Magnum Classic', 'es-krim-dessert'],
      ['Soda Kue 250gr', 'tepung-bahan-kue'],
      // Sealed order: kacang-bijian (22, merah\b) precedes tepung (24, agar
      // agar) — the head answers kacang-bijian here.
      ['Agar Agar Nutrijel Merah', 'kacang-bijian'],
      ['Roti Tawar Sari Roti', 'roti-bakery-cake'],
      ['Risol Mayones 10 pcs', 'roti-bakery-cake'],
      ['Teh Celup Sariwangi 25s', 'teh-kopi'],
      ['Kopi Kapal Api Special Mix', 'teh-kopi'],
      ['Aqua Air Mineral 600ml', 'minuman-lain'],
      // Sealed order: buah (20, jeruk) precedes teh-kopi (28) and
      // minuman-lain (29) — the head answers buah for a jeruk drink name.
      ['Teh Kotak Jeruk 300ml', 'buah'],
      ['Vitamin SANGOBION 30s', 'suplemen-herbal-obat'],
      ['Madu Murni 500gr', 'suplemen-herbal-obat'],
      // Sealed order: suplemen (32, vitamin) precedes kosmetik (33, serum).
      ['Serum Vitamin C SKINTIFIC', 'suplemen-herbal-obat'],
      ['Sunscreen SPF 35 AZARINE', 'kosmetik'],
      ['Sabun Mandi Cair Lifebuoy', 'alat-mandi'],
      ['Sampo Pantene 340ml', 'alat-mandi'],
      ['Handuk Mandi Besar', 'alat-mandi'],
      // The lookahead only spares 'handuk kertas' — 'handuk dapur' still
      // rides the alat-mandi handuk rule (35) ahead of tissue-towel (38).
      ['Handuk Dapur', 'alat-mandi'],
      ['Handuk Kertas Paseo 250s', 'tissue-towel'],
      ['Tisu Wajah Paseo 250s', 'tissue-towel'],
      ['Deterjen Rinso Anti Noda 770gr', 'cuci-baju'],
      ['Pelembut Pakaian Molto 800ml', 'cuci-baju'],
      ['Sabun Cuci Piring Sunlight 755ml', 'cuci-piring'],
      ['Pembersih Lantai Wipol 500ml', 'pembersih-rumah'],
      ['Obat Nyamuk Baygon Refill', 'pembasmi-serangga'],
      ['Air Freshener Glade 300ml', 'pewangi-ruangan'],
      ['Parfum Braven Savage 100ml', 'parfum-deodoran'],
      ['Deodoran Dove Roll On', 'parfum-deodoran'],
      // Sealed order: mi-instan-pasta (3, pasta) precedes perawatan-mulut
      // (44) — the head answers mi-instan-pasta for 'Pasta Gigi …'.
      ['Pasta Gigi Pepsodent 190gr', 'mi-instan-pasta'],
      ['Sikat Gigi Formula', 'perawatan-mulut'],
      ['Pembalut Kotex Soft Wings 20s', 'pembalut'],
      ['Lampu LED Philips 12W', 'elektronik'],
      ['Baterai ABC AA 4s', 'elektronik'],
      ['Rice Cooker Miyako 1.8L', 'elektronik'],
      ['Piring Melamin 9 inch', 'alat-makan'],
      ['Tumbler Lock&Lock 500ml', 'alat-makan'],
      ['Sapu Ijuk / Alat Pel Lantai', 'perlengkapan-rumah'],
      ['Kantong Sampah 45x60', 'perlengkapan-rumah'],
      // Sealed order: ikan (18, tuna) precedes makanan-hewan (43) — fish-
      // flavored cat food rides ikan-seafood in the head.
      ['Whiskas Adult Tuna 1.2kg', 'ikan-seafood'],
      ['Whiskas Kering Adult 1.2kg', 'makanan-hewan'],
      ['Litter Kucing 5kg', 'makanan-hewan'],
      ['Popok Sweety XXL 34', 'popok-perlengkapan-bayi'],
      ['Minyak Telon Cap Lang', 'popok-perlengkapan-bayi'],
      ['Susu Bebelac Step 1 800gr', 'susu-formula'],
      // Sealed head: dancow rides the susu-formula rule (8) even though the
      // CRITERIA text files it under susu-uht — exactly the divergence the
      // rules↔model disagreement guard surfaces to the review queue.
      ['Susu Dancow Full Cream 800gr', 'susu-formula'],
      ['Susu Kental Manis Golda 545gr', 'susu-uht'],
      ['Cerelac Rice 400gr', 'makanan-bayi'],
      ['Milna Puff Strawberry', 'makanan-bayi'],
      // Sealed order: sayuran (19, tomat\b) precedes cocok-tanam (25).
      ['Bibit Tomat / Pupuk NPK 1kg', 'sayuran'],
      ['Pupuk NPK Media Tanam 1kg', 'cocok-tanam'],
      ['Car Shinny Car Shampoo 1L', 'otomotif'],
      ['Sandal Swallow 39', 'alas-kaki'],
      ['Sepatu Olahraga Spotec', 'alas-kaki'],
      ['Kaos Polos Pria L', 'pakaian'],
      ['Pakaian Dalam Pria 3s', 'pakaian-dalam'],
      ['Hot Wheels Diecast 1:64', 'mainan'],
      // The sealed mainan rule knows only mainan|matchbox|hot wheels|diecast
      // — 'puzzle' (a CRITERIA example, not a rule token) falls through to
      // null, and the decision model carries it.
      ['Puzzle Anak 100 pcs', null],
    ]
    for (const [name, expected] of table) {
      expect(classifyByRules(name)).toBe(expected)
    }
  })
})
