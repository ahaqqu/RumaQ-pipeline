# Audit — groceries/scraper — 2026-11-15

Scope: `groceries/scraper/src` (24.6k lines), audited at `601674a` and re-checked at `68c6050` (the
branch base; none of the cited source files changed), default lens. Read-only; two pure-function
probes (`bun -e`, no network, no AI calls) are cited inline. Out of scope: `scripts/`, `benchmarks/`,
`contract/` (vendored), `.ocr-lab/`; tests were read as evidence, never edited. No service, network or
AI call ran.

## Verdict

- **UX (on-call):** the surfaces are rich — `status.json`, the typed run report, per-store failure
  classes — but two states lie in exactly the deploy/overlap windows the docs care about: a queued run
  is killed early (S2) and a published run can be recorded failed (S3).
- **DX:** policies have homes, yet the size identity is computed three ways (S1) and the publish retry
  policy is copied in three modules (T1); a change still lands in 2–3 files by convention, not by type.
- **AX:** the run's clock and the terminal outcome are implicit machines. Answering "what if the run
  waits on the lock" or "who owns the finish" means reading `agent.ts`, `run-lock.ts`,
  `command-report.ts` and `DEPLOY.md` together.

## Ledger

| ID  | file:line                | finding                                                                                                   | why it matters                                                                                                                                                                                                                                                                                                                                                                          | what instead                                                                                                                                          |
| --- | ------------------------ | --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| S1  | `match/normalize.ts:248` | `toMatchSize` flattens the canonical parse: a multipack's gate evidence is its total with `packCount: 1`  | executed: `sizeEvidenceOf('…6 x 200 ml')` and `'…1200 ml'` are both `{1200, volume, packCount 1}` → `sizeEvidenceCompatible` true; gate 2 passes (Jaccard 1) and gate 4 matches at any score ≥ 0.8, while the same item's payload carries `{quantity 200, packCount 6}` and the index tier keeps 6 (`index-match.ts:286`) → a 6-pack price is published under the 1200 ml product's key | build gate evidence from `parseUnitToBase`'s `(perPack, packCount)` and compare tuples in gates 0/3/4: one size identity for gates, index and payload |
| S2  | `agent.ts:649`           | the hard-stop timer starts at spawn, so the `flock -w` wait is charged to the run's budget                | a 20-min wait leaves 100 min: the group SIGTERM lands 10 min into match/publish, contradicting `agent.ts:121-125` and `docs/DEPLOY.md:941`; a 30-min wait kills at the fetch deadline                                                                                                                                                                                                   | start the timer when `<stateDir>/run.lock.json` names the child pid; report a lock wait as `lock wait exceeded`, not `exit 1`                         |
| S3  | `command-report.ts:600`  | `finishForSignal` writes `failed` over an existing `.end` and posts concurrently with `finish()` (`:584`) | a SIGTERM inside the drain window (deploy, stop, agent kill timer) records a published run as failed; `.end` and the Worker row can disagree                                                                                                                                                                                                                                            | first terminal writer wins: `writeRunEnd` must not replace an existing `.end`; the signal path reuses it and reposts its outcome                      |
| S4  | `canonical-index.ts:340` | an equal-version confirmation returns `cached.fetchedAt` and leaves the cache file untouched              | `docs/DEPLOY.md:86`'s post-deploy check ("fetchedAt is from this run") is false on any night without a version bump; `status.json` understates when the snapshot was last confirmed                                                                                                                                                                                                     | refresh `fetchedAt` on confirmation (rewrite the cache), or add `confirmedAt` and check that instead                                                  |
| T1  | `publish/client.ts:361`  | the 5 s × 3 retry policy is retyped in three modules (`brochures.ts:132`, `runs.ts:103`)                  | one Worker rate-limit change touches three files; the missed one fails against a 429 with the wrong cadence                                                                                                                                                                                                                                                                             | export one `PUBLISH_RETRY` from `util/retry.ts` and pass it to all three                                                                              |
| T2  | `util/retry.ts:198`      | `RetryOptions.backoffMs` is ignored by `withQuotaPolicy` (hardcoded `2 ** n * 1000`, `:344`)              | the shared type promises a knob the model-call engine silently drops; a caller taming 429 storms gets the stock 1 s/2 s                                                                                                                                                                                                                                                                 | use `backoffMs` as the base, or give `withQuotaPolicy` its own options type                                                                           |

Sketch, not promoted: `util/fetch-budget.ts:85` uses `>` where `pipeline.ts:2091` uses `>=` (reachability
at exactly the wire unproven); `stores/index.ts:16` dispatches on `StoreConfig.kind` while capabilities
come from the factory shape (no reachable mismatch today — every config entry has a branch and tests);
`stores/types.ts:289` keeps `key` nullable while `evidence.ts:82` never emits null, leaving
`brochures.ts:94`'s fallback dead (type tightening, no behaviour).

