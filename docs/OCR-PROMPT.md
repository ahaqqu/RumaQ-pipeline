# OCR extraction prompt and price validation contract

Source of truth:

- prompt text — `groceries/scraper/src/ocr/vision.ts` (`PROMPT_BODY`)
- validation — `groceries/scraper/src/ocr/parse.ts` (`validateProduct`)

The prompt is load-bearing for extraction quality, so its text is pinned by a
test: any edit moves `OCR_PROMPT_HASH` and must update that literal in
`groceries/scraper/test/ocr/vision.test.ts`, in a PR that names the lab run or
verdict that cleared it. This document records the contract shipped after the
OCR prompt lab verdict (`docs/OCR-LAB-VERDICT.md`), plus the deliberate
issue-#627 (part 2) member-price field and the OCR QA 2026-11-18 price
semantics (rec 2, issue #160). The current prompt identity is
`ocr-brochure-v2`.

## Item fields

| field           | type                | meaning                                                                                                                                                           |
| --------------- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`          | string              | full product name as shown                                                                                                                                        |
| `brand`         | string \| null      | brand if visible                                                                                                                                                  |
| `unit`          | string \| null      | **size as shown** (`85 g`, `1.5 L`, `6 x 45 ml`) — printed sale units such as `Pack`, `Pcs`, `Ekor` stay                                                          |
| `price`         | integer IDR         | shelf price (the NON-member price); the member/app price when only that is printed, Indonesian separator (`Rp 8.500` → `8500`), never a calculated per-unit price |
| `priceText`     | string \| null      | the printed Rupiah string **exactly as printed** (`Rp 6.550`) — the grounding quote for `price`                                                                   |
| `memberPrice`   | integer IDR \| null | the member/app/loyalty price printed beside the shelf price (issue #627); null when absent or when only a member price is printed                                 |
| `originalPrice` | integer IDR \| null | strikethrough/original price when printed                                                                                                                         |
| `promo`         | string[] \| null    | promo texts printed on the tile (`MAX 1`, `Dapat 5 pcs`, …)                                                                                                       |
| `period`        | string \| null      | validity dates printed on the page                                                                                                                                |

There is deliberately **no `priceQty`** field (see "Not adopted" below).

## Price rules added by the verdict

### 1. `priceText` must agree with `price`

> `priceText` MUST quote the printed Rupiah string, digits and separators
> unchanged. `price` MUST equal that string parsed as Indonesian rupiah
> (`8.500` → `8500`). If they disagree, the extraction is wrong: omit the item.

`validateProduct` turns that into a hard reject: when a row carries a
non-blank `priceText` and `parseIdrValue(priceText) !== price`, the row is
dropped with reason `price_text_mismatch: <quote>` (its own histogram bucket —
`REJECT_REASONS`, `emptyRejectHistogram`, the run report and the lab all read
the same list).

Known edge (thermo review A1, PR #47): the comparison uses
`parseIdrValue(quote)`, which reads the **first** amount in the string. A tile
that prints a struck price beside the red one (the `JAWA-6` shape) and a model
that quotes the struck string — or both, `Rp 44.900 / Rp 34.900` — therefore
rejects a row whose `price` is right. The prompt asks for one string, and all
136 quoted rows of the verdict run carried exactly one amount, so this is
unmeasured rather than observed; the clause that pins "the string `price` was
taken from" is scheduled for the next lab run rather than this PR, because a
prompt edit moves `OCR_PROMPT_HASH` away from the text the lab measured.

`priceText` is a **review trail, not truth**. The check proves only that a row
agrees with its own quote: a consistently misread tile (for example an app
badge read as the shelf price) passes it. It makes the extraction auditable in
the lab (the raw response is kept and re-scorable) and turns a self-inconsistent
row into a counted reject; it is not a correctness proof, and in production the
quote is validated and then dropped — a published price is not re-auditable
against it. An absent or blank `priceText` is "not measured", never a mismatch —
every row extracted before this field existed omits it.

### 2. The member / app price is `memberPrice`, not the shelf price

> The shelf price is the NON-member price. A loyalty, app or membership badge
> (e.g. OVO, HiCard, "harga member", "harga khusus", app-only price) is NOT the
> shelf price. When a tile prints both a shelf price and a member/app price,
> `price` is the shelf price and `memberPrice` is the member/app price (integer
> IDR, same parsing rule); the member/app price never goes in `promo`,
> `originalPrice` or `price`. When only a member/app price is printed, `price`
> is that price and `memberPrice` is null — do not invent a shelf price.

**HiCard (OCR QA 2026-11-18, C-1):** the QA run proved the shelf-price
substitution is badge-specific — every OVO-badged tile emitted the correct
shelf/member pair while every HiCard tile (FRENZY 71.900/127.990, KAPAL API
20.490/22.290, KANZLER SINGLES 6.750/8.790) published the member price as the
shelf price with `memberPrice` null. `HiCard` joins the badge vocabulary so
the model binds the pair at the source. The pipeline enforces the same rule on
its side: `membershipPairState` (`src/ocr/parse.ts`) reads the badge text the
model transcribes into `promo` — a badge with two printed prices and no
member price rejects (`member_pair_missing`), a badge with a lone price
publishes the member-only representation and is flagged
(`memberOnlyFlagged`, status.json-only), and the payload re-asserts both
(`src/publish/payload.ts`).

This is the one confirmed wrong price in the lab run: a red `Rp 34.900` shelf
price beside a blue `OVO Rp 32.900` badge was stored as `32900` by one arm. The
validator only catches the **inconsistent** pair: when `price` is one of the two
printed numbers and `priceText` quotes the other, the row rejects as
`price_text_mismatch`. A **consistent** substitution — `price` and `priceText`
both taken from the badge — passes validation, so the validator cannot prove
which printed number `price` came from; only the prompt rule and the human
spot-check can. The lab therefore has to measure (a) member-in-price inversions
(`price` = the badge number on a tile that also prints a shelf price) and
(b) member-price digit accuracy.

**Rule order is a known hazard (issue #627 review F3):** the generic
"if both prices shown, put discounted_price in price" rule precedes the member
rule, so on a tile whose member/app badge is printed in a sale colour
(red/blue), the model can read the badge as the discounted price and satisfy
every generic rule — the member rule has to undo that reading. The lab plan must
therefore include a **real both-price page with a coloured member badge**. The
wording is deliberately not reordered in this part: any prompt edit moves
`OCR_PROMPT_HASH` and needs its own live lab run.

**Why the member price used to be recorded nowhere** (thermo review C1, PR
#47): `promo` is not a private note — it is published (joined into
`promoLabel`) and parsed by `parsePromo` (`src/match/promo.ts`) into
`promoType`/`unitPrice`, which the ingest persists. A member price there would
become a published number, and a range form (`Rp 32.900 / Rp 34.900`) matches
the parser's `multi_price` pattern and publishes a nonsense per-unit price
(measured: `effectiveUnitPrice` 38 and 1). Keeping it out of `promo` still
holds; the verdict run's 44 promo entries carrying an `Rp …` string (all from
the unprompted model, all classifying as `single`) are exactly why.

**The deliberate change (issue #627 part 2, RumaQ@b1ed7753):** the contract now
carries an additive optional `memberPrice` on the v1 and v2 ingest items, and
the backend compares on the lower of member and shelf/promo. The prompt records
the printed member/app price in `memberPrice` and nowhere else; the payload
carries it through (`src/publish/payload.ts`) and the prompt identity moves to
`ocr-brochure-v2`. A member price ABOVE the shelf price is kept as printed —
the backend's lower-of rule means it can never raise the payable price — and an
unusable value (`N/A`, negative, 0 or below the 100 IDR printed-price floor) is
sanitized to null like `originalPrice`, never a row reject. `memberPrice` has
no separate grounding quote in this part; `priceText` remains the shelf-price
quote.

**Member-only tiles:** `price` stays the member price and `memberPrice` is
null. The contract still requires `price`; a member-only representation (a
nullable shelf price or a `memberOnly` flag) is a later part. Never invent a
shelf price for these tiles.

### 3. Unit wording is unchanged

The existing wording (`unit: "size as shown (e.g. '85 g', '1.5 L', '6 x 45
ml')"`) stays verbatim. The candidate prompt's "printed package size only"
rule nulled nine printed `Pack`/`Pcs`/`Ekor` units in the lab run and was not
adopted.

## Validation order (`validateProduct`)

1. `name_too_short` — name shorter than 3 characters
2. `banner_like` — variant/selection banner, bare promo tile, repeated variant list (identity defect, checked before price)
3. `price_missing` — no price at all (expected for no-price lineup entries; the row still cannot publish)
4. `price_invalid: <raw>` — unparsable, below 100 IDR, or above the 1,000,000 IDR OCR misread cap (the ceiling is waived for DOM-priced catalog rows)
5. `price_text_mismatch: <quote>` — quote present and disagreeing with the price
6. `originalPrice` sanitize — no bounds, garbage becomes `null`; never rejects the row
7. `memberPrice` sanitize (issue #627) — garbage, negative, `0` or below the 100 IDR
   printed-price floor becomes `null`; never rejects the row, and no upper bound
   is needed (a value above the shelf price can never win the backend's lower-of
   comparison)
8. `member_pair_missing` (OCR QA 2026-11-18, QA-04/C-1) — a membership badge in
   the promo text with TWO distinct printed prices and `memberPrice` null: the
   model failed to bind the shelf/member pair, so the row refuses instead of
   publishing the member number as the shelf price. A lone price under a badge
   passes as the contract's member-only representation and is flagged by the
   caller (`memberOnlyFlagged`).
9. `price_date_mismatch` (OCR QA 2026-11-18, QA-01) — the tile's only price is
   a one-day ("PROMO 1 HARI") price for a different observation date; the
   selection runs through `selectDatedPrice` (`src/match/promo.ts`), which
   needs the run's `observedDate` (passed by `appendValidatedBatch`). Tiles
   with a covering branch or a campaign branch pass here and are re-selected
   at payload time, where the branch price substitution and its period are
   applied.

Only `ValidatedProduct` fields (`name`, `brand`, `unit`, `price`,
`memberPrice`, `originalPrice`, `promo`, `period`, `ocrRawPrice`) leave this
function — `priceText` is consumed by validation and by the lab's review trail,
never published.

## Not adopted (deliberately)

- **`priceQty`** — the candidate prompt's "number of units the printed price
  covers". The verdict found a verified wrong row: `JAWA-6` Anggur hijau prints
  `beli 2 … Rp 27.900/pc`, i.e. a per-piece price, and the candidate stored
  `price: 27900, priceQty: 2`. A future divisor would publish at half price.
  `RawOcrItem` has no such field and the prompt does not ask for one.
- **Candidate unit wording** — "package size only" is a confirmed regression
  (`Pack`/`Pcs`/`Ekor` nulled on 9 rows).
- **The candidate prompt wholesale** — it bought no published-row quality over
  the current prompt: same products, same prices, zero banner rows either way,
  fewer units. Only the `priceText` field and the member/app-price rule were
  ported.
- **A second member-badge quote (`memberPriceText`)** — `priceText` grounds the
  shelf price, which is the field a member badge can be confused with; a
  separate quote for `memberPrice` would need its own reject path for a review
  trail the lab does not score. Not adopted in issue #627 part 2.

## How a prompt change is judged

The OCR prompt lab (`groceries/scraper/scripts/ocr-lab/README.md`) measures a
change against the current prompt on the same pages, under the production
generation config. Acceptance gate on shared pages only (`docs/OCR-LAB-VERDICT.md` §5):

- price agreement ≥ 99 %
- item-count delta ≤ the same-page repeat delta
- unit agreement within the repeat band
- `priceText` missing = 0, `priceText` mismatch = 0
- banner rows ≤ current

## Rollback

Revert the change commit (`git revert <sha>`) — no data migration is involved:

- the prompt returns to the previous `PROMPT_BODY` and its pinned
  `OCR_PROMPT_HASH` literal;
- `priceText` is an optional field, so rows from a rolled-back prompt (no
  `priceText`) still validate normally — the validator is inert on them; if
  only the validator is reverted, the prompt's `priceText` field is simply not
  checked;
- `memberPrice` is optional in the contract and nullish on the payload: a
  rolled-back prompt stops emitting it, a rolled-back validator ignores it, and
  legacy rows simply carry `null`. Nothing already published is rewritten;
- nothing already published is rewritten, and previously rejected rows are not
  re-extracted. The next run simply stops applying the check.
