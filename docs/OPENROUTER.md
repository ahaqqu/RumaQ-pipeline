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
strips the provider prefix at the lookup, so the existing ~900 vectors remain
valid and the first run after the move embeds only new names. A genuine model
change still changes the identity and discards the cache, as before.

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

## Post-topup probe

After the owner tops up OpenRouter credit, this is the end-to-end check (it
exercises both wire paths and prints what the provider charged):

```sh
cd groceries/scraper
OPEN_ROUTER_KEY='<key>' bun -e '
import { Effect } from "effect";
import { createOpenRouterClient } from "./src/util/openrouter.ts";
const client = createOpenRouterClient();
const embed = await Effect.runPromise(
  client.embed({ model: "google/gemini-embedding-001", input: ["probe"] })
);
const chat = await Effect.runPromise(
  client.chat({ model: "google/gemini-3.8-flash", text: "Reply with the single word: ok", maxTokens: 8 })
);
console.log({
  dims: embed.vectors[0]?.length,
  embedCost: embed.usage.cost,
  reply: chat.text.trim(),
  chatCost: chat.usage.cost,
});
'
```

Expected: exit 0, `dims: 3072`, `reply: 'ok'`, both costs a small positive
number. `OpenRouterError … status: 402` means the credit has not landed;
`status: 401` means the key is wrong; `404` means the model id is not in the
catalog (run `./scripts/ocr-lab.sh run --dry-run` and the nightly selfcheck to
confirm).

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
