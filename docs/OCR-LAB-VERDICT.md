# OCR prompt lab — verdict

Run: `.ocr-lab/run-2026-11-07T21-10-19-739` · model `gemini-3.8-flash` · 60 cells ·
20 pages, `latest` periods · stores superindo, hypermart, indomaret, yogya.

This is the evidence record for the prompt-adoption decision (the run directory
itself is gitignored). Every number below was recomputed from `scores.json` and
`raw/` with the lab's own scoring functions (`scripts/ocr-lab/score.ts`), which
reproduce `scores.json` exactly for all 60 cells.

## Verdict

| Metric                                                         | What it actually means                                                          | Conclusion                                                                                                                                      |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| 60/60 cells returned, 0 invalid JSON                           | transport + format                                                              | run is usable; 57 attempts hit 429/503/timeout and were retried to success                                                                      |
| `current-r1`↔`current-r2` "4.2 % count delta / 75.6 % Jaccard" | repeat variance, but over 20 pages and **not** the production generation config | baseline is real but not the production baseline: production sends `temperature 0, seed 42` (`src/ocr/gemini.ts:181`), these arms sent nothing  |
| `current-r1`↔`current-pinned` "50 % delta / 26.9 % Jaccard"    | **denominator artifact**, not instability                                       | on the 10 shared pages the delta is **0.0 %** and Jaccard **53.8 %**; the 50 % is exactly (Σshared + 10 unshared × 1.0) / 20                    |
| `current-r1`↔`candidate` "52.2 % / 32.8 %"                     | same artifact                                                                   | corrected: **4.5 % delta / 65.6 % Jaccard** — inside (better than) the same-page repeat variance of 8.4 % / 63.3 %                              |
| determinism of `current-pinned`                                | cannot be measured as designed                                                  | no pinned↔pinned duplicate exists; pinned reproduces r1's page item counts 10/10 and prices 126/126, but only 1/10 responses are byte-identical |
| `candidate` `priceText` 0 missing vs 317                       | grounding field coverage                                                        | candidate quotes the printed Rupiah string on **127/127** valid rows, **0** mismatches; current prompt has no such field at all                 |
| `candidate` unit_missing 17 vs 9                               | drop of printed sale units                                                      | real regression, not noise: 9 rows that print a unit come back null (six `Pack`/`Pcs`/`Ekor` verified against the `JAWA-6` page image)          |
| banner rejections 8 vs 20 (as run; 9 vs 13 on the shared 10)   | junk rows, not published rows                                                   | both arms publish **0** banner rows (guard works); candidate emits 4 fewer header-only rows, so published output is unchanged                   |
| candidate `priceQty`                                           | new, unvalidated claim about what the price covers                              | **wrong on at least one verified row** (Rp 27.900 is `/pc`, `priceQty` says 2); do not ship it                                                  |

**Recommendation: keep the current prompt in production. Do not adopt
`candidate-ocr-v2.md` wholesale.** Port one thing — `priceText` (with a
validator check) — and add one rule the current prompt is missing (member/app
price, see below). Drop `priceQty`; do not take the candidate's unit wording.

## 1. The reported pairing is sound; the denominator is not

The premise that pairing might be index-based is not what the code does.
`compareScores` (`scripts/ocr-lab/score.ts:369`) aligns pages by
`store/period/filename` and only then matches items: exact lower-cased name
first, then globally-best token Jaccard ≥ 0.6 (`matchPageItems`, `:294`). Two
different page sets never produce cross-page pairs. The 126 pair rows for
`current-r1`↔`current-pinned` and `current-r1`↔`candidate` are genuine
same-page, name-matched pairs.

The defect is in the aggregate. A page present on one side only is charged
`countDelta += 1` (100 %) and `nameJaccard += 0` (`:389`), and the mean is
divided by the **left arm's** page count (`:424`). With a 20-page left arm and a
10-page right arm, ten slots are missing, so:

- reported countDelta `0.5000` = (Σshared + 10 × 1.0) / 20 → Σshared = **0**
- reported Jaccard `0.26921` = (Σshared + 10 × 0.0) / 20 → Σshared = 5.3843 over
  the 10 shared pages, i.e. a mean of **0.53843**
- candidate: reported `0.52233` = (10 × 0.044664 + 10) / 20, and `0.32782` = `0.65563 / 2`

