# audit.md — adversarial audit guide for RumaQ-pipeline

Read this before auditing. It is **instructions only**: it contains no findings, no verdicts and no
results about the current pipeline. Your job is to produce those, with evidence, in a report.

The audit question is one sentence: **does this pipeline publish accurate data, fast enough, at a
cost that still makes sense — and if not, exactly which process is wrong, ineffective, improvable or
missing?**

## 0. Non-negotiable rules

- **Never publish.** Audit runs must not POST to RumaQ, PUT to R2, or retire/reset production
  state. Use the lab (`scripts/pipeline-lab.sh`, issue #161) or fixtures. A run that can publish is
  not an audit run.
- **Production is read-only.** You may read VPS state (`/var/lib/rumaq-scraper`), D1
  (`price_observations` and friends), journals, and R2 evidence via read-only access. Do not edit
  `/var/lib/rumaq-scraper`, do not run `scripts/deploy.sh`, do not trigger the live agent, do not
  restart units.
- **Never read or print `.env` files or secrets.** Do not echo `OPEN_ROUTER_KEY`. If no key is
  exported, run `--dry-run` (no network, no writes) and the fake-client lab tests for execution
  semantics; do not borrow a production key or call the live agent.
- **One issue owns the OCR QA.** `ahaqqu/RumaQ-pipeline#160` belongs to another manager. Do not
  close it, do not reassign it, do not move its board status.
- **No product code in the audit unit.** Findings become issues/PRs; the audit report itself is a
  docs-only PR.
- **The lab must be the same pipeline.** If you cannot trace a lab stage to the same exported
  function the production entrypoint calls, the measurement is invalid. Do not accept a copied
  orchestrator.
- **State your evidence class** for every number: live data / production artifact / lab run /
  stub / static code. Never present a stub result as a live measurement.

## 1. What "accurate, fast, cheap" must mean

Define your metrics before measuring. At minimum:

### Accurate

- **Field accuracy:** share of published observations whose name, brand, unit/size, price,
  member price, original price, promo label/type, validity period, category, match identity and
  evidence URL match the source.
- **Coverage / recall:** share of priced source tiles that produced a published observation; count
  silent drops, not only rejects. Cover every configured store: brochure, catalogue, and dormant /
  no-data stores; a zero-row store is a finding about discovery or the store's source, not a pass.
- **Identity accuracy:** share of observations linked to the correct canonical product (and the
  share left provisional/review), including size, pack count, form (liquid/powder/carton/refill),
  variant and store brand.
- **Contract fidelity:** fields the producer sends, the backend accepts, and the database actually
  persists — all three, not just the schema.
- **Idempotency/replay:** a failed publish replay must not duplicate, lose, or re-date an
  observation.

A useful accuracy report states sample size, selection rule, store/page coverage, and confidence.
"Looks correct" is not evidence.

### Fast

- Wall time of the full run, **time-to-publish** (first data visible vs run end), and per-stage
  wall time (`status.timing` / the lab artifact).
- Per-store wall time, per-page OCR time, per-chunk publish time, retry/backoff time (`sleepMs`),
  and the critical path (which stage actually gates the night).
- Cold vs warm behaviour: first sighting vs unchanged-page night vs replay night.
- Distinguish CPU/JS time, network time, provider latency, rate-limit waits, and lock/queue waits.

### Cheap

- Cost per run, per published item, per 1,000 items, per store, and **per successful publish**.
- Cost by stage (OCR, verifier, decision, embedding), including retries, shadow audits,
  classification of already-cached names, and work paid for but discarded (failed publish,
  rejected rows, unpersisted fields).
- The cost of failure: a night that pays for OCR + match + classify and then fails to publish.
- The cost of the next night's replay: what is re-paid when the previous run failed.
- Any hard caps/quotas and what happens when they are hit (fail-closed vs degrade).

Do not accept "cheap" without unit economics, and do not accept "fast" without a baseline.

## 2. System map to audit

Read the code, not only the docs. Entry points and truth sources:

- `groceries/scraper/src/main.ts` — CLI entry, lock, reporter, exit codes.
- `groceries/scraper/src/pipeline.ts` — `runPipeline`; store loop, match, taxonomy, publish,
  status.
- `groceries/scraper/src/agent.ts` — on-demand command agent (queue, kill timer, drain).
- `groceries/scraper/src/args.ts`, `config.ts`, `deadlines.ts` — surfaces and budgets.
- `ocr/` (vision, parse, generation, audit, verify), `match/` (gates, matcher, index-match,
  normalize, promo, catalog-store, embedding), `categorize/`, `publish/` (payload, client,
  outbox, canonical-index, brochures, runs), `fetch/`, `stores/`.
- `contract/src/index.ts` — the shared publish schema; `CONTRACT_SOURCE_SHA` pins the vendored copy.
- `docs/ARCHITECTURE.md`, `docs/DEPLOY.md`, `docs/AI-PROMPT-REVIEW.md`, `docs/OCR-PROMPT.md`,
  `docs/OPTIONAL` benchmarks — claims to verify, never truth.
- Production truth: D1 `price_observations`/`price_products`/`price_sources`/`price_runs`,
  `/var/lib/rumaq-scraper/status.json`, `rejected-items.log`, `run.lock*`, store state/outbox,
  journald, R2 evidence.
- Existing audits: `docs/audit/**`. Build on them; do not re-report a known/fixed issue as new.

## 3. The lab is the only sanctioned run surface

`scripts/pipeline-lab.sh` (implemented under issue #161) runs the real `runPipeline` in a fresh
state directory, forced dry-run, with guards against ingest POSTs and R2 PUTs. It writes
`run.json`, `payload.json`, `run.log` and `summary.md`.

```bash
# 0 calls, no key: resolve the plan, state dir, seed files and effective config
./scripts/pipeline-lab.sh run --dry-run --stores=tip-top --seed-from <state-snapshot>

# bounded real run (needs an exported OPEN_ROUTER_KEY), no publish
./scripts/pipeline-lab.sh run --stores=superindo --seed-from <state-snapshot> --max-calls=80

# candidate OCR prompt, end to end on the same seed
./scripts/pipeline-lab.sh run --stores=superindo --seed-from <state-snapshot> \
  --prompt-file=candidate-prompt.md --max-calls=80

# re-render a saved run without touching the network
./scripts/pipeline-lab.sh inspect .pipeline-lab/<run-id>
```

Rules for using it:

- `--seed-from` copies only the global match caches (catalog, canonical index, embeddings,
  category cache). Never point it at a directory that could be written back; the lab copies.
- `--dry-run` must make **zero** network calls and read no key. If it does not, that is a finding.
- A candidate-prompt run must not inherit the production `RUMAQ_OCR_AUDIT` gate: the lab forces it
  off so a shadow sample cannot spend the cap or publish a shipped-prompt-vs-candidate diff. If it
  does not, that is a lab finding.
- After every lab run, inspect `run.json.isolation`: `dryRun: true`, `publishMode: "dry-run"`,
  `mutatingCalls: 0`. A single PUT/POST is a failed audit run and a lab defect.
- Try a symlinked `--out` whose `state` does not exist yet, pointing at a production-looking state
  dir; the path fence must refuse it. A pass is a High lab-safety defect.
- Compare a lab run to the production run of the same commit/stores; a lab that diverges from
  production is a finding about the lab, not a result.
- For prompt A/B work, use `scripts/ocr-lab.sh` (stage-level, stored pages, scored) for the
  controlled comparison and the pipeline lab for the end-to-end check of the chosen prompt.
  Do not claim a prompt is better from two E2E runs on different live pages.

## 4. Audit method

1. **Baseline.** Collect the last N nightly runs (journal + `price_runs` + `status.json`): duration,
   per-stage time, items, rejects, match mix, cost, exit stage, publish outcome. State N and the
   date window. List every configured store and its page/item counts; include dormant and no-data
   stores, and keep brochure (OCR) and catalogue (structured) paths separate.
2. **Independent correctness oracle.** For brochure stores, read the source page images yourself
   and compare every field; do not use the pipeline's own OCR text as the oracle. For catalogue
   stores, fetch the source page and compare the recorded row. For a sample, state the selection
   rule (latest pages, ≥10 items, store coverage, random or exhaustive).
3. **Accounting.** Recompute cost and time from the run artifact, not from the README. Check that
   `usage.costMissing` is zero; if not, cost is understated. Check that `sleepMs` is not counted
   twice as work time.
4. **Path review.** For each stage, look for the failure modes in §5. Prefer a reproducible probe
   (pure function, SQL query, lab run) over an opinion.
5. **Adversarial hypotheses.** Write 5–10 falsifiable hypotheses before you look for confirmation.
   Examples: "a year-less promo date loses the period", "a carton price can be attributed to a
   single pack", "the member price can become the shelf price", "a failed last chunk wastes the
   whole run", "a dense page silently drops variants", "the match cutoff allows a cross-brand
   link". Try to disprove each; report only what survives.
6. **Verify twice.** Reproduce each finding with a second method or a second sample. A single
   screenshot is a lead, not a finding.
7. **Quantify impact.** For each finding: how many rows/items affected, how often per week, how
   much money/time wasted, what user-visible consequence. If you cannot quantify, say so and give a
   bound.
8. **Prioritise.** Data errors that reach a buyer outrank cost/speed. A process that is merely
   inelegant is not a finding unless it produces a measurable loss or blocks verification.

## 5. Per-stage checklist

### Trigger / lock / agent

- One run at a time; flock, stale lock, sidecar, hard stop, drain, first-terminal-writer.
- Can a queued run be killed before it starts? Can a published run be recorded failed?
- Does a scoped run report the real exit code, while the nightly soft-exits?
- Does `--stores` validate and scope both the work list and the status map?
- Does the on-demand agent's timeout cover queue + fetch + match + publish, or only spawn→kill?

### Discover / fetch

- Freshness/novelty: MD5/size/dimension gates; are unchanged pages skipped without re-downloading?
- Per-store budgets (`STORE_FETCH_TIMEOUT_MS`, `RUN_DEADLINE_MS`); what is excluded (OCR/upload)?
- Challenge/browser tier: how often is a store blocked, and is the failure visible?
- Parallelism: are stores serial? Which stage could overlap safely with quota/CPU limits?
- Retry/backoff and proxy behaviour; count wasted fetches.

### OCR / extraction

- Prompt/version/hash; generation config (temperature/seed/schema) recorded and actually sent.
- Model pin, retry ladder, truncation/empty reply, quota classification, fail-closed.
- Tile recall on dense grids; multi-variant siblings; multi-item packs; price-less tiles.
- Name/size OCR errors; printed-unit vs count; carton/box/pack.
- Shelf vs member/app/HiCard price; one-day vs campaign price; strikethrough price.
- Period: year-less dates, date+price in one string, page-level fallback, impossible dates.
- Reject accounting: are skipped tiles counted, sampled, and visible in status/monitor?

### Match / identity

- Gates: name, brand, size identity (per-pack vs total, pack count), form, variant, origin, store
  brand, price ratio; which gate is authoritative and which is skipped.
- Embedding cutoff: is one score doing too much work? Are provisional matches reviewed?
- Index/alias/provisional/local-catalog order; ambiguity handling; cross-store links.
- Verifier: pairs, calls, cost, agreement, saturation, budget/breaker; what a NO does.
- Review queue: are flagged pairs actually reviewed? Are low-confidence decisions surfaced?
- Idempotency: can a replay create a duplicate or re-link an observation?

### Category / taxonomy

- Decision model, cache key, hit rate, fallback to rules, low-confidence/disagreement handling.
- Cost per 1,000 classifications; are cached names re-asked? Does a taxonomy version change
  invalidate the cache? Is the category proposal persisted and used?
- Does classification block publish? Should it?

### Payload / publish

- Contract validation before the wire; chunk size vs Worker query budget; per-chunk store scope.
- Partial failure semantics: what is published, what is staged, what is retried, what is
  duplicated; is publish incremental or one end-of-run snapshot?
- Retry policy per endpoint; idempotency keys; receipt coverage; canonical-index version.
- Dry-run: writes payload only, skips PUT/POST, does not consume outbox, does not stage dead URLs.
- `originalPrice` and any other accepted-but-unpersisted field: prove persistence end to end.
- Observation date vs scrape date vs replay date; what a consumer sees the next morning.

### Report / monitor / state

- `status.json` on success and failure: stage, failure code, per-store counters, pages OCR'd vs
  found, tiles visible vs extracted, rejects, timing, usage, models, prompt hash, and **per-store
  calls/tokens/cost** (run-level-only cost cannot answer which store/page to optimize).
- Run report to `price_runs`: is the terminal outcome first-writer-wins? Does a dry-run post?
- Logs: are failures actionable? Is sensitive data excluded?
- State: outbox/novelty/embeddings/catalog/index/category caches; atomic writes; size growth;
  cache invalidation; stale-lock recovery; retention/pruning.
- Alerts/freshness: would a silent zero-item store, a 12% wrong-match rate, a cost spike, or a
  three-night publish failure page a human?

### Contract / cross-repo

- Producer schema vs backend ingest vs DB column vs public API: same field, same meaning, same
  unit. List every field that is lost, truncated, defaulted or reinterpreted.
- Worker-first deploy ordering; strict objects; optional/additive fields; null vs absent.
- Taxonomy seal and owner approval boundaries.

## 6. Adversarial techniques that work here

- **Cross-check two sources.** D1 vs `status.json` vs journal vs the source image. If two disagree,
  the disagreement is the finding.
- **Hunt the exception classes, not the average.** Cross-store brand link, size mismatch, carton
  price, multi-variant name, one-day price, implausible period year, member price as shelf price, bundle as
  single product, unpersisted field, last-chunk failure, quota failure after OCR spend.
- **Count what is missing.** A 21/26 page passes every schema check. Count printed price strings
  and compare to rows; check `itemsRejected` is not zero-by-construction.
- **Cap exhaustion.** A `--max-calls` cap that runs out in classification may fall back to rules and
  still exit 0; verify the artifact makes the incomplete classification obvious rather than
  presenting it as a clean success.
- **Try to make the lab lie.** Point it at production state, reuse an out dir, pass a bad prompt,
  kill it mid-run, inspect whether it can publish or leave a lock. A lab defect is a finding.
- **Check the measurement.** Is timing wall clock? Does a stage include sleeps? Is cost missing for
  some calls? Does a retry get counted once or twice?
- **Check the claim.** Every README/doc statement about accuracy, speed, cost or safety should have
  a test, a measurement or a code path that enforces it. If not, say what is unproven.
- **Look for the second-order cost.** A failed night is paid twice; a wrong match corrupts a
  product page; a missed tile is invisible; an implausible period hides a live promo.
- **Time-box exploration.** If a source is JS-rendered/unverifiable, mark it unverifiable and move
  on; do not guess.

## 7. Evidence and finding format

Every finding needs:

```
ID:            e.g. A-03 (accuracy), P-02 (performance), C-01 (cost), X-01 (process)
Title:         one line, concrete
Severity:      S1 wrong price/identity a buyer acts on; S2 metadata/identity misrepresentation;
               S3 silent loss/recall/observability; C cost; P speed
Area:          stage + file/feature
Evidence:      exact SQL / command / lab run id / file:line / image filename; sample size;
               live-vs-stub; timestamp
Observed:      the value/behaviour, quoted
Expected:      what the source/contract/spec says
Root cause:    the code path or missing check that allows it (not "the model")
Impact:        rows affected, frequency, user-visible effect, $/time wasted; bound if unsure
Recommendation: the smallest change that removes the class, not just the instance
Effort/Risk:   small/medium/large; what could regress
Verification:  the test/query/lab run that proves the fix
```

Rules:

- Cite `file:line` for code claims, exact SQL for data claims, run ids/paths for measurements.
- Quote the source image filename and the row id for per-item findings.
- Separate observed facts from inference; label inference.
- If a finding depends on a sample, state how the sample was chosen and its size; do not generalise
  beyond it without a bound.
- Do not report a finding you cannot reproduce or bound.
- Do not duplicate the 2026-11-15 architecture audit's known items; reference them if still open.

## 8. Report structure

`docs/audit/pipeline-audit-<YYYY-MM-DD>.md`:

1. **Scope, commit, date, evidence classes, sample sizes.**
2. **Baseline table:** last N runs — duration, stage times, items, rejects, match mix, cost,
   outcome.
3. **Verdict per dimension:** accurate / fast / cheap — each with the numbers that justify it and
   the confidence.
4. **Findings**, ordered by severity, using the format above.
5. **Unit economics:** cost per run / per 1k items / per successful publish; time-to-publish.
6. **What is working** (short; prevents an all-negative report from being useless).
7. **Unknowns / blocked checks** (e.g. no live key, JS-rendered source, admin-only surface).
8. **Prioritised recommendations** with expected impact and effort.
9. **Reproduction appendix:** queries, commands, lab run ids.

Open a docs-only PR. Do not merge code. Do not close #160. If the owner asked for an unmerged
report, keep it open and say so in the PR body.

## 9. Anti-patterns (reject these in your own work)

- "Fast" or "cheap" without a number, a baseline, or a unit.
- Recommending a cheaper/smaller model without measured agreement and measured cost.
- Recommending parallelism without quota, CPU, memory and rate-limit analysis.
- Treating `status.json`/README as truth instead of checking the database/source.
- Reporting a single screenshot as a systemic finding, or a sample as the population.
- Re-reporting a fixed issue, or a doc-only correction, as a new accuracy defect.
- Blaming "the model" without naming the prompt/parse/validation/matching path that let it through.
- Auditing only the happy path; the money is in failures, replay, dense pages and boundaries.
- Editing production, publishing, or using a real key without explicit permission.
- Producing a report with no reproducible commands.

## 10. Final self-check

Before you submit:

- [ ] Every finding has an ID, severity, evidence, root cause, impact, recommendation, verification.
- [ ] Every number has a source and a date; live vs stub is labelled.
- [ ] Sample sizes and selection rules are stated; store coverage is complete or the gap is named.
- [ ] At least one finding was falsified and dropped (you looked for disconfirmation).
- [ ] The lab isolation was checked (`mutatingCalls: 0`, `publishMode: dry-run`).
- [ ] No production state, secret, issue #160 status, or product code was changed.
- [ ] The report distinguishes accuracy, speed and cost; no trade-off is hidden.
- [ ] The recommendations are prioritised and each names its expected impact.
- [ ] The report contains no claims you cannot reproduce.
