// The verbatim pins for the sealed taxonomy (issue #373). The canon lives in
// the issue; any edit here — a reworded criteria line, a renamed bucket, a
// reordered rule — is a taxonomy version bump with an owner-approved eval,
// never an in-place tweak. The hash pins make that drift CI-visible.

import { describe, expect, it } from 'vite-plus/test'
import { createHash } from 'node:crypto'

import { BUCKETS, CRITERIA, TAXO_VERSION, kategoriQuestion } from '../../src/categorize/taxonomy.js'
import { classifyByRules, rulesBucketsKnown, RULES } from '../../src/categorize/rules.js'

// sha-256 of the canonical JSON of the 49-bucket criteria dict, in the sealed
// declaration order. Computed from the sealed #373 block at v0.2 (the criteria
// diffed VERBATIM against the issue text, entry by entry); re-sealed at v0.3
// for the three boundary resolutions (car freshener, baby bath/shampoo, paper),
// at v0.4 for the stationery bucket (`alat-tulis-kantor` replaces the v0.3
// negation), and at v0.5 for the three criteria edges the rules head already
// answered (car shampoo and `handuk kertas` leave `alat-mandi`; baby shampoo
// is positively claimed by popok-perlengkapan-bayi) — the bucket set, order and
// slugs otherwise untouched, so this stays a drift pin, not a snapshot of a
// reworded taxonomy. A single character of drift fails it.
const SEALED_CRITERIA_SHA256 = 'a5089a9fa5396ebd01a9df38e9df4ee6b8daeabb7e55c0f1a154a3c262a04fdd'

/**
 * The POSITIVE half of one bucket's criteria: everything before its first
 * `; BUKAN …` clause. The boundary tests use it to prove the reciprocal bucket
 * no longer *claims* a contested name — naming it inside a BUKAN clause is the
 * exclusion, not a claim.
 */
function positiveClaim(slug: string): string {
  return (CRITERIA[slug] ?? '').split('; BUKAN ')[0]!
}

describe('taxonomy v0.5 — the sealed 49 buckets (#373)', () => {
  it('stays on the sealed version and bucket count', () => {
    expect(TAXO_VERSION).toBe('v0.5')
    expect(BUCKETS).toHaveLength(49)
    expect(new Set(BUCKETS).size).toBe(49)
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
    // v0.4: the catch-all is honest again — it names nothing, stationery
    // included. A catch-all that enumerates is a bucket pretending to be one.
    expect(CRITERIA.lainnya).toBe('Tidak cocok dengan kategori mana pun di atas')
    expect(CRITERIA.lainnya).not.toMatch(/kertas|alat tulis|stationery|pulpen|pensil/i)
    // The stationery bucket is positively claimed: its whole text is the claim,
    // and it carries no `BUKAN` because no other bucket competes for it.
    expect(CRITERIA['alat-tulis-kantor']).not.toContain('BUKAN')
  })

  it('the decision question carries the sealed criteria as a choice-keyed record', () => {
    const question = kategoriQuestion()
    expect(question.kategori.type).toBe('choice')
    expect(question.kategori.instructions).toMatch(/kategori/)
    // The decisions wire takes `criteria` as a record keyed by the allowed
    // choice — the taxonomy map verbatim, no `- slug:` string serialization.
    expect(question.kategori.criteria).toEqual({ ...CRITERIA })
    expect(Object.keys(question.kategori.criteria)).toEqual([...BUCKETS])
    expect(Object.values(question.kategori.criteria)).toHaveLength(49)
    for (const slug of BUCKETS) {
      expect(question.kategori.criteria[slug]).toBe(CRITERIA[slug])
    }
  })
})

