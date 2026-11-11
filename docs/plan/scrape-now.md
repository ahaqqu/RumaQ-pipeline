# Scrape Now — admin-triggered, store-selectable scraping with live logs

Status: APPROVED by owner (2026-10-28). Decisions: manual runs always **publish live**; live output = **raw log stream**; button on a **new `/admin/scrape` page**. Manager handles merge; implementation agents must NOT merge.

> Host configuration for the units and timer below now lives in `ahaqqu/vps`
> `rumaq/`, installed by that repo's root applier. References below to
> `scraper/provision/vps/`, `apply.sh`, rsync, the old non-fatal agent-unit
> warning and an in-tree Chromium install describe the retired in-repo setup and
> are kept as history. The live deploy is
> `./scripts/deploy.sh vps`: build → verify → upload → `vps-deploy rumaq` (swap,
> preserved `browsers/`, agent restart, self-check, shared doctor gate).

## Architecture (locked — do not revisit)

The scraper runs on the VPS as a systemd oneshot; the VPS has zero inbound ports and the Worker is pull-only (locked decisions in `docs/plan/haqita-integration.md` §1–2). Only plan-consistent trigger path: **command queue in D1 + polling agent on the VPS**, reusing the bearer-secret channel.

```
Admin UI ──POST /api/admin/scrape──▶ Worker (D1: scrape_commands row, pending)
VPS agent (new long-running systemd svc) ──GET /api/internal/scrape/next──▶ claims it
Agent spawns: bun dist/index.js --publish --stores=<slugs> --state-dir=...
Agent streams child stdout lines ──POST .../commands/:id/events──▶ D1: scrape_run_events
Agent posts exit ──POST .../commands/:id/finish──▶ command success/failed
Admin UI polls events every 2s while running ◀── raw log = live output AND failure log
```

Nightly path untouched; a manual run lands in `price_runs` automatically via the pipeline's existing run report (`reportRun` in `scraper/src/pipeline.ts`), so the Scraper Monitor (`/admin/prices`) keeps working.

## Codebase pointers (verified 2026-10-28)

