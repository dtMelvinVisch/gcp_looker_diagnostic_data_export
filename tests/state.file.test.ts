import { mkdtemp, readFile, readdir, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFileState } from "../src/state";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "lkr-state-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe("createFileState", () => {
  it("returns no watermark and generation 0 when the file is missing", async () => {
    expect(await createFileState(dir).read("overall")).toEqual({ watermark: null, generation: "0", counts: undefined });
  });
  it("round-trips watermark and counts and bumps the generation", async () => {
    const s = createFileState(dir);
    expect(await s.write("overall", 1000, "0", { "60000": 3 })).toBe(true);
    const r = await s.read("overall");
    expect(r).toEqual({ watermark: 1000, generation: "1", counts: { "60000": 3 } });
    expect(await s.write("overall", 2000, r.generation)).toBe(true);
    expect((await s.read("overall")).watermark).toBe(2000);
  });
  it("rejects a stale generation (compare-and-set), like GCS 412", async () => {
    const s = createFileState(dir);
    await s.write("overall", 1000, "0");
    expect(await s.write("overall", 2000, "0")).toBe(false);
    expect((await s.read("overall")).watermark).toBe(1000);
  });
  it("keeps jobs separate and leaves no temp files, creating the directory if needed", async () => {
    const s = createFileState(join(dir, "nested"));
    await s.write("overall", 1, "0"); await s.write("detail", 2, "0");
    expect((await s.read("detail")).watermark).toBe(2);
    expect((await readdir(join(dir, "nested"))).sort()).toEqual(["watermark-detail.json", "watermark-overall.json"]);
  });
  it("treats a corrupt file as no watermark and can overwrite it", async () => {
    await writeFile(join(dir, "watermark-overall.json"), "{not json");
    const s = createFileState(dir);
    const r = await s.read("overall");
    expect(r.watermark).toBeNull();
    expect(await s.write("overall", 5, r.generation)).toBe(true);
    expect(JSON.parse(await readFile(join(dir, "watermark-overall.json"), "utf8")).watermark).toBe(5);
  });
});
