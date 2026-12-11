import { http } from "@google-cloud/functions-framework";
import { type Config, ConfigError, type Payload, loadConfig, parsePayload } from "./config";
import { startLocalScheduler } from "./local";
import { createLogger } from "./log";
import { runOnce } from "./run";
import { type State, createFileState, createGcsState } from "./state";

const out = (e: Record<string, unknown>) => console.log(JSON.stringify(e));
const fetchFn = (url: string, init?: RequestInit) => fetch(url, init);
const createState = (cfg: Config): State => (cfg.stateBackend === "file" ? createFileState(cfg.stateDir) : createGcsState(fetchFn, cfg.stateBucket));

/** One validated run; shared by the HTTP function (Cloud Scheduler) and the local scheduler. */
async function execute(cfg: Config, payload: Payload, traceId?: string) {
  const trace = traceId ? `projects/${cfg.project}/traces/${traceId}` : undefined;
  const deps = {
    fetch: fetchFn, state: createState(cfg), now: Date.now, random: Math.random,
    sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)), log: out, trace,
  };
  try {
    const r = await runOnce(deps, cfg, payload);
    return { code: 200, body: { status: r.status, stats: r.stats } };
  } catch (e) {
    createLogger(out, cfg.logLevel, { job: payload.job, ...(trace ? { "logging.googleapis.com/trace": trace } : {}) }, cfg.secrets, Date.now)
      .error("run failed", { error: (e as Error).message });
    return { code: 500, body: { error: "run failed" } };
  }
}

http("lookerDiag", async (req, res) => {
  if (req.method !== "POST") { res.status(405).send("POST only"); return; }
  const traceId = String(req.header("x-cloud-trace-context") ?? "").split("/")[0];
  let cfg;
  try { cfg = loadConfig(process.env); } catch (e) {
    const problems = e instanceof ConfigError ? e.problems : ["unexpected configuration error"];
    out({ severity: "ERROR", message: "invalid configuration", problems });
    res.status(500).json({ error: "invalid configuration", problems }); return;
  }
  let payload;
  try { payload = parsePayload(req.body); } catch (e) { res.status(400).json({ error: (e as ConfigError).problems }); return; }
  const r = await execute(cfg, payload, traceId);
  res.status(r.code).json(r.body);
});

// Local mode (no Cloud Scheduler): LOCAL_SCHEDULER=true runs the same jobs on a timer inside the process.
if (process.env.LOCAL_SCHEDULER === "true") {
  let cfg: Config;
  try { cfg = loadConfig(process.env); } catch (e) {
    out({ severity: "ERROR", message: "invalid configuration", problems: e instanceof ConfigError ? e.problems : ["unexpected configuration error"] });
    process.exit(1);
  }
  const stop = startLocalScheduler({ log: out, run: async (p) => { await execute(cfg, p); } });
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => { stop(); process.exit(0); });
}