The reported row is therefore exactly half the shared-page value for Jaccard and
the shared deltas plus a 100 %-per-missing-page penalty for counts. It measures
_coverage_, not reproducibility. The `price`/`unit`/`originalPrice` columns are
unaffected (they are computed over pairs only) and stand as reported.

### Corrected agreement — same 10 pages, both sides

The 10 pages are `evenPick(20, 10)` = plan indices 0,2,4,6,8,11,13,15,17,19
(hypermart 3, yogya 3, indomaret 2, superindo 2). `current-r1` and `current-r2`
are restricted to the same 10 so the candidate row has a like-for-like baseline.

| pair                        | matched valid pairs | item-count Δ | name-set Jaccard | price agree | unit agree | original agree |
| --------------------------- | ------------------: | -----------: | ---------------: | ----------: | ---------: | -------------: |
| current-r1 ↔ current-r2     |                 117 |        8.4 % |           63.3 % |     99.15 % |    98.29 % |        99.15 % |
| current-r1 ↔ current-pinned |                 126 |        0.0 % |           53.8 % |       100 % |    96.03 % |          100 % |
| current-r2 ↔ current-pinned |                 124 |        8.4 % |           65.9 % |     99.19 % |    92.74 % |        99.19 % |
| current-r1 ↔ candidate      |                 126 |        4.5 % |           65.6 % |       100 % |    88.89 % |        99.21 % |
| current-r2 ↔ candidate      |                 119 |        7.5 % |           37.4 % |     99.16 % |    88.24 % |        98.32 % |
| current-pinned ↔ candidate  |                 122 |        4.5 % |           55.3 % |       100 % |    90.98 % |        99.18 % |

Read with care:

- The **noise floor must be the same-page repeat pair** (`r1`↔`r2`: 8.4 %
  delta, 63.3 % Jaccard), not the 20-page 4.2 % / 75.6 %. The 10 sampled pages
  are the _noisier half_: on the other 10 pages r1↔r2 have identical item counts
  (0.0 % delta) and 87.8 % Jaccard.
- The candidate's 4.5 % count delta and 65.6 % Jaccard are **inside** the repeat
  envelope — better than r2. Its item set is as reproducible against r1 as the
  current prompt is against itself.
- The name Jaccard is an exact-string metric and is dominated by cosmetic name
  drift (brand prefix added/dropped: `Sauce Pan` vs `Carl Schmidt Sohn Sauce
  Pan`, `250's pck` vs `250's`). Matched-pair coverage is the robust version:
  126 of the candidate's 127 valid rows pair to an r1 row (99.2 %), and 126 of
  r1's 133 valid rows pair to a candidate row (94.7 %) — against 117 of the same
  133 (88.0 %) for r1↔r2 on the same pages.
- `r2`↔`candidate` (37.4 %) is an outlier of the exact-string metric, not a
  finding; token-level agreement on those pages is 0.71–1.00. Do not quote it.
- One of the 10 pages (`Harher_IGs-01`) yields 0 items in every arm and scores
  Jaccard 1.0; excluding it, the Jaccards are 59.3 % (r1↔r2), 48.7 %
  (r1↔pinned), 61.7 % (r1↔candidate). Ordering is unchanged.

## 2. Determinism: not measurable from this run

`matrix.json` has one `current-pinned` cell per page (repeat 1) — there is no
pinned↔pinned duplicate, so "does it reproduce itself" cannot be answered. The
pinned config _was_ sent: every pinned call records
`{"temperature": 0, "seed": 42}` (`calls.jsonl`).

What the run does show, against the unpinned repeats on the same 10 pages:

|                                   | r1↔r2 (same config, two samples) |           r1↔pinned | r2↔pinned |
| --------------------------------- | -------------------------------: | ------------------: | --------: |
| page item counts identical        |                             8/10 |           **10/10** |      8/10 |
| byte-identical response           |                             1/10 |                1/10 |      1/10 |
| matched pairs with identical name |                    70/117 (60 %) |       68/126 (54 %) |         — |
| price agreement                   |                          99.15 % | **100 % (126/126)** |   99.19 % |
| item-count Δ                      |                            8.4 % |           **0.0 %** |     8.4 % |

So pinning did not freeze the response text or the name strings (the provider's
`seed` is best-effort; `src/ocr/generation.ts` says as much), but on this sample
it removed count-level drift and price drift. One sample per page cannot
separate "deterministic" from "lucky"; a second pinned sample is the only way to
know.

