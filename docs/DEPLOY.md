# DEPLOY — groceries scraper deploy + operator runbook

The deploy contract is byte-identical to RumaQ's pre-split one (ahaqqu/vps
`rumaq/manifest` + `rumaq/deploy.conf`): the box does not know which repo built
the artifact. Host configuration — units, timer, sudoers, the root-only env
file — lives in [ahaqqu/vps](https://github.com/ahaqqu/vps) `rumaq/` and is
installed by that repo's root applier. This repo writes no unit, env, timer,
nginx or sudoers file.

## Entry point

```sh
./scripts/deploy.sh groceries vps --dry-run   # build + verify the artifact, no upload
./scripts/deploy.sh groceries vps             # ship (self-check + doctor gated)
```

Underlying script: `scripts/deploy/groceries-vps.sh` (ported from RumaQ
`scripts/deploy/vps.sh`). Four stages, first failure aborts:

1. **build** — `bun build groceries/scraper/src/main.ts` (playwright-core
   external) → `dist/index.js` (CLI), `dist/agent.js` (Scrape Now agent), plus
   the real `node_modules/playwright-core/` package (copied `-L`, never a
   symlink; falls back to the workspace-root copy if bun hoists it) and
   pdfjs-dist's worker as `dist/pdf.worker.min.mjs` (also copied `-L`).
   pdfjs-dist stays a devDependency, but its worker must sit beside the
   bundles: pdfjs's Node fake-worker setup imports
   `GlobalWorkerOptions.workerSrc`, defaulted to the relative
   `./pdf.worker.mjs`, which inside the single-file bundle resolves against
   `dist/index.js` itself — without the shipped asset every catalog edition's
   extraction dies with `Setting up fake worker failed: Cannot find module
   './pdf.worker.mjs'` (the 2026-11-22 first lotte night, #209 follow-up;
   `groceries/scraper/src/util/pdf-text.ts` points the loader at the shipped
   worker when it sits beside the bundle). After the copies, a smoke bundle
   of the PDF-text extraction path
   (`groceries/scraper/scripts/smoke-pdf-extract.ts`, built with the CLI
   bundle's exact flags) runs against a generated PDF beside the stage's own
   worker and must bind rows from the extracted tokens — a deploy whose
   bundle cannot extract fails here, not at 06:00 WIB. The build
   bakes its source commit into the bundle (`git rev-parse --short=12 HEAD`,
   `-dirty`-suffixed on an uncommitted tree) via `--define`; every run's first
   log line announces it (`[pipeline] commit <sha>`) — issue #8's stale/wrong-
   repo deploy is thereby visible in the nightly's own output, and `unknown`
   in production means the bundle is not a stamped build of this repo.
2. **package** — tar the stage's contents at the archive root;
   `scripts/deploy/artifact.sh` verifies locally: required entries
   (`./dist/index.js`, `./dist/agent.js`, `./dist/pdf.worker.min.mjs`,
   `./node_modules/playwright-core/package.json`), regular files/dirs only, no
   `browsers/`, within `rumaq/deploy.conf`'s caps (512 MiB compressed, 1 GiB
   unpacked), mode 0644.
3. **ship** — upload to `${RUMAQ_VPS_USER:-rumaq-deploy}@${RUMAQ_VPS_HOST}:/srv/vps-incoming/rumaq.tar.gz`,
   then `ssh … "sudo -n /usr/local/sbin/vps-deploy rumaq"`. The helper verifies
   the artifact again as root, stages `/srv/rumaq-scraper.vps-staging`, swaps
   `/srv/rumaq-scraper`, preserves `browsers/`, restarts
   `rumaq-scraper-agent.service`, and health-checks via
   `rumaq-scraper-selfcheck.service` — a failed self-check rolls the swap back.
4. **doctor** — `ssh … 'bash /srv/vps-ops/doctor.sh'`; a missing or failing
   sweep fails the deploy.

Configuration: `RUMAQ_VPS_HOST` (required; e.g. the `rumaq-vps` ssh alias),
optionally `RUMAQ_VPS_USER` (default `rumaq-deploy`). No secret flows through
the script; the box's env file is root-only and read by systemd, never by the
deploy.

CI: `.github/workflows/deploy-vps.yml` runs the same script on main pushes,
gated entirely by `scripts/github/needs-deploy.sh` (#173): there is no push
path filter — GitHub matches push paths post-rename, so the old filter could
leave a rename out of the deploy globs (`git mv groceries/x.ts docs/moved.ts`)
unstarted and silently skip a needed deploy. Every main push now starts the
job; a merge the box cannot care about (docs, README, AGENTS.md, other
workflows) skips every deploy step on the "false" verdict, while a push
mixing pipeline and non-pipeline files deploys on the pipeline half. It
activates when the owner sets repo variable
`VPS_HOST` and secret `VPS_DEPLOY_SSH_KEY` (and optionally
`VPS_USER=rumaq-deploy`); until then the job skips.

## Post-deploy verification

1. `ssh rumaq-vps systemctl status rumaq-scraper-agent` — active, fresh
   `ExecMainStartTimestamp`.
2. `ssh rumaq-vps systemctl start rumaq-scraper-selfcheck.service &&
   systemctl status rumaq-scraper-selfcheck.service` — green.
3. `ssh rumaq-vps journalctl -u rumaq-scraper-agent -n 50` — no new errors.
4. Fresh-bundle check: the stamp is baked inside a template literal — the
   bundle reads `[pipeline] commit ${"581a99860123"?.trim() || "unknown"}` (bun
   replaces the `--define` but does not constant-fold it) — so the sha is never
   adjacent to `commit ` and the grep must span the `${"` wrapper (verified
   against a real `--define` build):
   `grep -oE 'commit \$\{?"[0-9a-f-]+' /srv/rumaq-scraper/dist/index.js`. The
   evaluated value also rides the runtime banner:
   `journalctl -u rumaq-scraper-agent -n 50 | grep -m1 'commit '`.
   - Match → a stamped build of this repo: prints `commit ${"581a99860123`
     (a `-dirty` tree trails into the suffix) — the sha must be the one you
     just deployed; any other sha is a stale stamped build → alarm.
   - No output (grep exits 1) → an unstamped bundle: a pre-stamp artifact or a
     wrong-repo build — `unknown` cannot match, `u` is outside the hex class →
     alarm (the 2026-11-03 nightly shipped RumaQ's pre-#2 `scraper/` exactly
     this way).
5. Next nightly (13:00 UTC / 20:00 WIB) shows a green run report across all
   stores on `/admin/scrape`. The log also carries the contract v2 lines
   `[index] v<N>: …` (the canonical index snapshot used, with the §6.4
   coverage counters: matchable products, exact-size keys, range/unique names
   and ambiguous keys dropped) and `[publish] N item(s) across M chunk(s)`
   (the 400-item POST split).
6. Contract v2 state check: `/srv/rumaq-scraper/state/canonical-index.json`
   exists and its `fetchedAt` is from this run (an equal-version confirmation
   refreshes it, so this holds on nights without a version bump).
   `status.json` carries
   `canonicalIndex` (version, generatedAt, fetchedAt, source, plus the
   `matchable`/`exactSizeKeys`/`rangeNames`/`uniqueNames`/`ambiguousKeys`
   lookup coverage) and `publish.products` / `publish.indexVersion` from the
   merged receipt.

### Playwright-core bump (deploy rolls back on self-check)

If the deploy fails because the self-check cannot launch the new Chromium
revision, install it from the already-uploaded artifact and re-run:

```sh
RUMAQ_VPS_HOST=rumaq-vps ./scripts/deploy/browser-revision.sh
./scripts/deploy.sh groceries vps
```

The helper installs the artifact's revision into the preserved
`/srv/rumaq-scraper/browsers` cache as `rumaq-deploy` and heals the modes the
Chromium installer leaves for the service user.

## OpenRouter credential preflight and key rotation (issue #58)

The 2026-11-09T02:14:07Z first production run on the OpenRouter bundle spent
the whole fetch (Superindo 13 pages / 2 new, Yogya 40 pages / 21 new — 36
brochure pages and ~1 min of browser/proxy work) plus two OCR calls before
OpenRouter answered `HTTP 401 Missing Authentication header`. The deploy
self-check had gone green because `openrouter-model` validates model **ids**
against the public `/models` catalog, which needs no credential. Two gates now
close that hole.

### Run-start preflight (before any fetch)

`runPipeline` reads the OpenRouter transport **before the store loop** — before
any source fetch, browser launch, novelty/outbox read or per-store state write.
The effective key is the explicit `openRouterApiKey` override (tests/embedded
runs) else `OPEN_ROUTER_KEY`, trimmed; unset, empty and whitespace-only are all
the same "missing" state (`resolveOpenRouterKey`). A missing key fails the run
with the typed failure:

```
missing credential: OPEN_ROUTER_KEY
```

- `exitCode: 1`, and `status.json` carries
  `failure.code: "missing_credential"` plus `failure.message` above.
- `ai.credentials` is `{ ok: false, checkedAt: <ISO> }`. A model/catalog outage
  later in the run leaves `ai.credentials.ok: true` and fails at `ocr` /
  `match` / `publish` instead. The field is pipeline-private (`status.json`
  only; the strict run report has no AI block), so it makes a **missing**
  credential distinguishable from a model outage for whoever reads the file —
  not for the freshness gate or the Scrape Monitor, neither of which reads
  it. A present-but-rejected/revoked key also records `ok: true` and fails at
  its first paid call **after** the fetch; only the deploy self-check's
  `openrouter-auth` proves acceptance. Surfacing this signal in the report
  needs a RumaQ-first contract PR (the same boundary `docs/OPENROUTER.md`
  records for `ai.usage`).
- Zero fetch attempts, zero browser pages, no per-store directory or state
  file. Direct/embedded runs write only the run-level `status.json`; the box's
  CLI additionally writes its usual run-lock sidecar before it can know the
  credential is missing (the lock is held, not a store read).
- The preflight makes **no network call** — presence is all it proves. Proving
  the key is accepted is the deploy self-check's job (next section), so a
  rotation is verified once at deploy time and each nightly pays nothing. The
  failure path still posts the usual best-effort failed run report (or no-ops
  when the ingest endpoint is unconfigured), so the monitor sees the reason;
  no store fetch happens before or after it.
- The nightly's usual soft exit 0 does **not** apply to this code: a missing
  credential cannot heal by tomorrow's timer, so the unit goes red beside the
  failed deploy self-check. Every other nightly failure keeps the long-standing
  soft exit.

### What the self-check now proves

`rumaq-scraper-selfcheck.service` runs, in order:

| check              | what it proves                                                                       |
| ------------------ | ------------------------------------------------------------------------------------ |
| `env`              | required variables present (whitespace counts as unset)                              |
| `openrouter-auth`  | the credential is **accepted** — `GET {OPENROUTER_BASE_URL}/key` with the bearer key |
| `state-dir`        | the run state directory is writable                                                  |
| `browser`          | the installed chromium revision launches                                             |
| `openrouter-model` | the configured vision ids and `EMBEDDING_MODEL` exist in the two OpenRouter catalogs |

`openrouter-auth` answers `ok openrouter-auth — GET /key accepted the bearer
credential` on 200. `401`/`403` prints the operator sentence `FAIL
openrouter-auth — OPEN_ROUTER_KEY is missing or rejected`; any other status or
a network failure prints its status (or the redacted transport cause). The
response body is never read or printed, and every self-check result and log
line passes through `redactSecrets`, so neither the key nor a key-shaped string
can appear in the journal. The catalog check is unchanged and still runs: auth
proves the credential, the catalog still catches retired/typo'd model ids.

Both checks are needed. The catalog check cannot authenticate (public,
keyless); auth alone cannot tell whether the configured ids still exist.

### Rotating `OPEN_ROUTER_KEY` (operator sequence)

The value lives only in the box's root-only `/etc/rumaq/scraper.env`; the
variable **name** lives in the host template (`ahaqqu/vps`
`rumaq/env/scraper.env.example`) and `groceries/scraper/env.example`. Never put
the key in a repo, PR, shell history or ticket.

1. **Create the new key** in the OpenRouter dashboard. Keep the old one active
   for the whole window.
2. **LAPTOP** (host config repo): if the template/units need a change, PR
   `ahaqqu/vps` under `rumaq/`. The secret value itself is edited only on the
   box, never committed.
3. **VPS**: as root, set `OPEN_ROUTER_KEY=<new>` in the root-owned, mode-0600
   `/etc/rumaq/scraper.env` (systemd reads it as root and passes the value to
   the unit; never put it in a repo or a world-readable file), then
   `systemctl restart rumaq-scraper-agent`. The agent service is long-lived and
   spawns the on-demand CLI, so it must be restarted to inherit the new value;
   the nightly timer starts a fresh process and reads the file each run.
4. **Verify the credential before trusting the night**:
   `systemctl start rumaq-scraper-selfcheck.service` and confirm
   `ok openrouter-auth — GET /key accepted the bearer credential` plus
   `ok openrouter-model`. If the deploy gate itself ran, a red
   `openrouter-auth` already blocks the swap.
5. **Prove the nightly path**: trigger a scoped Superindo run from
   `/admin/scrape` (the Scrape Now agent runs the CLI with the same env, so it
   exercises the fresh process end to end). The journal must log
   `[preflight] OpenRouter transport …; credential present` and `status.json`
   must carry `ai.credentials.ok: true` with no 401 anywhere in the run.
6. **Revoke the old key** in the OpenRouter dashboard once step 4–5 are green.

If the rotation is botched, the next run fails at preflight in under a second:
no fetch is spent, `status.json` says `missing_credential`, and the nightly
unit is red. Restore the previous key (or finish the edit), restart the agent,
re-run the self-check. There is no retry path that can succeed with a blank
key, which is why it must not be soft.

## Ingest secret rotation (owner morning checklist)

The backend accepts both `HAQITA_INGEST_SECRET` and
`HAQITA_INGEST_SECRET_NEXT` (timing-safe, both compared every request —
RumaQ `backend/src/apps/api.ts` `requireIngestSecret`). The scraper side is
`RUMAQ_INGEST_SECRET` in the box's root-only `/etc/rumaq/scraper.env`
(env values are operator-owned; never paste them into a repository). The same
secret authorizes the canonical-index GET, so a rotation covers ingest and the
index together.

1. Cloudflare: set Worker secret `HAQITA_INGEST_SECRET_NEXT = <new>` (deploy or
   `cf workers secrets update`). The Worker now accepts old + new.
2. Box: edit root-only `/etc/rumaq/scraper.env` `RUMAQ_INGEST_SECRET=<new>`,
   `systemctl restart rumaq-scraper-agent`.
3. Verify: scoped run or `curl` `/api/internal/prices/status` with the new
   secret → 200.
4. Close the window: next Worker deploy sets `HAQITA_INGEST_SECRET = <new>` and
   clears `HAQITA_INGEST_SECRET_NEXT`.

The nightly never sees a 401 because both secrets are live throughout the
window.

## Contract v2 operation (canonical index, chunking, aliases)

The pipeline publishes contract v2 (`docs/plan/pipeline-contract.md` in RumaQ;
the vendored schema + fixtures are in `contract/`).

- **Canonical index.** Before matching, every run fetches
  `GET /api/internal/canonical-index` with the same bearer secret as ingest,
  validates it, and caches it atomically in the state dir as
  `canonical-index.json` (`fetchedAt`, `generatedAt`, `indexVersion`, snapshot).
  The cache is a fallback only while BOTH timestamps are at most 48 hours old.
  A lower index version than the cache is a failed run; an equal version keeps
  the cached copy; a higher version replaces it. A missing/stale cache with an
  unavailable endpoint fails the run before matching — there is no local
  catalogue fallback. Deleting the cache is safe only while the endpoint is
  healthy; the next run refetches it.
- **Size-aware lookup key.** RumaQ contract §6.4: an item resolves on the
  normalized name plus its unit-normalized size tuple (`2 L == 2000 ml`,
  ranges compare against `quantityMin`/`quantityMax`, and `packCount` stays
  part of the identity — a 6 × 200 ml item never matches a 200 ml product).
  A size-stripped name resolves only when it is unique across the index and
  the item's size does not contradict the candidate — the exact-size tier
  compares range bounds exactly, while the stripped-name tier applies the
  configured unit tolerance to them (the same unit-tolerance rule the local
  gates use — 15% by default — so a size within tolerance is not a
  contradiction). Item size evidence is the structured `unit` field only: a
  size that appears only in the raw name, or a fractional size (`1/2 kg`),
  never confirms a family. One-sided evidence does not resolve on the
  stripped tier: a sized item never resolves a target with no size evidence
  (a sizeless target is not a wildcard), while the reverse — a sizeless item
  against a unique sized target — still resolves so name-only sizes
  (Alfamart) keep their coverage. The **keyed-size authority** also applies:
  a `productKey` is `name--brand--unit`, and an empty unit segment means the
  product is sizeless by identity and can never be a sized target, even if
  its `size_*` columns or canonical name carry a size; it is kept out of the
  exact tier too, so a sized item cannot resolve that product through the
  index and publish under its sizeless key (issue #116). The payload carries
  the tuple (P3) and ingest writes the size columns on creation or first sight
  (R1); a sized-key product still without one (not yet seen with a size since
  R1, or a range-only unit) produces no exact key, so its sized sightings fall
  to the local matcher — the owner-accepted coverage trade-off (#116 §10-A).
  Anything still ambiguous is dropped there, never guessed. The
  `[index]` log line and the `status.json` `canonicalIndex` block report the
  honest split (`matchable`, `exactSizeKeys`, `rangeNames`, `uniqueNames`,
  `ambiguousKeys`), and `match.indexMatches` reports how many items the index
  actually resolved this run.
- **Chunking ceiling.** The backend refuses a payload above its per-invocation
  query budget: 649 items cold (the first run after the operator reset — every
  product new), 647 warm when every item carries a size and every stored size
  is null (one fill statement each), or 900 warm once the sizes are stored.
  Each of those costs exactly the 50-query budget, so one item past the
  relevant ceiling is refused before any product or observation write (only
  the idempotent store metadata upserts precede the check). The publisher
  sends chunks of at most **400** items — 33 of the 50 queries on both the cold
  and the sized warm paths, 34% query headroom — each declaring only the
  stores its items use, and merges the per-chunk receipts. A chunk failure
  fails the run, so staged items are retired only after every chunk succeeded.
- **Aliases.** Every run consults the canonical index's approved aliases in
  the name+size lookup — there is no env gate, so a leftover
  `RUMAQ_ALIAS_MATCHING` in the operator file changes nothing. An alias obeys
  the same size rules and can never override a canonical name; a cross-product
  alias collision is dropped, never guessed. Candidate aliases never leave the
  backend, so the pipeline only ever sees approved ones.
- **AI transport.** Vision OCR, the match verifier and the embedding sweep all
  call Google's models through OpenRouter's OpenAI-compatible API
  (`POST /chat/completions`, `POST /embeddings`), authorised by the same
  `OPEN_ROUTER_KEY` the classifier already uses. The retired `@google/genai`
  SDK and its `GEMINI_API_KEY` are gone from the pipeline: the box env only
  needs `OPEN_ROUTER_KEY` (the run now refuses to start without it — see
  [OpenRouter credential preflight](#openrouter-credential-preflight-and-key-rotation-issue-58)),
  and the model knobs are `OCR_MODEL`, `OCR_VERIFIER_MODEL` and
  `EMBEDDING_MODEL` (OpenRouter wire ids, `<provider>/<model>`) — one id per
  stage, no fallback chain. The embedding
  default is `qwen/qwen3-embedding-8b`; the disk cache is keyed by the model
  identity, so the switch **self-invalidates the gemini-era vectors once** —
  the first nightly after deploy re-embeds the cached names and then hits its
  own cache. That is the whole migration: no dual-write, no data migration, no
  compatibility shim (vectors from different models are not comparable). No env
  edit is required for it — the default moved — and the
  [cache-identity section](OPENROUTER.md#cache-identity-the-model-id--no-dual-write-no-migration)
  records the probe that checks a cached vector against a fresh one
  (`cosine >= 0.999`) if the provider changes underneath the model. The host
  template in
  `ahaqqu/vps` (`rumaq/env/scraper.env.example`) needs a companion PR: it still
  lists only `GEMINI_API_KEY`/`GEMINI_MODEL*` and no `OPEN_ROUTER_KEY`, so a
  fresh env from it would leave the nightly keyless. Per-stage spend for the
  night is in `status.json` under `ai.usage` (calls, tokens in/out, cost in
  USD) and in the journal's `[usage]` line.
- **Classification.** Every run classifies every distinct product name with
  OpenRouter's decisions API (`POST /api/alpha/decisions`, `OPEN_ROUTER_KEY`)
  using the benchmark default `perplexity/pplx-decider-v1.2`;
  `DECISION_MODEL` switches it (`~typesafe/jev-latest` and
  `perplexity/pplx-decider-flash-v1.2` are the measured alternatives). The
  committed decision benchmark (2026-11-09: 500-name draw + 60 hand-labelled
  gold items × 3 arms at samples v2 / taxonomy v0.3: 1,623 calls, $0.0919;
  `benchmarks/decisions/report.md`) keeps v1.2 as the only arm with 60/60 gold
  answers at $0.0386 per 1,000; flash is half the price (59/60, its one miss is
  the low-confidence car-shampoo taxonomy edge) and Jev 5.8× (59/60, the same
  edge). Those are **v2 / taxonomy v0.3 measurements, now frozen history**:
  taxonomy **v0.4** adds the `alat-tulis-kantor` stationery bucket (removing the
  v0.3 `BUKAN kertas HVS…` negation) and samples **v3** pins the new prompt, but
  the owner decided **not** to re-run the benchmark — a 3-call probe is the only
  live evidence for the changed item. The report prints every old row marked
  `superseded`, states the sample its numbers come from, and says plainly that
  v3 is unmeasured; the arms must be re-run before the numbers describe the
  shipped text. The report's mechanical "cheapest overlapping CI" pick is flash,
  with that risk printed next to it; the production default is unchanged pending
  the owner's call. One paid call
  per name per taxonomy version, cached by name hash in `category-cache.json`,
  and publishes `category` + `taxoVersion` on every item (the owner accepted
  this standing per-run cost on 2026-11-07). A `TAXO_VERSION` bump invalidates
  the cache wholesale (one **cold pass**: 1,500 distinct names × ~0.85 s ≈ 21
  minutes serial, ≈ $0.06); the pass is bounded-concurrent
  (`CLASSIFY_CONCURRENCY`, default 4, clamped 1..8) so it costs **~5 minutes**
  with identical answers, flags and cache bytes. The per-bucket invalidation
  that would avoid the cold pass is deliberately not implemented — any bucket's
  text can change any answer, so scoping it would keep stale answers decided
  against the old prompt (see `docs/ARCHITECTURE.md`). The cache source tag moved `'jev'` →
  `'model'`; entries written by the previous classifier fail the load guard and
  re-classify once, so the first run after this deploy pays one extra call per
  cached name. There is no env gate: a leftover
  `RUMAQ_CATEGORY` changes nothing. The wire sends the product name as a
  one-element `state` array and the sealed taxonomy as the choice-keyed
  `criteria` record (the slug list IS the answer vocabulary). A failed call
  degrades to the sealed rules head; `category` is null when the name has no
  answer (never a guessed bucket). A run-level breaker stops calling the
  decision model after 5 consecutive failures, so an outage costs a bounded
  wait instead of a serial timeout per name; the rest of that run answers from
  rules and the names upgrade once the endpoint is reachable again. `status.json`
  records the classifier wire in `monitoring.ai.classifier`.
- **Provisional products.** A match to a provisional backend product is
  matchable but visibly flagged: `status.json` carries
  `match.provisionalMatches` and per-store counts, and the run report carries
  the per-store `provisionalMatches` count next to the human warning. The
  report also carries the v2 receipt's canonical `indexVersion` and a bounded
  `products {created, existing}` summary (issue #463) — counts only, never the
  productKey → productId map, which stays in `status.json`. Still deferred:
  per-match provisional flags, `match.indexMatches`/`aliasMatches` (nor the
  fact that `match.exact` now includes index hits), and the receipt's identity
  map.
- **Embedding-quota failure (fail closed).** Matching cannot run without
  embeddings. A provider quota/insufficient-quota response, or a 429 that
  persists through the bounded retry, aborts the run at the match stage before
  publish; a single 429 that succeeds on retry is an ordinary transient and
  the run continues — only a persistent throttle counts as exhaustion. On
  exhaustion the run:
  - publishes nothing further (the abort fires at a store's publish phase —
    issue #159 — so stores whose phases already succeeded stand published and
    retired; no later ingest POST runs and no staged-item retirement beyond
    those), and leaves `catalog.json` and `embeddings.json` at the last
    per-phase checkpoint — so the next run retries matching from that state
    on the replay of the staged outboxes;
  - writes `status.json` with `stage: "match"` and
    `failure.code: "embedding_quota"`, and posts a failed run report
    (`status: "failed"`, `exitCode: 2`, `stage: "match"`, error prefixed
    `embedding_quota:`) that RumaQ's Scraper Monitor shows;
  - exits 2 on a scoped run (the scrape agent finishes the command failed with
    that reason). The nightly keeps the long-standing soft exit 0 so the
    systemd unit stays green and tomorrow's timer retries; the freshness gate
    after seven consecutive failed nights is the service-down signal.

Recovery is automatic: the next nightly or manual run replays the staged
items and retries the embeddings. Re-ingest is the intended repair path —
never publish rows matched without vectors or hand-merge degraded rows. The
trade-off is deliberate (owner directive 2026-11-07): a failed night is
better than wrong price rows, which are hard to fix after ingest.

### Embedding cache format and memory bound (issue #63)

The match stage's embedding cache (`<state-dir>/embeddings.json`) used to be one
JSON object of decimal floats (`{"model":…,"vectors":{"name":[0.0123,…]}}`),
parsed wholesale into JS number arrays and rewritten whole on save. After the
qwen switch the production file was **216,883,109 bytes** for 2,932 vectors of
4,096 dims (~74 KB of decimal text per vector); the parse held ~410 MB of RSS
on its own, inside a run whose total peaked at `anon-rss:1037060kB` — which the
agent's 1 GiB cgroup OOM-killed mid-rebuild (ahaqqu/vps#25 raised the ceiling to
2 GiB as a backstop). The cache is now a two-part file:

```
{"schema":"rumaq.scraper.embedding-cache","version":2,"model":"qwen/qwen3-embedding-8b",
 "dims":4096,"count":2932,"encoding":"base64/float32le","sha256":"…","writtenAt":"…","ids":["…"]}
<base64 of one row-major Float32 matrix>
```

- The header is one JSON line: `head -1 embeddings.json` names the schema,
  model, vector width, entry count, payload digest and ids — enough to answer
  "what is this file" without decoding anything.
- The payload is the matrix as float32 (4 bytes/dim, so **16 KiB per
  4,096-dim vector**), base64 so the file stays text and diffable at the
  edges. For the current cache: 48,037,888 bytes of vectors (~45.8 MiB
  working set) → **~64.1 MB on disk, 3.4× smaller than the 217 MB JSON**.
- The loader takes the header, checks the model/dims identity and the working
  set, then streams the base64 into the pre-allocated `Float32Array` in 1 MiB
  chunks; cosines run over typed-array views. Nothing is parsed into
  `number[][]`, and no whole-file copy is made.
- `sha256` is the hex digest of the **payload bytes** (the matrix, not the
  base64 text), stamped once at save and verified once after the load decode.
  The length checks prove the payload is well-formed base64 of the declared
  size; they cannot prove it is _this_ cache's data, and a same-shape blob from
  another run would silently change every cosine. A mismatch — a flipped byte,
  a substituted payload, a hand edit — is corruption: the cache is discarded,
  the journal names the header and payload digests, and the entries are
  re-embedded. A v2 header with no digest (only a pre-merge build wrote one)
  is itself corrupt and discarded the same way.

**Identity is the model id plus the vector width.** A file whose `model` is
not the configured `embeddingCacheModel` (or whose payload width contradicts
its header) is discarded, never merged — vectors from different models are
incomparable, and rows of different widths cannot share one matrix. The first
successful save rewrites the file for the current model.

**Migration on the first deploy.** A pre-#63 decimal-JSON cache is recognised,
read **once**, parsed one vector at a time into the same matrix, and rewritten
atomically over the same path (temp file + rename — the old file is only
replaced after the complete new file exists). The old file is never deleted
before a successful write: if the migration write fails (disk full, EACCES),
the run continues with the parsed in-memory copy, the journal says so, and the
old file stays byte-for-byte usable for the next attempt. Measured on a
synthetic 217.4 MB / 2,932 × 4,096 pre-#63 file: **~3.2–3.3 s CPU, peak
~0.60–0.63 GB RSS** (the legacy document is resident while it is parsed). This is
a one-time cost, and the run has not launched a browser at that point — but on
the migration night it is _slower and hungrier than the old loader it replaces_
(the same synthetic file parses whole in ~1.3–1.5 s / ~410 MB), so budget the
first post-deploy night for it rather than expecting the warm-path profile.
After the first run the file is the new format and every later load is the warm
path below.

**The bound.** `EMBEDDING_CACHE_MAX_MB` (default **256 MiB**) caps the
projected working set `vectors × dims × 4`. The check runs at **run start,
before any fetch**, on the header alone — no matrix is allocated — and fails
the run with `failure.code: "embedding_cache_too_large"` (exit 1, error
prefixed `embedding_cache_too_large:`) when the cache cannot fit. The same
limit is enforced again by the loader before it allocates, by the embed pass
before it appends a row (so a cold rebuild that would overrun is a clean
error, not an OOM), and by the save. The default is derived from the box:
working set < **MemoryHigh 1.5 GiB** < **MemoryMax 2 GiB**; 256 MiB leaves

> 1 GiB of the watermark for bun, the catalog, vision/OCR and the matcher, and
> still allows **16,384 vectors at 4,096 dims — 5.6× the current cache**. Set
> `EMBEDDING_CACHE_MAX_MB` only to raise it deliberately.

Measured with the current cache shape (2,932 × 4,096, synthetic vectors, no API
calls; fresh bun process, `/proc/self/status` VmHWM; bun 1.4.0, 8-core x86_64
with a cold page cache for the first run of each path). Times are **CPU time**
(`process.cpuUsage`) so they do not depend on what else the host is doing; wall
times on an idle machine track them within ~10 %:

| path                                  | file size          | load time (CPU)               | peak RSS      |
| ------------------------------------- | ------------------ | ----------------------------- | ------------- |
| pre-#63 decimal JSON (old loader)     | 217.4 MB           | 1.30–1.47 s                   | ~408 MB       |
| post-#63 base64 float32 (warm loader) | 64.1 MB            | 0.31–0.36 s                   | 170–193 MB    |
| cold rebuild (fill + save, post-#63)  | 64.1 MB            | 0.35–0.38 s + 0.23–0.28 s     | ~0.25–0.30 GB |
| migration (legacy → post-#63, once)   | 217.4 MB → 64.1 MB | 3.18–3.27 s (+0.13–0.16 hash) | ~0.60–0.63 GB |

The integrity digest costs one hash pass over the 48 MB matrix: measured at
**0.13–0.16 s of CPU** on this host (`node:crypto` sha256, no extra buffer — it
streams over the matrix view), paid once per save and once per load. The save
term above includes it; a warm load measured with verification is 0.31–0.32 s
CPU / 0.28–0.30 s wall at 180–182 MB peak (three runs, same batch as the
table). That is the price of never loading a substituted payload as if it were
this cache's vectors.

The floor for the warm path is the base64 decode itself: reading the 64.1 MB
file and decoding it into the 48 MB matrix with no framework code takes
0.15–0.18 s CPU on the same host, so a whole warm load below ~150 ms is not
physically reachable here. The warm-load peak is the 48 MB matrix plus bun's
baseline (~24 MB) and the 1 MiB decode chunks; the cold-rebuild peak is the
matrix grown to 64 MiB capacity plus one 100-vector API response during the
fill. Peak RSS is the high-water mark over five runs per path and moves by
tens of MB with GC timing (the matrix is built by doubling), which is why the
cold and migration rows are ranges. All of them sit far below the 1.5 GiB
watermark — the file is 3.39× smaller and the warm load is 4.1–4.7× faster
with half the peak RSS of the old loader. `status.json`/the journal carry one `[embedding-cache]` line per run
with the vector count, dims and projected working set.

**Corruption is disposable; an over-budget cache is not.** A truncated,
non-base64 or unreadable payload, a `sha256` mismatch, or a file from a newer
format version is journal-noted with the precise reason and the run starts from
an empty cache and re-embeds — a cache is derived state, never a reason to fail
the night. A cache that is too large _does_ fail the run: re-embedding it would
cost money and re-create the OOM this check exists to prevent.

A crash mid-save can leave an `embeddings.json.tmp-*` file behind (the atomic
writer removes its temp when its own catch runs, but a SIGKILL/OOM cannot). The
next load removes siblings matching that prefix once they are more than ten
minutes old — far longer than a save takes, so a write still in flight is never
touched — and the journal says which. A young temp of 64 MB is not evidence of
a crash; a day-old one is.

**Rollback.** Reverting the deploy is safe but not free: the pre-#63 reader
cannot parse the two-part file, so it treats the cache as corrupt, starts
empty and re-embeds the catalog on the old JSON path — a cache fill, not data
loss, with the old memory profile and the 2 GiB ceiling as its backstop. If a
rollback is being planned for unrelated reasons, expect that one cold
re-embed.

Failure signatures to know: `canonical index unavailable — no cached snapshot
exists` (endpoint down + no fresh cache), `canonical index version regression`
(backend rolled back), `embedding_quota:` / `embedding_unavailable:` (the
match stage aborted before publish — nothing was published and the staged
items replay next run; see the fail-closed section above),
`embedding_cache_too_large:` (the cache's projected working set exceeds
`EMBEDDING_CACHE_MAX_MB`; the run refused at run start or at the load — see the
#63 section above), `invalid ingest
receipt` (malformed 200),
`ingest receipt reported skipped=…` (backend bug — the run deliberately does
not trust the IDs), `ingest receipt does not map the payload's productKeys`
(a valid-shaped receipt that omits or invents a key — the run keeps the
staged items), `backend indexVersion regressed between chunks` (the canonical
index moved backwards mid-run; the same posture as §6.3), and `fetch timed
out:` / `deadline:` (a store's fetch leg or the whole run hit its wall-clock
budget; see the #54/#64 section below). Issue #537 also types each of these on
the run report (`failure.code` / the run-level `failures`), so a monitor reads
a code instead of the sentence: `fetch_timed_out`, `deadline`, `blocked`,
`ocr_failed`, `embedding_unavailable`, `publish_failed`, `other`. A fatal 4xx
also carries the backend's
own `{error, issues}` excerpt (≤400 chars), so the journal names the failing
field path instead of only the status code.

## Pausing the scraper: the `PAUSED` file (issue #219)

A file-based pause switch — no env edit, no deploy, no service restart:

```bash
touch /var/lib/rumaq-scraper/PAUSED   # pause
rm /var/lib/rumaq-scraper/PAUSED      # resume
```

While the file exists, both run entries short-circuit at start with one log
line (`paused; delete the file to resume`) and exit 0:

- **Nightly timer**: the run stops before the lock, the reporter and any
  store work — nothing is written, `status.json` is untouched, the unit stays
  green, and the next scheduled run re-checks the file.
- **Scrape-Now agent**: the poll loop claims nothing while paused — no
  command row moves to `running`, so the Worker's queue simply waits. A
  command claimed in the race window before the file appears still runs; the
  spawned process re-checks the file first thing and exits 0 pre-report, and
  the agent's backstop finish (it spawned the run, so it is alive) closes the
  row.

The file lives in the scraper's own state dir (`RUMAQ_SCRAPER_STATE_DIR`,
`/var/lib/rumaq-scraper` on the box), which the `rumaq-scraper` user owns —
any operator shell that can write there can toggle the pause. `--self-check`
(the deploy gate) deliberately ignores the flag: a paused box must still pass
its deploy health check. A run already past its start when the file appears
runs to completion; the pause takes effect on the next entry.

## Run deadlines and the stale-lock breaker (issues #54, #64, #104)

The 2026-11-08 13:00Z nightly never finished: it looped on the Alfamart
browser fetch (`ERR_PROXY_CONNECTION_FAILED` → retry → repeat) for **12 h**,
holding `/var/lib/rumaq-scraper/run.lock`. The on-demand run (`flock -w 1800`)
waited 30 min and failed; the next nightly (`flock -n`) exited immediately —
no store scraped, no failure recorded, nothing alerted. Two wall-clock budgets
plus a lock owner now make that shape impossible.

| env var                  | default            | meaning                                                                                              |
| ------------------------ | ------------------ | ---------------------------------------------------------------------------------------------------- |
| `STORE_FETCH_TIMEOUT_MS` | `900000` (15 min)  | one store's **fetch work**, abort + `fetch timed out` + continue; warn at 80 %                       |
| `RUN_DEADLINE_MS`        | `5400000` (90 min) | the run's fetching budget (and OCR's global bound); `deadline` skips; completed stores still publish |

Both are positive integers; unset, garbage and `<= 0` fall back to the shipped
default. There is deliberately no env path to an unlimited budget — an
unbounded run is the incident. The values are resolved in
`groceries/scraper/src/deadlines.ts` so the pipeline, the CLI and the agent
cannot drift.

**Publish phases inside the fetch window (issue #159).** Since the per-store
incremental publish, each completed store's match/classify/ingest phase runs
at its completion boundary — inside the loop the run deadline bounds. A phase
costs roughly one ingest chunk (a ≤400-item POST measured ~14.4 s in the
2026-11-17 investigation, one chunk for a typical store), so a full night
spends ~2–4 min of its 90-min window on ingest; if the deadline lands first,
the remaining stores are recorded as `deadline` skips and their staged items
replay on the next run (at-least-once), while every store that already
completed has already published. The lock lease is refreshed (monotonic)
before every phase, so the stale-lock breaker never reaps a run that is
publishing.

**What the per-store budget covers — the fetch leg only (#64, #104).** A
store that exceeds `STORE_FETCH_TIMEOUT_MS` in its **fetch leg** is
interrupted: the store fiber is interrupted (its browser session closes, its
fetch signal aborts), `status.stores.<slug>.failureClass` is `fetch timed
out`, its `error` opens `fetch timed out:`, `deadlines.fetchTimedOutStores`
names it, and the run continues with the next store. The healthy stores'
snapshot still publishes; the run exits 1 after publish, exactly like any
other failed store.

The leg the budget races is the store's **accounted fetch work** — the same
number the run report calls `timing.fetchMs`: browser navigation, the listing
scrape, PDF page renders, and the novelty pass's candidate-image downloads. It
is not raw wall clock from the store's start: the per-page evidence PUTs a
catalogue store performs while the page is live (issue #31) run **inside** the
fetch leg but are charged to `timing.uploadMs`, so they cannot spend the fetch
budget. Issue #104 is why: on 2026-11-11 `alfamart` spent 444.6 s of fetch work
plus 155.5 s of evidence PUTs — 600.1 s against the old 600 s budget — and was
killed as `fetch_timed_out` although only 444.6 s of that was the fetch work
the budget promised to bound. OCR has the same status (issue #64: on
2026-11-09 the run published 7,915 rows but aborted `yogya` after 21 fresh
pages needed ~16 min of OCR; OCR time scales with the page count, and page
count is only known after the fetch). OCR and upload are therefore bounded by
their **own** limits instead: the OpenRouter client's per-attempt timeout
(180 s default) with the OCR retry ladder, the evidence uploader's retry
ladder, and the global `RUN_DEADLINE_MS` below.

A fetch that completes _past_ its fetch-work budget is still recorded as
`fetch timed out` — the store loop decides that off the leg's own completion,
so a store that finishes within the 250 ms budget poll cannot slip through as
green. The pipeline disarms the budget the moment that leg reports done
(`PipelineOptions.onFetchLegDone`), **before** the first OCR call. A fetch that
really is wedged (the #54 Alfamart loop) still aborts at the budget.

**Near-budget warning (issue #104).** Crossing **80 %** of the store's fetch
budget (`FETCH_NEAR_BUDGET_RATIO` in `deadlines.ts`; the displayed percentage
is derived from it) is not a failure — the store keeps fetching — but it is
the operator's early signal. The run logs once per store, at the crossing:
`[deadline] <slug> fetch crossed 80% of its budget (<spent>ms of <budget>ms
fetch work; upload and OCR time are outside it)`, and adds the equivalent
sentence to the store's `warnings` (status.json and the run report), so
`/api/admin/price-runs` shows a store approaching the wire before it fails.
The warning is armed only when the per-store budget is the earlier bound; under
a clamped `RUN_DEADLINE_MS` the run deadline is the wire and owns its own
lines.

**Budget ordering — per-store fetch < global run deadline < systemd kill.**

1. `STORE_FETCH_TIMEOUT_MS` (15 min) bounds **one store's fetch work**. OCR and
   uploads — including the in-leg evidence PUTs — are outside it. Setting it
   at or above `RUN_DEADLINE_MS` just lets the run deadline decide first.
2. `RUN_DEADLINE_MS` (90 min) bounds **all fetching, OCR included**: it is the
   only wall-clock bound on a run whose stores are simply long. Once reached,
   no further store starts; an in-flight store (fetch or OCR leg) is
   interrupted.
3. systemd `TimeoutStartSec=150 min` on the unit is the hard kill, and it is
   host configuration in [ahaqqu/vps](https://github.com/ahaqqu/vps)
   (`rumaq/systemd/rumaq-scraper.service`), not a repo value. The ordering
   leaves room for the post-deadline work: 90 min run deadline + the 30 min
   publish headroom is 120 min < 150 min, so systemd only fires on a process
   that ignored both budgets. **Raising `RUN_DEADLINE_MS` means checking that
   unit** (a host change), or the kill lands mid-publish.

**The 15-minute per-store budget does not loosen the run's bounding.** The run
deadline is still the outer wall-clock bound: a store whose fetch-work budget
would end past `RUN_DEADLINE_MS` is cut by the earlier run deadline and
recorded as `deadline` (never `fetch timed out`), and no further store starts
after it. Several stores can each spend their full 15 min inside the 90-min
window; the run deadline — and the stale-lock lease derived from it — is what
bounds the night, not the per-store value. The 80 % warning is likewise
relative to the store's fetch work, not wall clock. The per-store budget is a
bound on fetch work, not a wall-clock guarantee for a wedged local step
(parse/validation/state write); that is bounded by `RUN_DEADLINE_MS`, whose
real-time race still interrupts an in-flight store.

**Run deadline and the partial-publish decision.** Once
`RUN_DEADLINE_MS` is reached, no further store starts. The stores not fetched
are recorded with `failureClass: "deadline"` and a `deadline:` error prefix
(including the one whose in-flight leg was interrupted — fetch or OCR).
Matching, taxonomy and publishing then run over whatever is already staged —
including the outbox replay loaded at run start. **A partial publish is better
than a silent zero:** the freshness gate and the monitor see a red/degraded
night, the already-validated rows land, and the stores that were skipped are
explicit rather than absent. The cost is that a deadline night can publish
less than a complete run; ingest is idempotent, so the next run's
replay/refresh repairs coverage. The run report records `exitCode: 1` even
though some rows published, so the deadline can never be mistaken for a
healthy night; a scoped run exits 1, while the nightly unit keeps its soft
exit 0.

**Where it is visible.** `status.json` always carries a `deadlines` block
(`storeFetchTimeoutMs`, `runDeadlineMs`, `hitAt`, `skippedStores`,
`interruptedStore`, `fetchTimedOutStores`) and the per-store `failureClass`;
the monitoring block mirrors the class per store, and the per-store `timing`
block separates the legs (`fetchMs` vs `ocrMs` vs `uploadMs`) so "busy OCR"
(small fetch, large OCR) and "busy upload" (small fetch, large upload) are
distinguishable from "broken fetch" (fetch cut off at the budget, OCR zero).
`fetchMs` is the number the per-store budget is measured on; a near-budget store
also carries the 80 % warning sentence in its `warnings` (status.json and the
run report). A deadline skip appears in `skippedStores`; a fetch timeout
appears in `fetchTimedOutStores` — never in both.

Since the RumaQ #537 contract revision the run report carries the class as a
TYPED per-store `failure` object — `{ store, code, message, blocked? }`, where
`code` is one of `fetch_timed_out`, `deadline`, `blocked`, `ocr_failed`,
`embedding_unavailable`, `publish_failed`, `other` — plus the report's run-level
`failures` summary (every per-store entry mirrored, and the store-less entries a
run-level abort owns). The free text stays: the per-store `error` (e.g.
`fetch timed out: …`) and the run-level `error` (`Store failure(s) (N store
fetch(es) timed out; M skipped at the run deadline): …`) next to
`stage`/`exitCode`. `status.json` keeps `failureClass` (its own vocabulary) and
the full untruncated messages; the report copy's `failure.message` is truncated
to the contract's cap so an over-long string cannot 400 the whole report.

**`stage` names the failing stage, not the last one reached (issue #106).** A
store failure is recorded inside the scrape loop — the fetch timeout, the
run-deadline cut-off, a bot block or a failed OCR page — and match/publish then
run over whatever was already staged. A fetch-only night therefore _reaches_
publish but does not _fail_ there; the report used to say `publish`, which
pointed the Scraper Monitor's "where did it fail" at the wrong subsystem (QA
run #103: alfamart `fetch_timed_out`, 0 items, report `stage: "publish"`). The
stage is now re-attributed on the failure path to the stage that OWNS the
failure: `scrape` for every store failure, `match` for the embedding aborts and
for the match-stage cache load (that loader runs after `stage` is already
`match`), `publish` for `publish_failed`, and still `scrape` for the run-start
guards (missing credential, no matching stores, the run-start cache-budget
check). `status.json`
carries the same value — one field, one meaning, so the box's file and the
monitor cannot disagree. **How far the run got is not lost:** the
`match`/`publish` blocks and the per-stage `timing` spans record the work after
the store loop, so "failed in scrape, published N rows for the healthy stores"
is readable from the same report. No contract change: `scrape` is already in
the report schema's stage picklist, and the admin monitor already renders it.

**A blocked store does not fail the night (pipeline #75).** A store that keeps
answering a bot challenge (Incapsula on `lotte-mart`, a Trend Micro/F5
interstitial on the plain tier) is an external block of this egress, not a
pipeline bug. It is recorded as `failure.code: "blocked"` with `blocked: true`
per store, mirrored in the report's run-level `failures`, and the run exits
**0** when it otherwise published — the other stores' snapshot was fine, so the
night is not a failure. The by-design needs-proxy skip keeps its behaviour too
(green, `needsProxy: true`). Every other store failure still reds the run after
publish (exit 1): a deadline, a fetch timeout and a failed OCR/listing leg mean
the run's own work was cut short or broken, which is the operator's signal.

The green is scoped to "the others published". A night where **every** store
was blocked published nothing at all, and it exits **1**: the per-store blocks
are named in the run-level `error` ("every store was blocked by a bot challenge
— nothing published") and in the report's typed `failures`. A green exit there
would advance the monitor's last-success age on a night that produced no data,
which is the one night the operator most needs the alarm. A run whose stores
are all needs-proxy skips stays green — that is the documented Tier-3 posture
until the proxies are configured.

**The stale-lock breaker.** The pipeline now writes its owner beside the
flock: `<stateDir>/run.lock.json` carries `{ pid, startedAt, startedAtMs,
runDeadlineMs, leaseUntilMs, mode, host }` and is removed on a clean exit
(signal handlers clean it on SIGTERM/SIGINT; SIGKILL leaves it for the next
sweep). `leaseUntilMs` starts at `startedAtMs + RUN_DEADLINE_MS`; when
fetching ends — the run deadline, or simply the last store finishing — the
pipeline extends it by 30 min, monotonically, so a legitimate match/publish
phase is never mistaken for a hung holder (a wedged publish is still reaped
then; an early finish never shortens the lease). The CLI only writes the
sidecar when it can prove it inherited the flock fd (a run whose fds cannot be
inspected at all still writes best-effort — it names its own pid, which the
breaker identifies from `/proc` like any other holder), so a direct run that
bypassed the wrapper does not clobber the real holder's metadata. The acquire-path check
(`breakStaleRunLock` in `groceries/scraper/src/run-lock.ts`) probes the kernel
lock first:

- **live and inside its lease (`RUN_DEADLINE_MS`)** → unchanged: the holder
  blocks and `flock -w`/`flock -n` behave exactly as before;
- **kernel lock free** → any sidecar is cleared (no process is signalled);
- **live but past its lease (older than `RUN_DEADLINE_MS`, plus the 30 min
  post-deadline headroom once the run reached the publish phase)** → SIGTERM,
  a grace window, SIGKILL if needed, then the lock is re-probed until
  `flock -n` succeeds — the takeover;
- **no sidecar (a pre-#54 holder) or a dead owner whose lock is still held** →
  the fd owner is identified from `/proc/<pid>/fd` and its start time from
  `/proc/<pid>/stat`; it is signalled only when it is past the deadline. It
  must also be the kernel's flock owner (`/proc/locks`) or the process that
  flock exec'd — a process that merely opened the lock file is a bystander and
  is never signalled. A sidecar pid is only signalled after its start time
  matches the recorded one, so a recycled pid is never signalled. An
  unidentifiable or unverifiable holder is logged and **never** signalled.

The Scrape Now agent runs that check on every poll (15 s) and immediately
before spawning an on-demand run. That is what keeps the nightly's outer
`flock -n` from skipping silently on a stale holder: by the next schedule the
stale holder is gone (fetching stops at `RUN_DEADLINE_MS`, so a new-code
holder's lease only runs out once it is genuinely wedged past the publish
headroom). The nightly unit
itself is host configuration in [ahaqqu/vps](https://github.com/ahaqqu/vps)
and is unchanged. **Residual coupling:** if the agent service is down, nothing
sweeps the sidecar; a new-code holder still stops fetching at
`RUN_DEADLINE_MS` and exits once match/publish finish, but a holder wedged
_past_ its lease (and a pre-#54 holder) survives until the agent returns. An
operator can kill the pid named in `run.lock.json` (or the lock's `/proc` fd
owner). Moving lock acquisition into the CLI is the clean follow-up and
belongs in the same host-config change that can drop the outer `flock`.

## A deploy must not kill the run (issue #56)

The Scrape Now agent's unit restarts on every deploy/`vps-apply`, and systemd's
default `KillMode=control-group` SIGTERMs the whole unit cgroup. Until #56 the
run was just another member of that cgroup and the agent was its only reporter,
so a restart 53 s into a 90 min run lost the work and left the
`scrape_commands` row `running` until the Worker's 2 h stale sweep (every new
scrape 409'd in between). The run is the unit of work; the agent is only its
supervisor.

Two halves keep the restart from leaving a stuck row:

- **The run is spawned detached, with its stdio on a file** —
  `<stateDir>/runs/<command>.log` (the newest 20 are kept). A pipe belongs to
  the agent: when the agent dies the read end closes and the run's next log
  write is an EPIPE. The file is also the operator's live view (`tail -f
  /var/lib/rumaq-scraper/runs/<command>.log`) and the agent's event source —
  it tails the file and batch-posts the lines exactly as it used to post the
  pipe's lines. The level of an event is content-derived (`error|fail`), since
  stdout and stderr are merged in the file.
- **The run reports its own `finish`** — the agent passes `--command-id=<id>`
  (the run already inherits `RUMAQ_INGEST_URL`/`RUMAQ_INGEST_SECRET`), so the
  end of the run posts `{status, exitCode, error}` itself, including on
  SIGTERM/SIGINT (`scrape terminated by … before it finished`). When no agent
  acks the drain it also posts its own final event batch first (issue #105,
  below), so the operator's closing summary survives the restart. The agent's
  post stays as the backstop for a run that died before it could report; the
  Worker only accepts `running → terminal`, so the two are idempotent.

**Events are ordered by `seq`, and `ts` follows it wherever the log carries a
timestamp (issue #106).** `seq` is the line's zero-based position in the run
log — the Worker's `(command_id, seq)` key and the only ordering key
(`GET …/commands/:id/events` returns `ORDER BY seq`, and the admin page appends
by `afterSeq`). `ts` is derived from the line's own ISO prefix, and the merged
stdout/stderr file can hold a line stamped 4 ms earlier after one stamped later
(stdout is buffered, stderr is not; QA run #103: seq 17 at `…42.596Z` after
seq 14–16 at `…42.600Z`), so both reporters clamp a prefix forward to the
newest prefix already seen:

- **Only a line's own ISO prefix may raise the floor.** A line without a
  prefix (a runtime warning, a raw stderr write) inherits the last log-derived
  `ts`; before the log's first prefix it takes the reporter's own clock — the
  agent's read time, or the run's finish time on the fallback path — and does
  **not** become the floor. Without that rule the finish clock, which is later
  than every prefix in the file, pinned every line after a leading prefixless
  warning (review A1 on issue #106). The leading line can therefore be stamped
  later than the line that follows it; `seq` still orders the feed.
- **Zone offsets are kept and ordered by instant.** A prefix like
  `2026-11-11T08:52:41+07:00` is emitted with its offset and compared as
  01:52:41Z, so it neither looks ~7 h later than the `Z` lines nor pins them.
- **The clamp has no upper bound (trade-off).** A forward clock step, or a
  third-party line whose prefix is parsed late, pins every following event to
  that timestamp until the log catches up, and a backward NTP step flattens
  the feed's time column. That is inherent to "`ts` never moves backwards";
  `seq` remains the authority.

`seq` is never rewritten — it stays the dedupe key and the ordering key. The
monitor renders the feed in seq order and time follows it; if `ts` and `seq`
ever disagree, `seq` wins.

### The two reporters must not race (review A1)

Two reporters are only safe if the **events go first**: `appendScrapeEvents`
refuses events for a terminal command (409, and `postJson` does not retry a
4xx), so a finish that overtakes the agent's last batch silently drops the
run's final lines. It did: on a measured run the per-store summary, the match
summary and `published N prices (FINAL SUMMARY)` — the lines an operator reads
first — were refused on **every** normal run, with `logTruncated` false.

So the run hands the terminal state over instead of racing for it, through
markers beside its log:

| marker                        | written by | meaning                                                               |
| ----------------------------- | ---------- | --------------------------------------------------------------------- |
| `runs/<command>.log.end`      | the run    | "my log is complete"; the agent stops tailing; content is its outcome |
| `runs/<command>.log.draining` | the agent  | "I am draining" — renewed while the drain makes progress              |
| `runs/<command>.log.drained`  | the agent  | "my events and the finish are in" — the run may exit                  |

The sequence: the run writes `.end` and **keeps running**; the agent's tailer
stops at `.end`, drains the file, posts the events, posts the finish from the
run's own outcome, and only then writes `.drained`; the run sees the ack and
exits without posting. While it drains, the agent renews `.draining` — at once
when the drain starts, then every second — and the run renews its wait while
that file keeps moving. If no ack arrives (a deploy killed the agent) the run
waits out one quiet window — 15 s, 5 s on SIGTERM/SIGINT, and that wait does
not renew — and then **posts the tail and the finish itself**. The same
fallback owns a drain that never settles: the wait is also cut off at an
absolute `DRAIN_MAX_WAIT_MS` (120 s) even while the heartbeat keeps moving
(issue #102), and the run appends the typed warning
`tail abandoned after <ms> ms of unbroken heartbeats` to its log before posting.
That warning is written after `.end` (the run can only know the wait was
capped once it is over), and the run's own final batch carries it.
The ack is written only when BOTH halves the agent owns are in: every
captured event flushed and the finish accepted. A finish-only ack would let
the run stay silent while an events POST that failed permanently kept the tail
out of the feed (issue #105 review A2). If that flush failed while the run is
still alive, the agent withholds the FINISH too — posting it first would make
the command terminal and the Worker would refuse the run's tail (409) — so the
run's fallback owns both the final batch and the terminal state. A run with no
log file (a direct CLI run, the nightly) never waits: nothing is tailing it.

**What is guaranteed, precisely.** The wait has two bounds: a _stall window_
that a moving heartbeat renews (issue #90), and an absolute cap that nothing
renews (issue #102). The first measures how long the agent has been **silent**;
the second bounds how long a live-but-never-settling drain can hold the run.

- **On every path: the terminal state, in order and exactly once.** The run
  stops writing its log before any finish is posted (`.end` first), the Worker
  accepts only `running → terminal`, so the events the row records precede its
  finish and a second finish is a no-op. A deploy no longer leaves a stuck row:
  the run closes its own row, or reports it from SIGTERM as `failed`, instead of
  leaving it `running` for the Worker's 2 h sweep.
- **Through a slow agent: the whole tail — while the flush is clean.** The
  agent is alive but its events POST is stalled — production `postTimeoutMs`
  is 30 s — and the heartbeat still moves, so the run keeps waiting, the batch
  is accepted, and the tail lands. This is the gap #81's delta review
  reproduced (`accepted=0 refused=2` with a terminal guard applied after the
  window): the run's finish overtook the agent's batch and the Worker refused
  the late events. The progress-based ack is issue #90; the slow-agent case is
  pinned in `groceries/scraper/test/agent.test.ts`. The cap is sized so a
  single stalled events batch never trips it, while the agent's whole drain
  (events chain + finish chain) can — `DRAIN_MAX_WAIT_MS`'s doc-comment in
  `groceries/scraper/src/command-report.ts` is the one place that arithmetic
  lives. A drain whose events flush is clean but whose finish is still in
  flight when the cap expires falls back — safe, because every event is
  already in and the run's fallback batch dedupes against them. A drain whose
  events flush is NOT clean is the lossy mode: the agent withholds the ack and
  the finish (review A2) and the run can only post the last ≤100 lines (see
  the accepted trade-off below).
- **A dead or wedged agent is bounded at the quiet window.** The heartbeat is
  written from the same event loop that does the draining, so it is evidence
  that loop is still turning — not merely that the pid exists. When it stops,
  the run waits out one quiet window (15 s, 5 s on a signal) and reports
  itself: a run does not hang on a dead supervisor.
- **A live agent that never settles is bounded at the absolute cap (issue
  #102).** Unbroken heartbeats renew the quiet window but not
  `DRAIN_MAX_WAIT_MS` (120 s, measured from `.end`), and the cap covers the
  agent's whole drain — the events flush and the finish — not one POST. On
  expiry the run logs the typed warning and proceeds exactly as the
  dead-agent fallback does — no silent hang, and the operator sees a bound in
  the run log. The sizing (why 120 s, the quiet-window multiple, the run
  deadline) is stated once, on `DRAIN_MAX_WAIT_MS`.
- **The run owns the final tail (issue #105).** On every fallback — quiet
  window, cap, or a withheld ack — the run reads the last ≤100 lines of its
  own log (the contract's batch cap), posts them to the same
  `…/commands/:id/events` route the agent used, and only then posts the
  finish. Every event is numbered by its zero-based line in the log —
  the same numbering the agent used — so the Worker's
  `ON CONFLICT (command_id, seq) DO NOTHING` keeps a line both reporters sent
  exactly once. The read is a streaming pass with bounded memory (one 64 KiB
  chunk, one line capped at 32 KiB, and the 100-line window; a newline-free
  log is bounded by the per-line cap, issue #111 A4), not a whole-file read,
  so an unbounded log cannot cost the finish its memory. The rescue batch uses
  the agent's own POST policy — 30 s per attempt, 3 attempts (issue #111 A3) —
  because it only fires when the network is already degraded, the one moment a
  single short attempt is least likely to land; the signal path keeps one
  short attempt instead (systemd kills the cgroup at its stop timeout, so a
  long tail there would trade the finish for a tail that cannot land). A
  deploy that restarts the agent mid-run therefore no longer loses the
  per-store summary, match summary or `published N prices` line: the finished
  run delivers them itself.
- **Not fixed here.** Without `KillMode=process` in
  [ahaqqu/vps](https://github.com/ahaqqu/vps) the run still dies with the
  agent's cgroup (the row is closed, the night's work is not), and a run that
  crashes on its own still dies with its work.

The agent's hard timeout (`RUN_DEADLINE_MS` + 30 min of publish headroom, 120
min with the shipped defaults) is measured from the run's start, not from the
spawn: the timer anchors at the moment `<stateDir>/run.lock.json` names the
holder the agent spawned (issue #136), so the `flock -w` queue wait is not
charged to the run's budget. When the sidecar cannot be read (a read-only
state dir), the spawn anchor stays as the fallback. It remains authoritative:
a timed-out run is `failed` / exit 1 even if its own report races the
deadline. The handshake is bounded on both sides; a run that hangs after the
drain is killed
after a grace sized above its own fallback report (`RUN_EXIT_GRACE_MS`, 150 s),
so a wedged run can never wedge the agent's poll loop and a run that is still
delivering the fallback is not killed mid-report.

The invariants are unchanged. `run.lock` is still held by the **run** (flock
wraps the child), so the nightly's `flock -n` and the next on-demand run
cannot overlap a run that outlived its agent — the kernel holds the lock, not
the agent. The stale-lock breaker keeps working too: a run that outlives the
agent is exactly a live, young holder and is left alone until its lease
expires.

**Host follow-up ([ahaqqu/vps](https://github.com/ahaqqu/vps), not this
repo):** `KillMode=process` on `rumaq/systemd/rumaq-scraper-agent.service`.
With it, `systemctl restart` signals only the agent and the run keeps running
(measured on systemd 262: a backgrounded child of a stopped unit dies under
the default `control-group` and survives under `process`). Until that line
lands, a restart still kills the run — but the run's SIGTERM handler closes
its row instead of leaving it `running`, so there is no stuck command and no 409.

Accepted trade-off: if the agent is restarted mid-run, the live event stream
stops (nothing adopts the run) while the run keeps writing its log file and,
at its finish, posts the last 100 lines itself (issue #105). The operator
summary — per-store, match, publish — reaches the feed. Any line the dead
agent did not post and that falls outside that window is in the run's file and
the journal only. Those unstreamed lines are NOT marked `logTruncated` — that
flag means the agent's event buffer dropped lines, and a restart is a
different loss (the admin can read the file).

The same window bounds the other loss mode: the events flush itself never
completes. A permanently failing events POST exhausts its retry chain (the
policy is `POST_TIMEOUT_MS` × `POST_ATTEMPTS`); the agent withholds the ack
(review A2) and the run takes over — on the quiet window once the heartbeat
stops, or at the 120 s cap if the finish/timing carries it that far — and can
then post only the last ≤100 lines. The earlier
unposted lines stay in the run's file and the journal. One flag nuance: if the
agent's ring buffer had also dropped its head (>5000 buffered events or
512 KB) and the flush then fails permanently, the withheld path loses the
agent's `logTruncated` bit — the run's finish carries no such field, so
`finishScrapeCommand` records 0. The flag stays accurate on every path where
the agent posts its own finish.

A second consequence of that withheld path is deliberate: the agent declines
to be the run's backstop there. If the run is SIGKILLed or OOM-killed in the
≤15 s gap after writing `.end` (the quiet window before its fallback), nothing
closes the row and it waits for the Worker's 2 h stale sweep. The window is
short and the run is already alive and waiting when the agent decides;
posting the finish instead would make the command terminal and make the tail
undeliverable by construction.

## Shadow-OCR audit (opt-in — enabling it is a HOST change)

The shadow audit re-OCRs a sample of fresh brochure pages with a second model
and diffs the extraction (issue #367; honest counting + a run cap in the #373
review). It is **measurement only** — shadow results never enter products,
matching, publishing or the run report's contract fields — and it **never fails
a store**.

| env var                       | default       | meaning                                                                |
| ----------------------------- | ------------- | ---------------------------------------------------------------------- |
| `RUMAQ_OCR_AUDIT`             | `off`         | `off` · `all` · `sample:N` (1-in-N fresh pages). Unrecognised = `off`. |
| `RUMAQ_OCR_AUDIT_MODEL`       | the OCR model | the shadow model (a different model makes the diff cross-model).       |
| `RUMAQ_OCR_AUDIT_MAX_SAMPLES` | `12`          | **per run**, spread across the stores in scope.                        |

The run cap is the point of the #367 repair: the old audit could spend every
sample in one store (36 of its 42 lifetime samples were Indomaret pages from a
single run, all 503-failed). A failed sample now spends its slot and is counted
— one transient retry per sample — and `status.json` carries the honest
`monitoring.audit = { sampled, failed, diffs }` (run total and per store)
instead of silently omitting `audit`.

Each store re-derives its share from what is **left** when it starts, so the
spread holds for any store count: 12 samples over 9 stores is 1,1,1,1,1,1,2,2,2
— every store measured, never more than 12 calls. A store in scope that does
not OCR (a catalog store) opens no share and simply leaves the budget to the
stores that do.

**Host change, not a repo change.** This repository ships no unit, timer or env
file. To enable the audit on the box, set the variables in the systemd unit /
environment for `rumaq-scraper` in [ahaqqu/vps](https://github.com/ahaqqu/vps)
under `rumaq/` and re-run its root applier — never edit the box directly and do
not add a second bootstrap path here. Until that lands, production runs with the
audit off (zero extra calls, byte-for-byte the pre-audit behaviour).

Cost: at most `RUMAQ_OCR_AUDIT_MAX_SAMPLES` extra vision calls per night when
healthy (plus up to one retry per failed sample). 12 is the shipped default:
enough to measure a ~1,000-row night without materially raising the AI bill
(per-stage spend lands in status.json's `ai.usage`).

## Box state dump (read-only diagnosis)

```sh
./scripts/vps-state.sh              # status.json + rejected-items.log tail
./scripts/vps-state.sh hypermart    # + that store's outbox listing
```

Uses `RUMAQ_VPS_HOST` (default `rumaq-vps`); sudo-cats the group-only state
dir — expect one sudo password prompt over the TTY.

## 1 kg catalog anchor repair (guarded, dry-run by default)

The local `catalog.json` anchor for the 1 kg Fitmee pack was damaged to the
280 g price (62,700 instead of 206,100) by the sizeless-key bug (#116). The
anchor is gate 5's price-ratio plausibility input and the verifier's price
hint, so the wrong value flags a correct 1 kg match on the first post-guard
run. `scripts/repair-catalog.sh` repairs exactly that anchor:

```sh
./scripts/repair-catalog.sh --remote rumaq-vps          # dry run (default)
./scripts/repair-catalog.sh --remote rumaq-vps --apply  # repair
```

The dry run prints the state-dir facts, the run-lock state, the target entry
with its **actual** key spelling and current values, the Fitmee rows in
`catalog.json` and in the cached canonical index (read-only), and the planned
repair. It writes nothing — not even `run.lock`.

`--apply` is the only writer, and the guard must confirm all of:

- the entry is **Fitmee Beras Porang**: all three family tokens (fitmee, beras,
  porang) appear across the key, name, brand and `nameVariants` (for an index
  row: key, canonical name, brand and alias names). A same-brand different
  product such as `fitmee-saus----1kg` is reported, never repaired;
- the key's unit segment is spelled exactly `1kg` (another 1 kg spelling is
  reported, never rewritten — the publication uses the entry's own key);
- `unit` is `"1kg"`;
- `lastPrice` is 62,700 and `lastEffectiveUnitPrice` is 62,700 or `null` (an
  absent field is not null and is refused).

It then writes a `catalog.json.bak-<UTC>` backup, a random `mktemp` temp file
in the state dir (its mode set on the open descriptor, never by path), renames
it over `catalog.json` after proving the renamed file is the very inode it
verified, and reloads to verify the same entry count with exactly those two
fields changed. `lastSeenAt`, `appearanceCount`, `firstSeenAt`, `storesFound`,
the sizeless `----` entry and the canonical index are never touched.
`--apply` creates `catalog.json.bak-*` and, if missing, `run.lock`; neither
mode ever removes `run.lock`.

Both modes refuse while a run holds `<state-dir>/run.lock` (`flock -n`), so run
it outside the nightly window. `--apply` creates the lock file if it is
missing; a dry run only ever opens an existing one, read-only. A local run
must be the state dir's owner: it refuses root (a root run would leave a
root-owned catalog and `run.lock`, breaking the next `saveCatalog`). Exit
codes: `0` repaired, already repaired or a dry run; `1` write/verification
failure (the catalog is left, or restored from the backup); `2` usage — an
invalid `--remote` host, a local run as root; `3` lock held; `4` state error
(missing state dir/catalog, corrupt JSON, a catalog owned by another user, no
runtime); `5` guard refusal (nothing written); `255` in `--remote` mode means
ssh itself failed and is named as such (the remote exit code is relayed
otherwise).

`--remote` requires a plain `host` or `user@host` (an ssh alias is fine):
anything else — including a host that starts with `-` — is a usage error, and
`ssh` is still called with `--` before the destination. It ships this same
script over ssh and runs it as `rumaq-scraper` (`sudo -u`, one password prompt
over the TTY) against `/var/lib/rumaq-scraper`, so a repair never leaves a
root-owned catalog behind. The JSON is read and edited with bun (or node) —
`jq` is not installed on the box.

Run the apply only after the sized-key guard (#124) is deployed: before it, the
next unguarded run can re-damage the anchor by writing the 1 kg item's price
onto the wrong key. Once the guard is live the repair is idempotent (a second
run is a no-op) and the first 1 kg sighting would also self-heal the anchor.

## Publish contract sync

`contract/` is vendored from RumaQ at `contract/CONTRACT_SOURCE_SHA` — the
whole tree, including `contract/fixtures/`. To sync:

```sh
./scripts/sync-contract.sh <rumaq-sha>   # or no arg for RumaQ main HEAD
./scripts/test.sh contract-sync
./scripts/test.sh unit groceries-scraper
# open a PR with the diff
```

Never edit `contract/` directly — CI's `check-contract-sync.sh` (pinned mode)
compares every file against the pinned SHA, fixtures included, so a hand edit,
a deleted fixture or an unexpected extra fixture fails the build. The gate
fetches one source archive from codeload (no unauthenticated REST API) with a
10 s connect / 120 s total timeout. A weekly scheduled job
(`contract-drift.yml`) files a "Contract drift" issue that lists the
added/removed/changed files when RumaQ main moves ahead.

## Concurrent-deploy rule

RumaQ #387 removed its `scraper/` (split complete), closing the
last-upload-wins window — while it was open, a "fix deploy" run from the RumaQ
checkout shipped that repo's pre-#2 scraper to this box and produced the
2026-11-03 nightly's repeat 413 (issue #8) with nothing in the run's own
output to say so; the build-provenance stamp above is the guard against any
recurrence. Only this repo ships now; RumaQ's `deploy.sh vps` is gone from its
main tree — if you find yourself running it, you are in the wrong checkout.
