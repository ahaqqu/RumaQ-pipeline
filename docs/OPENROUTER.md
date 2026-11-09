# OpenRouter is the single AI access point

The pipeline reaches every model through [OpenRouter](https://openrouter.ai):
one credential (`OPEN_ROUTER_KEY`), one credit pool, one usage report. The
`@google/genai` SDK is gone from `src/` — its last import lives in the OCR-lab
benchmark harness (see [Carve-out](#carve-out-the-ocr-lab) below).

## What goes over the wire

| Stage     | Endpoint                    | Default model                          | Env knob                                          |
| --------- | --------------------------- | -------------------------------------- | ------------------------------------------------- |
| Vision    | `POST /chat/completions`    | `google/gemini-3.8-flash` (chain of 5) | `OCR_MODEL_CHAIN` / `OCR_MODEL`                   |
| Verifier  | `POST /chat/completions`    | same chain                             | `OCR_VERIFIER_MODEL_CHAIN` / `OCR_VERIFIER_MODEL` |
| Embedding | `POST /embeddings`          | `google/gemini-embedding-001`          | `EMBEDDING_MODEL`                                 |
| Decisions | `POST /api/alpha/decisions` | `perplexity/pplx-decider-v1.2`         | `DECISION_MODEL`                                  |

A scalar pin collapses the chain to one rung (failover off); a comma-separated
chain replaces it wholesale. Model ids are OpenRouter wire ids, not bare Google
ids.

Requests are the documented OpenAI-compatible shapes:

- chat: `{ model, messages: [{ role: "user", content: [ {type:"text",text}, {type:"image_url",image_url:{url:"data:<mime>;base64,…"}} ] }], temperature, seed, max_tokens }`;
  the reply is `choices[0].message.content` (JSON parsed by the existing
  validator — no response schema, same prompt text, `OCR_PROMPT_HASH` unchanged).
- embeddings: `{ model, input: [string, …] }` in batches of 100; vectors are
  ordered by their `index`, which is what keeps cache keys aligned.

## Retry ownership

The client makes **one HTTP attempt per call** when a stage builds it
(`retries: 0`). The stage ladders (`withQuotaPolicy`) own retries, their
backoff/jitter, and the model-chain advance; a client-level retry on top would
double-spend quota and skew the verifier's per-pair budget. A 402
(`payment required` / `insufficient credit`) classifies as quota exhaustion —
retrying cannot help, so it fails fast and the run degrades on its normal path.

## Cache identity (no re-embedding on the move)

The wire id is `google/gemini-embedding-001`; the disk cache stores the bare
`gemini-embedding-001` identity it has always stored. `embeddingCacheModel()`
strips the provider prefix at the lookup — OpenRouter is a pass-through for
that model, so the existing ~900 vectors remain comparable and the first run
after the move embeds only new names. A genuine model change still changes the
identity and discards the cache, as before.

**This equality is the migration's one unprovable-by-test assumption.** A
matching dimension does not prove a matching vector space: two 3072-d builds
from different model versions are not comparable, and comparing against the
wrong space would neither error nor redden a run — it would quietly change
what matches (cross-store links lost, or wrong pairs pushed at the verifier).
The [post-topup probe](#post-topup-probe) therefore measures it against a
vector already in `embeddings.json`; **it must show `cosine >= 0.999` before the
first nightly**. If it does not, rebuild the cache instead of comparing it:
`embeddings.json` may be deleted (or the model identity changed) so every name
is re-embedded in the new space — one night of extra embedding spend, never a
night of silent mismatches.

## Usage accounting

Every billable reply folds the provider's `usage` block into
`status.json`'s `ai.usage.{ocr,verifier,embedding}` — `calls`, `tokensIn`,
`tokensOut`, `cost` (USD, 6-dp) and `costMissing` (replies that carried no
cost, so a total is never silently incomplete). The accumulator is the status
object's own field and status.json is written on every exit, so a failure later
in the run keeps what was already spent. The journal prints one
`[usage] ocr …; verifier …; embedding …` line when any call was made.

The strict run-report contract has no usage block, so this data rides
`status.json` only; surfacing it in the report needs a contract PR in RumaQ.

## Env migration (one-time, operator-owned)

The box's `/etc/rumaq/scraper.env` needs `OPEN_ROUTER_KEY` (already there for
decisions) and, only if overriding, the new `OCR_*` / `EMBEDDING_MODEL` names.
`GEMINI_API_KEY`, `GEMINI_MODEL*` and `GEMINI_VERIFIER_MODEL*` are not read at
all — there is no deprecated fallback, so a stale name silently lands on the
shipped defaults. No data migration, no cache invalidation, no state reset.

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

## Post-topup probe

After the owner tops up OpenRouter credit, this is the end-to-end check. It
exercises both wire paths, prints what the provider charged, **and** measures
the migration assumption above: one name already in the state dir's
`embeddings.json` is re-embedded and compared with its cached vector. Two calls
total, a fraction of a cent.

```sh
cd groceries/scraper
OPEN_ROUTER_KEY='<key>' STATE_DIR=/var/lib/rumaq-scraper bun -e '
import { Effect } from "effect";
import { readFileSync } from "node:fs";
import { createOpenRouterClient } from "./src/util/openrouter.ts";
import { cosineSimilarity, embeddingCacheModel } from "./src/match/embedding.ts";
const WIRE = "google/gemini-embedding-001";
const client = createOpenRouterClient();

// 1. cache compatibility: a Google-era vector vs a fresh OpenRouter vector.
const cache = JSON.parse(readFileSync(`${process.env.STATE_DIR}/embeddings.json`, "utf8"));
const name = Object.keys(cache.vectors)[0];
const fresh = await Effect.runPromise(client.embed({ model: WIRE, input: [name] }));
console.log({
  cachedModel: cache.model,
  expectedModel: embeddingCacheModel(WIRE),
  name,
  dims: fresh.vectors[0]?.length,
  cosine: cosineSimilarity(cache.vectors[name], fresh.vectors[0]),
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

- `cachedModel: 'gemini-embedding-001'` and `expectedModel: 'gemini-embedding-001'`
  — the identity the file has always carried, still the identity this build
  looks up;
- `cosine: 1` (accept **≥ 0.999**; anything lower means the two transports do
  **not** share a vector space — stop and rebuild the cache, see
  [Cache identity](#cache-identity-no-re-embedding-on-the-move));
- `dims: 3072`, `reply: 'ok'`, both costs a small positive number.

`OpenRouterError … status: 402` means the credit has not landed; `status: 401`
means the key is wrong; `404` means the model id is not in the listing that
serves it. The post-deploy selfcheck reads **both** OpenRouter listings and
checks each id against the one that can serve it: the OCR chain against the
default `GET /api/v1/models` (the chat catalog), and `EMBEDDING_MODEL` against
`GET /api/v1/models?output_modalities=embeddings` (the embeddings catalog). The
default listing is filtered to chat models and omits every embedding-only id —
`google/gemini-embedding-001` is servable and listed only under
`output_modalities=embeddings` — so a green selfcheck rules the 404 out for the
configured chain ids and for `EMBEDDING_MODEL`, and a red one names the listing
it checked.

## Rollback

Revert the migration commit (`git revert <sha>`): `src/util/gemini.ts`,
`src/ocr/gemini.ts` and the Google-SDK call sites come back, and the box env
needs `GEMINI_API_KEY` plus the old `GEMINI_MODEL*` names again. The embedding
cache stays valid in both directions because the cache identity was never
changed, and items already published are unaffected.

## Carve-out: the OCR-lab

`groceries/scraper/scripts/ocr-lab/` still imports `@google/genai` and reads
`GEMINI_API_KEY`, sending bare ids such as `gemini-3.8-flash`. That is
deliberate: the lab is the benchmark harness for prompt generation config, its
results are recorded per candidate prompt, and moving its transport in the same
PR would confound a transport change with the prompt verdicts it exists to
measure. The benchmark migration is its own task; until then the lab stays the
one Google-SDK surface in the repository, and `./scripts/ocr-lab.sh run
--dry-run` must stay green.
