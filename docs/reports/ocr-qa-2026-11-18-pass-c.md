# Pass C — third independent audit (this session, 2026-11-18)

Third pass over the same sample as Passes A/B, consolidated into PR #175. Method identical to
Pass A/B: I read all 12 source page images myself (VPS `/var/lib/rumaq-scraper/<store>/images/…`
copies, matched to `brochure_url`), did the OCR with my own vision — no pipeline model involved —
and compared every printed tile against the published row in `rows.json` (212 rows). Every disputed
digit was resolved by cropping the tile at native resolution (ImageMagick crops of the source
images), same discipline as Pass B. My evidence dir: `ocrqa-160/passc/` (12 images, `rows.json`,
`rows-by-page.txt`, `crops/`).

**Verdict: I confirm the consolidated report's headline numbers and all of its S1 findings. I found
no additional wrong price in the 212-row sample, and no case where Passes A/B were wrong about a
tile.** Details and the few refinements below.

## What I re-verified myself (read from the images, not from the report)

### Hypermart JAWA-1 (`d323ac4e`) — the membership-price class (QA-04), **confirmed**

Row-by-row crop of the price zone:

- FRENZY Kotak makan 12 set MT-7603: tile prints struck **Rp127.990** above a blue **hicard
  Rp71.900**. Published `price=71900, member_price=null` — the member price sits in `price` and the
  actual shelf price (127.990) is nowhere. **Confirmed S1** exactly as QA-04 says.
- KAPAL API Coffee special bubuk 160gr: struck **Rp22.290** above blue **hicard Rp20.490** →
  published `price=20490, member=null`. **Confirmed.**
- KANZLER SINGLES Sosis 60/65gr, bakso 48/55gr: struck **Rp8.790** above blue **hicard Rp6.750** →
  published `price=6750, member=null`. **Confirmed.**
- The correctly-split pairs are also as described (AJINOMOTO 99.900/97.900, BIORE 30.900/27.900,
  FORTUNE 40.500/38.500, HIT 36.900/34.900, KANZLER wings 48.900/46.900, MAMA LEMON 18.200/15.200,
  MERRIES 55.900/52.900, RINSO 15.490/13.490, V-SOY 26.900/24.900). Note the pattern in the
  source: OVO-badged tiles get the pair, **hicard-badged tiles get only the member price swapped
  into `price`** — the failure is specific to the `hicard` badge, not to membership pricing in
  general. That is a sharper root-cause statement than QA-04's; worth checking the prompt's badge
  vocabulary covers `hicard`.

### Hypermart JAWA-1 — `*selected item` tiles (QA-05 / F6a), **confirmed present and priced**

- HEAD & SHOULDERS Shampoo 300ml `*selected item`: tile prints struck 64.990 / **hicard 49.900**.
  No published row for indomaret… this is hypermart JAWA-1 — confirmed missing (Pass B showed it
  was extracted-then-rejected `banner_like`).
- (ZINC / LIFEBUOY 680ml sit on JAWA-5 per QA-05; same class.)

### Hypermart JAWA-7 (`8dd76a22`) — the 2020 period (QA-02), **confirmed**

All 28 rows carry `valid_from/valid_until = 2020-11-13 … 2020-11-19`. The page header on the
image is the campaign banner; OCR read the year as 2020 and nothing bounded it. Confirmed as
described.

### Superindo — the two one-day-price rows (QA-01), **confirmed**

- JERUK SHANTANG (JSM 13-15 nov page, `cb829fc3`): tile prints "PROMO 1 HARI! 14 NOVEMBER" and
  "HARGA PROMO 13 & 15 NOV 3.990"; published `price=3490` under `observed_date=2026-11-13`.
  On 13 Nov the printed price is 3.990, not 3.490. Confirmed.
- DAGING RENDANG SPESIAL (FRESH page, `aa357cc1`): "PROMO 1 HARI! 17 NOVEMBER" +
  "HARGA PROMO 16, 18 & 19 NOV 15.990"; published `price=15590` under `observed_date=2026-11-16`.
  On 16 Nov the price is 15.990. Confirmed.

### Superindo P2 — the six null-period rows (QA-03), **confirmed**

365 SPICY WINGS (`e3a5cc0f`, 42.900, "HARGA PROMO 16, 18,19 NOV 44.900"), CHIKI STICK
(`6f90e604`, 6.900, "… NOV 7.900"), PROCHIZ QUICK MELT (`a0a830df`, 18.900, "… NOV 19.900"),
SO KLIN PEMBERSIH LANTAI (`82a7209e`, 8.990, "… NOV 9.500") plus the two QA-01 rows — all six
carry `valid_from/valid_until = null` although the date window is printed on the tile. Confirmed.

### QA-09 adjudication — I re-read the Sambal tile myself: **the reversal stands**

Native-resolution crop of the P2 tile: the name row reads **"365 SAMBAL BANGKOK BTL 135ML, 365
SAUS MENTAI BTL 250GR"** — verbatim what the published row carries (`3fa2f00b`). The `335 ml` /
`Saus Asam Manis` premise does not hold against the source image. The published row is correct;
Pass A/B's adjudication is right. (The brochure's own label art prints `250g` on the Sambal bottle
while the name row says `135ML` — source-internal inconsistency, as noted.)

### Indomaret page-09 — TEH GELAS 350 ml (QA-05), **confirmed: priced, missing**

Full row crop at native resolution: the row is LE MINERALE 6x330ml bdd (11.900) · CRYSTALIN
600ml btl (2.900) · CRYSTALIN 1500ml btl (3.900) · **TEH GELAS Teh Melati 350ml btl — Btl,
struck 6.000, Rp 5.000** · NESTLE Pure Life 600ml (5.700) · CAP PANDA (7.300). The TEH GELAS
tile unambiguously prints **Rp 5.000** (not 2.900 — QA-05's table says 2.900, but the tile's own
tag reads 5.000; either way a priced tile exists with no row anywhere for indomaret/2026-11-12).
Small correction to the report's printed-price column, same verdict: **missing priced tile,
confirmed.**