**Harness caveat that matters more than the number.** Production OCR already
sends `deterministicConfig()` = `{temperature: 0, seed: 42}`
(`src/ocr/gemini.ts:181`, `src/ocr/verify.ts:266`). The lab's `default` variant
sends **no** generation config (`scripts/ocr-lab/main.ts:345`). The README and
`docs/AI-PROMPT-REVIEW.md §6` still describe the matrix as "production (none)" —
that row predates PR #44 and is stale. Consequences:

- `current-r1`/`current-r2` are a _pre-#44_ production baseline, not today's.
- `current-pinned` is today's production cell.
- the candidate was sampled at provider defaults, so **the candidate has never
  been measured under the config production actually uses.**

## 3. Intrinsic scores, verified

As run (`scores.json`; banner rejections counted by the validator's reason
bucket, which is one higher than the lab's `banner_like` flag on the 365
multi-variant row):

| variant        | pages | raw | valid | rejected | price_missing | banner | unit_missing | priceText present | priceText mismatch |
| -------------- | ----: | --: | ----: | -------: | ------------: | -----: | -----------: | ----------------: | -----------------: |
| current-r1     |    20 | 386 |   317 |       69 |            48 |     21 |           25 |                 0 |                  0 |
| current-r2     |    20 | 372 |   312 |       60 |            40 |     20 |           27 |                 0 |                  0 |
| current-pinned |    10 | 165 |   133 |       32 |            19 |     13 |            9 |                 0 |                  0 |
| candidate      |    10 | 155 |   127 |       28 |            19 |      9 |           17 |           **127** |              **0** |

Same 10 pages (the only fair comparison for the candidate and pinned arms):

| variant        | raw | valid | rejected | price_missing | banner | unit_missing |
| -------------- | --: | ----: | -------: | ------------: | -----: | -----------: |
| current-r1     | 165 |   133 |       32 |            19 |     13 |            8 |
| current-r2     | 151 |   128 |       23 |            11 |     12 |            7 |
| current-pinned | 165 |   133 |       32 |            19 |     13 |            9 |
| candidate      | 155 |   127 |       28 |            19 |      9 |           17 |

Per-page item counts (raw/valid/rejected) show where the differences live:

| page (shared 10)  | r1       | r2       | pinned   | candidate |
| ----------------- | -------- | -------- | -------- | --------- |
| hypermart JAWA-10 | 23/10/13 | 23/10/13 | 23/10/13 | 19/10/9   |
| hypermart JAWA-6  | 24/24/0  | 24/24/0  | 24/24/0  | 24/24/0   |
| hypermart JAWA-9  | 39/31/8  | 39/31/8  | 39/31/8  | 39/31/8   |
| indomaret HKM-03  | 4/4/0    | 4/4/0    | 4/4/0    | 4/4/0     |
| indomaret KJSM-01 | 10/10/0  | 10/10/0  | 10/10/0  | 10/10/0   |
| superindo HEMAT-4 | 20/20/0  | 20/20/0  | 20/20/0  | 20/20/0   |
| superindo FLYER-1 | 22/21/1  | 16/16/0  | 22/21/1  | 16/15/1   |
| yogya Harher-01   | 0/0/0    | 0/0/0    | 0/0/0    | 0/0/0     |
| yogya Harher-10   | 9/7/2    | 9/7/2    | 9/7/2    | 9/7/2     |
| yogya SET-27      | 14/6/8   | 6/6/0    | 14/6/8   | 14/6/8    |

## 4. Candidate vs current, on the same 10 pages

**Price behaviour.** On every one of the 126 name-matched valid pairs the
candidate's `price` is identical to r1's — 100 %, versus 99.15 % for the current
prompt against itself. The single confirmed price error in the whole run is in
`current-r2`, on `JAWA-6`, `Ayam broiler uk 0,8-0,9kg`: the tile prints
`Rp 44.900` struck, `Rp 34.900` red, and a blue `OVO Rp 32.900` badge; r2 stored
**32900**, the OVO member price. r1, pinned and candidate all stored 34900.
Verified against the page image. That is the failure mode a quote field makes
_reviewable_ — the stored string shows which badge was read — although the
consistency check alone would not catch it. It is also why one unpinned round is
not a production baseline.