## Machines

### M1 — the run's clock (queued / running / ending)

`agent.ts:171,175,567-578,649` · `run-lock.ts:844` · `pipeline.ts:2196-2197,2227-2239`

```
BEFORE (implicit)                                 AFTER (explicit)
spawn ──────────────────────────▶ SIGTERM        QUEUED ──sidecar(pid)──▶ RUNNING ──hardStop──▶ ENDING ──exit/ack──▶ TERMINAL
  │ flock -w ≤30m │ fetch ≤90m │ post ≤30m          │ lockWaitSec elapsed            │ .end / child exit
  └───── one timer: 120m from spawn ─────┘          ▼                                ▼
                                                 FAILED(lock wait)                report first outcome
```

| from    | event                       | guard                | to       | effect                                                                         |
| ------- | --------------------------- | -------------------- | -------- | ------------------------------------------------------------------------------ |
| queued  | sidecar names the child pid | within `lockWaitSec` | running  | anchor hard stop at `sidecar.startedAt + deadline + headroom`; start the timer |
| queued  | `lockWaitSec` elapsed       | no sidecar           | failed   | report "run.lock not acquired", exit 1                                         |
| running | now ≥ hard stop             | —                    | ending   | SIGTERM the group; `RUN_KILL_WAIT_MS` bound                                    |
| running | `.end` or child exit        | —                    | ending   | post the first terminal outcome (M2)                                           |
| ending  | drained / exited            | —                    | terminal | stop timers; agent polls again                                                 |

Migration: none (no persistence). Every agent-spawned run writes the sidecar right after acquiring the
lock (`main.ts:103`); a read-only state dir stays on the spawn anchor and is named as the fallback.
Proof of no change: `test/agent.test.ts:773` (kill after `childTimeoutMs`, no queue wait) stays green;
the new test is a fake spawn that reports "queued" for 20 min then runs 100 min — no kill, full budget.
UX + (the row says "lock wait", not "exited 1") · DX + (one clock) · AX + (one table). **Decision: adopt.**

### M2 — the terminal outcome (running / terminal, terminal immutable)

`command-report.ts:258-275,600-616` · `main.ts:113` · `run-lock.ts:865-877`

```
BEFORE (implicit)                                 AFTER (explicit)
finish(A) ──write .end=A──▶ wait ──post A         running ──finish(A)──▶ terminal(A)   write .end once, post A
SIGTERM ───write .end=failed──▶ post failed       running ──SIGTERM──▶ terminal(failed) only when .end absent
        (last rename / first POST wins)           terminal(A) ──SIGTERM/finish──▶ terminal(A)   reuse .end
```

| from        | event     | guard         | to               | effect                                             |
| ----------- | --------- | ------------- | ---------------- | -------------------------------------------------- |
| running     | finish(A) | no `.end`     | terminal(A)      | write `.end` exclusively, wait for drained, post A |
| running     | SIGTERM   | no `.end`     | terminal(failed) | write `.end`, one attempt                          |
| terminal(A) | SIGTERM   | `.end` exists | terminal(A)      | read `.end`, post A once (Worker 409 is a no-op)   |
| terminal(A) | finish    | `.end` exists | terminal(A)      | reuse A, never rewrite                             |

Migration: none (markers are per-command and cleared at spawn). Proof of no change:
`test/command-report.test.ts:472` (round-trip) and `:739` (signal) stay green; the new test writes a
success `.end`, then calls `finishForSignal` and asserts `.end` and the posted body still say success.
UX + (the row matches the work) · DX + (one owner) · AX + (terminal is terminal). **Decision: adopt.**

### M3 — the lock-holder identity (dropped)

M3 (lock-holder identity) was dropped at the gate: the probe-first design (`run-lock.ts:696`) already
clears a free lock before any pid is trusted, and the one unverified `held` return only fails to reap,
never signals. No reachable bad state survived review.

The machine IDs are rows in Issues too, so the board's `M1 adopt` / `M3 drop` answers land on a work item.

## Docs

