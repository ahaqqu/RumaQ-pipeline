// Fallback rules head v0.4 (issue #373, sealed; unchanged at taxonomy v0.5):
// ordered, FIRST HIT WINS.
// Used only when the decision model is unavailable, plus as the disagreement
// guard. The rule ORDER is the sealed week-0-bugfix state — do not reorder or
// "improve": the frozen-output test pins the sealed behavior and the eval
// numbers (71.8% coverage, 81.2% rules↔model agreement) describe THIS table.
//
// v0.3 aligned the head with the three taxonomy boundaries the v0.2 text left
// ambiguous, because the head doubles as the disagreement guard: left as it
// was, every car freshener and every baby wash would flag as a rules↔model
// disagreement on every run. No rule moved; three alternatives the taxonomy
// now excludes from one bucket were re-homed on the bucket that owns them, and
// stationery gained the catch-all answer the taxonomy gives it.
//
// v0.4 replaces that stationery catch-all with a real bucket. The taxonomy
// grew `alat-tulis-kantor`, so the head answers stationery with it instead of
// `lainnya`; `handuk kertas` still reaches tissue-towel and an unmatched name
// still stays null. The rule stays LAST on purpose: an earlier rule's answer
// wins, which is what keeps `Handuk Kertas` in tissue-towel and a toy whose
// name says "tempat pensil" in mainan. (A negation only moved the decision to
// the catch-all; a positive bucket is the answer the app can display.)
//
// Two edges the v0.2 texts already decided (and the gold set already labelled)
// but the head contradicted are aligned the same way, no rule moved: baby wipes
// answer popok-perlengkapan-bayi (the criteria exclude them from tissue-towel)
// and `sampo/shampoo mobil` answers otomotif (the gold item Carrera Sampo Mobil
// is labelled otomotif; the adult `sampo` alternative used to take it).
//
// v0.5 moves no rule. The taxonomy's criteria text catches up with this head on
// three edges — car shampoo, baby shampoo, and `handuk kertas` (the `alat-mandi`
// criteria now carry the exclusions the `handuk(?! kertas)` lookahead and the
// popok rule already encode). No regex, bucket or order changed here.

import { BUCKETS } from './taxonomy.js'

/**
 * One sealed rule: a name regex and the bucket it answers. The sealed
 * patterns are lowercase and matched against a lowercased name
 * (`classifyByRules`) — equivalent to the sealed block's `re.I`; the
 * literals carry no flags by design. First hit wins down the array.
 */
