// Fallback rules head v0.2 (issue #373, sealed): ordered, FIRST HIT WINS.
// Used only when the decision model is unavailable, plus as the disagreement guard. The
// patterns and their order are the sealed week-0-bugfix state — do not
// reorder or "improve": the frozen-output test pins the sealed behavior and
// the eval numbers (71.8% coverage, 81.2% rules↔model agreement) describe THIS
// table.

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
    /popok|diaper|\bpants\b|telon|babypowder|baby powder|botol susu|pencuci botol|\bdot\b|pacifier|zwitsal|baby bath|bedak bayi|minyak bayi|swaddle/,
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
  [/car shampoo|tire gel|pengharum mobil/, 'otomotif'],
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