// v0.3 resolved three names the v0.2 text let two buckets claim. Each test pins
// BOTH halves of a resolution — the intended bucket answers the name (through
// the sealed head, which is the fallback and the disagreement guard), and the
// reciprocal bucket's criteria carries no positive claim on it any more, only
// the explicit `BUKAN … (slug)` exclusion. v0.4 adds the stationery bucket and
// keeps the first two resolutions; the paper resolution is superseded (paper
// now has its own bucket instead of the catch-all). v0.5 leaves those
// resolutions alone and closes three narrower criteria edges (car shampoo,
// baby shampoo, handuk kertas). A regression in either half would re-open the
// ambiguity the bump closed.
describe('taxonomy v0.5 — the stationery bucket and the v0.3 boundaries', () => {
  it('car air freshener belongs to pewangi-ruangan, not otomotif', () => {
    // The exemplar the taxonomy names, and the catalogue spelling that used to
    // ride the otomotif `pengharum mobil` alternative.
    expect(classifyByRules('Little Trees Black Ice')).toBe('pewangi-ruangan')
    expect(classifyByRules('Airpro Pengharum Mobil Divine Flare 10 ml')).toBe('pewangi-ruangan')
    // Reciprocals: the text and the head both stopped claiming it.
    expect(positiveClaim('pewangi-ruangan')).toMatch(/pengharum ruangan & mobil/i)
    expect(positiveClaim('otomotif')).not.toMatch(/pengharum/i)
    expect(CRITERIA.otomotif).toContain('BUKAN pengharum mobil (pewangi-ruangan)')
    // What otomotif keeps is untouched — a car shampoo is still car care.
    expect(positiveClaim('otomotif')).toMatch(/car shampoo, tire gel/i)
    expect(classifyByRules('Car Shinny Car Shampoo 1L')).toBe('otomotif')
    // …including the Indonesian spelling, which the adult `sampo` alternative
    // would otherwise steal. The gold item `Carrera Sampo Mobil 800 ml` is
    // hand-labelled otomotif, so the head must answer it the same way.
    expect(classifyByRules('Carrera Sampo Mobil 800 ml')).toBe('otomotif')
    expect(classifyByRules('KIT Wash & Glow Sampo Mobil Pouch 720 ml')).toBe('otomotif')
    // v0.5 gives the criteria text the exclusion the head already applied:
    // car shampoo is otomotif, never adult bath.
    expect(CRITERIA['alat-mandi']).toContain('BUKAN sampo mobil/sabun mobil (otomotif)')
    expect(positiveClaim('alat-mandi')).not.toMatch(/mobil/i)
    // Adult shampoo is not car care: `sampo` without `mobil` keeps its bucket.
    expect(classifyByRules('Clear Sampo Anti Ketombe Menthol Segar 110 ml')).toBe('alat-mandi')
  })

  it('baby bath/shampoo belongs to popok-perlengkapan-bayi, not alat-mandi', () => {
    expect(classifyByRules('ZWITSAL Baby Bath 200ml')).toBe('popok-perlengkapan-bayi')
    expect(classifyByRules('Cussons Baby Deep Moisture Sabun Mandi & Sampo Bayi 600 ml')).toBe(
      'popok-perlengkapan-bayi'
    )
    // Reciprocals: no baby claim in the adult-bath bucket, the exclusion names
    // the owner, and (v0.5) the receiving bucket positively names the baby
    // shampoo the exclusion points at.
    expect(positiveClaim('popok-perlengkapan-bayi')).toMatch(/baby bath/i)
    expect(positiveClaim('popok-perlengkapan-bayi')).toMatch(/sabun mandi\/sampo bayi/i)
    expect(CRITERIA['popok-perlengkapan-bayi']).toContain('sabun mandi/sampo bayi')
    expect(positiveClaim('alat-mandi')).not.toMatch(/bayi/i)
    expect(CRITERIA['alat-mandi']).toContain(
      'BUKAN sabun mandi/sampo bayi (popok-perlengkapan-bayi)'
    )
    // Adult soap and shampoo keep their answer; a kids' wash (anak, not bayi)
    // is not baby care and stays in the adult bucket.
    expect(classifyByRules('Sabun Mandi Cair Lifebuoy')).toBe('alat-mandi')
    expect(classifyByRules('B&B Sabun Mandi & Sampo Anak Cuddle 240 + 60 ml')).toBe('alat-mandi')
    // Baby wipes are the third leg of this boundary: the criteria give them to
    // popok-perlengkapan-bayi and exclude them from tissue-towel, so the head
    // may not answer `tisu` for them…
    expect(classifyByRules('Kodomo Tisu Basah Bayi Aloe Vera 50 s x 2 pcs')).toBe(
      'popok-perlengkapan-bayi'
    )
    expect(classifyByRules('Paseo Baby Wipes Jojoba 50s Banded')).toBe('popok-perlengkapan-bayi')
    expect(classifyByRules('Baby Wipes 2x40/50 pck semua varian')).toBe('popok-perlengkapan-bayi')
    // …while an adult wet tissue (no `bayi`) still is tissue-towel.
    expect(classifyByRules('Tisu Basah Dettol 50s')).toBe('tissue-towel')
  })

  it('paper and office supplies are alat-tulis-kantor, not tissue or the catch-all', () => {
    // The four probe names, resolved exactly as the live evidence recorded them
    // (`benchmarks/decisions/probes/2026-11-09-stationery-alat-tulis-kantor.json`):
    // the gold item, its F4 sibling, kitchen paper, and baby wipes.
    expect(classifyByRules('Kertas Hvs A4 75gr')).toBe('alat-tulis-kantor')
    expect(classifyByRules('Kertas Hvs F4 75gr')).toBe('alat-tulis-kantor')
    // Every v0.3 alternative is re-homed, not dropped: a plain A4/F4 sheet, or
    // a name that spells "alat tulis"/"stationery" without an HVS/printer
    // token, still answers the bucket (the criteria text names A4, F4 and
    // "Alat tulis"). Leaving these null would be a fallback regression the
    // v0.3 head did not have.
    expect(classifyByRules('Kertas A4 75gr')).toBe('alat-tulis-kantor')
    expect(classifyByRules('Kertas F4 70gr')).toBe('alat-tulis-kantor')
    expect(classifyByRules('Alat Tulis Set Joyko')).toBe('alat-tulis-kantor')
    expect(classifyByRules('Stationery Set')).toBe('alat-tulis-kantor')
    expect(classifyByRules('Map Plastik')).toBe('alat-tulis-kantor')
    // `\bmap\b`, not bare `map`: "maple" is a flavour, not a folder. The bare
    // word is null (no other rule claims it either), so this pins the boundary.
    expect(classifyByRules('Maple')).toBeNull()
    expect(classifyByRules('Handuk Kertas 2 ply')).toBe('tissue-towel')
    expect(classifyByRules('Tisu Basah Bayi')).toBe('popok-perlengkapan-bayi')
    // …and an adult wet tissue still is tissue-towel (the `bayi` boundary).
    expect(classifyByRules('Tisu Basah Dettol 50s')).toBe('tissue-towel')
    // The bucket owns the whole family, positively.
    const stationery = positiveClaim('alat-tulis-kantor').toLowerCase()
    for (const token of [
      'kertas hvs',
      'printer',
      'buku tulis',
      'pulpen',
      'pensil',
      'spidol',
      'map',
      'ordner',
      'staples',
      'tinta',
      'toner',
      'amplop',
      'kwitansi',
    ]) {
      expect(stationery).toContain(token)
    }
    // Reciprocals: tissue keeps tissue and carries no paper exclusion; the
    // catch-all enumerates nothing. A negation moves the decision to a
    // catch-all — a positive bucket gives the app a category to show.
    expect(positiveClaim('tissue-towel')).not.toMatch(/hvs|printer|alat tulis/i)
    expect(CRITERIA['tissue-towel']).not.toContain('kertas HVS')
    expect(positiveClaim('lainnya')).not.toMatch(/kertas|alat tulis|stationery/i)
    // No bucket is claimed twice: no other bucket's POSITIVE text names a
    // stationery item, which is why alat-tulis-kantor needs no `BUKAN` and can
    // always win its own names. The scan reuses the sealed RULE PATTERN instead
    // of retyping it, lowercased the way `classifyByRules` matches — so adding
    // an alternative cannot leave the scan checking a stale token set.
    const stationeryRule = RULES.find(([, bucket]) => bucket === 'alat-tulis-kantor')![0]
    for (const slug of BUCKETS) {
      if (slug === 'alat-tulis-kantor') continue
      expect(positiveClaim(slug).toLowerCase(), slug).not.toMatch(stationeryRule)
    }
    // Real tissue keeps its answer. The fixture must NOT lean on `paseo`: it
    // has to be answered through the `handuk kertas` alternative itself, or a
    // reordering of the stationery rule goes unnoticed.
    expect(classifyByRules('Tisu Wajah Paseo 250s')).toBe('tissue-towel')
    expect(classifyByRules('Handuk Kertas 250s')).toBe('tissue-towel')
    // The stationery rule stays LAST: a bundle name both rules match keeps the
    // earlier bucket's answer, and a toy whose name says "tempat pensil" stays
    // a toy. Moving the stationery rule above tissue flips the bundle, which is
    // exactly what the position buys.
    expect(classifyByRules('Kertas Hvs A4 75gr + Tisu Wajah')).toBe('tissue-towel')
    // The catalog name keeps its toy answer through the `mainan` alternative,
    // which is earlier in the table — not through "puzzle": the sealed head has
    // no puzzle token (the frozen pins hold 'Puzzle Anak 100 pcs' → null), so a
    // toy that says only "tempat pensil" is stationery here. Pin both halves so
    // the comment in rules.ts cannot drift from what the head does.
    expect(classifyByRules('Marvel Puzzle Tempat Pensil + Puzzle Mainan Anak Assorted')).toBe(
      'mainan'
    )
    expect(classifyByRules('Marvel Puzzle Tempat Pensil')).toBe('alat-tulis-kantor')
    expect(RULES.findIndex(([, bucket]) => bucket === 'alat-tulis-kantor')).toBeGreaterThan(
      RULES.findIndex(([, bucket]) => bucket === 'tissue-towel')
    )
    // The catch-all is no longer an answer the head gives: a name that fits
    // nowhere stays null so the decision model decides, never a guessed bucket.
    expect(RULES.some(([, bucket]) => bucket === 'lainnya')).toBe(false)
    expect(classifyByRules('ZZZX QWXY Unknown Gadget Pro')).toBeNull()
  })
})