- Contract: `contract/src/index.ts` (valibot; shared by scraper + backend; additive changes only).
- Scraper CLI: `scraper/src/main.ts` `parseArgs` (lines 24–36; only `--publish`, `--self-check`, `--state-dir`; nightly failures deliberately exit 0). Pipeline: `scraper/src/pipeline.ts` `runPipeline` + `PipelineOptions` (line ~95); store registry `scraper/src/stores/index.ts` `activePlugins(config)` = `config.stores.map(createPlugin)`; store table `scraper/src/config.ts` `loadConfig()` (slugs `superindo`, `lotte-mart`). Scraper logs ISO-prefixed lines to stdout via `createLog` in `scraper/src/util/log.ts`.
- Backend: Hono app `backend/src/apps/api.ts`. Bearer middleware `requireIngestSecret` (lines 142–154, timing-safe, 503 when unset, 401 on mismatch; internal routes exempt from rate limiter, excluded from OpenAPI). Admin pattern: `apiApp.use('/api/admin/price-runs', propsAuthMiddleware)` (line 255) + `requireAdmin` from `backend/src/lib/admin.ts` on the route (lines 2087–2105). Run-record lib: `backend/src/lib/price-runs.ts` (`recordRunReport`, `listPriceRuns`). Migrations: `backend/migrations/` (latest 0010_price_runs.sql). Types: `backend/src/types.ts` (`HAQITA_INGEST_SECRET`).
- Tests: backend `backend/src/__tests__/ingest.test.ts` (fake D1 `createFakeDb`, `apiApp.request(path, init, env)`), `price-runs.test.ts`, `admin.test.ts`; automation `automation/tests/local/api/features/prices.feature` + `steps/prices.steps.js` (admin auth via `signTestCookie`; since #315 the harness seeds the admin user's `users.is_admin` flag instead of an env allowlist). Frontend example: `frontend/src/pages/AdminPrices.test.jsx`. E2E: `automation/tests/local/e2e/AdminPrices.test.jsx`.
- Frontend: TanStack Query v5; polling example `frontend/src/lib/queries/prices.js` `usePriceRuns` (refetchInterval 60s); api client `frontend/src/lib/api.ts` (`unwrap()`/`ApiError`); nav `frontend/src/components/AppShell.jsx` NAV + admin injection (lines 52–56); page pattern `frontend/src/pages/AdminPrices.jsx` (Panel/EmptyState/SkeletonRows, status dots, expandable rows); i18n `frontend/src/i18n/locales/en.json` + `id.json` (`nav.monitor`, `monitor.*`).
- Provisioning: host units, the live timer, the deploy contract and env templates live in `ahaqqu/vps` `rumaq/`; deploy `scripts/deploy/vps.sh` builds `dist/index.js` and `dist/agent.js` (playwright-core external), verifies the archive, uploads it, and runs `vps-deploy rumaq` — the helper preserves `browsers/`, restarts the agent, health-checks with `rumaq-scraper-selfcheck.service`, then the deploy runs the shared doctor gate. The retired in-repo `scraper/provision/vps/` and `apply.sh` setup is history below.

## 1. Contract — `contract/src/index.ts` (additive)

- `SCRAPE_STORE_SLUGS = ['superindo', 'lotte-mart'] as const`.
- `scrapeCommandCreateSchema` (`{ stores: picklist(SCRAPE_STORE_SLUGS), minLength(1) }`).
- `scrapeEventSchema`: `{ seq: integer ≥0, ts: ISO timestamp, level: picklist(['info','error']), message: string ≤8000 }`; `scrapeEventsPostSchema`: `{ events: array(1..100) }`.
- `scrapeFinishSchema`: `{ status: picklist(['success','failed']), exitCode: picklist([0,1,2]), error: nullish(≤2000), logTruncated: nullish(boolean()) }`.
- Output/response schemas for the admin endpoints (typed OpenAPI codegen depends on them).

## 2. Scraper

- `main.ts`: `--stores=slug1,slug2` (comma list, validated against `SCRAPE_STORE_SLUGS`, unknown slug → error). Scoped runs exit with the pipeline's REAL exit code (1/2) — not the nightly soft-exit-0; the agent depends on it. Update the header comment.
- `pipeline.ts`: `PipelineOptions.stores?: string[]`; filter `activePlugins(config)` result by slug when set; empty filtered list → typed error. Status/per-store report naturally covers only scoped stores.
- New `scraper/src/agent.ts` → bundled `dist/agent.js`:
  - Poll every 15s: `GET {base}/api/internal/scrape/next` — base URL + bearer derived from existing `RUMAQ_INGEST_URL` / `RUMAQ_INGEST_SECRET` (same derivation pattern as `deriveRunsUrl` in `scraper/src/publish/runs.ts`). No new env vars required.
  - On claim: acquire `flock` (via `/usr/bin/flock -w 1800`) on `<stateDir>/run.lock`, then spawn `bun <distDir>/index.js --publish --stores=<slugs> --state-dir=<stateDir>` (env inherited). Re-validate slugs against `SCRAPE_STORE_SLUGS` before building args (defense-in-depth; slugs are `[a-z-]` so no injection surface).
  - Capture merged stdout+stderr line-by-line; each line = one event (`ts` = the line's ISO prefix when it has one (offset preserved and ordered by instant), else the previous log-derived `ts` — or the reporter clock when the log has no prefix yet; never earlier than that floor, and only a line's own prefix may raise it; issue #106), `level` = 'error' when from stderr or line matches /error|fail/i else 'info'). Ring-buffer the full log (cap 512KB / 5000 events per command; beyond that keep the TAIL and set `logTruncated`).
    - Issue #56 (update): the merged stream is the run's own log file, `<stateDir>/runs/<command>.log`, which the agent tails — a pipe the agent owns would EPIPE the run when the agent's cgroup is killed. See `docs/DEPLOY.md`.
  - Batch-post events (flush ~2s or 25 lines) to `POST /api/internal/scrape/commands/:id/events`; seq is the run log's zero-based line number — the ordering key — and retries are idempotent (worker does ON CONFLICT DO NOTHING). Batches leave in seq order and `ts` never moves backwards against the newest ISO prefix seen; a consumer renders in seq order and seq wins if the two ever disagree (issue #106).
    - Issue #102/#105 (update): seq is the run log's zero-based line number, and when no agent acks the drain the RUN posts the last ≤100 lines itself before its `finish` — the same numbering means a line both posted dedupes. The drain wait renews on the agent's heartbeat but is absolutely capped at `DRAIN_MAX_WAIT_MS` (issue #102; its doc-comment holds the sizing), with a typed `tail abandoned after <ms> ms of unbroken heartbeats` warning. See `docs/DEPLOY.md`.
  - On child exit: `POST .../finish` with status/exitCode/error (last error line or PipelineFailure message). Kill child after 60min → finish failed 'timeout'.
    - Issue #56 (update): the agent passes `--command-id=<id>` and the run posts its OWN `finish` (also on SIGTERM), so a deploy that restarts the agent cannot leave a `running` command behind; the agent's post is the backstop. The run is spawned detached (`setsid`-equivalent) so it survives the agent's death once the unit sets `KillMode=process` (ahaqqu/vps follow-up).
  - Agent never exits on error (log + continue loop); systemd `Restart=always` as backstop.
- Provisioning (current): the live `rumaq-scraper-agent.service` is installed by
  `ahaqqu/vps` `rumaq/` (`systemd/rumaq-scraper-agent.service`): long-running
  (`Restart=always`, `RestartSec=5`), same user/hardening as
  `rumaq-scraper.service`, `ExecStart=/usr/bin/bun /srv/rumaq-scraper/dist/agent.js`,
  same `EnvironmentFile` + `PLAYWRIGHT_BROWSERS_PATH`. The retired in-repo
  `scraper/provision/vps/` and `apply.sh` install are gone; `scripts/deploy/vps.sh`
  bundles `scraper/src/agent.ts → dist/agent.js` and `vps-deploy rumaq` restarts
  the agent.
- Nightly `rumaq-scraper.service`: wrap `ExecStart` with `/usr/bin/flock -n /var/lib/rumaq-scraper/run.lock` so nightly and manual runs can never overlap (a skipped nightly soft-fails and retries tomorrow — consistent with existing philosophy).

## 3. Backend

- Migration `backend/migrations/0011_scrape_commands.sql` — CHECK the migrations dir first and use the next free number (astro branch may add one):
  - `scrape_commands(id TEXT PK, stores TEXT NOT NULL /*JSON*/, status TEXT NOT NULL DEFAULT 'pending' /*pending|running|success|failed*/, created_by TEXT NOT NULL, created_at TEXT NOT NULL, picked_up_at TEXT, finished_at TEXT, exit_code INTEGER, error TEXT)` + index on created_at DESC.
  - `scrape_run_events(command_id TEXT NOT NULL REFERENCES scrape_commands(id) ON DELETE CASCADE, seq INTEGER NOT NULL, ts TEXT NOT NULL, level TEXT NOT NULL, message TEXT NOT NULL, PRIMARY KEY (command_id, seq))`.
- New `backend/src/lib/scrape.ts`:
  - `createScrapeCommand(db, {stores, createdBy})`: 409 if a pending/running command exists (one run at a time); insert with generated id; prune history to newest 50 (delete older commands + their events).
  - `claimNextScrapeCommand(db)`: lazy stale sweep first (status='running' AND picked_up_at < now−2h → status='failed', error='agent lost — no terminal report', finished_at=now); then atomically claim oldest pending via `UPDATE ... WHERE status='pending' ORDER BY created_at LIMIT 1 RETURNING` setting status='running', picked_up_at=now; return command or null.
  - `appendScrapeEvents(db, id, events)`: 404 unknown command; 409 if already terminal; `INSERT ... ON CONFLICT (command_id, seq) DO NOTHING`.
  - `finishScrapeCommand(db, id, body)`: only running→terminal (ignore repeat finishes).
  - `listScrapeCommands(db, limit=20)`, `listScrapeEvents(db, id, afterSeq=0, limit=1000)` (404 unknown command).
- Routes in `backend/src/apps/api.ts` (copy existing patterns exactly):
  - Admin (describeRoute-annotated, `propsAuthMiddleware` registered for each path, `requireAdmin` inline): `POST /api/admin/scrape` → 201 `{id}` (400 unknown store via valibot, 409 conflict), `GET /api/admin/scrape/stores` → `{stores: [...SCRAPE_STORE_SLUGS]}`, `GET /api/admin/scrape/commands`, `GET /api/admin/scrape/commands/:id/events?afterSeq=N`. Set `Cache-Control: private, no-cache` like the price-runs route.
  - Internal (`requireIngestSecret`, no describeRoute — excluded from OpenAPI): `GET /api/internal/scrape/next` → `{command: null}` or the claimed command; `POST /api/internal/scrape/commands/:id/events`; `POST /api/internal/scrape/commands/:id/finish`.
- Tests: `backend/src/__tests__/scrape.test.ts` (fake-DB pattern): admin 401/403, validation 400, 409 conflict, claim + stale sweep, event idempotency, finish guard, prune. Automation: `automation/tests/local/api/features/scrape.feature` + steps simulating the full agent lifecycle (admin creates → bearer claim → events → finish → admin reads feed + events).
- No new bindings/secrets.

## 4. Frontend (per docs/FRONTEND_CONVENTIONS.md)

- `frontend/src/routes/admin.scrape.jsx` + `frontend/src/pages/AdminScrape.jsx` (+ colocated test):
  - Store checkboxes from `GET /api/admin/scrape/stores`; **Scrape Now** button (disabled while mutation pending or a command is pending/running; 409 → inline message "a scrape is already running").
  - Active-run card: status chip, requested stores, elapsed; live log = monospace `<pre>` auto-scrolled, fed by incremental polling (`afterSeq`) every 2s while pending/running; stops at terminal.
  - Recent commands: expandable rows (status dot, stores, created/finished, error snippet) reusing AdminPrices Panel/EmptyState/SkeletonRows patterns; expanding fetches the full event log — that's the "full failure logs" view.
- `frontend/src/lib/api.ts`: `getScrapeStores`, `createScrape`, `getScrapeCommands`, `getScrapeEvents`.
- `frontend/src/lib/queries/scrape.js` (export from `queries/index.js`): `useScrapeStores`, `useScrapeCommands` (refetchInterval 5s while any active else 60s), `useScrapeEvents`, `useTriggerScrape` (invalidate commands on success).
- Nav entry in `AppShell.jsx` admin section (id `scrape`, `/admin/scrape`); i18n keys `nav.scrape` + `scrape.*` in BOTH `en.json` and `id.json`.
- Tests: `AdminScrape.test.jsx` following `AdminPrices.test.jsx` (vi.mock queries, i18n key assertions, fresh QueryClientProvider); e2e scenario in `automation/tests/local/e2e/`.

## 5. Docs & generated artifacts (CI-enforced)

- Copy this plan into `docs/plan/scrape-now.md` as part of the branch (status header: approved, date).
- `./scripts/docs.sh` (API.md) and `vp run api:codegen` (`frontend/src/lib/api-schema.d.ts`) — CI fails on route drift.
- Short notes in `docs/ARCHITECTURE.md` (on-demand trigger via command queue) and `docs/PROJECT_PLAN.md` status.

## 6. Execution phases (manager-orchestrated)

- **Phase A** (this agent): contract + backend + scraper + provisioning + backend/scraper/automation tests. Do NOT touch `frontend/` except nothing — leave frontend fully to Phase B. Do NOT open the PR. Push branch `feat/scrape-now` in worktree `/home/ahaqqu/Projects/RumaQ-scrape-now` (create it: `git worktree add ../RumaQ-scrape-now -b feat/scrape-now main`, then `bun install` inside). Run `./scripts/test.sh unit` for backend+scraper projects and `./scripts/test.sh automation-local` if the harness supports partial runs; report exact results.
- **Phase B** (next agent): frontend + docs regen + codegen + PR (follow pr-creation skill) on the same branch/worktree.

## 7. Verification (manager runs after merge; implementation agents skip)

- Preview: PR branches get branch Workers (`rumaq-api-{branch}`) via the on-demand "Preview deployment" workflow.
- Production: `./scripts/deploy.sh cloudflare` then `./scripts/deploy.sh vps` (the helper restarts the agent and runs the self-check, then the shared doctor gate). Host configuration and the live timer are managed by `ahaqqu/vps` `rumaq/`; no in-repo root step remains.
- Verify: public SPA loads; admin page reachable; automation/e2e green; live scrape trigger (publishes real data — owner-sanctioned) — the agent unit is installed and live via `ahaqqu/vps` `rumaq/`.