| ID  | file:line             | claim                                                            | tested                                                                                                              | verdict      | replacement                                                                                          |
| --- | --------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------ | ---------------------------------------------------------------------------------------------------- |
| D1  | `DEPLOY.md:660`       | "The run deliberately exits 1 (not 0)"                           | `main.ts:167-176` exits 0 for every nightly failure except `missing_credential`; `DEPLOY.md:391-394` says so itself | **disagree** | "the run report records `exitCode: 1`; a scoped run exits 1; the nightly unit keeps its soft exit 0" |
| D2  | `ARCHITECTURE.md:464` | embedding-quota abort is "exit code 2"                           | `pipeline.ts:1943` puts 2 on the report; `main.ts:150-157` exits 2 only for scoped runs                             | **disagree** | "the report carries `exitCode: 2`; a scoped run exits 2; the nightly exits 0"                        |
| D3  | `ARCHITECTURE.md:286` | "`packCount` is part of the identity"                            | true for the index tier and payload; false for gates 0/3/4 (S1)                                                     | **rewrite**  | scope it to the index/payload and name the gate flattening as the open defect (S1)                   |
| D4  | `DEPLOY.md:941`       | hard timeout is "`RUN_DEADLINE_MS` + 30 min"                     | the timer is anchored at spawn (S2)                                                                                 | **rewrite**  | "measured from the run's start"; until S2 lands, say "from spawn, including the lock wait"           |
| D5  | `DEPLOY.md:86`        | cache "`fetchedAt` is from this run"                             | equal-version confirmation leaves it untouched (S4)                                                                 | **disagree** | check `source`/`generatedAt`, or refresh the timestamp (S4)                                          |
| D6  | `ARCHITECTURE.md:436` | self-check validates "the vision ids against the chat catalogue" | `selfcheck.ts:344-356` also fails on `EMBEDDING_MODEL` against the embeddings-filtered catalogue                    | **rewrite**  | add "and `EMBEDDING_MODEL` against the embeddings catalogue"                                         |
| D7  | `ARCHITECTURE.md:530` | lease "extended once when fetching ends"                         | `pipeline.ts:2624`                                                                                                  | **keep**     | none                                                                                                 |
| D8  | `README.md:10`        | "nine stores"                                                    | `stores/index.ts:16-24`; contract `SCRAPE_STORE_SLUGS`                                                              | **keep**     | none                                                                                                 |

## Comments

| ID  | file:line               | claim                                                                | tested                                                                                                            | verdict      | replacement                                                                                      |
| --- | ----------------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------ |
| C1  | `agent.ts:559`          | "The lock serialises runs, so nothing here can belong to a live one" | no flock is held at that line (it wraps the child spawned at `:575`); the safe reason is one command id per claim | **disagree** | "The command id is unique per claim, so any marker here belongs to a finished or abandoned run." |
| C2  | `command-report.ts:324` | "Remove both handshake markers"                                      | the loop removes three (`.end`, `.draining`, `.drained`)                                                          | **rewrite**  | "Remove the three handshake markers."                                                            |
| C3  | `deadlines.ts:71`       | headroom refreshed "when the run deadline stops fetching"            | refreshed whenever fetching ends — early finish, timeout or deadline (`pipeline.ts:2624`)                         | **rewrite**  | name all three endings                                                                           |
| C4  | `publish/client.ts:40`  | the outbox is retired only after every chunk succeeded               | `pipeline.ts:2940-2955`                                                                                           | **keep**     | none                                                                                             |
| C5  | `run-lock.ts:26-39`     | probe first, start-match before signal, `/proc` owner only           | `:676-776` and the `run-lock` tests                                                                               | **keep**     | none                                                                                             |

## Verification

**`neither`.** The seams already exist (`AgentSpawn`, `StaleLockOptions`, `CommandReporter` options) and
the last three incidents (#54, #56, #90) each produced a targeted test. S2's missing proof is a missing
state, not missing tooling: the fake spawn has no queue phase, so the fix adds that seam before a test
can drive it. A model checker would add nothing the kernel's `flock` does not already enforce.

## Issues

| ID    | title                                                                 | recommendation next step                                |
| ----- | --------------------------------------------------------------------- | ------------------------------------------------------- |
| S1    | One size identity for gates, index and payload (multipack flattening) | implement — matcher PR, before the next live match      |
| S2    | Anchor the agent's hard stop at run start, not spawn                  | implement — agent/lock PR                               |
| S3    | Terminal outcome is first-writer-wins                                 | implement — reporter PR                                 |
| S4    | Refresh the canonical index confirmation timestamp                    | implement — publish PR                                  |
| M1    | The run's clock: queued / running / ending (clears S2)                | implement — same PR as S2                               |
| M2    | Terminal outcome: first writer wins (clears S3)                       | implement — same PR as S3                               |
| M3    | Lock-holder identity                                                  | drop — probe-first design leaves no reachable bad state |
| T1    | One publish retry policy                                              | defer                                                   |
| T2    | Honour `backoffMs` in `withQuotaPolicy`                               | defer                                                   |
| D1–D6 | Doc corrections above (D7–D8 keep)                                    | implement — one docs PR after acceptance                |
| C1–C3 | Comment corrections above (C4–C5 keep)                                | fold into the PRs that touch the files                  |

S1 is the only finding that can put a wrong price on a product page; S2 and S3 corrupt the record of a
run, not its data. The audit made no code change: accepted IDs go through the project's implementation
flow, one PR per group.
