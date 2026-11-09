# OCR extraction prompt and price validation contract

Source of truth:

- prompt text — `groceries/scraper/src/ocr/vision.ts` (`PROMPT_BODY`)
- validation — `groceries/scraper/src/ocr/parse.ts` (`validateProduct`)

The prompt is load-bearing for extraction quality, so its text is pinned by a
test: any edit moves `OCR_PROMPT_HASH` and must update that literal in
`groceries/scraper/test/ocr/vision.test.ts`, in a PR that names the lab run or
verdict that cleared it. This document records the contract shipped after the
OCR prompt lab verdict (`docs/OCR-LAB-VERDICT.md`).

## Item fields

| field           | type                | meaning                                                                                                  |
| --------------- | ------------------- | -------------------------------------------------------------------------------------------------------- |
| `name`          | string              | full product name as shown                                                                               |
| `brand`         | string \| null      | brand if visible                                                                                         |
| `unit`          | string \| null      | **size as shown** (`85 g`, `1.5 L`, `6 x 45 ml`) — printed sale units such as `Pack`, `Pcs`, `Ekor` stay |
| `price`         | integer IDR         | paid/shelf price, Indonesian separator (`Rp 8.500` → `8500`), never a calculated per-unit price          |
| `priceText`     | string \| null      | the printed Rupiah string **exactly as printed** (`Rp 6.550`) — the grounding quote for `price`          |
| `originalPrice` | integer IDR \| null | strikethrough/original price when printed                                                                |
| `promo`         | string[] \| null    | promo texts printed on the tile (`MAX 1`, `Dapat 5 pcs`, …)                                              |
| `period`        | string \| null      | validity dates printed on the page                                                                       |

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

### 2. Member / app price is not the shelf price

> The shelf price is the NON-member price. A loyalty, app or membership badge
> (e.g. OVO, "harga member", "harga khusus", app-only price) is NOT the shelf
> price. When a tile prints both a shelf price and a member/app price, `price`
> is the shelf price; the member/app price is recorded in NO field — not
> `price`, not `promo`, not `originalPrice`. When only a member/app price is
> printed, use it as `price` — do not invent a shelf price.

This is the one confirmed wrong price in the lab run: a red `Rp 34.900` shelf
price beside a blue `OVO Rp 32.900` badge was stored as `32900` by one arm. The
validator cannot catch that class — only this rule and the human spot-check
can.

**The member/app price is recorded nowhere** (thermo review C1, PR #47). This is
a deliberate deviation from `docs/OCR-LAB-VERDICT.md` §5.3, which suggested
putting it in `promo`: `promo` is not a private note — it is published (joined
into `promoLabel`) and parsed by `parsePromo` (`src/match/promo.ts`) into
`promoType`/`unitPrice`, which the ingest persists. A member price there would
become a published number, and a range form (`Rp 32.900 / Rp 34.900`) matches
the parser's `multi_price` pattern and publishes a nonsense per-unit price
(measured: `effectiveUnitPrice` 38 and 1). Keeping it out of every field costs
nothing — `price` is already the shelf price — and closes the wrong-data path.
The verdict run has 44 promo entries carrying an `Rp …` string, all from the
unprompted model, and all classify as `single`; the shipped rule now forbids
adding more. The live lab run validates this final wording.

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

Only `ValidatedProduct` fields (`name`, `brand`, `unit`, `price`,
`originalPrice`, `promo`, `period`, `ocrRawPrice`) leave this function —
`priceText` is consumed by validation and by the lab's review trail, never
published.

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
- nothing already published is rewritten, and previously rejected rows are not
  re-extracted. The next run simply stops applying the check.
