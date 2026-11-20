# Multi-Variant Naming Spec — Option A derivation rules (issue #21)

> **Status: the naming spec of record for [ahaqqu/RumaQ-pipeline#21](https://github.com/ahaqqu/RumaQ-pipeline/issues/21)** — step 3 of the owner-sequenced workstream (research → identity-model decision → **naming spec** → normalizer → migration). The owner chose **Option A now, B later** (2026-11-19): `product_key` stays the stable identity but key **derivation** changes — new keys derive from immutable attributes (mined brand + product-type/variant + normalized size), never the raw name. Option B (UUID identity, key demoted to slug) stays the documented end-state candidate; A's mined attributes are exactly B's identity attributes, so nothing here is thrown away when B's migration trigger arrives.
>
> - **Evidence base:** the step-1 classification research (manager-held,
>   `research-21-multivariant-classification.md`, 1,413 lines — 1,024 multi-variant entries
>   re-measured on the live post-2026-11-06 catalog: 202 SHOULD-MERGE / 809 KEEP-SEPARATE /
>   13 UNCERTAIN) and the #24 audit ([`docs/plan/product-metadata.md`](./product-metadata.md)).
> - **Scope:** the derivation spec only — canonical `name`/`brand`/size/packaging derivation,
>   the v2 key shape, disposition coverage, migration shape, test fixtures. It does NOT
>   implement the normalizer (step 4), does NOT design the RumaQ-side registry (named, not
>   designed, in §7), and does NOT solve the listing-vs-SKU question (§1.3 — it is the owner
>   decision that governs the 809 KEEP entries).
> - **No code changes in this PR.** Every code symbol cited below (`makeProductKey`,
>   `keyedAsSized`, `keyUnitReadings`, `keyedSizeMatches`, `clampProductKey`,
>   `identityGateVerdict`, `buildBrandVocabulary`, `brandIdentityOf`, `sizedSegments`,
>   `PACKAGING_CLASSES`, `SizeTuple`) exists on `main` today and is quoted as the seam this
>   spec composes with.
> - Related: [#21](https://github.com/ahaqqu/RumaQ-pipeline/issues/21) (program),
>   [#22](https://github.com/ahaqqu/RumaQ-pipeline/issues/22) (verifier benchmark, delivered —
>   re-measures after canonical names land),
>   [RumaQ#423](https://github.com/ahaqqu/RumaQ/issues/423)
>   (admin rename UI — the human-approval surface), PR #193 (the identity battery this spec
>   must compose with, not fight).

## 1. Inputs, target, and binding constraints

### 1.1 Inputs and output

Per **raw variant sighting** (the unit the rules consume; the population carries 2,666 of
them inside the 1,024 entries):

| Input           | Source                          | Trust                                                                                           |
| --------------- | ------------------------------- | ----------------------------------------------------------------------------------------------- |
| raw name        | the sighting's listing text     | OCR/retailer noise; never canonical by itself                                                   |
| raw brand field | the sighting's structured brand | 48%+ null (frozen at first sighting); used only as a **vocabulary source**, never as the answer |
| raw unit field  | the sighting's structured unit  | parsed by the canonical parser; third state read by `rawSizeEvidenceOf`                         |
| store slug      | the run's store                 | feeds the brand vocabulary (`buildBrandVocabulary` includes store names today)                  |

Per **merge class** (a SHOULD-MERGE entry, or a sibling group a split produces): the rules
emit

1. `canonicalName` — display form `{Brand} {Type} {Variant} {Size} [{Packaging}]`;
2. `minedBrand` — the brand attribute (or null for an unbranded canonical);
3. `sizeTuple` — the §6.4 identity tuple `(type, perPack, packCount[, min, max])` in base
   units (g/ml/pcs), the same shape `SizeTuple`/`IngestSize` already carry;
4. `packaging` — one packaging class or none;
5. the **v2 product key** (§4) and the alias candidates (raw variant strings), which go to
   admin approval — never auto-applied (the contract's alias rule).

### 1.2 The two binding constraints from step 1 (non-negotiable inputs to every rule)

1. **Size stays part of identity.** 13 of the 17 split-normalized-name groups are real
   size-distinct SKUs (Hokairi 2 kg vs 5 kg, Aquviva 700 ml vs 1.6 L, …). A same-name merge
   would wrongly fuse them. Every rule below treats the size tuple as identity-bearing, and
   the v2 key carries it (§4). This is also what the live matcher already enforces (gate 0,
   the §6.4 index tiers, the battery's `size` near-miss rule) — the spec aligns keying with
   the gates, it does not relax them.
2. **Brand is mined from the raw name, not read from the brand field.** The field is null
   ~48% of the time and `sunco-minyak-goreng-botol----1liter` holds 9 real brands from
   verifier-null attaches. Identity re-derivation is only safe AFTER brand mining (§2 rule
   B3), which is why brand mining is rule B3 and not a migration afterthought.

### 1.3 Scope boundary: listing-vs-SKU is out of these rules

219 population entries carry listing-shaped names (comma flavor lists, "semua varian",
"All Variant", "JENIS TERTENTU"). The rules classify and key concrete SKUs; they do NOT
split listings into SKUs and do NOT mark listings `kind: listing` — that is open question
OQ3 and it governs the 809 KEEP-SEPARATE entries, not the 202 SHOULD-MERGE. The battery's
`family` rule (a family name never auto-accepts onto a single-variant canonical) already
keeps listings from absorbing specific variants at match time; the rules here do the
mirror-image job: they never fuse a specific variant into a family key either (rule B4
keeps variant tokens identity-bearing).

### 1.4 The do-not-guess rule (applies to every rule below)

A rule that cannot fire **falls back to review or to a conservative derivation** — it never
invents a value. Concretely: unknown tokens stay verbatim; a sighting with ≥2 candidate
attributions is not merged; the 13 UNCERTAIN rows are frozen (§6.3); aliases are proposals
until admin-approved; the rules PROPOSE, the review queue + RumaQ#423 rename UI decide.

## 2. Derivation rules (ordered, deterministic, table-testable)

Fifteen rules in four stages. Order matters: each rule consumes the output of the previous
ones, and the first rule that resolves a token owns it (later rules never re-classify a
consumed token). Stage A normalizes one sighting's text; stage B classifies its tokens;
stage C adjudicates the class (the merge); stage D derives the key.

**Summary table**

| #   | Rule                             | Consumes                  | Produces                            | Catches (§6)                                               |
| --- | -------------------------------- | ------------------------- | ----------------------------------- | ---------------------------------------------------------- |
| A1  | sight-normalize                  | raw text                  | normalized tokens                   | casing-only rows of the 202                                |
| A2  | noise strip                      | normalized tokens         | tokens minus retailer/listing noise | FROZEN/PE/pohon/RTD/"semua varian" rows                    |
| A3  | abbreviation + attested-OCR fold | normalized tokens         | canonical-spelling tokens           | krp/shp/PG/RRC-RRT/kadu/harumanis + unit/packaging abbrevs |
| B1  | size extraction                  | tokens + unit field       | `SizeTuple` or none                 | the 54 size-noise rows                                     |
| B2  | packaging classification         | remaining tokens          | packaging class or name token       | pch/tpk/btl/box/toples rows                                |
| B3  | brand mining                     | tokens + vocabularies     | `minedBrand` or null                | the 64 brand-prefix rows                                   |
| B4  | type+variant residual            | remaining tokens          | name tokens (identity)              | keeps KEEP-SEPARATE evidence intact                        |
| C1  | canonical assembly               | B outputs                 | `canonicalName`                     | display form of all 202                                    |
| C2  | size normalization               | `SizeTuple`               | identity + display size             | L→ml / kg→g / packCount                                    |
| C3  | single-signature attribution     | class sightings           | merge/keep verdict                  | 13 of the 19 attribute-omission rows                       |
| C4  | brand-prefix promotion           | class sightings           | brand promoted canonical            | yogya's 57 bare-sighting rows                              |
| C5  | cross-key consolidation          | derived tuples of ≥2 keys | duplicate merge                     | the confirmed duplicate products (post-map)                |
| D1  | key composition                  | C outputs                 | v2 product key                      | — (applies to all)                                         |
| D2  | keyed-unit segment               | size + packaging          | the key's unit segment              | the `pck-800gr` class                                      |
| D3  | key fallbacks                    | D1/D2 edge cases          | clamp, refusal, review              | —                                                          |

---

### Stage A — sight normalization (per sighting)

#### A1 — Sight normalization (casing, punctuation, whitespace, decimal-safe tokenization)

- **Token classes consumed:** everything; produces the normalized token stream every later
  rule reads.
- **Behavior:** lowercase; accent-strip; punctuation → space (`Shinzu'i` → `shinzu i`,
  `Fun&Fresh` → `fun fresh`); collapse whitespace; **decimal-safe split** — a decimal
  point is not a split boundary, so `58.5gr` tokenizes as the number `58.5` plus the unit
  token `gr`, never `58` + `5gr` (the parser fix the research verified).
- **Failure mode:** none — always applies.
- **Fallback:** none needed.
- **Table-test:** `"58.5gr"` → one number token `58.5` + unit token `gr`; `"SHINZU'I"` →
  `shinzu i`.

#### A2 — Retailer/listing noise strip

- **Token classes:** a **closed, admin-owned stop-list** seeded from the attested noise:
  `promo`, `astro goods`, `semua varian`, `all variant`, `jenis tertentu`, `selected item`,
  `new`, plus category tags that appear as prefixes on some sightings only (`FROZEN` on
  `FROZEN Ikan Shisamo`, listing jargon `RTD`, `PE`, `pohon`). The battery's
  `STOPWORDS`/`FAMILY_MARKERS` sets are the shared source for the overlapping words (dan,
  dengan, untuk, rasa, isi, promo, per; all/semua/variants/varian/jenis/tertentu) — one
  vocabulary, never re-maintained (the PR's review-B1 pattern).
- **Behavior:** strip the token from the name stream. A stripped family marker does NOT
  merge the sighting anywhere by itself — it only stops being noise; the class adjudication
  (C3/C4) decides.
- **Failure mode:** the token is actually identity — `"Pack"` in `Anggur hijau Pack` is a
  unit word, and `"Carbonara"` in a flavor list is identity, not noise.
- **Fallback:** unknown tokens are never stripped (closed list). A token the reviewer later
  classifies as noise enters the stop-list via review and the class re-derives.
- **Table-test:** `"FROZEN Ikan Shisamo Pack"` → `ikan shisamo` + packaging `pack`;
  `"Anggur hijau Pack"` → `anggur hijau` + packaging `pack` (same rule, both correct).

#### A3 — Abbreviation and attested-OCR fold

- **Token classes:** a **closed, admin-owned fold map** with two seed sections: (i) unit
  spellings (`gr/gram→g`, `ltr/liter/lt→l`) and packaging abbreviations whose
  targets are ALREADY `PACKAGING_CLASSES` tokens (`pch→pouch`, `pck→pack`, `btl→botol`) —
  note `'s` needs no fold: A1's punctuation split turns `10's` into `10 s` before A3 runs
  (see B1), and the count token is consumed by B1;
  (ii) the OCR/token folds step 1 attested (`kadu→kaldu`, `harumanis→harum manis`,
  `20ch→20cm` — display-only for identity, `cm` parses nowhere; `rrc/rrt→prc` on produce)
  plus the product-word abbreviations (`krp→kerupuk`, `shp→shampoo`, `makan→makanan`,
  `pg→pasta gigi`).
- **Deliberately NOT in the map (grammar collisions — do-not-guess, §1.4):** `klg` is
  KILOGRAM in the shipped grammar (`units/parse.ts`'s `MASS_VOLUME_UNIT_TABLE` and
  `raw-size.ts`'s `PACK_UNIT_TABLE` both carry `klg: {unit: 'g', scale: 1000}`, and
  gates.ts reads it as a size/junk token three independent ways — `SIZE_TOKEN_RE`,
  `JUNK_UNIT_TOKENS`, `sizedSegments`); folding `klg→kaleng` would destroy mass
  (`Beras Premium 5 klg` → five cans, sizeless). `btg` is batang/stick (`raw-size.ts`:
  `btg: {unit: 'pcs'}`); folding `btg→botol` — a form the step-1 research's own parser
  used — would turn stick counts into bottles (`12 btg` → 12 botol). `tpk` stays unfolded
  so B2 can classify it `tetrapak` (`tepak` is not a `PACKAGING_CLASSES` token; folding it
  would break that classification). An attested KLG-as-kaleng listing (research row #115,
  Stella refill) therefore cannot derive — gap row, §6.2. The packaging folds that remain
  (`pouch`, `pack`, `botol`) target `PACKAGING_CLASSES` tokens, keeping the §3
  single-source rule intact.
- **Failure mode:** an ambiguous or unknown abbreviation/OCR artifact — folding it would
  be a guess.
- **Fallback:** token stays verbatim; the sighting still derives a key (worst case the key
  spells the abbreviation), and the pair goes to review where the fold map can be extended.
- **Table-test:** `"FINNA NASIONAL KRP UDANG 380 G"` → `finna nasional kerupuk udang 380 g`;
  `"ROYCO Kadu Jamur 170g"` → folded → `royco kaldu jamur 170 g` (attested OCR fold);
  `"ROYCO Kdlo Jamur 170g"` → **not folded** (unattested) → verbatim → review.

---

### Stage B — token classification (per normalized sighting)

#### B1 — Size extraction (the size-identity normalization)

- **Token classes:** `N unit` (`2L`, `540GR`, `58.5 g`), pack notation `N x M unit`
  (`24 x 330 ml`), count tokens the canonical unit table drops (`10's`, `400 s`, `30 butir`,
  `1 dus`, `10 sachet`, `N renceng`), pack-count declarations (`karton isi : 24`),
  ranges (`450-550 g`, `650/600 g`), model-number look-alikes (`111 SPF`, `M8` — NOT sizes).
- **Behavior:** reuse the existing seam verbatim — the canonical parser
  (`parseUnit(unit, name)`), the raw third-state detector (`rawSizeEvidenceOf`), and the
  guards that already exist (`hasFractionalSize` → no evidence; `usableQty` leading-zero
  rule). Both readers consume the A1-normalized text (punctuation runs are already
  spaces), so `10's` arrives as `10 s` and matches the raw detector's count pattern —
  the detector never sees apostrophe forms. Output: the §6.4 `SizeTuple` in base units
  (2 L → `{type: volume, perPack: 2000,
  packCount: 1}`; `24 x 330 ml` → `{perPack: 330, packCount: 24}`), or **null** (no
  provable size). Bare numbers stay identity tokens (Maybelline `111` vs `120 SPF` are
  shades, not sizes — the parser fix the research verified).
- **Failure mode:** fraction notation (`1/2 kg`) and unreadable units → no evidence. That
  is "no size", never "any size".
- **Fallback:** the sighting is sizeless; rule C3's attribution decides whether it can
  still join a sized class.
- **Table-test:** `"Pack 24 x 330 ml"` → `{perPack: 330, packCount: 24, type: volume}`;
  `"450-550 g"` → range bounds `{min: 450, max: 550}`; `"400 s"` → `{type: count,
  perPack: 400}` via the raw detector; `"1/2 kg"` → null.

#### B2 — Packaging classification (the unit-side pack-token strip)

- **Token classes:** packaging words: `pch/pouch (pouch)`, `tpk/tp (tetrapak)`,
  `pck/pack/bks/bungkus/kantung/kantong/refill (bag)`, `btl/botol (bottle)`,
  `kaleng/can/tin (can)`, `karton/ktn/dus/kotak/box (carton)`, `sachet`, `tub`, `toples`.
  **The vocabulary is the battery's `PACKAGING_CLASSES` map** (one class per token, already
  shared between the `pack` and `form` rules) extended with the attested addition
  (`toples` is not yet in it — the spec extension adds `toples: 'jar'`) — again one
  source, never re-maintained. `klg` is NOT packaging: it is kilogram in the shipped
  grammar (see A3) and `btg` is batang/stick — neither token folds.
- **Behavior:** a packaging token folds OUT of the name stream INTO the sighting's
  packaging attribute (one class per sighting; a sighting carrying ≥2 DISTINCT packaging
  classes is a bundle/listing candidate → review — that signal is NEW normalizer-side
  logic, NOT the shipped `sizedSegments`, which counts numeric size segments for the
  battery's bundle rule and does not read packaging classes). This is the unit-side
  stripping the owner ordered: `Trendy Facial Tissue Non Perfume PCK 800GR` loses `PCK`
  from the name and gains `packaging: bag`, with the size already extracted by B1.
- **Failure mode:** the packaging word doubles as the product's only distinguishing token
  (`Meg Keju Serbaguna Box` → after stripping, `meg keju serbaguna` — fine; but a
  hypothetical `Box` that distinguishes two lines of the same product would collide).
- **Fallback:** when stripping the packaging token leaves the name stream EMPTY, or the
  token is not in the closed map, the token stays in the name. Collision risk then remains
  visible to the matcher (the battery's `form` rule fires on packaging-class disagreement),
  so the fallback degrades to review surface, not silent fusion.
- **Table-test:** `"BANGO KECAP MANIS PCH 540GR"` → name `bango kecap manis`, size `540 g`,
  packaging class `pouch`; `"Meg Keju Serbaguna Box 160gr"` → name `meg keju serbaguna`,
  size `160 g`, packaging class `carton` → key word `kotak` (D2's class→key-word map).

#### B3 — Brand mining (from the raw-name brand position)

- **Token classes:** brand tokens — runs of tokens matching a KNOWN brand. Known =
  `buildBrandVocabulary` sources (catalog brand fields, item brand fields, canonical index,
  store names) **plus the mined seed list from the step-1 research** (the yogya houseware
  prefixes that live only in names: `PSD`, `TBJ`, `SK`, `SMT`, `ZNT`, `KENMASTER`,
  `MORIIHOME`, `SOLID`, `TOS TOS`, `WIGGLE`, `TECHNOPLAST`, `COLORFUN`, `FANCY`,
  `ROLINSON`, `KENM`, `ATS`, `AICA`, `KUDA TERBANG`, `CHALMER`, …) plus brand-alias forms
  (`DK = Dua Kelinci`, `RRC/RRT` already handled by A3; `Kara Sun = Sun Kara` is the same
  brand in either order). The map is closed and admin-owned.
- **Behavior:** the brand is the **leftmost** known-brand run in the normalized name (the
  brand position: Indonesian retail listings lead with the manufacturer). This extends the
  battery's existing `brandIdentityOf` rule — field brand first, else a KNOWN brand leading
  the name — with (a) the mined vocabulary and (b) an order-insensitive window for
  multi-token brands (`Kara Sun`/`Sun Kara`) when the leading window fails. The mined brand
  REPLACES a null brand field everywhere downstream (gates, index targets, key segment).
  A non-null field brand wins over mining only when they agree; on disagreement the pair is
  a review item (the battery's `brand` rule already refuses it at match time — re-keying
  must not launder a conflict).
- **Failure mode:** no known brand token in the name; or ≥2 different known brands in one
  name (`MY BABY MINYAK TELON PLUS` vs `Cap Lang Minyak Telon Lang Plus` was a wrong link,
  not one product).
- **Fallback:** no candidate → `minedBrand = null` → **unbranded canonical** (produce and
  PCI entries keep unbranded canonicals — OQ2 decides the display rule). Two candidates →
  do-not-guess: review, one brand survives.
- **Table-test:** `"FILMA Minyak Goreng Pouch"` (brand field null) → mined `filma`;
  `"Sania Minyak Goreng Pouch"` → mined `sania`; `"Sunco Minyak Goreng Botol"` → mined
  `sunco`; `"Ayam Broiler"` → null (unbranded produce).

#### B4 — Type+variant residual (what stays in the name)

- **Token classes:** everything left after A2/A3/B1/B2/B3 — the product-type words
  (`minyak goreng`, `susu UHT`, `kerupuk`, `biro`, `saus tiram`) and the variant/line/
  flavor/model tokens (`refill`, `klasik`, `special`, `spicy`, `original`, `stroberi`,
  `M8`, `L28`, `111`, `Pro`, `Living`, `TP`, `putih`).
- **Behavior:** the residual stays in the name **in raw word order** — type and variant
  tokens are IDENTITY. Differing variants are different products (the research's
  adjudication rule 1; the battery's `variant`/`lexicon`/`qualifier` rules enforce the same
  at match time). This rule has no merge effect BY DESIGN — it is what keeps the 809
  KEEP-SEPARATE entries' evidence intact while the 202 merge.
- **Failure mode:** a variant token that is actually listing jargon (`putih` in
  `VANISH CAIR PUTIH POUCH` might be the regular-line marker) — undecidable from tokens
  alone.
- **Fallback:** token stays in the name and in the key. If review evidence later proves it
  jargon, the admin merge folds the two keys and the token becomes an alias difference
  (§6.3 Vanish example).
- **Table-test:** `"Cimory Yogurt Squeeze Stroberi 120 g"` vs `… Original 120 g` → residual
  differs (`stroberi` vs `original`) → different keys, forever; `"So Klin Royale Matcha
  Blossom 600ml, Sunny Day…"` → the comma list stays in the residual (listing shape is
  OQ3's problem, not a token merge).

---

### Stage C — canonical assembly and class adjudication (per merge class)

#### C1 — Canonical name assembly

- **Behavior:** `canonicalName = {minedBrand} {type+variant residual in raw word order}
  {size display} [{packaging word}]`. Brand leads when mined; unbranded canonicals carry
  no brand slot. The packaging word is D2's class→key-word output (so `Box`, `kotak` and
  `box` all display `kotak`), not the raw token. The residual is NOT reordered beyond
  moving size/packaging to the tail —
  reordering type/variant words is a display guess and stays out of Option A (the strict
  `{Brand} {Type} {Variant}` split needs a type dictionary and is a step-4 display concern;
  the taxonomy's bucket vocabulary is the candidate source, read-only). Casing is title-ish
  per the display pass; the KEY is derived from the normalized form, so display casing
  never re-keys anything.
- **Failure mode:** none — always derivable (worst case the canonical equals the
  normalized raw name).
- **Table-test:** sightings `BIMOLI MINYAK GORENG PCH 2L` + `Bimoli Minyak Goreng Pouch` →
  canonical `Bimoli Minyak Goreng 2 L pouch` (§4 example 1).

#### C2 — Size normalization (identity + display)

- **Identity:** the `SizeTuple` from B1 — base units, packCount explicit, ranges keep
  bounds (never a midpoint). This is the tuple the payload's `sizeForPayload`, the index
  tiers, and the battery all read; no new tuple format is introduced.
- **Display:** the family switches at 1000 base units — `ml` below 1000, `L` at and above
  (`700 ml`, `2 L`, `1.05 L`, `1.6 L`); `g` below 1000, `kg` at and above (`540 g`,
  `1.6 kg`); integer-clean when integral, decimal kept otherwise. The switch IS the
  identity normalization: `2 liter` and `2000 ml` are one size class and must display —
  and key — identically (`2 L`). Ranges keep their source shape normalized (`650/600 g`).
  This display form is what the canonical name carries and what D2 slugs into the key;
  where a research proposal kept the source spelling (`1600 Ml`), the proposal yields to
  this rule — proposals are merge targets, not final names.
- **Failure mode:** no size evidence (B1 null) → no size segment in the canonical name and
  an empty size slot in D2.
- **Table-test:** `2000 ml` → `2 L` (and `2 liter` → the same); `1050 ml` → `1.05 L`;
  `1600 ml` → `1.6 L`; `1600 gr` → `1.6 kg`; `540 g` → `540 g`.

#### C3 — Single-signature attribution (attribute-omission merges)

- **Token classes:** sizeless or attribute-less sightings inside a multi-sighting class
  (`Hers Protex Cinnamon Night 30cm 20s` vs `… Night`; `ADES Botol 600ml` vs
  `ADES Natural…`; `Ensure Vanilla Box` vs `ENSURE Vanilla Box 150g`; `Quick Fresh Madu
  Asli` vs `… Toples 500 g`; Laurier count `14`).
- **Behavior:** a sizeless sighting merges into a class ONLY when the class holds exactly
  ONE sized signature (and, where the omitted attribute is a type/line word, exactly one
  candidate from the type vocabulary — see failure mode). A signature is a B1 `SizeTuple`
  — canonical parse OR raw third-state evidence — so a `20 s` count is a signature while
  a `cm` length is not (the shipped grammar has no length unit; CanonicalUnit is g/ml/pcs).
  The same single-signature logic covers PACKAGING: a sighting with no packaging token
  merges when the class holds exactly ONE packaging class, and that class applies to all
  its sightings (`Bintang Zero … 330 ml` joins the `kaleng` class; `Meg … Box 160gr` joins
  `kotak`). Two or more sized signatures → the sizeless sighting is NOT attributable →
  KEEP/review. This is the rule that keeps the Whiskas kitten/dry/wet family and the SGM
  150 g/350 g/600 g/900 g/1.5 kg family split, while merging the Hers/Laurier class.
- **Failure mode:** ≥2 sized signatures (the Whiskas/SGM disease); or the omitted attribute
  has ≥2 candidates in the vocabulary (which type word to add is a guess).
- **Fallback:** the sighting stays its own key; review names the unattributable variant
  (exactly the research's adjudication rule 4).
- **Table-test:** class `{16cm Sauce Pan, Sauce Pan}` → **refuse → review** (`cm` parses
  nowhere, both sightings are sizeless, and the `16cm` token difference stands — the
  research merged it with its own parser's size read, which the shipped grammar cannot
  reproduce; gap row #113); class `{Hers Protex Cinnamon Night 30cm 20s, … Night}` → merge
  (the `20 s` count is a readable raw signature); class `{Whiskas … Kitten … 1.1 kg,
  Whiskas … Adult Tuna 200 g, Whiskas … 480 g}` → keep, variant named.

#### C4 — Brand-prefix promotion (the bare-sighting merge)

- **Token classes:** sightings whose residual tokens are EQUAL after A1–A3/B1/B2 but whose
  brand presence differs (`Gembok 40mm Panjang` vs `ATS Gembok 40mm Panjang`; `Technoplast
  Lungo Travel Sport Bottle 700ml` vs `Lungo Travel Sport Bottle 700ml`; Johnson/My Baby/
  Downy/Vanish/So Klin rows — the yogya manufacturer-prefix pattern, 57 entries).
- **Behavior:** when every token except the brand run agrees (size included, via B1/C2),
  the class merges and the canonical carries the BRAND (the prefix is part of the canonical
  brand — the research's adjudication rule 2). The bare sighting becomes an alias candidate
  (`Gembok 40mm Panjang` → alias of `Ats Gembok 40mm Panjang`).
- **Failure mode:** two candidate brands exist in the class (e.g. the SGM Eksplor pair
  where the brand FIELD differs `SGM Eksplor` vs `SGM` — that is C5, not C4), or the bare
  sighting also disagrees on size with ≥1 sized signature (then C3 already refused).
- **Fallback:** review; brand survives per B3's two-candidate rule.
- **Table-test:** `{Lungo Travel Sport Bottle 700ml, Technoplast Lungo Travel Sport Bottle
  700ml}` → one class, canonical `Technoplast Lungo Travel Sport Bottle 700 ml`, bare form
  an alias.

#### C5 — Cross-key duplicate consolidation

- **Token classes:** two or more KEYS whose derived tuples (minedBrand, residual, size,
  packaging) are identical.
- **Behavior:** the keys merge into one v2 key; the losers' raw names become alias
  candidates; observation re-assignment is backend-owned (§7). This is the rule that
  eliminates the 4 confirmed duplicate products (8 keys → 4): Sunlight PP Lime 1500 g, SGM
  Eksplor 1050 g box and Indomaret/Larisst baby wipes derive directly; Bimoli 2 L pouch
  joins after the rename-alias map lands (Example 1) — each pair differs today only by
  brand-token spelling or a dropped packaging token, which B3/B2 normalize away.
- **Failure mode:** identical derived tuples that are actually different products (the
  generic-name collision class: `500ml` across FRUIT TEA/FRESTEA, `minyak goreng` across
  Tropical/Sania). The brand segment guards the second; the first is a first-sighting
  garbage name — C5 must NOT auto-merge keys whose canonical names were founded from
  single-variant garbage names without review. Confirmed duplicates merge via the review
  queue, not silently.
- **Fallback:** alias/merge proposal in review (RumaQ#423 surface).
- **Table-test:** §4 example 1 (Bimoli pair — post-map merge) and example 2 (Aquviva
  refusal).

---

### Stage D — key derivation

#### D1 — Key composition (v2) — EXTEND `makeProductKey`, do not replace it

**Recommendation: extend.** `makeProductKey(name, brand, unit)` stays the ONLY key builder
— same slug, same `name--brand--unit` shape, same 300-char cap with `clampProductKey`'s
hash suffix. What changes is what the CALLERS feed it: derived attributes, not raw
sighting strings.

```
v2 key = makeProductKey(canonicalName, minedBrand, keyedUnit)
```

| Segment   | Content                                                                                                                                                                 | Example                |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| 1 — name  | slug of the brand-led type+variant residual — the `canonicalName` MINUS its `{Size} [{Packaging}]` tail (the mined brand leads the canonical, so it leads this segment) | `bimoli-minyak-goreng` |
| 2 — brand | slug of `minedBrand` (may be empty → unbranded identity)                                                                                                                | `bimoli`               |
| 3 — unit  | slug of `{size display} {packaging word}` (D2)                                                                                                                          | `2-l-pouch`            |

Why extend, not replace: the three-segment shape is load-bearing in four places the spec
must not break — `keyedAsSized` (empty last segment = sizeless by identity),
`keyUnitReadings` (the last `--` segment is read back through `sizeForPayload`, with the
decimal reading for `1-5-l` → `1,5 L`), `keyedSizeMatches` (a matched item only emits a
size when the keyed segment parses to the same tuple), and the backend's treatment of
`productKey` as an opaque frozen string. A 4-segment key (`…--brand--size--packaging`)
would move the parse boundary `keyUnitReadings` relies on. Keeping the shape also keeps
URLs stable in form and the migration a re-key rather than a schema change.

Note the brand-in-name redundancy (segment 1 contains the brand because the canonical name
leads with it) is deliberate: it is the current shape (`sunco-minyak-goreng-botol--…`),
and the canonical index's §6.2 tiers key on the normalized NAME — a brand-stripped name
segment would
change what `normalizeName`-keyed tiers see for existing entries mid-migration.

#### D2 — The keyed-unit segment (unit-side pack-token handling)

- **Behavior:** `keyedUnit = slug("{size display} {key word}")` — size first, packaging
  last: `2-l-pouch`, `700-ml-botol`, `800-g-pack`, `1-6-l-botol`. Sizeless with packaging
  → key word only (`pouch`, `toples`). Neither → empty segment → **sizeless by identity**
  (`keyedAsSized` false), the exact authority the index tier already enforces. Range
  sizes key as written (`450-550-g`) and keep the documented trailing-bound reading
  (`keyUnitReadings`' plain reading) — no new behavior is invented for ranges (OQ5).
- **The key word comes from a closed class→key-word map, never from the raw token** — the
  sighting's packaging CLASS (B2, `PACKAGING_CLASSES`) selects the word, so `pck`, `pack`,
  `bks` and `bungkus` all key as `pack`, and `box`, `kotak` and `karton` all key as
  `kotak`:

  | packaging class (`PACKAGING_CLASSES`) | key word |
  | ------------------------------------- | -------- |
  | bag                                   | pack     |
  | bottle                                | botol    |
  | can                                   | kaleng   |
  | carton                                | kotak    |
  | pouch                                 | pouch    |
  | sachet                                | sachet   |
  | tetrapak                              | tepak    |
  | tub                                   | tub      |
  | jar (spec extension — `toples`)       | toples   |

  This map is part of OQ1: approving packaging-in-the-keyed-unit approves this table with
  it — without the map D2 is not implementable (there would be no rule producing `botol`
  from `btl` or `kotak` from `Box`).

- **Failure mode:** none for slug-shape; the known multi-reading ambiguity (`58-5-g-pack`
  reads plain as `58 5 g` and decimal as `58,5 g`) is the EXISTING `keyUnitReadings`
  behavior — the decimal reading matches `sizeForPayload`, so `keyedSizeMatches` stays
  correct.
- **Fallback:** none — D2 always produces a segment (possibly empty).
- **Table-test:** `"PCK 800GR"` → class `bag` → `800-g-pack`; `"pch 2l"` → class `pouch`
  → `2-l-pouch`; `"2liter"` (no packaging token) → `2-l`; `"Meg … Box 160gr"` → class
  `carton` → `160-g-kotak`; `"… btl 700ml"` → class `bottle` → `700-ml-botol`;
  `"Toples 500 g"` → class `jar` → `500-g-toples`; sizeless pouch → `pouch`; sizeless
  unbranded produce → empty.

#### D3 — Key fallbacks and refusals

- Name segment empty after derivation (a sighting that was all noise/size/packaging) →
  **refuse to key**, route to review (never publish a `----`-style garbage identity).
- Key > 300 chars → existing `clampProductKey` hash suffix, unchanged.
- Empty brand segment (unbranded canonical) → valid; the keyed-size authority and the
  brand gate treat it as "no known brand" exactly as they do today for null fields.
- Derived-key collision (two different classes slug to the same key) → do-not-guess:
  review, one canonical survives (this is C5's failure mode surfacing at key time).

---

## 3. Admin-owned vocabularies (the data the rules run on)

The derivation logic is deterministic; the vocabularies are **closed, admin-owned data**
seeded once from the step-1 research and extended only through review outcomes (the review
queue / RumaQ#423 rename UI). Six maps, each with an owner, a seed, and an extension path:

| Map                                  | Seed (step-1 attested)                                                                                                                                                                                                                                                                                                                                   | Shared with                                                                      | Extension                                      |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ---------------------------------------------- |
| brand vocabulary + alias forms       | catalog/index/item brand fields + store names (already in `buildBrandVocabulary`) + the 20+ mined yogya prefixes + `DK`/`Kara Sun` alias forms                                                                                                                                                                                                           | battery `brand` rule, `brandIdentityOf` (gate 1 stays fields-only — §5.2)        | review approvals                               |
| abbreviation + attested-OCR fold map | `krp`, `shp`, `pg`, `makan`; unit spellings (`gr`, `ltr`) and packaging abbreviations whose targets are `PACKAGING_CLASSES` tokens (`pch`, `pck`, `btl`); OCR folds attested by step 1 (`kadu→kaldu`, `harumanis→harum manis`, `20ch→20cm`, `rrc/rrt→prc`). Grammar-collision tokens (`klg`, `btg`, `tpk`) are deliberately NOT in the map — see rule A3 | A3 only                                                                          | review approvals                               |
| noise stop-list                      | `promo`, `astro goods`, `semua varian`, `FROZEN`, `PE`, `pohon`, `RTD`, …                                                                                                                                                                                                                                                                                | A2 + the battery's `STOPWORDS`/`FAMILY_MARKERS` (overlap shared, not duplicated) | review approvals                               |
| packaging classes                    | the battery's `PACKAGING_CLASSES` verbatim (+ `toples`)                                                                                                                                                                                                                                                                                                  | B2 + battery `pack`/`form` rules                                                 | owner approval (it changes gate behavior too)  |
| packaging key-word map               | the closed class→word table in D2 (`bag→pack`, `bottle→botol`, `can→kaleng`, `carton→kotak`, `pouch→pouch`, `sachet→sachet`, `tetrapak→tepak`, `tub→tub`, jar `toples→toples`)                                                                                                                                                                           | C1/D2 key words                                                                  | review approvals                               |
| variant/type vocabularies            | the battery's `VARIANT_LEXICON`/`QUALIFIER_WORDS`; type words from the sealed taxonomy's bucket criteria (read-only use)                                                                                                                                                                                                                                 | B4/C3 + battery `lexicon`/`qualifier` rules                                      | review approvals; taxonomy change = owner gate |

Rule: when a map gains a word, both the normalizer and the gates see it (single source).
When the packaging map changes, that is a matcher-behavior change and needs the same care
as a gates change.

## 4. Key shape — worked examples (real rows from the research)

### Example 1 — one SHOULD-MERGE family, before/after (two keys → one, post-map)

Bimoli 2 L pouch (research §2.1 rows #116 + #118; §3.2 confirmed duplicate):

|            | key today                                  | name today                    | brand field               |
| ---------- | ------------------------------------------ | ----------------------------- | ------------------------- |
| before (a) | `bimoli-minyak-goreng-pch-2l--bimoli--2-l` | `BIMOLI MINYAK GORENG PCH 2L` | `bimoli`                  |
| before (b) | `bimoli-minyak-goreng-pouch----2liter`     | `Bimoli Minyak Goreng Pouch`  | **null** (the `----` key) |

Derivation of the two founding sightings: A1–A3 normalize both; B1 reads (a)'s name size
`2L` and (b)'s unit `2liter` → both `{volume, 2000 ml, pack 1}` → C2 `2 L`; B2 folds
`PCH`/`Pouch` → class `pouch`; B3 mines `bimoli` from (b)'s name (field is null — the
mined-brand prerequisite doing its job); B4 residual `minyak goreng` on both. The two
keys' founding tuples are identical — but the class-level merge is NOT auto: each entry
also carries `Klasik`/`Special` sightings (the rename-on-packaging variants), and B4 keeps
those variant/qualifier tokens (the battery gates `special` at match time too) — so C5
cannot reduce the classes to one SKU on its own. That is §6.2's gap: the admin
rename-alias map declares `Bimoli Klasik …` and `Bimoli Special …` aliases of the
flagship, and THEN C5 merges the two keys.

|                         | v2 key                                    | canonical name                   | aliases (admin-approved)                                                                                                                  |
| ----------------------- | ----------------------------------------- | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| after (post-map target) | `bimoli-minyak-goreng--bimoli--2-l-pouch` | `Bimoli Minyak Goreng 2 L pouch` | `BIMOLI MINYAK GORENG PCH 2L`, `Bimoli Minyak Goreng Pouch` — and, once the rename-alias map lands, `Bimoli Klasik …`, `Bimoli Special …` |

### Example 2 — one KEEP-SEPARATE pair that must stay distinct

Aquviva Air Mineral (one of the 13 split-name groups; §2.1 rows #32 + #33 are the two
keys; §3.3 adjudicated NOT duplicates):

| key today                                  | derived size                | packaging | v2 key                                       |
| ------------------------------------------ | --------------------------- | --------- | -------------------------------------------- |
| `aquviva-air-mineral--aquviva--700ml-btl`  | `{volume, 700 ml, pack 1}`  | `botol`   | `aquviva-air-mineral--aquviva--700-ml-botol` |
| `aquviva-air-mineral--aquviva--1600ml-btl` | `{volume, 1600 ml, pack 1}` | `botol`   | `aquviva-air-mineral--aquviva--1-6-l-botol`  |

The name and brand segments are IDENTICAL; the size segment is the whole difference. This
is constraint §1.2-1 made concrete: a derivation that dropped size from the key would fuse
them, recreating the v1 disease. At match time the same split is enforced by the index's
exact-size tier and the battery's `size` rule — key shape and gates agree. Note C2's
family switch at work: the identity tuple holds 1600 ml, but the display/key form is
`1.6 L` → `1-6-l-botol` (the research proposal kept `1600 Ml`; proposals are merge
targets, not final names) — and the same switch is what makes `2 liter` and `2000 ml` one
class (Sunco's row #38 sightings).

### Example 3 — one UNCERTAIN case (the rules refuse by construction)

Vanish Cair 750 ml pouch (research §2.3): variants `VANISH CAIR POUCH 750 ML` and
`VANISH CAIR PUTIH POUCH 750ml`. Is `putih` the regular line or was the sighting Vanish
Gold? One page image decides.

Derivation outcome: `putih` is a variant token (B4 keeps it) → the two sightings derive
DIFFERENT v2 keys —

| sighting                        | v2 key                                    |
| ------------------------------- | ----------------------------------------- |
| `VANISH CAIR POUCH 750 ML`      | `vanish-cair--vanish--750-ml-pouch`       |
| `VANISH CAIR PUTIH POUCH 750ml` | `vanish-cair-putih--vanish--750-ml-pouch` |

Note also what mining fixed: the entry's key today ends `----` (null brand, null unit
frozen) and the mined brand repairs the brand segment. But the merge itself is NOT taken —
do-not-guess. Review path: page-image read → if same SKU, admin merges (one key becomes an
alias of the other, observations re-assigned backend-side); if not, both keys live. The
13 UNCERTAIN rows all resolve this way (§6.3).

### Example 4 — the unit-side pack strip (`pck-800gr` class)

`Trendy Facial Tissue Non Perfume` (`trendy-facial-tissue-non-perfume--trendy--pck-800gr`):
A2/B2 strip `PCK` from the name into packaging `bag`-class, B1 reads `800 g` →
keyedUnit `800-g-pack` → v2 key `trendy-facial-tissue-non-perfume--trendy--800-g-pack`.
The packaging noise that polluted the v1 unit segment now keys as a spelled-out
class-tail, and the battery's `form` rule reads the same map at match time.

### Example 5 — decimal size

`CHIKI STICK CHOCOLATE PCK 58.5GR` (`chiki-stick-chocolate-pck--chiki--58-5g`):
A1 keeps `58.5` one token; C2 display `58.5 g`; D2 slug `58-5-g-pack` →
`chiki-stick-chocolate--chiki--58-5-g-pack`. `keyUnitReadings`' decimal reading
(`58,5 g`) makes `keyedSizeMatches` agree with the payload's `{quantity: 58.5, unit: g}` —
the existing seam, unchanged.

## 5. Composition with the matcher gates (PR #193) — the spec aligns, never fights

1. **Ordering.** The shipped sweep order is: candidate selection runs gate 0 (unit type),
   gate 1 (brand fields), gate 2 (Jaccard) as pre-filters and gates 3 (exact token set) /
   4 (embedding) to pick the best candidate (matcher.ts's sweep loop); THEN the identity
   battery (`identityGateVerdict`) runs on that best candidate, before any attach or
   verifier call (matcher.ts); then gates 5 (price) / 6 (verifier). Keying (D1) derives
   from what the gates RESOLVED — a gated pair routes to review and the item resolves onto
   its own derived key; the rules never re-open a battery refusal and never key across one.
2. **Mined brand strengthens the battery's brand rule.** The battery's `brand` rule gates
   only on KNOWN brands — `brandIdentityOf` reads the structured brand field first, else a
   KNOWN brand leading the name, with the vocabulary from `buildBrandVocabulary`. Shipped
   `gate1Brand` is different and stays different: it compares normalized brand FIELDS only
   (no vocabulary, no name-borne reading) — the vocabulary seam lives solely in
   `identityGateVerdict`. B3's mined vocabulary widens the battery's set (null-brand
   entries with name-borne brands become gateable there — the QA-11 `raw_brand` follow-up
   gets its data source); gate 1 changes only if the mined brand is written back into the
   field, which is out of scope here.
3. **One packaging vocabulary.** B2 folds tokens using the battery's `PACKAGING_CLASSES`
   map; the `pack`/`form` rules read the same map. Extending it changes BOTH the normalizer
   and the gates together — never diverge (review-B1 pattern).
4. **The keyed-size authority is preserved byte-for-byte.** D1/D2 keep the
   `name--brand--unit` shape, so `keyedAsSized`, `keyUnitReadings`, `keyedSizeMatches`, and
   the index's exact-size tiers behave identically. The spec changes what FEEDS the
   segments, not how segments are parsed.
5. **Determinism check unaffected.** The name-ownership flip check reads `nameVariants`
   history and respects size identity; the derived canonical name is what history records
   going forward, and the derived size tuple is the same tuple the check reads.
6. **Alias tier unchanged.** Admin-approved aliases enter the index's alias maps exactly as
   the contract's §6.2 rules already specify; the ~600 alias candidates the 202 merges
   produce flow through that existing surface, never around it.
7. **Origin codes and the `prc` fold — documented signal loss, not a gates change.** A3's
   `rrc/rrt→prc` fold produces a token OUTSIDE the shipped `ORIGIN_CODES` set (19 codes, no
   `prc`; `chn` is the in-set China code). The battery's origin rule requires BOTH sides to
   carry in-set codes, so for newly derived produce names whose canonical spelling is
   `prc`, the origin rule loses its canonical-side signal (the item side may still carry
   `rrt`/`rrc` — a one-sided token never gates by itself). This is accepted Option A
   behavior, documented rather than fixed: folding to an in-set token (`chn`) would be an
   `ORIGIN_CODES` gates-map change — deferred to the owner as OQ9 (non-blocking).

## 6. Disposition coverage

### 6.1 Coverage table — which rules catch which SHOULD-MERGE classes

Note-class counts come from the research's per-entry notes (§2.1, 202 rows). A row's note
can name several causes, so the classes sum to 211 exactly (47+54+64+19+14+5+4+2+1+1)
across the 202 rows; the over-attribution is real (multi-cause notes), not a counting
error.

| Note class (research §2.1)                                             | Rows | Catching rules                                                                                                                                             |
| ---------------------------------------------------------------------- | ---: | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| identical under alias-normalization (casing/abbrev/whitespace/decimal) |   47 | A1 + A3                                                                                                                                                    |
| size-token noise only                                                  |   54 | B1 (size → attribute) + C2                                                                                                                                 |
| brand/manufacturer prefix omitted / added / retailer token             |   64 | B3 (mining) + C4 (promotion) + A2                                                                                                                          |
| attribute/packaging/line/count omission, single sized sig              |   19 | C3 (+ B2 for toples/box rows) — 6 of the 19 are gap rows (#113, #115, #191, #193, #195, #202)                                                              |
| listing token forms (same listing, differing token shape)              |   14 | A2 + A3                                                                                                                                                    |
| category tag / listing jargon (FROZEN, PE, pohon, RTD)                 |    5 | A2                                                                                                                                                         |
| OCR/token noise (kadu, harumanis, RRC/RRT, Mint190)                    |    4 | A3 (attested OCR folds in the seed map: kadu→kaldu, harumanis→harum manis, RRC/RRT; #114's `20ch` fold is display-only — the identity still differs → gap) |
| rename-on-packaging (Bimoli Klasik/Special)                            |    2 | gap — admin rename-alias map, then C5 (NOT auto)                                                                                                           |
| generic first sighting (WHITE BOTOL = Happydent White listing)         |    1 | review + listing decision (NOT auto)                                                                                                                       |
| brand token order (Kara Sun / Sun Kara)                                |    1 | B3 (order-insensitive window)                                                                                                                              |

Net: **192 of the 202 (~95%) are auto-derivable** by the rules + closed vocabularies; the
10 gap rows are §6.2's table (6 of the 19 attribute-omission rows, 1 of the 4 OCR rows,
both rename-on-packaging rows, the generic-listing row).

Per-store skew (from the research): yogya contributes 131 of the 202 merges (the
manufacturer-prefix pattern → C4), so the coverage is concentrated where C4/B3 operate;
alfamart's 403 KEEP entries are the listing-split backlog, out of scope here (OQ3).

### 6.2 Honest gap list — SHOULD-MERGE cases the rules CANNOT catch

Ten rows (~5%) need product knowledge, a length unit the shipped grammar lacks, or an
alias/line map the deterministic rules cannot invent. They ride the review surface now and
Option B's machinery later:

| Rows       | Case                                                                            | Why the rules can't close it                                                                                                                                                                          | Path                                                                    |
| ---------- | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| #113       | `16cm Sauce Pan` / `Sauce Pan` — a length token the shipped grammar cannot read | CanonicalUnit is g/ml/pcs — `cm` parses nowhere (canonical parser, raw-size detector), so both sightings are sizeless and the `16cm` token difference stands; C3 has no signature to attribute        | length-unit extension (non-blocking follow-up) or review; else Option B |
| #114       | `20ch` is an OCR form of `20cm` (Casserole Cast Aluminum)                       | the A3 fold fires but is display-only — `20cm` is still an unparseable identity token, so the sighting difference stands and no readable signature exists                                             | same as #113                                                            |
| #115       | `KLG` as packaging jargon (Stella refill `kaleng`)                              | `klg` is KILOGRAM in the shipped grammar (`units/parse.ts`, `raw-size.ts`, three gates.ts treatments) — folding it would destroy mass; do-not-guess keeps it verbatim                                 | admin packaging-alias map (klg→kaleng for attested listings) or review  |
| #116, #118 | Bimoli Klasik/Special = flagship rename                                         | "Klasik is the flagship's packaging name" is product knowledge; the entries' Klasik/Special sightings carry variant/qualifier tokens B4 keeps, so C5 cannot reduce the classes on its own (Example 1) | admin rename-alias map → then C5                                        |
| #138       | `WHITE BOTOL` = Happydent White listing                                         | a garbage first-sighting name mapping to a brand line is a listing→SKU resolution                                                                                                                     | review + OQ3                                                            |
| #191, #202 | omitted type word (`Le Minerale` → +`Air Mineral`; `7 PLUS` → `7+ Bar Sereal`)  | WHICH type word to add is a guess unless the type vocabulary has exactly one candidate                                                                                                                | type vocabulary (taxonomy-derived) → C3; else Option B                  |
| #193, #195 | omitted line word (`Prochiz Gold` → +`Keju Cheddar`; `ADES` → +`Natural`)       | line names are brand-internal vocabulary, unattested by tokens                                                                                                                                        | admin line-alias map → then C4/C5; else Option B                        |

Beyond the 202, three populations stay out of the rules' reach by design:

- the **809 KEEP-SEPARATE** entries (split, not merge — normalizer + review work; OQ3);
- the **broader cross-catalog under-merge surface** (single-variant entries duplicating
  each other) — exact-string rules cannot see it; the research is explicit that it needs
  the embedding/alias machinery (Option B);
- OCR noise **beyond the closed fold map** (`kadu→kaldu`, `harumanis→harum manis` and
  `rrc/rrt→prc` are IN the seed map precisely because step 1 attested them; tomorrow's new
  OCR artifact is not) — closed maps plus Option B later.

Also honest: the research's own verdicts carry analyst risk (§5.7 of the research: the 362
residue-default KEEP rows and 92 manual merges should be spot-checked, ~20 rows per class,
before the numbers harden). The coverage table above inherits that caveat.

### 6.3 The 13 UNCERTAIN rows — disposition (review path, never auto)

All 13 freeze on their current keys until the named evidence lands (page image from R2 or
the manufacturer lineup). The rules already derive DISTINCT keys for every one (variant/
line tokens kept by B4, sizes kept by B1/C2), so freezing costs nothing and merging later
is an admin action (alias + backend re-assignment), not a re-derivation.

Key timing: through the normalizer phase the 13 stay on their v1 keys (nothing re-keys
them ahead of evidence); at migration (§7.2) each adopts its DERIVED v2 key — all 13
derive distinct v2 keys, so adoption is mechanical and changes nothing about the pending
decision. If evidence merges a pair before migration, the admin merge collapses the two
derived keys to one (loser → alias) instead.

| Family                                                | Rows                                                                                                                                                                        | Evidence that resolves it | Post-evidence action                                 |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- | ---------------------------------------------------- |
| sub-line ambiguity (`Pro`/`Living`/`TP` a real line?) | Lactogrow Pro 1+/3+ (2), Nice Living tissue, Close Up TP Green                                                                                                              | manufacturer lineup       | merge-with-alias or confirm split                    |
| sizeless/flavorless attribution                       | DK Sukro Oven (no flavor), Happydent White (sizeless), Bayclin Reguler (pemutih vs kloset), Udang Vaname AK 70 vs AK 60-70, Vanish Cair (regular vs Gold)                   | store page image          | C3-style attribution by the admin, then alias/split  |
| lineup/brand questions                                | Cakra Terigu 25 kg (which line), Tani Organic vs "Nature" (OCR or second brand?), Toppo Chocolate vs Vanilla Chocolate Double Flavor, Edo Tofu Fish Cake vs plain Fish Cake | page image / lineup       | outcome may extend the brand/line maps (admin-owned) |

None of the 13 blocks the other 1,011 entries' processing (the research's own conclusion).

## 7. Migration shape

### 7.1 The 453 stale rows die with the catalog rebuild — nothing migrates from them

The v1 population (453 multi-variant entries measured 2026-11-04) **no longer exists**: the
catalog was rebuilt after 2026-11-06 (the qwen embedding switch) with no backup on the box,
every entry was re-founded, and the research verified the rebuild is not isolatable. There
is no 453-row migration, no v1 key mapping, no dual-write window. The population this spec
migrates is the RE-MEASURED 1,024 (and the population it does NOT migrate yet is the 809 +
13, see below). Per the repo's standing rule (unshipped/stale data → simplest destructive
change, no compatibility shim), the 453 are simply gone.

### 7.2 What re-keys, what stays

| Population                       |               Count | Migration action                                                                                                                                                                                                                                                                                          |
| -------------------------------- | ------------------: | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SHOULD-MERGE entries             |                 202 | each class re-keys to ONE v2 key (D1); raw variant names become admin-approved alias candidates (~600); losers' keys stay resolvable via the alias tier until observation re-assignment completes                                                                                                         |
| cross-key duplicates (confirmed) | 4 products / 8 keys | C5 merges; 2 more probable (ABC Kecap `pch`-only, Bertolli Classico sizeless) resolve with the UNCERTAIN path                                                                                                                                                                                             |
| KEEP-SEPARATE entries            |                 809 | **NOT re-keyed wholesale** — a wholesale re-key would re-fuse the sibling SKUs. They ride the step-4 normalizer's split: each sibling takes its derived key at split adjudication; the entry keeps its current key until then. This is the migration's long tail and its cost center.                     |
| UNCERTAIN entries                |                  13 | stay on their v1 keys through the normalizer phase; adopt their derived v2 keys at migration (all 13 derive distinct v2 keys — §6.3 key timing); evidence decides the merge/split itself                                                                                                                  |
| single-variant entries           |              ~3,006 | same derivation applies opportunistically — brand mining + packaging strip re-keys the null-brand generic-name keys (the `sania-minyak-goreng-pouch----` class) as the normalizer's cross-catalog pass reaches them; the display-casing rewrite (~90% of the population) is identity-neutral and separate |
| observations                     |                 all | attach to keys; re-pointing is backend-owned (§7.3) — the pipeline never rewrites history rows                                                                                                                                                                                                            |

Ordering per the owner's sequence: this spec (step 3) → normalizer (step 4, consumes the
rules + vocabularies + review flow) → migration (step 5). The delivered verifier
benchmark (#22) re-measures after canonical names land.

### 7.3 The RumaQ-side seam (named here, designed on the RumaQ side)

The pipeline side of the migration is: derive (this spec) → propose (normalizer) → apply
what the registry says. The applying surface is RumaQ-owned:

- **The canonical product registry** — the backend's product rows (`productKey` opaque and
  frozen across renames, `canonicalName`, `aliases[]`, status `canonical`/`provisional`/
  `needs_review`) that the pipeline already reads every run as the §6.2 canonical index
  (`buildIndexLookup` over `contract`'s `CanonicalIndex`). A merge/split/rename is a
  registry write, and the pipeline's next sweep picks it up through the index — no
  pipeline-side state change is needed for THIS spec.
- **The human-approval surface** — RumaQ#423's admin rename UI, extended by the review
  queue the merge/split proposals land in (the alias-approval rule is the contract's, not
  ours to change).
- **Observation re-assignment on merge/split** — backend-owned (the #21 sequencing
  comment's constraint that merge/split stays backend-owned). The pipeline re-keys new
  sightings at ingest when the index resolves; it does not rewrite historical rows.
- **Reversibility** — old keys stay resolvable through the alias list for the migration's
  duration; the 453-style unrecoverable-rebuild failure mode is exactly what the
  registry's merge/split-with-history rule (owner's revised plan step 3) exists to prevent.

What this spec deliberately does NOT design: the registry's merge/alias API shape, the
observation re-assignment mechanics, or the `kind: listing` marker — those are OQ3/OQ8 and
belong to the RumaQ-side work.

## 8. Open questions for the owner

| #   | Question                                                                                                                                                                                                                                  | Blocking?                                                                      | Why it matters                                                                                                                                 |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| OQ1 | Key shape: packaging rides the keyed-unit segment (`2-l-pouch`; sizeless → `pouch`) as recommended, vs a 4th segment? Approving the recommendation approves D2's closed class→key-word map with it (answering OQ1 must fully unblock D2). | **Blocking** for the normalizer implementation                                 | a 4th segment breaks `keyUnitReadings`' parse boundary and the `keyedAsSized` invariant; the recommendation keeps all four consumers untouched |
| OQ2 | Unbranded canonical rule: produce/PCI entries keep unbranded canonicals (no invented brand), and the 57 brand-prefix entries take the mined brand?                                                                                        | **Blocking** for the normalizer (canonical shape)                              | decides the display shape of every C4-merged class; the research flags it explicitly (§5.4)                                                    |
| OQ3 | Listing-vs-SKU: split listings into concrete SKUs (listing stays an alias umbrella) or mark `kind: listing`? Interacts with observation re-assignment.                                                                                    | **Blocking** for the 809 KEEP backlog; non-blocking for the 202                | the research's biggest unmodeled question (§4.3); the 202 merge without it                                                                     |
| OQ4 | Vocabulary curation: owner curates the five admin-owned maps (§3) with review outcomes as the extension path?                                                                                                                             | Non-blocking (seeds ship from the research; curation is ongoing)               | closed maps are what make Option A deterministic                                                                                               |
| OQ5 | Range sizes in the keyed unit: keep the raw-range trailing-bound reading (documented, current behavior) or pick a deterministic representative?                                                                                           | Non-blocking (ranges are rare — 53 pack-style + ranges per the v1 audit)       | changes `keyUnitReadings` behavior; current shape needs no change                                                                              |
| OQ6 | EN/ID variant-word equivalence (strawberry/stroberi) — add an equivalence map when review volume warrants it?                                                                                                                             | Non-blocking (monitor the split-review volume first)                           | the battery's disclosed A4 gap; an equivalence map would join the admin-owned set and lower the 809 split backlog                              |
| OQ7 | Display-casing pass (~90% of the population) timing: before, with, or after re-keying?                                                                                                                                                    | Non-blocking (identity-neutral either way)                                     | pure display churn; sequencing only                                                                                                            |
| OQ8 | RumaQ-side observation re-assignment mechanics on merge (registry API shape)                                                                                                                                                              | **Blocking** for the migration phase (step 5); non-blocking for the normalizer | backend-owned; named in §7.3, designed on the RumaQ side                                                                                       |
| OQ9 | Origin-code fold target: keep `rrc/rrt→prc` (display/identity fold with the documented origin-rule signal loss on the canonical side — §5.7) or fold to the in-set code `chn` (an `ORIGIN_CODES` gates-map change)?                       | Non-blocking (owner decision; the §5.7 documented behavior stands either way)  | the battery's origin rule needs both sides in-set; a `prc` canonical side carries no origin signal                                             |

## 9. Test plan — table-test fixtures for the implementation phase

Fixture convention: each row = rule × input shape × expected derivation × expected key.
Real strings from the research wherever possible; the worked examples of §4 are asserted
end-to-end, not re-derived by hand. Suites live beside the existing matcher tests
(`test/match/`), and every fixture that touches gate behavior composes with the battery
fixtures (`test/match/gates.test.ts`, `test/match/ocrqa-fixtures.test.ts`) rather than
duplicating them.

| Group | Rule        | Input shape (example)                                                                                                                                                                                                                                                                                                                    | Expected derivation                                                                                   | Expected key                    |
| ----- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------- |
| F1    | A1          | `"58.5gr"`, `"SHINZU'I …"`, `"Fun&Fresh"`                                                                                                                                                                                                                                                                                                | decimal-safe tokens, punctuation split                                                                | — (stage fixture)               |
| F2    | A2          | `"FROZEN Ikan Shisamo Pack"`, `"… pch semua varian"`, `"Anggur hijau Pack"` (negative)                                                                                                                                                                                                                                                   | noise stripped / unknown token stays                                                                  | —                               |
| F3    | A3          | `"FINNA NASIONAL KRP UDANG 380 G"`, `"PANTENE Shp miracles…"`, `"ROYCO Kadu Jamur 170g"` (fold), `"ROYCO Kdlo Jamur"` (negative)                                                                                                                                                                                                         | fold map fires (krp, kadu→kaldu) / unattested OCR stays verbatim                                      | —                               |
| F4    | B1          | `"2L"`, `"24 x 330 ml"`, `"400 s"`, `"karton isi : 24"`, `"450-550 g"`, `"1/2 kg"`, `"111 SPF"` (negative), `"20ch"`                                                                                                                                                                                                                     | SizeTuple / range / no-evidence / identity-number                                                     | —                               |
| F5    | B2          | `"BANGO KECAP MANIS PCH 540GR"`, `"Meg Keju Serbaguna Box 160gr"`, `"… Toples 500 g"`                                                                                                                                                                                                                                                    | packaging folded to class → key word via the D2 map (`pouch`, `kotak`, `toples`); name keeps residual | —                               |
| F6    | B3          | `"FILMA Minyak Goreng Pouch"` (field null), `"Sania …"`, `"Sunco …"`, `"Kara Sun Santan …"` vs `"Sun Kara …"`, `"Ayam Broiler"` (null), `"MY BABY MINYAK TELON PLUS"` (two-candidate review)                                                                                                                                             | mined brand / order-insensitive / unbranded / review                                                  | —                               |
| F7    | B4          | `"Cimory Yogurt Squeeze Stroberi 120 g"` vs `… Original …`; `"VANISH CAIR PUTIH…"`                                                                                                                                                                                                                                                       | variant tokens kept → keys differ                                                                     | distinct keys                   |
| F8    | C3          | `{Hers Protex Cinnamon Night 30cm 20s, … Night}` (merge); `{16cm Sauce Pan, Sauce Pan}` (refuse → review — `cm` unreadable); Whiskas kitten/adult/480 g class (refuse); Laurier count 14                                                                                                                                                 | single-sig attribution verdicts                                                                       | merged key / kept keys / review |
| F9    | C4          | `{Lungo Travel Sport Bottle 700ml, Technoplast Lungo …}`; `{Gembok 40mm Panjang, ATS Gembok 40mm Panjang}`                                                                                                                                                                                                                               | prefix promoted, bare form alias                                                                      | one key per class               |
| F10   | C5          | Bimoli pair (merge, post-map); Aquviva pair (distinct); SGM Eksplor field-variant pair; generic-name `minyak goreng` pair (refuse)                                                                                                                                                                                                       | duplicate consolidation verdicts                                                                      | §4 examples 1–2 keys            |
| F11   | D1/D2       | §4 examples 1–5 end-to-end; `"pck-800gr"` → `800-g-pack`; `"pch 2l"` → `2-l-pouch`; sizeless pouch → `pouch`; produce sizeless → empty segment                                                                                                                                                                                           | full derivation                                                                                       | asserted v2 keys                |
| F12   | D3          | all-noise sighting (refusal to key); >300-char name (clamp hash); derived-key collision (review)                                                                                                                                                                                                                                         | fallback behavior                                                                                     | clamp/refusal asserted          |
| F13   | composition | battery-refused pair → solo founding derives its own D1 key; mined brand present in `buildBrandVocabulary` → the battery `brand` rule sees it (gate 1 stays fields-only — §5.2); `PACKAGING_CLASSES` extension visible to both B2 and the `form` rule; `keyedSizeMatches` agrees on `58-5-g-pack`; `keyedAsSized` false on empty segment | no gate regression                                                                                    | —                               |

Two determinism fixtures pin the spec's core promise: (a) the same sightings in any
arrival order produce the same class key (the 202 merges must not depend on which sighting
founded the entry — the first-sighting freeze is what created the population being fixed);
(b) re-running the derivation on an approved class is idempotent (the migration can
re-derive safely).

## 10. What this spec does not decide

Re-stated so nobody has to excavate: the listing-vs-SKU split (OQ3), the RumaQ registry
API and observation re-assignment (OQ8), the normalizer's AI-assist flow (step 4), Option
B's embedding/family machinery and its migration trigger (documented end-state), and the
taxonomy (sealed — only read here, never changed by this work).