### Indomaret page-06 — the Mamy Poko sizes (QA-05), **confirmed present and priced**

Crops of the diaper row: MAMY POKO variants are printed with prices in the 46.900–81.900 range
(Skin Comfort M32+2/L28 59.900 and Pants Standar M48/L42 79.900 did publish; the S38/M32/L28,
Tindik Gembung M30/L28/XL23 and XL24 tiles are visible with printed prices and have no row).
Confirmed as a silent-omission class (no reject row, `itemsRejected=0`).

### Yogya page-06 — MAKUKU (QA-05 + QA-06), **confirmed both halves**

- The M60/L54 tile (98.500) is on the page and has no row (QA-05's missing tile) — confirmed.
- The published XL44 row (`ff9e12fe`, 99.900) matched to canonical **M60, L54** — confirmed wrong
  size link (QA-06 table row). The tile reads "MAKUKU Comfort Fit Pants Sj XL44".

### Matching errors (QA-06) — spot-confirmed from the images' name rows

INDOMARET Air Mineral 600ml → Alfamart canonical (`b6279eca`), CRYSTALIN 600ml btl →
karton-isi-24 canonical (`b5d555a6`), RINSO Liquid 700/665g → powder+Molto canonical (`9e756814`),
HIT 600+50ml → 400+40ml canonical (`552c32e2`), PROCLIN 400ml pch → Refill 800ml (`cf8e402b`),
ULTRA Teh Kotak semua varian → Lemon-only canonical (`77efe4b5`), DIAMOND UHT 1L → Indomilk 950ml
(`09a93914`), SOSRO Teh Celup 30's → 50-bag canonical (`7eb59b60`), SO GOOD Spicy Wings → Crispy
Nugget (`0fbeeb29`), ANGGUR/APEL RRT → RRC (`8dddc551`, `78c6d868`). All visible in the tiles'
printed name rows; the links are wrong for exactly the reasons QA-06 states. Confirmed class and
instances.

## Refinements / additions beyond the consolidated report

1. **C-1 (refines QA-04): the membership-split failure is badge-specific.** On JAWA-1 every
   OVO-badged tile got the correct shelf/member pair; every **hicard**-badged tile (FRENZY, KAPAL
   API, KANZLER SINGLES — and the missing HEAD & SHOULDERS) lost the shelf price. The prompt/rule
   apparently handles `OVO` but not `hicard`. Cheapest fix: add `hicard` to the badge vocabulary and
   the both-prices assertion QA-04 recommends.
2. **C-2 (corrects a printed price in QA-05's table):** Indomaret page-09 TEH GELAS 350 ml prints
   **Rp 5.000** (struck 6.000), not 2.900. Verdict unchanged (missing priced tile); fix the
   number in the QA-05 table.
3. **C-3 (new observation, S3):** several `unit_price` values are computed off the wrong basis:
   GLADE 70+5g bag stores `unit_qty=5g → unit_price=2.000.000` (should be per-75g bag ≈ 133.333);
   STELLA 350+50ml stores `unit_qty=50ml → 538.000`; HIT 600+50ml stores `unit_qty=50ml →
   758.000`; INDOMIE karton 69gr stores `unit_price=1.621.739` (per-69g on a karton price of
   111.900). The `+bonus` sizes are parsed into `unit_qty` as only the bonus part. Consumers
   sorting by `unit_price` get nonsense for every `X+Y` pack. Fix: `unit_qty` must be the total
   (650ml), or the bonus split needs its own field.
4. **C-4 (new observation, confirms QA-06's "solo rows are a blind spot"):** `match_method=solo`
   rows trust the raw name entirely — e.g. `BOLU MARMER KECIL & BESAR` and
   `MAMA LIME Pp … / MAMA LEMON Pp …` published as their own products with no identity check
   possible. Nothing wrong was proven here, but the QA-09 residue is real: a solo misread is
   invisible. The bounded raw-OCR sample recommendation stands.
5. **C-5 (confirms QA-02's blast radius):** the 2020 period is not limited to JAWA-7's 28 rows in
   principle — every hypermart 2026-11-12/13 brochure inherits the same header parse path; the
   sample only covers JAWA-7. The fix (bound year to `observed_year ± 1`) is correct and cheap.

## What I could not verify (same limitations as Passes A/B)

- `originalPrice` is not in D1 (QA-07), so struck prices were verified from the images only.
- Catalogue stores (astro/alfamart/lotte-grosir/tip-top) need live-site replays, not brochure
  images; I did not re-run those — Pass A/B's catalogue section stands as-is. I did confirm the
  six catalogue identity errors are the same matcher-gate classes as QA-06 by inspection of the
  raw names in `catalog-rows.json`.
- Full-page renders at reading resolution mislead on digits; every disagreement above was
  resolved by native-resolution crop. I likewise caught and discarded my own initial full-page
  misreads before recording (same discipline as Pass B).

## Bottom line

Third pass **agrees with the consolidated verdict**: 207/212 prices correct, 5 wrong-date/wrong-
tier prices, 34 period defects, ~13 missing priced tiles, 26 wrong canonical links — plus my C-3
addition on `unit_price` for `X+Y` packs (a new, price-_metadata_ defect class the report didn't
list: it corrupts unit-price sorting without corrupting `price` itself). No finding of Passes A/B
was refuted by my own reading; the one numeric correction (C-2) and the badge-specific root cause
(C-1) are refinements. The PR remains **do-not-merge**; owner decides.
