# Open points

Status after applying the technical review (Renault Looker fleet). The code and Terraform changes from the review are done and tested with mocks. The items below still need a live Looker instance, a decision, or new code.

## 1. Validate catalog field names against a live Looker instance

**Status:** open, needs Looker access with `see_system_activity`.

The field names in `catalog.json` were corrected from the review, which cross-checked Looker's documented schema. They have not been run against a real instance. The function checks every field against `lookml_model_explore` on startup and fails with `Unknown Looker fields (fix catalog.json): ...`, so a wrong name shows up on the first run.

- `sql_text.text` (was `query.sql`): this assumes `sql_text` is joined into `query_performance_metrics`. The review itself says this is unverified. If it is not joined, the SQL text needs another route, or the `db.query.text` event attribute has to go.
- Renamed metrics: `post_processing`, `pdt`, `explore_init_cache`, `model_init_cache`.
- `history.id` is new and is now requested whenever events are on.

**Done when:** one run on each target instance completes without the unknown-field error.

**Note:** the renames also change the metric keys (`looker.timing.<id>`, `custom.gcp.looker.<group>.<id>.duration`). Nothing should be deployed yet, but any dashboard built on the old keys must be updated.

## 2. Test on the two reference instances

| Instance | Type | What to check |
|---|---|---|
| `renaultssaope` | ESA (BigQuery store, 10-min refresh) | Set `lag_seconds` ≥ 900 and `max_catchup_min` ≤ 43. Confirm rows arrive and metrics are complete. |
| `renaultssadev` | non-ESA | Confirm `?cache=false` bypasses the cache. Watch database load and the one-query concurrency limit. |

Status: both pending.

## 3. Confirm `?cache=false` bypasses the System Activity cache

**Status:** open.

Query Performance Metrics has a documented 1-hour cache in standard System Activity, and non-ESA instances have forced caching. If the parameter is ignored, the function would return stale rows and the metrics would lag by up to an hour.

**How to check:** run the function twice a few minutes apart and confirm newly finished queries appear in the second run.

## 4. Queries longer than `LAG_SECONDS` are lost

**Status:** known limitation, documented in the README, no fix in code.

Rows are bucketed by `history.created_time`, which is the query start time. A query only gets a `query_performance_metrics` row once it finishes. If it runs longer than `LAG_SECONDS`, its start-time window has already closed and the watermark has moved on. The row is never read and never backfilled.

This matters most for slow-query events, because slow queries are the ones that outlast the lag.

The existing late-row check (`lateCheckMin`) only measures late rows; it does not re-send them. Fixing this needs a design decision, for example:

- Re-read recorded minutes for events only. `event.id` is now deterministic per execution, so re-sending events is idempotent.
- Do not re-send metrics for those minutes, since a second point on the same series and timestamp has undocumented behaviour in Dynatrace.
- Mind the 58-minute limit on Dynatrace metric timestamps.

**Decision needed:** is a missed slow query acceptable for the first rollout, or should events be backfilled?

## 5. Scheduler overlap is reduced, not removed

**Status:** partly addressed.

The `detail` job now runs at minutes 2, 7, 12 and so on, so it no longer fires with the `*/5` boundary. The `overall` job still runs every minute, so on non-ESA instances before Tequila there can still be two queries competing for the single System Activity slot.

The review also suggested merging jobs. This was not done: each job has its own watermark object and payload (`groups`, `events`, `windowMin`, `lateCheckMin`), so merging means redesigning both.

**Options if timeouts or contention show up in testing:** widen the offset, move `overall` to a 5-minute schedule on non-ESA instances, or merge the jobs.

## 6. Tequila rollout (planned March)

**Status:** waiting on Looker.

Once Tequila is active on all instances, both ESA and non-ESA get a 5-minute copy. Then:

- Standardise `lag_seconds` at 360–480 (default is now 420) on all eight instances.
- Re-check whether the stagger in point 5 is still needed.
- Dynatrace freshness is bounded by the copy interval, so a 1-minute real-time view is not achievable regardless of ESA.

## 7. Timeout budget with the larger request timeout

**Status:** check during testing.

`REQUEST_TIMEOUT_MS` is now 25 s while `RUN_DEADLINE_MS` stays 45 s and the function timeout is 55 s. A request is capped by the remaining run budget, so a slow first request leaves little room for the retries (3 attempts). If runs hit the deadline on slow instances, raise `RUN_DEADLINE_MS` and the function and scheduler timeouts together, keeping deadline < function timeout (55 s) < scheduler attempt deadline (60 s).

## 8. Housekeeping

- The changes are not committed or pushed.
- The first `terraform apply` is still untested. New variables are `lag_seconds`, `max_catchup_min` and `request_timeout_ms`.
- The token and validation caches live in the instance's memory. They reset on cold start and when Cloud Run scales to a new instance, which is intended.
