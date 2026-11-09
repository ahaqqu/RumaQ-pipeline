# Price-anchoring probe

Generated from `2026-11-09-price-anchoring.json` — never hand-edited. Issue #80: the production verifier prompt carries both prices and stores; the decider question carries neither. Three variants of the SAME pre-#80 prompt (the one the committed shadow run recorded) over the SAME frozen pairs.

- Model `google/gemini-3.8-flash` (`google/gemini-3.8-flash`), probed 2026-11-09T15:01:59.757Z; 177 call(s), measured cost $0.130414 against a $0.17 cap.
- Samples v1 manifest `121920cfed63b4dd6e16ea930371ead5f87b9dc6f94335556d6f316538a10171`; selection seed `price-anchoring-2026-11-09`, 59 pairs (11 gapped controls, 28 identity pairs, 20 equal-price controls), selection `sha256:0b93927681b08efcf144ab6804b937ddbe3a529f49bd40117a83fb360d40dcd9`.

## Per arm

| Variant | Gapped YES / 11 | Identity YES / 28 | Equal-price YES / 20 | Calls | Cost |
| --- | --- | --- | --- | --- | --- |
| `baseline` | 7 | 1 | 20 | 59/59 | $0.053271 |
| `price-stripped` | 11 | 3 | 20 | 59/59 | $0.034027 |
| `price-instructed` | 11 | 1 | 20 | 59/59 | $0.043116 |

## Flips against the baseline

`price-stripped`: 6 pair(s) changed verdict:

| Pair | Group | Baseline | This arm |
| --- | --- | --- | --- |
| Rhino Stiker Doodle DIY Mainan Anak Assorted (p206) | gapped-control | no | yes |
| vidoran Xmart 1+ Susu Pertumbuhan Anak 1-3 Tahun Madu 125 g (p286) | gapped-control | no | yes |
| Indomie Mi Instan Goreng Jumbo 129 g (p327) | gapped-control | no | yes |
| ABC Minuman Kopi Susu 180 ml (p329) | gapped-control | no | yes |
| INDOMIE MI INSTANT KALDU AYAM, AYAM SPESIAL PCK 68GR (p228) | identity-pair | no | yes |
| Fitmee Beras Porang (p330) | identity-pair | no | yes |

`price-instructed`: 4 pair(s) changed verdict:

| Pair | Group | Baseline | This arm |
| --- | --- | --- | --- |
| Rhino Stiker Doodle DIY Mainan Anak Assorted (p206) | gapped-control | no | yes |
| vidoran Xmart 1+ Susu Pertumbuhan Anak 1-3 Tahun Madu 125 g (p286) | gapped-control | no | yes |
| Indomie Mi Instan Goreng Jumbo 129 g (p327) | gapped-control | no | yes |
| ABC Minuman Kopi Susu 180 ml (p329) | gapped-control | no | yes |

## What the numbers say

Price anchoring confirmed: both the data change and the instruction turn every gapped NO back to YES with no equal-price regression, so the cheaper instruction (no data loss) is the favoured production fix.

- Baseline: 4 of 11 gapped controls NO, 7 YES.
- price-stripped: flipped 4/4 baseline NOs to YES; 0 equal-price control(s) regressed to NO.
- price-instructed: flipped 4/4 baseline NOs to YES; 0 equal-price control(s) regressed to NO.

The decision rule: both variants flip every baseline gapped NO with no equal-price regression → anchoring confirmed, the instruction is the cheaper fix; only stripping flips them → the price data itself is the anchor; anything else → the premise is not supported.

## Provenance

- A probe, not a run: nothing under benchmarks/verifier/runs/ changed, so the shadow report and its two-arm store are untouched.
- Every call is one attempt, no retries, through the production chat path with the production deterministic config (temperature 0, seed 42); the baseline arm's prompt bytes are the production builder's own output.
- The gapped controls run first. The in-run gate replaces each completed pair's prior cost (the committed baseline run) with its measured cost and projects the rest, so the expensive replies cannot fake an over-budget projection.

The `price_ratio` review reason still carries price sanity for the queue; this probe only asks whether the price belongs in the IDENTITY question.
