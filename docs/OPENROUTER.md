# OpenRouter is the single AI access point

The pipeline reaches every model through [OpenRouter](https://openrouter.ai):
one credential (`OPEN_ROUTER_KEY`), one credit pool, one usage report. The
`@google/genai` SDK is gone from `src/` — its last import lives in the OCR-lab
benchmark harness (see [Carve-out](#carve-out-the-ocr-lab) below).

## What goes over the wire

| Stage     | Endpoint                    | Default model                  | Env knob             |
| --------- | --------------------------- | ------------------------------ | -------------------- |
| Vision    | `POST /chat/completions`    | `google/gemini-3.8-flash`      | `OCR_MODEL`          |
| Verifier  | `POST /chat/completions`    | `google/gemini-3.8-flash`      | `OCR_VERIFIER_MODEL` |
| Embedding | `POST /embeddings`          | `qwen/qwen3-embedding-8b`      | `EMBEDDING_MODEL`    |
| Decisions | `POST /api/alpha/decisions` | `perplexity/pplx-decider-v1.2` | `DECISION_MODEL`     |

Each stage runs ONE model id — the vision fallback chain is retired (owner's
fail-closed rule: a failed night is retried, wrong rows are harder to repair
than a re-ingest). A retryable failure (429/5xx/timeout) retries the SAME id
with backoff; a spent ladder fails the page, the store and the run visibly.
Issue #190 sharpened "timeout": the per-attempt abort governs the body read
too, so a body read it cuts off is a timeout — retryable like any transport
failure — while a COMPLETE body that is not JSON stays a fatal payload
problem. The env vars are deliberate overrides, trimmed, with a blank value
meaning the shipped default; the retired `OCR_MODEL_CHAIN` /
`OCR_VERIFIER_MODEL_CHAIN` are ignored. Model ids are OpenRouter wire ids,
not bare Google ids.

Requests are the documented OpenAI-compatible shapes:

- chat: `{ model, messages: [{ role: "user", content: [ {type:"text",text}, {type:"image_url",image_url:{url:"data:<mime>;base64,…"}} ] }], temperature, seed, max_tokens, reasoning }`;
  the reply is `choices[0].message.content` (JSON parsed by the existing
  validator — no response schema, same prompt text, `OCR_PROMPT_HASH` unchanged).
  A reply cut at the provider's token budget arrives as `finish_reason: "length"`
  (reasoning tokens count against it), so `createOcr` fails that page with its
  own `OcrError` naming the finish reason and the completion-token count —
  metered first, because the call was billed — instead of reporting it as broken
  JSON or an empty answer. The client carries `finishReason` on every
  `ChatResult` for exactly this check.
  `reasoning` is optional and omitted entirely when unset: production sends no
  reasoning budget, so its bodies are byte-identical to the pre-field ones. It is
  OpenRouter's normalised control — `{ max_tokens: 0 }` disables thinking,
  `{ effort: "low" | "medium" | "high" }` bounds it — validated once by
  `chatReasoningSchema` (`src/util/openrouter.ts`), which the bench's
  `--reasoning` flag and the run-file schema both reuse. `scripts/bench.sh run
  --task vision --reasoning …` is the only caller that sets it today; it exists
  to measure what thinking costs per page.
- embeddings: `{ model, input: [string, …] }` in batches of 100; vectors are
  ordered by their `index`, which is what keeps cache keys aligned.

## Retry ownership

The client makes **one HTTP attempt per call** when a stage builds it
(`retries: 0`). The stage ladders (`withQuotaPolicy`) own retries and their
backoff/jitter, on the same model id; a client-level retry on top would
double-spend quota and skew the verifier's per-pair budget. A 402
(`payment required` / `insufficient credit`) classifies as quota exhaustion —
retrying cannot help, so it fails fast and the page/store fails closed on its
normal path.

## Cache identity (the model id — no dual-write, no migration)

The disk cache is keyed by the model identity `embeddingCacheModel()` derives
from the wire id. The default `qwen/qwen3-embedding-8b` has no prefix to strip,
so the lookups key `qwen/qwen3-embedding-8b`; the gemini era wrote the bare
`gemini-embedding-001`. **The switch therefore self-invalidates the ~900
gemini-era vectors**: `loadEmbeddingCache` sees a different `model` and starts
empty, the first nightly re-embeds the cached names once, and every run after
that hits its own cache. That is the whole migration — no dual-write, no
backfill, no compatibility shim. Comparing vectors from different models would
neither error nor redden a run; it would quietly change what matches, so a
foreign cache is discarded rather than trusted.

The one transformation kept is the `google/` prefix strip, and it is now the
**rollback path**: setting `EMBEDDING_MODEL=google/gemini-embedding-001`
resolves to the bare `gemini-embedding-001` identity and reuses the gemini-era
cache. That window closes on the first successful qwen run: the state dir holds
one `embeddings.json`, and the run save rewrites it in the compact float32
format (#63 — see
[DEPLOY.md](DEPLOY.md#embedding-cache-format-and-memory-bound-issue-63)), so the
gemini-era vectors are replaced (not pruned, not kept aside) by qwen ones. A rollback after
that re-embeds the catalog — one cache fill, and no data loss, since vectors are
derived data and `catalog.json` is untouched. A same-id re-probe still has a
place when the provider changes underneath a model: the
[post-deploy probe](#post-deploy-probe) checks that a fresh vector matches the
cached one (`cosine >= 0.999`) and that the cache names the configured model; if
it does not, delete `embeddings.json` and let the next run re-embed rather than
compare across spaces.

## Usage accounting

Every billable reply folds the provider's `usage` block into
`status.json`'s `ai.usage.{ocr,verifier,embedding,decision}` — `calls`,
`tokensIn`, `tokensOut`, `cost` (USD, 6-dp) and `costMissing` (replies that
carried no cost, so a total is never silently incomplete). The accumulator is
the status object's own field and status.json is written on every exit, so a
failure later in the run keeps what was already spent. The journal prints one
`[usage] ocr …; verifier …; embedding …; decision …` line when any call was
made.

The stages share one accounting rule but two wires: the chat/embeddings
endpoints of `util/openrouter.ts` report `prompt_tokens`/`completion_tokens`,
while the decisions endpoint (`categorize/decision.ts`, OpenRouter's alpha
API) reports `input_tokens`/`output_tokens`. Each client normalises its own
wire into the same `OpenRouterUsage`, so the accumulator never has to know
which endpoint a number came from.

`decision` is the taxonomy classifier (issue #537): it runs on every run and
made ~1,412 calls (~$0.06) on one 2026-11-09 night with no metering at all.
It is metered like the rest — a cache hit makes no call and records nothing,
and a 2xx the classifier could not use still counts (the reply was billed), so
an unparseable answer's `DecisionError` carries its `usage` instead of
discarding it.

Since the RumaQ #537 contract revision the run report carries the same four
stage entries as a typed `ai.usage` block (contract v0.3.0), so the night's
spend reaches the backend instead of living only on the box.
`docs/plan/pipeline-contract.md` §8.5 in RumaQ documents the report shape.

## Verifier prompt identity

Spend is not the only thing a run report has to answer: since pipeline #83
(contract v0.4.0) it also names the verifier prompt that produced the night's
decisions, as `ai.verifierPrompt = { version, id, sha256 }` beside
`ai.usage`. The values live next to the template they describe
(`src/ocr/verify.ts`: `VERIFIER_PROMPT_VERSION` / `VERIFIER_PROMPT_ID` /
`VERIFIER_PROMPT_HASH`) and are the SAME constants the verifier bench records,
so a shadow run and a live run of one build cannot name different prompts.

`sha256` is the template's digest as **bare lowercase hex** — the contract's
`/^[0-9a-f]{64}$/` rejects the bench store's `sha256:` display prefix, which is
re-added only on the bench side. `version` is a positive integer, so 0 is never
a stand-in for "absent".

The field is additive-nullish end to end: old reports without it stay valid and
a report that predates this revision still parses. It is a property of the
BUILD, not of the calls made, so it rides every live report — including a night
with zero verifier calls — and never a dry run (which posts nothing).

The trustworthiness argument is one test: `test/ocr/verify.test.ts` computes
`sha256(AI_PROMPT_TEMPLATE)` and requires it to equal the committed
`VERIFIER_PROMPT_HASH`. Edit the prompt without moving the identity and the
suite fails, so no report can label new verdicts with an old prompt. The bench
registry (`VERIFIER_PROMPT_HISTORY`) then refuses a `(version, hash)` pair it
never measured, requires the pair to be the one production reports, and — so a
version always names ONE prompt text — refuses two hashes under one version as
well as one hash under two versions. That keeps the committed shadow run
readable as v1 while making a v2 report unambiguous about which v2 text
produced it.

## Env migration (one-time, operator-owned)

The box's `/etc/rumaq/scraper.env` needs `OPEN_ROUTER_KEY` (already there for
decisions) and, only if overriding, the new `OCR_*` / `EMBEDDING_MODEL` names.
`GEMINI_API_KEY`, `GEMINI_MODEL*` and `GEMINI_VERIFIER_MODEL*` are not read at
all — there is no deprecated fallback, so a stale name silently lands on the
shipped defaults. No data migration and no state reset. The embedding cache is
invalidated **once** by the qwen switch (its identity is the model id, see
[Cache identity](#cache-identity-the-model-id--no-dual-write-no-migration)) —
the first nightly re-embeds the cached names.

The host template lives in `ahaqqu/vps` (`rumaq/env/scraper.env.example`) and
**needs a companion PR in that repo**: it still documents only `GEMINI_API_KEY`
and the retired `GEMINI_MODEL*` overrides and carries no `OPEN_ROUTER_KEY` line,
so a fresh env created from it after this PR merges would hand the nightly no
usable key — every store failing through per-store isolation and the embedding
stage failing closed. Template ownership is a code change in `ahaqqu/vps`, not
a box edit; the two PRs should land together.

Since issue #58 the run itself also refuses to start without the key (typed
`missing credential: OPEN_ROUTER_KEY`, zero fetch attempts) and the deploy
self-check authenticates it (`openrouter-auth`, `GET /key`) instead of only
reading the public catalog. Both gates and the operator rotation sequence are
in
[DEPLOY.md](DEPLOY.md#openrouter-credential-preflight-and-key-rotation-issue-58).

## Post-deploy probe

After a model switch, and whenever the provider changes under a model, this is
the end-to-end check. It exercises both wire paths, prints what the provider
charged, **and** measures the cache assumption above: one name already in the
state dir's `embeddings.json` is re-embedded and compared with its cached
vector. Two calls total, a fraction of a cent. (Run one nightly after a switch
first, so the cache is in the configured model's space and there is a vector to
compare.)

```sh
cd groceries/scraper
OPEN_ROUTER_KEY='<key>' STATE_DIR=/var/lib/rumaq-scraper bun -e '
import { Effect } from "effect";
import { createOpenRouterClient } from "./src/util/openrouter.ts";
import { cosineSimilarity, embeddingCacheModel } from "./src/match/embedding.ts";
import { loadEmbeddingCache } from "./src/match/catalog-store.ts";
import { cacheGet } from "./src/match/embedding-cache.ts";
const WIRE = "qwen/qwen3-embedding-8b";
const client = createOpenRouterClient();

// 1. cache compatibility: a cached vector vs a fresh vector from the same id.
// Read through the production loader (header + base64 float32, issue #63) — a
// file from another model comes back empty, which fails the probe below
// loudly instead of comparing across spaces.
const cache = await Effect.runPromise(
  loadEmbeddingCache(`${process.env.STATE_DIR}/embeddings.json`, embeddingCacheModel(WIRE))
);
const name = cache.ids[0];
const fresh = await Effect.runPromise(client.embed({ model: WIRE, input: [name] }));
console.log({
  cachedModel: cache.model,
  expectedModel: embeddingCacheModel(WIRE),
  name,
  dims: fresh.vectors[0]?.length,
  cosine: cosineSimilarity(cacheGet(cache, name), fresh.vectors[0]),
  embedCost: fresh.usage.cost,
});

// 2. the chat path (the OCR/verifier wire).
const chat = await Effect.runPromise(
  client.chat({ model: "google/gemini-3.8-flash", text: "Reply with the single word: ok", maxTokens: 8 })
);
console.log({ reply: chat.text.trim(), chatCost: chat.usage.cost });
'
```

Expected:

- `cachedModel: 'qwen/qwen3-embedding-8b'` and
  `expectedModel: 'qwen/qwen3-embedding-8b'` — the configured model is the one
  that wrote the cache, so the vectors are comparable;
- `cosine: 1` (accept **≥ 0.999**; anything lower means the cached vector is
  from another space or the provider's build moved — stop and rebuild the
  cache, see [Cache identity](#cache-identity-the-model-id--no-dual-write-no-migration));
- `dims` is the configured model's dimension, `reply: 'ok'`, both costs a small
  positive number.

`OpenRouterError … status: 402` means the credit has not landed; `status: 401`
means the key is wrong; `404` means the model id is not in the listing that
serves it. The post-deploy selfcheck reads **both** OpenRouter listings and
checks each id against the one that can serve it: `OCR_MODEL` and
`OCR_VERIFIER_MODEL` against the default `GET /api/v1/models` (the chat
catalog), and `EMBEDDING_MODEL` against
`GET /api/v1/models?output_modalities=embeddings` (the embeddings catalog). The
default listing is filtered to chat models and omits every embedding-only id —
`qwen/qwen3-embedding-8b` is servable and listed only under
`output_modalities=embeddings` — so a green selfcheck rules the 404 out for the
configured vision ids and for `EMBEDDING_MODEL`, and a red one names the
listing it checked. Both are HARD failures: with no fallback behind either id,
an id the catalogue does not carry is a dead nightly job, not a skippable
candidate.

## Rollback

Revert the migration commit (`git revert <sha>`): `src/util/gemini.ts`,
`src/ocr/gemini.ts` and the Google-SDK call sites come back, and the box env
needs `GEMINI_API_KEY` plus the old `GEMINI_MODEL*` names again. Items already
published are unaffected.

Rolling the **embedding model** back is separate: set
`EMBEDDING_MODEL=google/gemini-embedding-001` (and restore
`EMBEDDING_AUTO_MATCH` to the gemini-era value from the same commit). The
`google/` prefix strip resolves the old bare `gemini-embedding-001` cache
identity, so the gemini-era vectors are reused **only if the qwen switch has not
run yet** — the first successful qwen run overwrites the single
`embeddings.json` with qwen-keyed vectors, and the rollback then re-embeds the
catalog once. No state is lost either way: `catalog.json` never holds vectors,
and the cache is a pure fill. Reverting the constant alone is also safe in the
other direction: the qwen cache simply stops being read.

## Carve-out: the OCR-lab

`groceries/scraper/scripts/ocr-lab/` still imports `@google/genai` and reads
`GEMINI_API_KEY`, sending bare ids such as `gemini-3.8-flash`. That is
deliberate: the lab is the benchmark harness for prompt generation config, its
results are recorded per candidate prompt, and moving its transport in the same
PR would confound a transport change with the prompt verdicts it exists to
measure. The benchmark migration is its own task; until then the lab stays the
one Google-SDK surface in the repository, and `./scripts/ocr-lab.sh run
--dry-run` must stay green.
