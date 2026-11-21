# Architecture — groceries scraper

This document describes the system at the architecture level: boundaries,
components, data flow, data shape, guarantees and design decisions. It
deliberately avoids file paths, function names, configuration keys and other
implementation detail. That detail lives in the code and its module comments;
a separate technical document would duplicate it and drift.

At a glance: a nightly or on-demand collector reads ten grocery sources, turns
brochures or structured catalogues into validated product rows, matches them to
one canonical catalogue, and publishes a single normalized snapshot to RumaQ.
This repository owns collection; RumaQ owns the product and contract; the host
repository owns runtime configuration.

## System context

```mermaid
flowchart TD
    sources[Retailer sources] --> pipeline[Groceries pipeline]
    openrouter[OpenRouter API<br/>vision, embeddings, verifier, decisions] --> pipeline
    host[Host configuration] -.-> pipeline
    pipeline --> rumaq[RumaQ app + ingest backend]
```

RumaQ is the public product: it owns the app, the ingest backend, the
published data model and the publish contract. This repository is private: it
owns collection, anti-scraping posture, per-store techniques, extraction and
matching. Host configuration is operator-managed in
[ahaqqu/vps](https://github.com/ahaqqu/vps) and is not part of this repository.

## Design principles

- **Private collection, public product.** Sensitive egress and per-store
  techniques stay here; RumaQ only receives normalized price observations.
- **Contract-first.** The publish schema is owned by RumaQ, vendored here at a
  pinned revision, and changed there before it changes here.
- **Per-store isolation.** One store's failure never blocks the other stores'
  publish. A store that needs an unavailable proxy is a visible, expected skip
  rather than a red run.
- **Accuracy over coverage.** Prefer rejecting an item, creating a new product
  entry, or flagging a pair for human review over publishing a guess.
- **Fail closed on degraded matching.** Embeddings are a hard dependency of
  matching. If the embedding model is unavailable or its quota is exhausted,
  the run aborts before publishing anything; exact-only matching is not a
  fallback. A failed night is retried from the staged items, while wrong
  published rows are hard to repair after the fact.
- **At-least-once delivery.** Extracted items are staged before publishing and
  replayed after a failure; the ingest side is idempotent, so replay cannot
  duplicate an observation.
- **Plain-first fetching.** Use the simplest fetch that works; escalate to a
  browser or a proxy only when the source requires it.
- **Separated responsibilities.** Host configuration, contract ownership and
  the public product stay in their own repositories.
- **Observable runs.** Every run leaves a durable outcome and a per-store
  report; failures are visible without reading logs first. A failed run records
  the stage that OWNS the failure and a stable reason (`missing_credential`,
  `embedding_quota`, `embedding_unavailable`, `store_failed`, `publish_failed`,
  or the generic message) in status.json. The stage is the failing stage, not
  the last one reached (issue #106): a store failure is recorded in the scrape
  loop, so a fetch timeout reports `scrape` even though match/publish ran over
  the staged data afterwards — the report carries the same value, and the
  `match`/`publish` blocks plus the timing spans still show that work. The run
  report carries a typed failure next to the
  exit code and stage (`failure.code` per store, `failures` at run level) and
  keeps the reason in its `error` text for humans. A blank OpenRouter
  credential fails before any fetch:
  `missing_credential` with `ai.credentials.ok: false` and no store state,
  which keeps a missing credential distinguishable from a model outage (a
  present-but-rejected key still fails later; only the deploy self-check
  proves acceptance). Deadline
  outcomes are first-class: a store cut off in its **fetch leg** by its budget
  is `fetch timed out` (issue #64: OCR is outside that budget, so a store that
  is merely busy reading many pages finishes; issue #104: upload time is
  outside it too, so a store busy settling evidence is not a broken fetch), a
  store skipped or interrupted by the run deadline is `deadline`, and
  status.json always carries the budgets plus
  `hitAt`/`skippedStores`/`interruptedStore`/`fetchTimedOutStores` — so a
  deadline skip and a broken fetch stay distinguishable.
  status.json also carries the effective AI config (`ai`) and a per-store
  `monitoring` block — pages, the full reject histogram, quality counters,
  audit health and the failure class — so the extraction-quality questions are
  answerable from one file. The configuration half stays pipeline-private; the
  metering (`ai.usage`, all five stages including the taxonomy classifier and
  the search-grounded research second pass, pipeline #177), the
  verifier prompt identity that produced the night's decisions
  (`ai.verifierPrompt`, pipeline #83) and the typed per-store failures ride the
  run report as well (issue #537).

## Components

- **Orchestrator** — sequences the stages, isolates stores, owns run state,
  timing and reporting.
- **Store plugins** — one per source; discover the current offers and extract
  the source's raw shape. Plugins do not reach into another store's logic.
- **Fetch ladder** — plain HTTPS, headless browser and per-store proxy tiers,
  with retries, timeouts, cookies and challenge verdicts.
- **Brochure extraction** — content-based novelty, vision extraction,
  validation, staging and page-image evidence.
- **Catalogue extraction** — structured product cards or category data; no
  image or OCR step.
- **Canonical index client** — fetches, validates and caches RumaQ's canonical
  product snapshot before matching; the only source of canonical identities.
- **Matcher** — resolves items against the canonical index first by normalized
  name and size (§6.4), then against the persistent local catalogue using
  deterministic checks, embeddings and an AI verifier for ambiguous pairs.
  Embeddings are required for any item the index did not resolve: quota
  exhaustion aborts the run before publish rather than degrading to exact-only.
- **Publisher** — builds and validates the contract payload, splits it into
  bounded chunks, publishes or dry-runs, retires staged data and posts the run
  report.
- **Triggers** — the nightly timer and the on-demand agent that pulls commands
  from RumaQ.
- **State and reporting** — per-store novelty, staged items, catalogue and
  caches, last-run status and review items.

## Data flow

1. **Trigger.** The nightly timer starts a full run; an on-demand request can
   target selected stores. Only one run executes at a time.
2. **Replay.** Items staged by a previous failed run are loaded when that
   store's publish phase runs, so paid-for work always reaches RumaQ (the
   ingest upsert makes the replay idempotent).
3. **Discover and fetch.** Each store plugin finds its current brochures,
   catalogue pages or posts. Assets are downloaded, filtered for size and
   deduplicated by content.
4. **Extract.** Brochure pages go to vision extraction; catalogue sources
   return structured rows directly; hybrid sources do both.
5. **Validate and stage.** Each item is validated, appended to the run's staged
   batch and accompanied by visual evidence: the brochure page image for
   brochure sources, the item's own cropped card screenshot for catalogue
   sources that render cards in a page. Catalogue crops are uploaded and
   released while their page is still the only one resident (see below), so
   staging carries only the object URLs.
6. **Index.** Before any store runs, the canonical product index is fetched
   from RumaQ, validated, and cached; every store's publish phase matches
   against this one frozen run-start snapshot. A missing or stale snapshot
   fails the run; it never falls back to the local catalogue.
7. **Match (per store).** As each store's scrape completes, its items — fresh
   and replayed — are resolved against the frozen index first, by normalized
   name and size (canonical and provisional products only; §6.4), then against
   the local catalogue for names the index does not own or leaves ambiguous
   (the catalogue and embedding cache are shared run-level state, checkpointed
   per phase). If the embedding quota is exhausted (or a 429 persists past the
   bounded retry), the run aborts before publishing anything further:
   already-published stores stand, the catalogue/embedding cache is left as
   the last checkpoint left it, and the staged items stay for the next run. A
   category pass follows every successful match: every item is classified
   (OpenRouter decisions, sealed-rules fallback) and its category proposal
   rides the payload. Names the pass flags (low confidence, a rules↔model
   disagreement) or cannot answer get ONE search-grounded research call each
   (pipeline #177, capped and breaker-bounded): at confidence ≥ 0.95 the
   researched answer publishes unflagged, below it the flag rides, and a
   failed pass leaves the first answer untouched.
8. **Publish (per store).** Each completed store's snapshot is validated,
   split into bounded chunks that each declare only the stores they use, and
   sent to RumaQ at that store's completion boundary — data lands minutes
   after its scrape, not after the whole run (issue #159). After every chunk
   succeeds, that store's staged items are retired; a store whose publish
   fails keeps them pending for the next run's replay and never blocks the
   other stores. Old page images are pruned once the loop is over.
9. **Report.** The run's outcome, per-store counters and timing are recorded
   for operators and the admin monitor.

## Data model

- **Canonical product.** RumaQ's identity for a product, with its canonical
  name, brand, size/unit, status, approved aliases and last-seen dates. The
  pipeline's `productKey` is `name--brand--unit` and the backend treats it as
  opaque and frozen across renames; an empty unit segment means the product is
  sizeless by identity and is never a sized match target, whatever its size
  fields or canonical name say (keyed-size authority, issue #116). The pipeline
  reads the product from the canonical index and never writes it; new products
  exist first as provisional backend products and become canonical by admin
  action.
- **Observation.** One price sighting: the source's raw name/brand/unit (never
  treated as canonical), store, selling price, original price when shown, promo
  text and period, unit and effective unit price, observed date, match method
  and confidence, and provenance (source page, brochure page image or the
  item's cropped card screenshot, OCR model). Category and taxonomy revision
  are proposals, not canonical values.
- **Brochure page.** A store's page image or rendered PDF page, addressed by
  content rather than by URL so an unchanged page is recognized.
- **Run state.** Per-store novelty history, staged batches, recent status,
  counters, timings and review items.
- **Category.** A product category and taxonomy revision from the run's
  classification pass (OpenRouter decisions with a sealed-rules fallback),
  published as a proposal and null when the name has no answer.

Published prices live in RumaQ's price store; brochure images live in RumaQ's
page archive. Identity and observation keys are stable, so a retried publish
updates rather than duplicates.

## Store model

| Store                | Source                                          | Extraction            | Access  | Constraint                                                                                            |
| -------------------- | ----------------------------------------------- | --------------------- | ------- | ----------------------------------------------------------------------------------------------------- |
| Superindo            | Weekly brochure pages                           | Vision                | Plain   | Baseline brochure source.                                                                             |
| Lotte Grosir         | Ordering-site server actions (harga-spesial)    | Structured            | Plain   | No OCR; encrypted Next-Action POSTs; Imperva possible. Source dead since 2026-11-19 (#198).           |
| Lotte Grosir Promosi | /promosi hub + per-edition orig.pdf text layers | Structured (PDF text) | Plain   | No OCR; superseded `lotte-grosir` (#204); biweekly editions, checkpoint-skipped.                      |
| Lotte Mart           | Weekly brochure pages                           | Vision                | Browser | Bot protection; residential egress may be required. Dormant by default — `LOTTE_SOURCE=site` revives. |
| Hypermart            | Weekly brochure pages                           | Vision                | Plain   | —                                                                                                     |
| Indomaret            | Weekly brochure PDFs                            | Vision                | Plain   | Pages are rendered from the PDF.                                                                      |
| Yogya                | Digital catalogue pages                         | Vision                | Browser | Bot protection; residential egress may be required.                                                   |
| Alfamart             | Promo product cards                             | Structured            | Browser | Client fingerprinting; residential egress may be required. Campaign windows ride the items.           |
| Astro                | Category pages                                  | Structured            | Plain   | No OCR.                                                                                               |
| Tip Top              | Promo product cards                             | Structured            | Plain   | No OCR; promo periods.                                                                                |
| Hari-Hari            | Official X posts + page scans                   | Hybrid                | Browser | One profile fetch per day; missed-window warnings.                                                    |

The vision path covers brochure page images and rendered PDF pages. The
structured path reads product cards or category data directly. The hybrid path
publishes text prices through the structured path and page scans through the
vision path.

Lotte's two registrations are switched by `LOTTE_SOURCE` (issue #25, default
`order`): the ordering site's wholesale catalog runs as `lotte-grosir` — a
plain-tier store whose items arrive through ENCRYPTED NEXT.JS SERVER ACTIONS
(page GET warms the incap cookies, the page chunk re-resolves the per-deploy
action id — and, when it carries no key, the shared api-client chunk the HTML
also references resolves the AES key — with pinned fallbacks, then one
`fetchAction` POST per 20-item page, the flight's AES blob decrypted per
page) — while `lotte-mart` is dormant: absent from the run's store list
entirely, revived by one env flip. Both carry `family: 'lotte'`; the fetch
ladder's plain tier can issue that typed server-action POST (`fetchAction`)
riding the same retries, cookie jar, proxy and challenge gates as every GET.

Issue #204 re-sources the grosir coverage: the order site is dead (the
domain 301s to corporate), and the live surface is the server-rendered
`/promosi` hub on www.lottemart.co.id. The new `lotte-grosir-promosi` store
enumerates the hub's grosir catalog cards over plain fetchHtml, downloads each
new edition's `orig.pdf` (bounded by maxPages and an edition checkpoint,
`store-state.json`), extracts the PDF's embedded TEXT LAYER with pdfjs-dist
(no OCR — exact digits), reconstructs the promo-card grid with the pure
coordinate binder (`util/lotte-catalog.ts`), and maps the bound cards onto
CatalogItem rows with typed rejects for the shapes the flat price contract
cannot express (HARGA MULAI, multi-buy, mixed-unit BELI ladders). The dead
`lotte-grosir` stays registered on the `LOTTE_SOURCE` switch untouched until
the owner decommissions it (#198 follow-up).

Catalogue sources that render cards in a browser page (Alfamart, Hari-Hari)
also capture each card as a bounded JPEG crop while the card is in the live
DOM, on the same navigation that reads the page. A crop is uploaded once
through the brochure endpoint under a deterministic per-item key
(`item-<hash of page and the item's capture key>.jpg` — the capture key is the
card's own identity, `/p/{slug}-{id}` or a status id, never the display name,
which repeats) and becomes that item's `brochureUrl`; a card that cannot be
captured keeps the campaign URL as its evidence. Catalogue sources with no
page to screenshot keep today's URL-only evidence.

An Alfamart card is priced from its own DOM scope only (issue #120): the first
ancestor carrying an `Rp` price is accepted only when every `/p/` product
inside it is the anchor's own product. A card that renders no price of its own
— out-of-area stock shows "Produk tidak tersedia di area Anda" — is skipped,
and the page's warning names the count and cause (out of area or unpriced, or
a price scope shared with another product), counted per distinct product, not
per anchor; the zero-card warning and the churn verdict name that cause too,
instead of blaming the card grammar. The parser never takes a shared row's
last price and first heading, which published a neighbour's name at a
plausible-looking price. A healthy 50-card campaign page still yields all 50
cards. Issue #142 hardens the same rule on the NAME side: the accepted
scope's first heading must render inside one of the product's own `/p/`
anchors, so a bare product link inside another product's priced tile is
rejected as ambiguous instead of publishing the neighbour's name, price and
crop identity under the anchor's href (the review-card misbind class).
Emission is one sighting per product key per scrape: equal-price duplicates
dedupe with a count, and a same-key price conflict — the grammar defect that
showed one product at two prices in a day — resolves deterministically to the
lowest price (the customer-facing promo), typed-warned and counted for the
run report; one crop identity never serves two product keys.

Each page's crops are uploaded right after that page's items are known and
before its items join the run, so only the object URLs flow on and the bytes
are released with the page. The plugin's page loop is the retention boundary:
a catalogue run's peak resident crop memory is one page's crops, not the whole
run's. The upload rides the pool and breaker described under delivery
guarantees, and a page whose uploads fail keeps today's campaign-URL evidence
— the price data is never at stake.

Capture is bounded three ways: at most 250 crops per page, at most 256 KB per
crop, and at most 120 s of wall clock per page. A page that hits a bound stops
cropping and warns once for the page, and its unreached items fall back to the
campaign URL — capture never fails a run or the page's price data. Before the
first crop the leg walks every card once and then waits — the walk 20 s at
most, the wait 3 s at most in total — for the cards' lazy product images to
finish loading, so a card is not screenshotted before its photo has painted.
Both are charged to the same 120 s, and the walk can never be all of it: a
page whose scrolling is slow loses the warm-up, never every crop.

## Fetch and access

- The first tier is plain HTTPS with realistic browser headers, a cookie jar,
  explicit timeouts and bounded retries.
- The second tier is a headless browser for pages that need JavaScript or a
  challenge to clear. Static assets may still use the plain tier.
- The third tier is a per-store proxy for IP-based blocks. It is
  operator-provided; credentials and tunnel details are not in this
  repository.
- Challenges are classified before parsing, so a block page is reported as an
  access problem rather than mistaken for a structural change.
- A persisting challenge is a `blocked` outcome in either proxy state: with no
  proxy configured the store is marked as needing one, and with a proxy
  configured the store is reported as blocked. Both stay green when the other
  stores published — the run report carries `failure.code: "blocked"` and
  `blocked: true` per store (issue #537, pipeline #75). A night where _every_
  store was blocked published nothing and reds instead: the blocks are still
  the typed fields, but the run is not reported as a success that produced no
  data.
- The VPS has no inbound ports. On-demand runs are pulled from RumaQ's command
  queue, and the nightly timer runs independently.

## Extraction and accuracy

- Brochure pages are deduplicated by content, not URL, so re-serving the same
  page under a new name does not cause re-extraction.
- Vision extraction returns a strict structured row shape. The prompt fixes
  the price rules: the discounted price wins when two prices are shown, prices
  are integer rupiah, and no discount math is applied.
- Rows with a missing or invalid name or price are rejected and counted. Units
  are cleaned, and impossible promo dates are dropped rather than published.
- Banner rows are not products. A conservative validation guard rejects the
  unambiguous shapes — an "All Variant"/"selected item" marker, a bare
  `beli N`/`diskon %`/`gratis` tile with no Rupiah price, and a repeated
  variant list — with reason `banner_like`, counted, never published. A real
  product name that merely contains a promo word still passes.
- Every model call (vision OCR, the match verifier and the embedding sweep)
  goes through OpenRouter, the single AI access point, and sends an explicit
  generation config: temperature 0 and a fixed seed (best-effort at the
  provider). The effective config — model, temperature, seed, prompt
  id/hash, response-schema flag, retries — is recorded in status.json's `ai`
  block, together with the decision wire that classified the run (OpenRouter's
  endpoint and the effective model), so a run is reproducible on paper even
  when the wire is not bit-for-bit repeatable. Prompts themselves are frozen until the live lab
  clears a change. That end-to-end evidence comes from `scripts/pipeline-lab.sh`
  (issue #161): one real pipeline run in a throwaway, forced-dry-run state dir
  with a guarded publish fetch, which imports `runPipeline` rather than copying
  stage logic.
- Catalogue sources skip OCR and feed the same validation path from structured
  data.
- Matching is layered: the canonical index resolves first on a size-inclusive
  key — normalized name plus the unit-normalized size tuple (RumaQ contract
  §6.4: 2 L == 2000 ml, ranges compare against `quantityMin`/`quantityMax`,
  and `packCount` is part of the identity). That tuple is one size identity
  across the index key, the published payload and the local gates' evidence
  (#144, #150): a multipack's gate evidence is its `(perPack, packCount)`
  tuple, never the flattened total. A size-stripped name resolves only
  when it is unique across the index and the item's size does not contradict
  the candidate at the gates' unit tolerance (range bounds are exact on the
  exact-size tier and tolerance-widened on the stripped tier); anything still
  ambiguous is dropped to the local matcher, and a size-mismatched candidate
  never resolves. The stripped tier also refuses **one-sided** evidence, the
  same identity rule the local gates apply: a sized item never resolves a
  candidate with no size evidence — a sizeless target is not a wildcard for
  every size, it is a different identity — so the item falls to the local
  matcher, which founds or matches its sized key (issue #116). The rule is
  deliberately asymmetric: a sizeless item may still resolve a unique **sized**
  target, which preserves stores whose size lives only in the name (Alfamart)
  because a single target is not a size family. It does not resolve a unique
  target whose canonical **name** carries a different raw size, though: the raw
  third-state guard below applies on this tier too, so the v22 sizeless-key row
  `…-220-s----` cannot capture a `400 s` listing at confidence 1.0 (issue
  #119). A raw-less sizeless item keeps resolving the unique target. The index
  also enforces the
  **keyed-size authority**: `productKey` ends with the keyed unit
  (`name--brand--unit`), so a product whose unit segment is empty is sizeless
  by identity and is never a sized target, even if a rename, a legacy backfill
  or a stray write puts a size in its columns or its canonical name. It is
  therefore kept out of the exact tier too, so a sized item cannot resolve the
  product through the index and publish under its sizeless key. The exact tier
  reads the `size_*` columns first and falls back to a size token in the
  canonical name for rows without them. The payload now carries the tuple (P3)
  and ingest writes it on creation or first sight (R1); a sized-key product
  still without one (not yet seen with a size since R1, or a range-only unit)
  produces no exact key, so its sized sightings fall to the local matcher —
  the owner-accepted coverage trade-off (#116 §10-A).
  Otherwise deterministic brand, size-evidence and name checks,
  then name similarity, then price plausibility. Size evidence comes from the
  canonical `parseUnit(unit, name)`: the structured unit **or** a size token in
  the name (Alfamart's cards carry `unit: null` and the size in the name);
  fractional sizes are no evidence. A size on one side only blocks an
  automatic match — it is not a wildcard — so a sizeless/stale entry cannot
  auto-match a sized item. Two sizeless listings remain matchable. Local
  entries are founded consistently with their key: an entry whose `productKey`
  has no unit segment stores no unit, so an index hit cannot leave a key/unit
  contradiction that a later sized item could match and publish under a
  sizeless key. A pre-existing entry from an older catalogue is not
  re-classified (population was 0 on the v22 cache); a catalogue rebuild or
  prune owns that seam. The 0.55–0.80 embedding band goes to the verifier only
  when the size evidence agrees (issue #135's RC2 scope: a pair the size tuple
  or the raw third state refuses is split at gate 4, before the verifier, so no
  verdict can attach it); a guard rejection emits no review
  record, so the split appears as a solo/new entry in the run report and the
  catalogue diff. The **third size state** (issue #119) is a size present in the
  listing but dropped or flattened by the canonical parser: `400 s` vs `220 s`
  are both "no evidence" (the `s` count is not in its table), and
  `Pack 24 x 330 ml` vs `Pack 24 x 600 ml` are both `24 pcs` (the pack count wins
  over the per-pack volume). A narrow raw detector in `match/raw-size.ts` reads
  those tokens — `N s` / `N sheets` / `N lembar`, `N butir` / `dus` / `sachet` /
  `renceng` / `karton` / `pack`, and the `N x M unit` pack shape — and the
  size-evidence check refuses the pair when **both** sides carry raw evidence
  that visibly disagrees (unit, pack count, or per-pack quantity beyond the
  gate tolerance), even though the canonical parse said "no evidence" or "same
  pcs". Gate 3 then does not match and gate 4 returns `no_match` in both its
  0.8+ branch and its verifier band; the item falls through to the local
  matcher, which founds or matches its own
  key, visible as a solo/new entry in the run report and the catalogue diff. The
  same both-sided guard runs on the canonical index's unique stripped-name tier,
  so the v22 sizeless-key rows whose names carry the size (`…-220-s----`,
  `…-24-x-600-ml----`) no longer resolve a different raw size at 1.0. One-sided
  raw evidence stays compatible — #117's one-sided refusal belongs to the
  canonical evidence, and a token only one side spells must not split a
  genuinely sizeless pair — and two sides with no raw size token stay
  compatible. Fraction notation (`1/2 dus`, `3/4 s`, `1/2 x 200 g`) is no
  evidence, the same rule as `parseUnit` and the index item guard, so a
  fraction never manufactures a refusal. The detector reads one token per side
  by precedence (explicit pack identity, then the unit field, then the name); a
  listing carrying two different raw counts is not intersected — documented in
  `raw-size.ts`. The detector never changes `unitQty` / `unitPrice`: `parseUnit`
  remains the canonical publisher. The publisher itself rebases `unitQty` once,
  at the payload seam (`src/publish/unit-total.ts`, C-3 of the 2026-11-18 OCR
  QA): an `X+Y` bonus pack publishes the parsed total ("70+5g" → 75 g) — read
  from the structured unit field when it carries one, from the name only when
  the field proves no mass/volume size (the canonical field-first, name-fallback
  precedence, so a clean field parse is never replaced by a name-borne token) —
  a counted karton publishes isi × per-pack, and a bulk-carton-priced row whose
  total cannot be parsed confidently publishes NO unit_qty (a missing unit
  price beats a corrupt one); the monitoring block carries the per-store audit
  of those decisions. On the committed 82-pair variant sample this
  moves the survivors from 8 to 5, refusing `Hansaplast … 100 s` vs `10 s`,
  `Alfamart Tisu Wajah 400 s` vs `220 s`, and `Crystalin … Pack 24 x 330 ml` vs
  `24 x 600 ml`; the mutation check in `size-sample.test.ts` pins the pre-#119
  8-survivor rule beside it. Only confident candidates match automatically.
- Embeddings are a hard dependency of the local matcher, not a best-effort
  fallback. A provider quota/insufficient-quota response, or a 429 that
  survives the bounded retry, aborts the run before the gate sweep and before
  any catalogue/embedding-cache write; a single 429 that succeeds on retry is
  absorbed normally and is not exhaustion. Items the canonical index resolved
  need no vector at all (and a run where every item resolved makes no
  embedding calls); the gate-4 config flag is an explicit capability, never a
  runtime failure path.
- The embedding cache (state dir `embeddings.json`) is a JSON header line
  (schema, model, dims, count, ids) plus one base64 `Float32` matrix, loaded
  into the typed array the matcher computes cosines over. Its working set is
  exactly `vectors × dims × 4` (45.8 MiB for the current 2,932 × 4,096 cache)
  and is bounded by `EMBEDDING_CACHE_MAX_MB` (default 256 MiB) below the box's
  1.5 GiB MemoryHigh: a cache over the limit fails the run at startup with
  `embedding_cache_too_large` before allocating, instead of inflating into the
  cgroup limit (issue #63). The cache identity is the model id plus the vector
  width, so another model's file is discarded, never merged; the header's
  `sha256` digest of the payload bytes is verified after decode, so a
  substituted or damaged blob is discarded exactly like any other corruption
  (never loaded as this cache's vectors); a pre-#63 decimal-JSON cache migrates
  in place on first load (atomic rewrite; a failed write leaves the old file
  usable), a stale temp file from an interrupted save is reaped on the next
  load, and a corrupt cache is discarded and re-embedded. See `docs/DEPLOY.md` for the format, the migration and the
  measured before/after memory.
- The category cache (state dir `category-cache.json`) is keyed by the
  **name hash plus the taxonomy version**, and `TAXO_VERSION` is all-or-nothing
  on purpose: a bump discards every entry, so the next run is one **cold
  pass** over every distinct name. Measured 2026-11-09 over the production
  catalogue: **1,500 distinct names × ~0.85 s serial ≈ 21 minutes** of the run
  (~$0.06 at the measured decision price). The pass is therefore bounded-
  concurrent — `CLASSIFY_CONCURRENCY`, default 4, clamped 1..8 — which turns
  that into **~5 minutes** with the same one-decision-per-name answers, the
  same `low_confidence`/`disagreement` flags, and the same cache bytes
  (answers are zipped back by first-seen index and the cache is serialized
  with sorted keys, so nothing depends on completion order). The breaker still
  counts the run's consecutive failures across workers, so a dead endpoint is
  bounded at `threshold + concurrency - 1` calls, not per worker.
  **Scoped/per-bucket invalidation is deliberately not implemented.** The
  decision wire sends all 49 bucket texts as ONE prompt and the rules head
  compares an answer against one answer, so any bucket's wording can change
  any name's answer: invalidating only the buckets whose text moved would keep
  stale answers that were decided against the previous prompt — a correctness
  guarantee traded for one 21-minute pass once per taxonomy edit. Pay the
  cold pass; do not scope it.
- `needs_review` index products are visible but not matchable. Provisional
  products are matchable and their results are flagged visibly in the run
  state and report until an admin makes them canonical. Approved aliases are
  consulted on every run; candidate aliases never reach the pipeline.
- Ambiguous pairs go to the OpenRouter verifier. A YES keeps the match; a NO starts a
  new product entry; an unavailable or inconclusive verifier leaves the pair
  flagged for human review rather than silently guessed.
- Before any attach or verifier call, the sweep's best candidate runs an
  **identity-gate battery** (2026-11-18 OCR QA QA-06/QA-10, #160) over the two
  names: pack format (a carton/box word on exactly one side — `btl` vs `karton
  isi 24`), form words (liquid vs powder, pouch vs refill), variant tokens
  (differing content words on both sides — Spicy Wings vs Nugget), a variant
  family name (`semua varian`) onto a specific variant, multi-product bundles
  vs a single canonical, origin codes (RRT vs RRC), a KNOWN cross-brand (brand
  fields and store names the pipeline has seen — an unknown token never gates),
  an item-side qualifier (Bimoli Special vs non-Special) and a size near-miss
  band (inside the OCR tolerance but ≥3% apart — 160 g vs 150 g). The rules are
  conservative by construction and calibrated on the committed embedding sample
  (0 fires over the 82-pair floor); a gated pair never auto-accepts — the item
  resolves onto its own key and the pair goes to review (reason
  `identity_gate`, with the rule on `gateRule`, status.json-only).
- **Determinism** (QA-10): the catalog's own `nameVariants` are the
  recent-resolution history. The same raw name resolving to a different entry
  than the one its history says it attached to (the Karaboga→MILA day flip) is
  a review item, not an auto-match: a sweep-path flip is refused and the
  sighting re-resolves onto the historical key, an index-path flip keeps the
  §6.2-authoritative resolution and flags only (reason `determinism`).
- **Provisional visibility** (F7): every sighting that resolved onto a
  provisional canonical-index product emits a review-queue record (reason
  `provisional`, status.json-only) and the run's monitoring block carries the
  population (count + a bounded sample) — counting alone left correct items
  stuck provisional invisible to monitor, catalog and publish.
- Review pairs freeze the flag-time entry evidence (issue #142's RC3 rider,
  RumaQ #697): `entryBrochureUrl` / `entrySourceUrl` / `entryObservedAt` ride
  the pair blob — the sighting the frozen entry price came from, held pairs
  frozen at hold time — so the review card renders what the flag saw instead
  of the entry's live-advanced state. The URL fields clamp at the contract's
  500 (a longer value would 400 the whole nightly report) and absence stays
  nullish: pre-rider pairs keep RumaQ's read-time live lookup.
- Unmatched confident items start new catalogue entries, so later items in the
  same run can match against them.
- An optional audit re-extracts a sample of fresh pages with a second model and
  records agreement. It counts what it spent: one transient retry per sample, a
  run-level sample budget re-derived per store from what is left (so one store's
  page list cannot consume the night's audit, and the last store in scope still
  gets its slot), and `audit { sampled, failed, diffs }` in status.json — a
  blind audit is visible instead of silent. A category pass uses OpenRouter's
  decisions API with a fixed-rule fallback; low-confidence answers and
  disagreements go to review.
- Vision and the verifier call Google's models through OpenRouter; embeddings
  call `qwen/qwen3-embedding-8b` (chosen by the committed benchmark, with the
  match cutoff re-derived from it). Every AI stage runs ONE model id: a
  retryable failure (429/5xx/timeout) is retried on that id with backoff, and
  no stage degrades to an older model. What a spent ladder does depends on the
  stage, because the stages differ in what a wrong answer costs: OCR fails the
  page, and with it the store and the run — the owner's fail-closed rule (a
  failed night is retried, wrong rows are harder to repair than a re-ingest);
  the verifier stops the sweep and leaves the remaining pairs flagged for
  review rather than guessing; the embedding sweep aborts the run before
  publish (above); and a decisions-provider outage falls back to sealed rules.
  `OCR_MODEL` / `OCR_VERIFIER_MODEL` / `EMBEDDING_MODEL` /
  `CATEGORY_RESEARCH_MODEL` are the deliberate
  overrides, and the post-deploy self-check validates the vision ids against
  the OpenRouter chat catalogue and `EMBEDDING_MODEL` against the embeddings
  catalogue. Provider spend is metered per stage
  (`ai.usage` in status.json) so a night's cost is visible without opening the
  provider dashboard. LLM output is always bounded by deterministic validation
  and review paths.

## Delivery and consistency

- Extracted items are staged before the novelty checkpoint that marks the page
  as processed, so a crash costs at most one re-extraction, never
  already-paid-for items.
- Staged items are replayed into the next run after a failure. They carry the
  original observation date, so replay preserves the historical snapshot.
- A crash between a state file's temp write and its rename costs one
  `<file>.tmp-<pid>-<ts>` inode, never a truncated file, and the next write of
  that SAME file sweeps the orphan (issue #91). The sweep is the writer's own:
  it looks only at its target's sibling temps, only at ones older than ten
  minutes, and never at one whose writer pid is still alive — a save in flight
  may be between its write and its rename. `pruneRunLogs` stays scoped to run
  logs and their handshake markers; nothing scans the state dir as a whole.
- The embedding cache's projected working set is checked at run start, before
  any fetch, so a cache that cannot fit the box fails the night in its first
  second (`embedding_cache_too_large`, exit 1) rather than OOM-killing a run
  after a full scrape. The steady-state relationship is working set (45.8 MiB
  today) ≪ MemoryHigh 1.5 GiB < MemoryMax 2 GiB.
- An embedding-quota abort publishes nothing further and leaves the
  catalogue and embedding cache at their last per-phase checkpoint: those
  checkpoints sit after each store's successful match phase, and the run
  report/status.json record the failure
  (`stage: match`, reason `embedding_quota`; the report carries
  `exitCode: 2` — a scoped run exits 2, while the nightly unit keeps its soft
  exit 0). The staged items
  replay on the next nightly or manual run from a clean matching state;
  re-ingest is the intended repair path, never a manual merge of rows produced
  without embeddings.
- The ingest contract is validated on the producer side before any network
  call; the receipt is validated before any of it is trusted.
- The canonical index snapshot is cached atomically and is usable only while
  both its fetch time and generation time are within 48 hours. A lower backend
  index version is a failed run, never a downgrade.
- The backend refuses a payload above its per-invocation 50-query budget
  (exactly 50 queries at 649 items on a cold reset, at 900 warm once sizes are
  stored, and at 647 warm when every item needs a size fill). The publisher
  splits a run into chunks of at most 400 items — 33 queries at the cold worst
  case — each declaring only the stores it uses, and merges the per-chunk
  receipts; any chunk failure fails the run.
- A live publish retires staged items only after every chunk succeeded. A
  dry-run never consumes staged items.
- A failed store keeps its staged items for the next run; healthy stores still
  publish their snapshot that same run. The run is marked failed only after
  the healthy stores' data has been published.
- Brochure page uploads are idempotent and retried; an upload failure leaves
  the item staged for replay. Catalogue item crops ride the same endpoint and
  idempotent key, are uploaded once per item while that page's material is the
  only one resident — before the item joins the run, so its bytes are released
  with the page — and a failed crop upload is a warning that falls back to the
  campaign URL — never a failed run. A page's crops upload through a bounded
  pool (6 PUTs in flight) and stay positionally aligned with their items
  whatever order the PUTs complete in; three consecutive failures — counted on
  completion, so any success resets it — trip the RUN's breaker (one per store
  run, never reset per page), which stops scheduling new crops. The bound is
  eight PUTs (the breaker plus the pool's in-flight PUTs), i.e. at most 32 HTTP
  requests for a retryable fault (each PUT carries the upload's own retry
  ladder) and eight for a fatal one — one page's worth, never one per item. A
  dry run uploads nothing, so it stages no object URL either: a catalogue item
  keeps the campaign page and a brochure page keeps the retailer's source
  deep-link, so a later live replay has no dangling reference. A line staged
  before this rule held still names an object its dry run never uploaded; it is
  indistinguishable on disk from a live line, so it is not migrated — it
  publishes that dead reference once, and the next successful publish retires
  it. Because a crop is a current observation's evidence, the backend's 365-day
  unreferenced-object grace keeps it; a review decided more than a year after
  its run may find the object gone.
- A catalogue store's captured crops are settled per page: the page's PUTs run
  while its items are the only ones resident, then the bytes are dropped and
  only the object URLs travel. The run's peak retained crop memory is one
  page's crops (≤ 250 × 256 KB), not `maxPages × 250 × 256 KB`; the per-page
  capture bounds limit the work, the page settle bounds the memory. An upload
  that fails (or is skipped by the breaker, or by a dry run) leaves the item
  on the campaign URL, so the released bytes are never needed again. A store
  that dies after its first page leaves those pages' already-uploaded objects
  unreferenced: a re-run re-PUTs the same deterministic keys, and the backend's
  365-day unreferenced-object grace is what reclaims whatever is never
  referenced. Because the settle happens inside the page's fetch leg, its PUT
  time is counted as upload time, not fetch time — and therefore not against
  the per-store fetch budget (issue #104).
- Page images are pruned after a retention window to bound disk use on the
  VPS.

## Deployment and operations

- The pipeline runs on a VPS as a systemd one-shot with a nightly timer. A
  long-running agent handles on-demand commands.
- A shared lock ensures the nightly run and an on-demand run never overlap. The
  holder writes its pid, start time and own deadline beside the lock, and the
  on-demand agent sweeps that sidecar (and, when it is missing, the lock's fd
  owner) on every poll: a live, young holder still blocks, while a holder past
  its lease (its deadline, extended once when fetching ends so the
  publish phase is not mistaken for a hang) is signalled and the lock retried. A colliding nightly skips only when the
  holder is genuinely alive and inside its lease.
- One store's **fetch leg** is bounded by `STORE_FETCH_TIMEOUT_MS` and the
  run's fetching phase by `RUN_DEADLINE_MS`; a store past its fetch budget is
  aborted (browser closed, fetch signalled) and recorded as `fetch timed out`,
  and once the run deadline is reached the remaining stores are recorded as
  `deadline` skips while matching and publishing still run over what is
  staged. The per-store budget measures **accounted fetch work**
  (`timing.fetchMs`), not raw wall clock: OCR and upload are deliberately
  outside it (issue #64 — OCR time scales with page count, so a busy store is
  not a hung one; issue #104 — the per-page evidence PUTs a catalogue store
  performs inside its fetch leg are uploadMs, and summing them into the fetch
  budget killed a store that was still fetching). Both are bounded by their
  own per-call timeouts plus the run deadline, and crossing 80 % of the fetch
  budget emits a once-per-store log line + report warning before the wire
  (issue #104). The ordering is per-store fetch (15 min) < run deadline
  (90 min) < the unit's systemd `TimeoutStartSec` (150 min, host
  configuration); the run deadline stays the outer bound, so the raised
  per-store value cannot extend a night. A partial publish is deliberately
  better than a silent zero.
- A run is a detached process with its own log file that reports its own
  terminal state, so an agent restart (a deploy, a config apply) no longer
  leaves a stuck row: the agent supervises and backstops, it does not own the
  run's lifetime. Because the Worker refuses events for a terminal command,
  the two reporters use a handshake (`<log>.end` from the run, `<log>.draining`
  and `<log>.drained` from the agent), and that wait is a **stall bound, not a
  wall clock** (issue #90): the agent renews its heartbeat while it drains, so
  how long a working agent takes is not what the timeout measures. An absolute
  cap (issue #102, `DRAIN_MAX_WAIT_MS` = 120 s; its doc-comment holds the
  sizing) bounds a drain that keeps beating but never acks, with a typed
  `tail abandoned` warning in the run log.
  On every path it guarantees the terminal state, in order and exactly once:
  the run stops writing before any finish, the events a row records precede
  that finish, and a repeat finish is a no-op. An alive agent keeps the whole
  tail through a stalled POST (production's `postTimeoutMs` is 30 s) while its
  events flush completes and it acks — the ack requires both a clean flush and
  an accepted finish, so a failed flush withholds it. When the heartbeat goes
  quiet — a dead or wedged agent — the run reports itself after one quiet
  window (15 s, 5 s on a signal, whose wait does not renew), and on any
  fallback it posts the last ≤100 lines of its own log before its finish
  (issue #105), numbered by log line so the Worker's `(command_id, seq)` upsert
  dedupes whatever the agent already sent. Events are ordered by `seq` — the
  only ordering key — and a line's timestamp never moves backwards relative to
  the newest ISO prefix already seen (issue #106): a buffered line whose prefix
  predates its predecessor's is clamped forward, only the line's own prefix may
  raise that floor (so the run's finish clock cannot pin the tail), and a zone
  offset is ordered by its real instant. Only unposted lines older than that
  window remain in the file and journal, unmarked. Not fixed here: without
  `KillMode=process` on the agent unit (host configuration in
  [ahaqqu/vps](https://github.com/ahaqqu/vps)) the run still dies with the
  cgroup, and a run that crashes on its own still dies with its work. See
  `docs/DEPLOY.md`.
- The deployable artifact contains the CLI, the agent and the browser runtime.
  It is built, verified, uploaded and swapped as one unit.
- A deploy proves the new tree runs before it is considered successful and is
  gated by a shared host check. The browser runtime cache survives deploys.
- Host configuration — units, timer, proxy credentials, the root-only secrets
  file and the deploy identity — lives in the operator's host configuration
  repository, not here.
- CI gates style, tests, artifact invariants, dependency audit and contract
  sync. Main-branch pushes that touch the pipeline's world deploy to the VPS.
- The publish contract is synced deliberately at a pinned revision; the gate
  compares the whole vendored tree (schemas and shared fixtures) with the
  pinned source, and drift from RumaQ is reported rather than silently picked
  up.
- The canonical index is cached in the state directory
  (`canonical-index.json`). Approved aliases are always consulted (no
  operator gate); an alias never overrides a canonical name.

## Security and privacy

- This repository is private because anti-scraping posture, per-store
  techniques and egress details are operationally and commercially sensitive.
- RumaQ receives only the normalized publish payload; it does not need store
  credentials, proxy details or raw source pages beyond the brochure evidence
  it serves.
- The VPS has no inbound ports; on-demand commands are pulled over an
  authenticated internal channel.
- Secrets live only in the operator-owned host environment. They are not baked
  into the artifact or written by repository scripts.
- The data is public retailer pricing; there is no user PII. Source choices
  with platform-terms caveats are explicitly owner-approved.

## Constraints and non-goals

- This is not a general-purpose crawler. Each store plugin is source-specific.
- It is not real-time; freshness is nightly or on-demand.
- It does not own the public app, the ingest backend or the publish contract.
- It does not own host units, timers, environment files or proxy tunnels.
- Per-store access failures are expected in an anti-bot arms race; they are
  surfaced, not hidden. Coverage is deliberately bounded by page budgets and
  accuracy checks.
- Historical issue-by-issue implementation notes are not architecture; they
  belong in code comments and GitHub issues.

## Change boundaries

- **New pipeline or store:** follow the repository agent instructions; keep to
  the domain folder, add the test project and, if deployed, a deploy script.
  Never reach into another pipeline's folder.
- **Contract change:** change the contract in RumaQ first, then sync the
  vendored revision here. Never edit the vendored contract directly.
- **Host change:** change units, timers, environment paths or sudoers in the
  host configuration repository. Never edit the box directly.
- **Architecture doc:** update this file only when a component, boundary,
  guarantee or store category changes. Implementation detail belongs in the
  code and its comments.

## Related documents

- [README](../README.md) — high-level run and store summary.
- [DEPLOY](DEPLOY.md) — operator deploy and verification runbook.
- [TESTING](TESTING.md) — test entrypoints and temp-dir hygiene (issue #70).
- [RumaQ](https://github.com/ahaqqu/RumaQ) — public app, ingest backend and
  contract source.
- [ahaqqu/vps](https://github.com/ahaqqu/vps) — host configuration and
  operator-owned runtime files.
