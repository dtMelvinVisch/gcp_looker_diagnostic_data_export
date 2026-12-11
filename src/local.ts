import { parsePayload, type Payload } from "./config";

/** Same payloads as the Cloud Scheduler jobs in terraform/main.tf (`local.jobs`). `minute` = which minutes of the hour the job fires. */
export const LOCAL_JOBS: { body: Record<string, unknown>; due: (minute: number) => boolean }[] = [
  { body: { job: "overall", groups: ["overall"], events: true, windowMin: 1 }, due: () => true },
  { body: { job: "detail", groups: ["queue", "init", "running", "processing"], events: false, windowMin: 5, lateCheckMin: 30 }, due: (m) => m >= 2 && (m - 2) % 5 === 0 },
];

export interface SchedulerDeps {
  run: (p: Payload) => Promise<void>;
  now?: () => number;
  log: (e: Record<string, unknown>) => void;
}

/** Fires LOCAL_JOBS at the start of each minute. A job that is still running is skipped, never overlapped; errors never stop the loop. Returns stop(). */
export function startLocalScheduler(deps: SchedulerDeps): () => void {
  const now = deps.now ?? Date.now;
  const jobs = LOCAL_JOBS.map((j) => ({ ...j, payload: parsePayload(j.body), busy: false }));
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const tick = () => {
    const minute = new Date(now()).getUTCMinutes();
    for (const j of jobs) {
      if (!j.due(minute)) continue;
      if (j.busy) { deps.log({ severity: "WARNING", message: "previous run still in progress, skipping tick", job: j.payload.job }); continue; }
      j.busy = true;
      deps.run(j.payload)
        .catch((e) => deps.log({ severity: "ERROR", message: "scheduled run failed", job: j.payload.job, error: (e as Error).message }))
        .finally(() => { j.busy = false; });
    }
    schedule();
  };
  const schedule = () => { if (!stopped) { timer = setTimeout(tick, 60_000 - (now() % 60_000) + 50); timer.unref?.(); } };
  deps.log({ severity: "INFO", message: "local scheduler started", jobs: jobs.map((j) => j.payload.job) });
  schedule();
  return () => { stopped = true; if (timer) clearTimeout(timer); };
}
