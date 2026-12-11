import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parsePayload, type Payload } from "../src/config";
import { LOCAL_JOBS, startLocalScheduler } from "../src/local";

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(Date.UTC(2026, 11, 11, 10, 0, 30)); });
afterEach(() => { vi.useRealTimers(); });

const jobsSeen = (run: ReturnType<typeof vi.fn>) => run.mock.calls.map((c) => (c[0] as Payload).job);

describe("local scheduler", () => {
  it("payloads are valid for parsePayload", () => {
    for (const j of LOCAL_JOBS) expect(() => parsePayload(j.body)).not.toThrow();
  });
  it("fires overall every minute and detail at minutes 2,7,12,...", async () => {
    const run = vi.fn(async () => {});
    const stop = startLocalScheduler({ run, log: () => {} });
    await vi.advanceTimersByTimeAsync(8 * 60_000); // 10:01 .. 10:08
    const overall = jobsSeen(run).filter((j) => j === "overall").length;
    const detail = jobsSeen(run).filter((j) => j === "detail").length;
    expect(overall).toBe(8);
    expect(detail).toBe(2); // 10:02 and 10:07
    stop();
  });
  it("does not overlap a job that is still running, and survives errors", async () => {
    const logs: Record<string, unknown>[] = [];
    let n = 0;
    const run = vi.fn(async () => { n++; if (n === 1) await new Promise((r) => setTimeout(r, 150_000)); else throw new Error("boom"); });
    const stop = startLocalScheduler({ run, log: (e) => logs.push(e) });
    await vi.advanceTimersByTimeAsync(2 * 60_000 + 1000); // first overall run hangs past two ticks
    expect(jobsSeen(run).filter((j) => j === "overall").length).toBe(1);
    expect(logs.some((l) => /still in progress/.test(String(l.message)))).toBe(true);
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(logs.some((l) => l.message === "scheduled run failed" && l.error === "boom")).toBe(true);
    stop();
  });
  it("stop() cancels further ticks", async () => {
    const run = vi.fn(async () => {});
    const stop = startLocalScheduler({ run, log: () => {} });
    stop();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(run).not.toHaveBeenCalled();
  });
});