**priceText.** Candidate: 127/127 valid rows carry a non-empty `priceText`, 0
parse failures, and `parseIdrValue(priceText) === price` on all 127. Current:
no field, so 317/317 (and 133/133 and 128/128) are unfalsifiable. I read
`JAWA-6` end-to-end against the image and checked all 24 candidate rows: 24/24
`price` correct, 24/24 `priceText` matches the printed red price (including
`Rp 21.950` for Gurame, `Rp 34.900` for the broiler, `Rp 27.900` for the
`beli 2 … /pc` grapes). `priceText` is **self-consistency, not truth** — a model
that quotes the wrong tile string consistently would pass. It is a review trail
and a cheap reject path, not a correctness proof.

**Banner rows.** All four arms publish 0 banner rows (the validator guard does
the work). The candidate's 9 vs 13 banner rejections are 4 header-only rows on
`JAWA-10` (`BABY DIAPERS All variants` and friends) that it simply stopped
emitting. Published output is unchanged; the gain is 4 fewer junk rows, not a
wrong-row reduction. The price-bearing banner rows (`… all variants` at
`Rp 6.000`, `… selected item` at `Rp 9.900`, etc.) survive in both prompts and
are caught by the guard, not by the prompt.

**Units — the one real regression.** 14/126 unit disagreements vs r1 (11.1 %),
against a same-page repeat band of 92.7–98.3 %. Nine are candidate `unit: null`
where r1 had a value. Verified on `JAWA-6`: `Gurame frozen` → printed `Ekor`,
`Kiwi gold zespri` → `Pcs`, `Anggur hijau` → `Pack`, `Blueberry import` →
`Pack`, `Beet root` → `Pack`, `Ayam broiler` → `ekor`, shimeji → `Pack`. These
are printed sale units, not invented ones, and the candidate prompt's rule
(_"unit is the printed package size only: no pck, no btl, no range"_) is the
likely cause: the model reads `Pack`/`Pcs`/`Ekor` as something other than a
package size and nulls them. Two more lose information (`2 Pcs x 225ml` → `225 ml`,
`3 roll 630 ply` → `3 roll`); the rest are cosmetic ordering/spacing.

**priceQty — a new wrong claim.** The candidate emits `priceQty` 2–3 on 10 rows.
`JAWA-6`, `Anggur hijau`: the tile reads _"beli 2 harga satuan Rp 27.900/pc"_;
the candidate stored `price: 27900, priceQty: 2, priceText: "Rp 27.900"`, i.e.
it asserts the 27.900 covers two packs when the print says it is the per-piece
price. Its own prompt teaches this reading (`"beli 2 Rp 13.300"` → total). The
pipeline ignores `priceQty` today (`RawOcrItem` has no such field), so there is
no production impact now — but the prompt advertises it as what a future step
will divide by, and dividing 27.900 by 2 would publish at half price. The other
nine rows (`beli 3`, `beli 2`, `2 Lebih Hemat`, …) have the same ambiguity; I
could not confirm them as totals from the page images.

**Coverage.** Candidate valid 127 vs r1 133 is a 4.5 % valid-count delta; the
r1↔r2 repeat on the same pages is 133 vs 128 (3.8 %) and r1↔pinned is 133 vs
133 (0 %). All three are within a handful of items, so coverage is not the
differentiator. The only multi-item gap is the six houseware rows on `FLYER-1`
(`Sauce Pan`, `Casserole Cast Aluminum`, glass containers) — and **r2 misses the
same six**, so this is page-level repeat variance, not a candidate-specific
loss. Conversely, the candidate is the only arm that dropped the four
header-only rows.

## 5. Recommendation

1. **Keep `src/ocr/gemini.ts`'s prompt as the shipping prompt.** The candidate
   buys no published-row quality: same products, same prices, 0 banner rows
   either way, fewer units. Under "wrong data is worse than missing data, a
   rejected row is cheaper than a wrong price", the only thing the candidate
   adds that reduces wrong data is the quote field — and it simultaneously adds
   a wrong `priceQty`.