// v0.5 closes the three criteria-level edges the v0.3/v0.4 text left open. The
// sealed head already answered all three: this block pins that the TEXT now
// claims each name exactly once (a `BUKAN` clause is an exclusion, never a
// claim) and that the head and the text name the same owner — the invariant the
// rules↔model disagreement guard depends on.
describe('taxonomy v0.5 — the three criteria edges the head already had', () => {
  interface EdgeCase {
    name: string
    owner: string
    /** What the owning bucket's POSITIVE text must name. */
    claim: RegExp
    /** The bucket that would steal the name without this clause. */
    loser: string
    /** The `BUKAN … (owner)` clause that bucket's text must carry. */
    exclusion: string
  }

  const edges: EdgeCase[] = [
    {
      name: 'Carrera Sampo Mobil',
      owner: 'otomotif',
      // The English spelling is the owning text's own claim; the Indonesian
      // spelling is what the adult `sampo` alternative used to steal.
      claim: /car shampoo|sampo mobil|shampoo mobil|sabun mobil/i,
      loser: 'alat-mandi',
      exclusion: 'BUKAN sampo mobil/sabun mobil (otomotif)',
    },
    {
      name: 'Cussons Baby Sabun Mandi & Sampo',
      owner: 'popok-perlengkapan-bayi',
      // The `bayi` qualifier is the whole boundary: adult "sabun mandi/sampo"
      // is alat-mandi; the same words for a baby are baby care.
      claim: /(?:baby|bayi)[^;]*?(?:sabun mandi|sampo)|(?:sabun mandi|sampo)[^;]*?(?:baby|bayi)/i,
      loser: 'alat-mandi',
      exclusion: 'BUKAN sabun mandi/sampo bayi (popok-perlengkapan-bayi)',
    },
    {
      name: 'Handuk Kertas 2 ply',
      owner: 'tissue-towel',
      // Bare `handuk` is alat-mandi's; `handuk kertas` is tissue-towel's.
      claim: /handuk kertas/i,
      loser: 'alat-mandi',
      exclusion: 'BUKAN handuk kertas (tissue-towel)',
    },
  ]

  it('the sealed head answers each adversarial name', () => {
    for (const { name, owner } of edges) {
      expect(classifyByRules(name), name).toBe(owner)
    }
  })

  it('the criteria text claims each name exactly once — text and head agree', () => {
    for (const { name, owner, claim, loser, exclusion } of edges) {
      // Exactly one bucket's POSITIVE text claims the name, and the head
      // answers that same bucket: no name needs a tie-break.
      const claimants = BUCKETS.filter((slug) => claim.test(positiveClaim(slug)))
      expect(claimants, name).toEqual([owner])
      expect(classifyByRules(name), name).toBe(owner)
      // The owner's own text carries the positive claim…
      expect(positiveClaim(owner).toLowerCase(), name).toMatch(claim)
      // …and the ONE bucket that would otherwise steal the name carries the
      // explicit exclusion, naming the owner. Scanned across all 49 texts, so a
      // second, misplaced or duplicated `BUKAN` clause fails here too.
      expect(loser, name).not.toBe(owner)
      const deniers = BUCKETS.filter((slug) => (CRITERIA[slug] ?? '').includes(exclusion))
      expect(deniers, name).toEqual([loser])
    }
  })
})

