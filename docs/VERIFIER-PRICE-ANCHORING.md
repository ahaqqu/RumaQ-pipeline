# Verifier price anchoring — the probe and the fix

**Run:** 2026-11-09 · issue **#80** · `google/gemini-3.8-flash` · 177 calls over
the frozen v1 sample · **measured $0.130414** from the provider's `usage.cost`
· **anchoring supported in direction** (single sample per arm — see _How much
one replay is worth_), and the shipped fix is the price **instruction**
(prompt v2), not price removal.

> **Evidence (committed):**
> [`benchmarks/verifier/probes/2026-11-09-price-anchoring.json`](../benchmarks/verifier/probes/2026-11-09-price-anchoring.json)
> (every prompt sent, raw response, verdict, latency, tokens, cost, the selection
> and the spend gate) ·
> [`2026-11-09-price-anchoring.md`](../benchmarks/verifier/probes/2026-11-09-price-anchoring.md)
> (generated from the JSON, never hand-edited) · the harness is
> `./scripts/bench.sh probe --task verifier`.

## The finding this probe tests

The shadow run (#77, PR #79) asked the production prompt and the decider the
same question over the same frozen pairs. On identical products (same key, name,
brand, unit and store; only the price differs) the production prompt answered
**NO on 6 of 11** pairs with a price gap, while the decider — which never sees a
price — answered SAME; all **305** equal-price controls were YES/YES. The
production prompt was the only arm carrying prices and stores. Two explanations
fit that split:

1. **price anchoring** — the model answers "are these the same _offer_" and the
   price gap decides the answer; or
2. **legitimate disambiguation** — the only identity disagreement, `Fitmee
   Beras Porang` (no unit, Rp 62,700 vs Rp 206,100/1 kg), differs by a unit, so
   the NO could be the missing-size rule working as intended.

The probe separates those explanations before any production prompt changed.

## The probe

Three variants of the **same** pre-#80 prompt, over the **same** 59 frozen
pairs, measured once each:

| Variant            | What changes        | Prompt                                                                                                                     |
| ------------------ | ------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `baseline`         | nothing             | the pre-#80 production prompt (v1), price and store lines present                                                          |
| `price-stripped`   | the **data**        | the same v1 prompt with the store and `Rp` amount removed from both product lines                                          |
| `price-instructed` | the **instruction** | the same v1 prompt plus one line: _a price difference between stores is expected and must not affect the identity verdict_ |

The baseline is pinned to the prompt the committed shadow run recorded
(`sha256:9ce5ddc4…`, the run file's own `prompt.hash`); the instruction variant
is **byte-identical to the shipped v2 template** (`sha256:01274416…`) and a test
asserts that equality, so the arm that won is exactly the prompt production now
sends.

**Sample** (deterministic, committed): the 11 gapped self-pair controls
(`reason = price_ratio`) + all 28 identity pairs + 20 of the 305 equal-price
controls (`reason = taxonomy`, `itemPrice === entryPrice`) drawn by ascending
`sha256("price-anchoring-2026-11-09:<pair id>")`. Selection
`sha256:0b939276…`, sample manifest `sha256:121920cf…` (v1). 59 pairs × 3 arms =
177 calls, one attempt each, production `temperature 0` / `seed 42`.

**Spend:** projected **$0.1650** before the run from the committed run's measured
per-pair costs (59/59 pairs priced directly), cap **$0.17**, actual
**$0.130414**. The issue's ~$0.00033/call estimate was 1.8× under the shadow
run's measured mean ($0.000592) and 2.25× under this probe's ($0.000737); the
next probe should project from a committed run, not from the issue text.

## Result

| Arm                | Gapped YES / 11 | Identity YES / 28 | Equal-price YES / 20 | Calls | Cost      |
| ------------------ | --------------- | ----------------- | -------------------- | ----- | --------- |
| `baseline`         | 7               | 1                 | 20                   | 59/59 | $0.053271 |
| `price-stripped`   | **11**          | 3                 | 20                   | 59/59 | $0.034027 |
| `price-instructed` | **11**          | 1                 | 20                   | 59/59 | $0.043116 |

Latency p50/p95: baseline 2 827 / 13 562 ms, stripped 2 502 / 13 102 ms,
instructed 2 587 / 5 348 ms.

**The 11 gapped controls.** The baseline re-run reproduced 4 of the committed
run's 6 NOs (`p206`, `p286`, `p327`, `p329`); `p047` and `p333` came back YES —
the provider's seed is best-effort, so a single replay is not exact. Both
variants answered **YES on all 11**, including all 6 pairs the committed run had
called NO. Stripped and instructed each flipped every NO the baseline produced.

**Flips against the baseline** (yes/no only; 6 for stripped, 4 for instructed):

| Pair                   | Group          | Baseline | Stripped | Instructed | Note                                                                                     |
| ---------------------- | -------------- | -------- | -------- | ---------- | ---------------------------------------------------------------------------------------- |
| p206, p286, p327, p329 | gapped control | NO       | YES      | YES        | the four NOs that reproduced                                                             |
| p228                   | identity pair  | NO       | YES      | NO         | Indomie `68 gr` vs `72 g`: the prompt's own rule says different pack sizes are DIFFERENT |
| p330                   | identity pair  | NO       | YES      | NO         | `Fitmee Beras Porang`, no unit vs 1 kg — the #79 disagreement                            |

**The equal-price sample had no regression:** 20/20 YES in every arm.

**How much one replay is worth.** The baseline arm is not deterministic: the
committed run answered NO on 6 of these 11 controls, this replay on 4, and the
two disagreements (`p047`, `p333`) came back YES on the same prompt bytes, model
id, temperature and seed — the provider's seed is best-effort. Every arm was
measured **once**, so the table is one draw per pair, not a rate. What carries
the result is the paired comparison: of the 11 controls, 4 were NO in the
baseline and all 4 were YES in each variant (exact one-sided p = 0.0625,
McNemar); counting the two pairs the committed run had also called NO, each
variant answered YES on all 6 distinct pairs v1 ever split. That supports the
**direction** — v1 lets price decide identity and both fixes stop that — and it
does not measure the **magnitude**: 0 of 11 under v2 bounds the residual split
rate only at ≈24% (95% one-sided; ≈28% two-sided), so "11/11" is the sample
size talking, not a probability, and the instruction cannot be claimed to remove
every price-driven split. A repeat is therefore **not required to ship** (every
flipped control is objectively the same product and both candidate fixes remove
the split) but **is required to state a rate**. The cheapest decisive repeat is
the instructed arm over the 11 gapped + 28 identity pairs twice more (78 calls,
≈$0.06 at this probe's measured $0.000737/call): three samples would bound both
the residual split rate and the identity-drift rate that a production change
actually risks. A gapped-only repeat would bound only the first.

## What the data supports

The baseline split the identical products and both variants removed the split
with no equal-price regression. That is **price anchoring**, not the missing
unit: the four reproduced NOs are unit-less controls the model could only split
on the price, and they all flip. The `Fitmee` pair (the unit-bearing identity
disagreement) also flips when the price is stripped; the instruction leaves it
at NO. Either reading fits that one unlabelled call — the price gap was doing
the work (and the instruction did not neutralise it), or the missing unit is a
genuine 1 kg-vs-smaller-pack difference (and NO is correct) — so it is named,
not decided.

Between the two fixes, the data favours **`price-instructed`**, and the probe
was designed to test exactly this:

- it removes the split **without changing any other identity verdict**
  (1/28 YES before and after), while stripping flips **two** identity pairs;
- one of those, `p228` (`68 gr` vs `72 g`), is a different pack size, which the
  prompt's own rules call DIFFERENT — a merge the rule forbids, not a
  missing-size repair;
- it keeps the price and store data in the prompt, so nothing else that reads
  the prompt loses information, and the `price_ratio` review reason
  (`gate5PricePlausibility`, `src/match/matcher.ts`) still carries price sanity
  independently of the verifier.

So the production prompt keeps its price lines and gains the one instruction
line: **prompt v2**, exactly the `price-instructed` bytes this probe measured.

## The production change

`src/ocr/verify.ts` — one line added to `AI_PROMPT_TEMPLATE` (and exported as
`AI_PRICE_INSTRUCTION` so the probe cannot drift from it):

```
Note: a price difference between stores is expected and must not affect the identity verdict.
```

No other change: the price and store lines stay, the rules stay, the reply line
stays. The production template's SHA-256 moves from `9ce5ddc4…` (v1) to
`01274416…` (v2).

**The committed shadow run is v1.** The bench store validates a run's recorded
prompt identity against a known-prompt registry (`VERIFIER_PROMPT_HISTORY`), so
the #79 run stays valid evidence of the prompt it actually sent instead of
being rejected as corrupt; its numbers are unchanged and the bench's report does
not print prompt hashes. A re-run of the production arm now records v2.

**Production records the same identity.** Since pipeline #83 (contract v0.4.0)
the run report carries `ai.verifierPrompt = { version, id, sha256 }` for the
prompt that answered its pairs, read from the constants beside the template and
therefore the same values the shadow records. That is what makes this document
auditable after a deploy: v1 nights and v2 nights are distinguishable from run
history alone, without reading git.

**Fixture test.** `test/ocr/verify.test.ts` pins the contract:

- for identical key/name/brand/unit/store pairs, the equal-price and 36.2×
  prompts differ **only** in the `Rp` amounts;
- a fixture model that reproduces the measured failure (NO when two different
  `Rp` amounts appear _unless_ the instruction is present) answers YES to both
  products through `verifyPairs`, and NO to the same pair with the instruction
  removed — so dropping the instruction fails a test instead of waiting for the
  next live probe.

## What this does not say

- There are still **zero human labels**. The probe shows the price changes the
  verdict; it does not say which verdict is correct on the identity pairs.
- Verdicts are single calls. The baseline reproduced 4 of 6 committed NOs, which
  bounds how much weight one run carries; the instruction is the arm whose only
  change is the instruction, and its identity verdicts matched the baseline
  exactly on this sample — a neutral fact, not proof of safety, because the one
  identity pair where the two fixes disagree and the prompt's own rules do not
  decide it (`p330`) is the pair the instruction leaves unchanged.
- **No cross-store identical pair exists in the frozen sample**, so the
  instruction's literal claim — a price difference _between stores_ — is not
  directly tested here. All 316 self-pairs are same-store (the 11 gapped controls
  are `alfamart` ↔ `alfamart`, same key, same name, no unit; the gap is a price
  inconsistency, not a store difference), and the 4 cross-store pairs are
  identity pairs whose price gap is confounded with a size difference
  (`p055` 250 g vs 1 kg, `p228` 68 g vs 72 g, `p245` 910 g vs 5 L, `p331` the
  same product). The probe shows the instruction generalised from the
  store-identical control to the cross-store wording; a cross-store same-key
  control would need its own frozen sample.
- The 20 equal-price controls are a sample, not the full 305. They passed
  without regression; a wider regression check would need more calls.

## Reproduce

```bash
# OPEN_ROUTER_KEY must be in the environment; never echo it or commit it.
export OPEN_ROUTER_KEY=...   # from your own secret store

./scripts/bench.sh probe --task verifier --dry-run          # plan + projection, $0
./scripts/bench.sh probe --task verifier --budget-usd 0.17  # 177 calls, writes the artifact
./scripts/bench.sh status                                   # probe inventory, no key
./scripts/test.sh bench                                     # fakes only, no key
```

`--variant baseline|price-stripped|price-instructed|all` selects arms (default
all). `--force` re-measures an existing artifact; without it the committed
evidence is never overwritten. A mid-run stop keeps a **partial** artifact and
names the missing comparisons in the note; it never fills totals in.
