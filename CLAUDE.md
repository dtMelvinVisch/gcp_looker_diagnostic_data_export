# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A Cloud Run function (TypeScript, Node ≥22) that polls Looker's `system__activity` **Query Performance Metrics** Explore and sends per-minute metrics (`custom.gcp.looker.*`) and slow-query events to Dynatrace. Cloud Scheduler POSTs a payload (`job`, `groups`, `events`, `windowMin`, `lateCheckMin`) to trigger each run. `README.md` is the full reference (env vars, permissions, behaviour, security); `OPEN_POINTS.md` lists known unvalidated items. Status: unit-tested, not yet deployed to a real project.

## Commands

```bash
npm ci                                # install (lockfile is committed)
npm test                              # vitest run (tests/**/*.test.ts)
npx vitest run tests/mask.test.ts     # single test file
npx vitest run -t "name fragment"     # single test by name
npm run typecheck                     # tsc --noEmit
npm run build                         # tsc -> dist/ (also the `gcp-build` hook)
```

There is no lint script. `npm test` (mocked Looker, Dynatrace and state) is the development path. Real runs happen in GCP via `terraform/` (`cp terraform.tfvars.example terraform.tfvars`, then `terraform init && terraform apply`).

Container: the `Dockerfile` is a multi-stage build that runs `functions-framework` (target `lookerDiag`, port 8080). It has been verified with `podman build`. It is separate from the Terraform deployment, which deploys from source. The same image runs without GCP with `STATE_BACKEND=file` (watermark files in the `/data` volume) and `LOCAL_SCHEDULER=true` (`src/local.ts` runs the same two jobs as Terraform on a timer); see README "Run locally".

## Architecture

Entry: `src/index.ts` registers the HTTP function `lookerDiag` (POST only) → `loadConfig(process.env)` + `parsePayload(body)` → `runOnce` in `src/run.ts`. `runOnce` takes injected deps (`fetch`, `state`, `now`, `sleep`, `random`, `log`), which is how the integration tests run it with mocked HTTP.

One run, in order (`src/run.ts`):
1. Window = closed minutes `[watermark, now − LAG_SECONDS)`. The watermark is read from GCS (`state.ts`, one object per job, compare-and-set on object generation; `createFileState` is the local equivalent). If it is older than `MAX_CATCHUP_MIN` (kept under Dynatrace's ~1 h timestamp limit), older data is skipped with a warning.
2. Validate the requested fields against Looker, then query. If a query returns `ROW_LIMIT` rows, the window is split in half recursively, down to one minute (then truncated and logged).
3. `dims.ts` resolves bounded dimensions → `aggregate.ts` builds per-minute min/max/sum/count points → `lineprotocol.ts` batches them (500 lines / 200 kB) → `dynatrace.ts` sends them. If events are enabled, `events.ts` builds slow-query events (SQL masked by `mask.ts`) with a deterministic `event.id` from `history.id`.
4. Optional late-row check: re-queries minutes already processed, compares row counts (persisted in the watermark object as `counts`) and reports `late_rows` / `late_delay` (`late.ts`).
5. The watermark advances **only after** the Looker read and Dynatrace sends succeed, so a failed run is retried over the same window. Duplicates are only possible if the process crashes between send and watermark write.

**`catalog.json` drives everything**: Looker field names, metric groups and ids, dimensions, the event identity and the `history.id` / SQL / time fields. It is read at runtime from `dist/../catalog.json` (`src/catalog.ts`), so it has to ship next to `dist/` (the Dockerfile copies it there). Fix wrong Looker field names only in `catalog.json`. `queryFields` is an allow-list, so user names, emails and ids are never requested.

## Constraints that shape changes

- No SDKs: Looker, Dynatrace and GCS are called with native `fetch` (`http.ts` adds retries with jittered backoff, `Retry-After`, a run deadline and a per-request timeout). The only runtime dependency is `@google-cloud/functions-framework`. Keep it that way.
- URL handling is strict (https only, no IP literals, localhost or `.internal`, Dynatrace host suffix allow-list, no redirects). Config problems are reported by name only, never by value; log values are scrubbed (`log.ts`), so never log tokens or unmasked SQL.
- Releases are git tags like `v0.0.3-DEBUG`, each with a GitHub pre-release. The `package.json` / `package-lock.json` version is bumped to match only when asked.