export const RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /nugget|dimsum|dim sum|kentang goreng|french fries|shoestring|bakso|sosis|sausage|udang lapis|crab stick|ekado|otak[- ]otak|lumpia|siomay|spring roll|karaage|\bbeku\b/,
    'makanan-beku',
  ],
  [
    /ready to eat|ready to cook|nasi ayam geprek|nasi goreng|nasi uduk|onigiri/,
    'makanan-siap-saji',
  ],
  [/bumbu|kaldu|penyedap|santan|kari\b|terasi|petis|cabe bubuk/, 'bumbu-bahan-masak'],
  [
    /indomie|pop mie|\bmie\b|mi instan|mi instant|ramen|spagh?etti|makaroni|bihun|sohun|soun\b|kwetiau|miesoa|pasta|lasagna|vermicelli/,
    'mi-instan-pasta',
  ],
  [/cuci piring|sunlight|mama lemon|kilau nipis|sabut|scotch brite|scourer|mistol/, 'cuci-piring'],
  [
    /deterjen|detergen|detergent|pelembut|softener|pewangi pakaian|pemutih|bleach|rinso|molto|downy|so klin|daia|attack\b|hoo ?ver/,
    'cuci-baju',
  ],
  [
    /karbol|pembersih lantai|pembersih kamar|pembersih toilet|harpic|wipol|porselen/,
    'pembersih-rumah',
  ],
  [/anti nyamuk|anti-nyamuk|obat nyamuk|baygon|fumakilla/, 'pembasmi-serangga'],
  [
    /bebelac|dancow|sgm\b|nutrilon|enfagrow|morinaga|lactogen|s26|prenagen|isomil|pertumbuhan|lactamil/,
    'susu-formula',
  ],
  [/\bsusu\b|kental manis|krimer|evaporasi/, 'susu-uht'],
  [/milna|bubur bayi|biskuit bayi|cerelac|baby cereal|baby food/, 'makanan-bayi'],
  [
    // v0.3: baby bath/shampoo/soap is baby care (the taxonomy's
    // popok-perlengkapan-bayi), not adult `sabun mandi|sampo` — so these
    // alternatives sit HERE, ahead of the alat-mandi rule, and a baby wash can
    // never ride the adult-soap answer. Baby wipes are the same boundary: the
    // criteria give `tisu bayi/baby wipes` to this bucket and exclude them from
    // tissue-towel, so the wipes alternatives must land here too, above the
    // `tisu` answer below (an adult wet tissue, `tisu basah` with no `bayi`,
    // still falls through to tissue-towel).
    /popok|diaper|\bpants\b|telon|babypowder|baby powder|botol susu|pencuci botol|\bdot\b|pacifier|zwitsal|bedak bayi|minyak bayi|swaddle|sabun.*bayi|sampo.*bayi|shampoo.*bayi|baby (bath|wash|shampoo|sabun|sampo|hair ?&)|tisu bayi|tisu basah bayi|baby ?wipes|wet wipes/,
    'popok-perlengkapan-bayi',
  ],
  [/minyak goreng|minyak sawit|minyak kelapa|minyak kanji|bimoli|filma|palma\b/, 'minyak-goreng'],
  [/\bberas\b|porang/, 'beras'],
  [/kacang telur/, 'snack'],
  [/telur ayam|telur puyuh|telur bebek|happy egg|\btelur\b/, 'telur'],
  [/ayam|unggas|bebek\b|puyuh|ampela|ceker|\bati\b/, 'ayam-unggas'],
  [/\bsapi\b|beef|wagyu|kornet/, 'sapi-beef'],
  [
    /ikan|udang|cumi|shisamo|salmon|tuna|bandeng|lele|gurame|nila|kembung|\bteri\b|tenggiri|kakap|belida|patin|kerang|lobster|crab|kepiting|seafood/,
    'ikan-seafood',
  ],
  [
    /cabe|cabai|paprika|wortel|bayam|kangkung|jamur|tauge|bawang|tomat\b|sawi|selada|timun|labu|terong|caisim|pakcoy|kacang panjang|ubi\b|kentang\b|brokoli|shimeji|enoki|tahu|tempe|sweet potato|salad|sayur/,
    'sayuran',
  ],
  [
    /apel|jeruk|pisang|mangga|melon|anggur|semangka|kiwi|pear|\bpir\b|buah|durian|salak|jambu|alpukat|lemon|kurma|stroberi|blueberry|belimbing/,
    'buah',
  ],
  [/keju|cheese|yogurt|yoghurt|butter|margarine|mentega/, 'keju-yogurt'],
  [/oat|quinoa|granola|kacang|bijian|red bean|hijau\b|merah\b/, 'kacang-bijian'],
  [/es krim|ice cream|gelato|sorbet|magnum/, 'es-krim-dessert'],
  [/soda kue|baking powder|agar[- ]agar|tepung/, 'tepung-bahan-kue'],
  [/bibit|benih|pupuk|media tanam/, 'cocok-tanam'],
  // v0.3: car air fresheners are fresheners, not car care — the taxonomy puts
  // them in pewangi-ruangan and says so with a BUKAN clause here, so the head
  // must not claim `pengharum mobil` either. The pewangi rule below answers it.
  // The Indonesian spelling of "car shampoo" is the same boundary read the
  // other way: `sampo mobil`/`shampoo mobil` is car care, and it has to be
  // answered HERE — the adult `sampo` alternative of the alat-mandi rule sits
  // below and would otherwise take every car shampoo (the gold item
  // `Carrera Sampo Mobil 800 ml` is labelled otomotif).
  [/car shampoo|tire gel|sampo mobil|shampoo mobil|sabun mobil/, 'otomotif'],
  [
    /roti tawar|roti manis|\broti\b|bolu|donut|kue basah|pastry|croissant|brownie|bakery|\bcake\b|risol|lemper|getuk|nagasari/,
    'roti-bakery-cake',
  ],
  [/\bteh\b|\bkopi\b|gula pasir|gula kristal|kembang gula/, 'teh-kopi'],
  [/jus|isotonik|isotonic|soda|air mineral|cola|energy drink|sirup|syrup/, 'minuman-lain'],
  [
    /snack|biskuit|wafer|cokelat|chocolate|keripik|kerupuk|krupuk|crackers|emping|mite|oreo|tango|chiki|cookies|permen|candy|marshmallow/,
    'snack',
  ],
  [/saus|kecap|sambal|mayonnaise|mayones/, 'saus-kecap'],
  [
    /madu|vitamin|suplemen|supplement|sangobion|redoxon|obat|betadine|minyak angin|cap kapak|tolak angin|jamu\b|herbal|antiseptic|inhaler|acne patch|koyo/,
    'suplemen-herbal-obat',
  ],
  [/serum|sunscreen|moisturizer|skincare|bedak|lipstik|face wash|facial/, 'kosmetik'],
  [
    /sabun mandi|sampo|shampoo|conditioner|handbody|body lotion|vaseline|sabun cair|sabun batang|lifebuoy|lux\b|cetaphil/,
    'alat-mandi',
  ],
  [/handuk(?! kertas)/, 'alat-mandi'],
  [
    /pewangi ruangan|air freshener|freshener|pengharum|glade|stella|dorfree|little trees/,
    'pewangi-ruangan',
  ],
  [/parfum|deodorant|deodoran|cologne|body mist/, 'parfum-deodoran'],
  [/tissue|tisu|towel|handuk kertas|paseo/, 'tissue-towel'],
  [/pembalut|pantiliner|kotex|softex|laurier|\bcharm\b/, 'pembalut'],
  [
    /lampu|baterai|battery|rice cooker|blender|kipas|charger|kabel|stop kontak|extensi|setrika|magic jar/,
    'elektronik',
  ],
  [/piring|gelas|tumbler|sendok|garpu|kotak makan|lunch ?box|mangkok|toples/, 'alat-makan'],
  [
    /sapu|kemoceng|keset|ember|keranjang|gantungan|tempat sampah|kantong sampah|timba|alat pel/,
    'perlengkapan-rumah',
  ],
  [/litter|pakan|makanan kucing|makanan anjing|cat food|dog food|whiskas/, 'makanan-hewan'],
  [/pasta gigi|sikat gigi|mouthwash|odol|pepsodent|formula sikat gigi/, 'perawatan-mulut'],
  [/pakaian dalam|celana dalam|menstruasi|kaos kaki|\bbra\b/, 'pakaian-dalam'],
  [/vest|t-shirt|kemeja|jaket|celana\b|baju|daster|kaos\b|topi|helm|seragam/, 'pakaian'],
  [/sandal|sepatu|slipper|crocs/, 'alas-kaki'],
  [/mainan|matchbox|hot wheels|diecast/, 'mainan'],
  // v0.4: stationery owns its bucket. `alat-tulis-kantor` is a positive
  // bucket with no competing claim, so the v0.3 negation is gone — paper no
  // longer needs anyone to exclude it, it needs a place to land. LAST on
  // purpose: a name any other rule claims keeps that answer (`handuk kertas`
  // is still tissue-towel; the catalog's "Marvel Puzzle Tempat Pensil + Puzzle
  // Mainan Anak Assorted" is still a toy, because `mainan` wins before
  // `pensil`), and an unmatched name stays null, never guessed. Every v0.3
  // alternative is re-homed here, not dropped: `kertas a4`/`kertas f4`/
  // `alat tulis`/`stationery` stay in the pattern even though none of them
  // spells "HVS" or "printer", because the bucket's own text names A4/F4 and
  // "alat tulis". `\bmap\b` rather than bare `map`: "maple" is a flavour, not a
  // folder (and `map plastik`/`plastik map` both still hit the word).
  [
    /kertas hvs|kertas printer|kertas a4|kertas f4|alat tulis|stationery|buku tulis|pulpen|pensil|spidol|\bmap\b|ordner|staples|tinta|toner|amplop|kwitansi/,
    'alat-tulis-kantor',
  ],
]

/**
 * PACK strip before matching (sealed): these packaging tokens are noise in
 * product names and must never steer a match. Lowercased input, so the
 * strip is case-insensitive by construction.
 */
export const PACK_STRIP_RE = /\b(pck|pch|btl|tpk|klg|pcs)\b/gi

/**
 * Classify one product name with the sealed rules head. Returns the first
 * matching bucket's slug, or null when nothing hits (the caller decides —
 * a fallback miss leaves the category null, never a guessed bucket).
 */
export function classifyByRules(name: string): string | null {
  const stripped = name.toLowerCase().replace(PACK_STRIP_RE, ' ')
  for (const [pattern, bucket] of RULES) {
    if (pattern.test(stripped)) return bucket
  }
  return null
}

/** Guard: every sealed rule targets a bucket that exists in the taxonomy. */
export function rulesBucketsKnown(): boolean {
  const known = new Set(BUCKETS)
  return RULES.every(([, bucket]) => known.has(bucket))
}
