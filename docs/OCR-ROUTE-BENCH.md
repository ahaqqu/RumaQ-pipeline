# OCR route benchmark — cheap vision models and the Mistral OCR engine

Question: should the pipeline's OCR stage move off `google/gemini-3.8-flash`, or
split into a dedicated OCR engine plus a cheap extractor? [OpenRouter's OCR
benchmark](https://openrouter.ai/blog/insights/best-ocr-model/) ranked
`mistral-ocr` best value (258/264 key values, $2.02 per 1,000 pages) and the two
cheapest vision models at 254/264 (`stepfun/step-5-preview`, $5.48;
`inclusionai/ling-3.0-flash-vl`, $0.12, $0.04 with reasoning off). Their pages
are scanned receipts and forms; ours are designed promo brochures, so their
ranking does not transfer. This record measures the same three routes on OUR
frozen sample.

Everything below is reproducible from committed bytes: the ten page images in
`benchmarks/samples/vision/` (v1, verified by size + SHA-256), the vision arms in
`benchmarks/runs/vision/`, and the engine probe in
`benchmarks/probes/2026-11-17-mistral-ocr-engine.json`.

## Verdict

| Route                                | What it is                                                   | Calls ok | Valid rows | Coverage vs baseline | Price agreement  | Cost / page | p50 / max         | Verdict                               |
| ------------------------------------ | ------------------------------------------------------------ | -------- | ---------- | -------------------- | ---------------- | ----------- | ----------------- | ------------------------------------- |
| `google/gemini-3.8-flash` (baseline) | production OCR path, unchanged                               | 10/10    | 140        | —                    | —                | $0.020345   | 27.2 s / 46.9 s   | keep                                  |
| `inclusionai/ling-3.0-flash-vl`      | same production path                                         | 10/10    | 142        | 127/140 (90.7 %)     | 99.2 % (126/127) | $0.001809   | 37.9 s / 175.4 s  | cheapest viable candidate             |
| `inclusionai/ling-3.0-flash-vl`      | `reasoning: {max_tokens: 0}` on the wire                     | 9/10     | 119        | 105/117 (89.7 %)     | 99.0 % (104/105) | $0.002603   | 33.0 s / 175.1 s  | no saving, one paid empty reply       |
| `stepfun/step-5-preview`             | same production path                                         | 5/10     | 34         | 28/34 (82.4 %)       | 100 % (28/28)    | $0.024113   | 108.7 s / 180.0 s | reject: timeouts, brand loss, pricier |
| `stepfun/step-5-preview`             | `reasoning: {max_tokens: 0}` on the wire                     | 0/10     | —          | —                    | —                | —           | —                 | refused (HTTP 400)                    |
| `mistral-ocr` (file-parser engine)   | transcript ceiling: printed prices the engine returns at all | 10/10    | ≤ 13       | ≤ 9.3 % prices       | n/a              | $0.00222    | 5.1 s / 9.6 s     | reject for this stage                 |

Coverage and price agreement are the report's own columns against the
gemini-3.8-flash baseline (`benchmarks/report.md`): a baseline row is covered
when the model returns a row on the same page whose normalised name is ≥ 0.85
similar; price agreement is over matched pairs only. Cost per page is the
provider's own `usage.cost` divided by **successful** pages, so a model that
fails pages does not look cheaper. The `mistral-ocr` row is not a run — the
engine returns text, not rows, so the number that matters is whether the printed
values a row needs are in the transcript at all.

## 1. The two vision routes

**`inclusionai/ling-3.0-flash-vl` is a real candidate, with one operational
catch.** It answered all ten pages, returned more rows than the baseline (142 vs
140), covered 90.7 % of the baseline rows and agreed on 99.2 % of the prices it
paired — at **$0.0018/page, 11× cheaper than production**. The catch is
latency: p50 37.9 s, but p06 took **169.4 s** against the client's 180 s
per-attempt timeout. In production that page would be one slow day away from the
ladder retrying it twice (3 × 180 s) and failing the store. Its differences from
the baseline are the ones the report's coverage column is for: it drops brand
prefixes (`KINDER Cream 19 gr` → `Cream 19 gr`, `DUA BELIBIS Sambal 135 ml` →
`Sambal 135 ml`), adds rows the baseline did not have (15 extra), and makes more
character errors on pack text (`ANTI NYAMUK` → `ANTI HYAMUL`, `FUMAKILLA` →
`FUNAKILA`). Brand and pack size are what the matcher keys on, so 90.7 % name
coverage is a real cost, not a formatting quirk.

**`stepfun/step-5-preview` fails on operations before accuracy matters.** Five
of ten pages never answered: each hit the 180 s per-attempt timeout (p50 over
the five that did answer: 108.7 s). It dropped the brand prefix on almost every
row it returned (six of 34 uncovered, `OISHI`/`LARISST`/`KAPAL API`/`ROYALE`
gone) and it cost **more per page than gemini** ($0.0241) because the successful
pages are long. With the production ladder's `retries: 2`, each timed-out page
would burn 9 minutes before the store failed closed. Its reasoning budget cannot
be turned off (see §2), so there is no cheap-fast mode to fall back to.

**Both cheap models agree with production on prices once they answer** (99.2 %,
100 %). The difference between them and the baseline is coverage, latency and
name fidelity — which is exactly what OpenRouter's key-value score does not
measure: their 254/264 counts values that appear exactly, so a row whose brand
was dropped still scores if the value they chose to test was the price.

## 2. Reasoning off: measured on our pages, and it is not a free win

The post's step 2 is its strongest lever claim: turn reasoning off for
transcription, lose nothing, save cost and time. On the frozen sample:

- **`stepfun/step-5-preview` refuses it**: `400 Reasoning is mandatory for this
  endpoint and cannot be disabled` — the same refusal already recorded for
  `google/gemini-3.8-flash`. No run file exists; every page failed before any
  text was produced. The refusal itself is committed at
  `benchmarks/probes/2026-11-17-stepfun-reasoning-off-refusal.json` (nothing was
  billed).
- **`inclusionai/ling-3.0-flash-vl` accepts it and gets worse**: total
  completion tokens rose from 87,433 to 117,671, cost rose from $0.018089 to
  $0.023431, valid rows fell from 142 to 119, and p07 failed. That failure is
  the interesting part: the reply was an **HTTP 200 carrying
  `finish_reason: "length"` and empty content after 32,768 completion tokens**
  (the endpoint's output cap), billed $0.0060. The stage reports it as
  `OpenRouter OCR returned empty response` — see
  `benchmarks/probes/2026-11-17-ling-reasoning-off-length.json`.

So the lever did not reproduce: on our pages the cheap model spends the budget
with or without the field, and the field only changed the shape of the failure.
The pipeline keeps sending no `reasoning` field (the provider default), which is
what the committed runs did.

The app's vision door is already where this lesson landed: `vision()` in
`backend/src/lib/ai/index.ts` sends `thinkingLevel: null`, so a receipt scan does
not think before reading.

## 3. The engine probe: `mistral-ocr` reads the page, not the price tags

Method: each committed page is wrapped in a one-page A4 PDF whose image is the
committed bytes verbatim (JPEG as `DCTDecode`, PNG as `FlateDecode` with the
PNG predictor — no re-encode, no resize), then sent with
`plugins: [{ id: "file-parser", pdf: { engine: "mistral-ocr" } }]`. The reply
model only has to answer (`deepseek/deepseek-v4.1-flash`, `max_tokens: 5`); the
OCR text is the annotation. The transcript is scored against the validated rows
of the committed gemini baseline: does the printed grouped number (e.g. `9.900`)
appear as a standalone token, and what share of each product name's tokens
survive.

| Page | Store     | Transcript chars | Prices found / baseline rows | Names fully recovered |
| ---- | --------- | ---------------- | ---------------------------- | --------------------- |
| p01  | hypermart | 1471             | 0 / 10                       | 8 / 10                |
| p02  | hypermart | 908              | 0 / 24                       | 0 / 24                |
| p03  | hypermart | 2368             | 0 / 31                       | 7 / 31                |
| p04  | indomaret | 1439             | 4 / 13                       | 13 / 13               |
| p05  | indomaret | 1312             | 2 / 8                        | 7 / 8                 |
| p06  | superindo | 845              | 0 / 18                       | 5 / 18                |
| p07  | superindo | 1701             | 0 / 23                       | 1 / 23                |
| p08  | yogya     | 146              | 0 / 0                        | 0 / 0                 |
| p09  | yogya     | 1069             | 7 / 7                        | 6 / 7                 |
| p10  | yogya     | 237              | 0 / 6                        | 0 / 6                 |

Totals: **13 / 140 prices (9.3 %)**, $0.0222 for ten pages ($0.0022/page),
three pages carried any price at all.

What the transcripts show, page by page:

- **Designed promo grids lose their content.** p02 is a grid of product tiles
  the engine classified as images; the transcript is the header, eight
  `![img-N.jpeg]` placeholders and the fine print — no product, no price.
  OpenRouter forwards at most **8 images per PDF** to the downstream model and
  strips them entirely when that model does not take image input ([PDF inputs
  guide](https://openrouter.ai/docs/guides/overview/multimodal/pdfs)), so a grid
  of more than eight tiles can never be recovered through this route.
- **Price badges are not text blocks to the engine.** On p01, p03, p06 and p07
  the brand and pack description survive while every price is absent.
- **Garbled, plausible-looking text appears where a pack's text is read.** p07
  contains `HIT ANTI-HYDRAULIC ELECTRONIC REFILL BTL 50WL` and
  `HABTIC POWER PLUS OTRUS` — the production prompt's HARPIC/HIT rows in a
  mangled form. This is OpenRouter's "writes what text usually says" failure
  mode, from the engine rather than the reader.
- **Plain-text price rows work.** p09 prints `Rp 12.900` / `HARGA MEMBER
  Rp 11.900` as ordinary text and the engine returns 7/7 prices, in order. The
  engine is not bad at OCR; it is answering a different question (what does the
  layout's text say) than the one the pipeline asks (which price belongs to
  which product).
- **Layout is flattened.** p04 returns `BOX 23.700 Rp 16.900` on one line with
  the neighbouring product blocks below it, so the price↔product pairing is lost
  even where the numbers survive.

Verdict: the engine is ~9× cheaper per page than gemini and unusable for the
brochure stage — it would drop at least 90 % of published rows, and its cost
advantage is irrelevant next to that. A per-store split (use the engine only
where a store prints plain-text prices) would buy a few cents a night for a
second code path, a second failure mode and a second prompt; not worth it.

## 4. `finish_reason` — a real, cheap gap (now with evidence)

The post's step 1 raises `finish_reason=length` because reasoning tokens count
against `max_tokens`: a `200 OK` can carry a truncated transcript, and a
pipeline that does not check stores it.

The pipeline **parsed** the field (`groceries/scraper/src/util/openrouter.ts:297`
carries `finishReason` on `ChatResult`) and **no stage consumed it**. The probe
in §2 is that gap with a receipt attached: an `HTTP 200` with 32,768 completion
tokens, empty content, `finish_reason: "length"`, $0.0060 billed, and the stage
reported `OpenRouter OCR returned empty response`. The page failed closed — no
wrong rows are published — but the run could not tell a truncated reply from a
model that answered nothing, so the ladder could not treat them as anything but
a failed page.

**Fixed since this benchmark:** `createOcr` now checks the field before parsing
and raises its own `OcrError` naming the finish reason and the completion-token
count (`groceries/scraper/src/ocr/vision.ts`); usage is still metered first, so a
truncated call stays on the night's spend. The happy path is unchanged, and the
page still fails closed — what changed is that the failure is named where it
happens instead of surfacing as broken JSON or an "empty response".

Still open, deliberately:

- **An explicit `max_tokens`.** The pipeline sends none, so the ceiling is the
  provider's default rather than ours. Sending one changes every production wire
  body for a failure mode the new check already names; decide it separately.
- **The app's receipt path.** The adapters
  (`backend/src/lib/ai/adapters/openai.ts`) still map `usage` only, so the field
  is dropped there. That path already fails closed at `parseJsonResponse` and has
  a human review screen, so it is a smaller gap than the nightly OCR stage was.

## 5. Cross-check two models from different labs — the economically interesting one

The post's step 3 is the most transferable idea: two models from different labs
rarely make the same misread, so disagreement marks the values worth a second
look (34 of 35 wrong words flagged, 10 false alarms, $0.62 per 1,000 pages).

The pipeline has a verifier, but it answers _are these two listings the same
product?_ — it never re-reads the page. The measured price here makes a second
read cheap: `ling-3.0-flash-vl` at $0.0018/page is **+9 % on the OCR bill**
(`$0.0203 → $0.0221` per page) and it agreed on 99.2 % of paired prices, so the
flag rate would be low. A disagreement would not replace the OCR model (the
owner's one-model, fail-closed rule stands): it would mark the name/price pair
for the review path, exactly as a wrong brochure price is the failure this stage
must not publish. The blocking question is where a flag goes — today it would
have to ride the match-review queue, which is a contract and pipeline change,
not a one-line fix. Recorded as a follow-up, not shipped here.

## 6. What not to copy

- **`[?]` uncertainty markers.** The post measured them as ignored (four of
  seven models never emit one). Do not add one to the OCR prompt.
- **Spelling fidelity.** The post's models "corrected" a deliberate misspelling.
  The pipeline's validator does not check spelling and the matcher normalises
  it, so this failure mode has no lever here.
- **Cost per 1,000 pages.** Useful for comparing against OpenRouter's table;
  the pipeline's own metric (cost per 1,000 valid rows) is the one that matters,
  because a cheaper model that drops rows is not cheaper. On this sample that
  column is the one that ranks ling third, not first.

## 7. The gap the post exposes: agreement is not truth

Every comparison here — and every row of `benchmarks/report.md` — scores
models against each other or against the production validator, never against
what the brochure actually prints. OpenRouter's result that matters most is that
a vision model can invent a plausible value (a card ending 9027, invented wifi
credentials) and error rates do not show it. The bench's own caveat says the
same. The fix is a small **synthetic gold page set**: render a page from known
product rows (known names, prices, member prices, banners), degrade it like a
print scan, and measure absolute accuracy and fabrication instead of agreement.
That is the one structural addition this comparison argues for; it needs an
image renderer the repo does not have, so it is proposed as an issue rather than
smuggled into a benchmark PR.

## 8. How to reproduce

```bash
# 0 calls: verify the sample bytes and the committed runs
./scripts/bench.sh status

# the vision arms (10 calls each; OPEN_ROUTER_KEY exported by the caller)
./scripts/bench.sh run --task vision --model inclusionai/ling-3.0-flash-vl
./scripts/bench.sh run --task vision --model inclusionai/ling-3.0-flash-vl --reasoning off
./scripts/bench.sh run --task vision --model stepfun/step-5-preview

# the report, baseline pinned to the production models
./scripts/bench.sh report --baseline google/gemini-3.8-flash,google/gemini-embedding-001
```

The `stepfun/step-5-preview --reasoning off` arm has **no run file on purpose**:
every page was refused with HTTP 400 before a reply existed, and the bench
writes nothing when every page fails, so the refusal is committed as
`benchmarks/probes/2026-11-17-stepfun-reasoning-off-refusal.json` (§2). Do not
read the missing row as "reasoning off is as expensive as default".

The engine probe is a one-off (it is not a bench task): its committed evidence
file holds the exact request shape, every raw transcript, the per-page cost and
latency and the scoring rule, so the claim can be checked without a key. It was
run on 2026-11-17 against samples v1 with the reply model
`deepseek/deepseek-v4.1-flash`.

The three new vision runs record prompt `ocr-brochure-v2`; the committed
baseline runs predate the `memberPrice` addition (v1). That change adds a field
and its rules; it does not change how a name or a shelf price is read, so the
coverage and price columns remain comparable. Each run file records the prompt
it used.

The report refresh also picks up the `bblm_tier_pricing` reject reason that
shipped in #149 without a re-render — an unrelated column that was stale on
`main`, fixed here because `report` is derived and cannot be edited by hand.