2. **Exact change to ship (one prompt edit + one validator check):**
   - `src/ocr/gemini.ts`, item template: add
     `"priceText": "the printed Rupiah string exactly as printed (e.g. 'Rp 6.550'), or null"`.
   - Rules block: add _"`priceText` must quote the printed Rupiah string,
     digits and separators unchanged. `price` must equal that string parsed as
     Indonesian rupiah (8.500 → 8500). If they disagree, the extraction is
     wrong."_
   - `src/ocr/parse.ts`: add optional `priceText` to `RawOcrItem`; in
     `validateProduct`, after the price bounds, reject
     `price_text_mismatch: <priceText>` when `parseIdrValue(priceText) !== price`.
     A row whose price disagrees with its own quote is exactly the row we do not
     want to publish. Add `'price_text_mismatch'` to `REJECT_REASONS` and
     `emptyRejectHistogram` — that one list feeds the histogram, status.json and
     the lab, so an unlisted reason would silently land in `other`.
   - Do **not** ship `priceQty`; do **not** copy the candidate's unit wording.
3. **Add the member/app-price rule** (neither prompt has it; it is the one
   confirmed wrong price in the run): _"If the tile shows an app or membership
   price (OVO, 'harga khusus', membership) next to the general price, use the
   general red/paid price for `price`; put the member price in `promo`."_
4. **Fix the lab before the next verdict** (not product code):
   - `generationConfigFor('default')` must send `deterministicConfig()`, and
     `matrix.json`/README must stop calling the unpinned arm "production".
   - add `--pinned-repeats 2` (or reuse `--repeats` for the pinned variant) so
     determinism is measurable;
   - add a coverage-scoped comparison (`compareScoresScoped`) that intersects
     pages, reports coverage separately, and never charges 100 % for a page the
     other arm was never scheduled to run. The current `compareScores` must keep
     its missing-call semantics, so this is a second function, not a rewrite.
5. **Then re-run** 2 pinned repeats + 2 candidate repeats on the same 10 pages
   and re-decide on a two-sample-per-arm matrix; add the `priceText` edit above
   as one arm so its effect is measured, not assumed.

### Tests that guard it

- `groceries/scraper/test/ocr/parse.test.ts`: `validateProduct` accepts a row
  whose `priceText` parses to `price`, rejects `price_text_mismatch` when it
  parses to a different value, and ignores an absent `priceText`.
- `groceries/scraper/test/ocr/lab.test.ts`: `scoreResponse` reports
  `priceTextMissing` for a current-shaped response and `priceTextMismatch` for a
  wrong quote (the scorer already has both flags).
- A new `test/ocr/lab-summary.test.ts` case: `compareScores` over 20-vs-10 pages
  with identical shared pages must expose the coverage penalty — and the
  scoped variant must report `pages: 10, countDelta: 0`.
- `test/ocr/lab-run.test.ts`: the `default` variant's recorded `generation`
  equals production's `deterministicConfig()`.
- Acceptance gate for any future prompt, on the shared pages only: price agree
  ≥ 99 %, item-count Δ ≤ the same-page repeat Δ, unit agree within the repeat
  band, `priceTextMissing = 0`, `priceTextMismatch = 0`, banner rows ≤ current.

## 6. Risks and limits

- **The candidate has never run under production's generation config.** Its
  numbers are one provider-default sample per page. Its 100 % price agreement
  and "no OVO error" are single-sample facts.
- **`priceText` does not catch the OVO class of error.** The check is
  `parse(quote) === price`; a consistently misread tile passes. Only the prompt
  rule of §5.3 and the audit sampler see it.
- **The 10 shared pages are the noisy half** (8.4 % repeat delta vs 0.0 % on the
  other 10). The run-level 4.2 % understates the variance on the pages the
  candidate was tested on; the 10-page figures are harsher than the 20-page
  average.
- **Human coverage is thin.** `spot-check.csv` has 20 rows and 0 filled
  verdicts. I read `JAWA-6` in full (24 rows) and the `JAWA-9`/`JAWA-6` tiles
  cited above; the other eight pages rest on structural metrics only.
- **Existing false positive, not candidate-specific:** the banner guard rejects
  the genuine 365 multi-variant tile (`Sohun/Bihun/Miesoa/Kwetiau`,
  `Rp 7.590`) in all four arms. "A rejected row is cheaper than a wrong price"
  covers it, but it is a known miss.
- **Quota cost.** 117 sends for 60 cells (48 × 429, 7 aborts, 2 × 503, all
  retried). The next verdict needs roughly 2× the calls of this one.