describe('fallback rules head v0.4 — sealed behavior', () => {
  it('every rule targets a sealed bucket', () => {
    expect(rulesBucketsKnown()).toBe(true)
    expect(RULES).toHaveLength(50)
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
      ['Handuk Kertas 2 ply', 'tissue-towel'],
      ['Tisu Wajah Paseo 250s', 'tissue-towel'],
      ['Tisu Basah Bayi 50s', 'popok-perlengkapan-bayi'],
      ['Tisu Basah Dettol 50s', 'tissue-towel'],
      ['Kertas Hvs A4 75gr', 'alat-tulis-kantor'],
      ['Kertas Hvs F4 75gr', 'alat-tulis-kantor'],
      // The v0.3 alternatives are re-homed, not dropped: A4/F4 without "HVS",
      // and the words "alat tulis"/"stationery" the criteria text itself uses.
      ['Kertas A4 75gr', 'alat-tulis-kantor'],
      ['Kertas F4 70gr', 'alat-tulis-kantor'],
      ['Alat Tulis Set Joyko', 'alat-tulis-kantor'],
      ['Stationery Set', 'alat-tulis-kantor'],
      ['Buku Tulis Sidu 38', 'alat-tulis-kantor'],
      ['Pulpen Standard AE7', 'alat-tulis-kantor'],
      ['Map Plastik', 'alat-tulis-kantor'],
      // \bmap\b, not bare `map`: 'maple' is a flavour, not a folder.
      ['Gula Maple', null],
      ['Amplop Coklat', 'alat-tulis-kantor'],
      ['Tinta Printer Epson', 'alat-tulis-kantor'],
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
