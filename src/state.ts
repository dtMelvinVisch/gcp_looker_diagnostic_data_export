import { mkdir, readFile, rename, writeFile } from "fs/promises";
import { join } from "path";

export interface State {
  read(job: string): Promise<{ watermark: number | null; generation: string; counts?: Record<string, number> }>;
  /** Compare-and-set on the object generation. false = another run advanced the watermark first. */
  write(job: string, watermark: number, generation: string, counts?: Record<string, number>): Promise<boolean>;
}

const META = "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";
type F = (url: string, init?: RequestInit) => Promise<Response>;

/** Watermark per job in one GCS object, via the JSON API and the metadata-server token (no SDK). */
export function createGcsState(fetchFn: F, bucket: string, timeoutMs = 10_000): State {
  const call: F = (url, init) => fetchFn(url, { ...init, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
  const auth = async () => {
    const r = await call(META, { headers: { "Metadata-Flavor": "Google" } });
    if (!r.ok) throw new Error(`metadata token failed: HTTP ${r.status}`);
    return { Authorization: `Bearer ${((await r.json()) as { access_token: string }).access_token}` };
  };
  const name = (job: string) => encodeURIComponent(`watermark-${job}.json`);
  const b = encodeURIComponent(bucket);
  return {
    async read(job) {
      const r = await call(`https://storage.googleapis.com/storage/v1/b/${b}/o/${name(job)}?alt=media`, { headers: await auth() });
      if (r.status === 404) return { watermark: null, generation: "0" };
      if (!r.ok) throw new Error(`state read failed: HTTP ${r.status}`);
      const j = (await r.json()) as { watermark?: number; counts?: Record<string, number> };
      const w = Number(j.watermark);
      return { watermark: Number.isFinite(w) ? w : null, generation: r.headers.get("x-goog-generation") ?? "0", counts: j.counts && typeof j.counts === "object" ? j.counts : undefined };
    },
    async write(job, watermark, generation, counts) {
      const r = await call(`https://storage.googleapis.com/upload/storage/v1/b/${b}/o?uploadType=media&name=${name(job)}&ifGenerationMatch=${encodeURIComponent(generation)}`, {
        method: "POST", headers: { ...(await auth()), "Content-Type": "application/json" }, body: JSON.stringify({ watermark, counts }),
      });
      if (r.status === 412) return false;
      if (!r.ok) throw new Error(`state write failed: HTTP ${r.status}`);
      return true;
    },
  };
}

/** Local watermark per job in one JSON file (STATE_BACKEND=file). `generation` is a counter stored in the file; "0" = no file yet. */
export function createFileState(dir: string): State {
  const path = (job: string) => join(dir, `watermark-${job}.json`);
  type Doc = { watermark?: number; counts?: Record<string, number>; generation?: number };
  const load = async (job: string): Promise<Doc | null> => {
    let text: string;
    try { text = await readFile(path(job), "utf8"); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e; }
    try { const j = JSON.parse(text); return j && typeof j === "object" ? (j as Doc) : {}; } catch { return {}; } // corrupt file: start over
  };
  const gen = (d: Doc | null) => (d ? String(Number.isInteger(d.generation) ? d.generation : 1) : "0");
  return {
    async read(job) {
      const d = await load(job);
      const w = Number(d?.watermark);
      return { watermark: d && Number.isFinite(w) ? w : null, generation: gen(d), counts: d?.counts && typeof d.counts === "object" ? d.counts : undefined };
    },
    async write(job, watermark, generation, counts) {
      if (gen(await load(job)) !== generation) return false;
      await mkdir(dir, { recursive: true });
      const tmp = `${path(job)}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify({ watermark, counts, generation: Number(generation) + 1 }));
      await rename(tmp, path(job));
      return true;
    },
  };
}
