import type { Catalog } from "./catalog";
import type { Config } from "./config";
import type { Row } from "./dims";
import { HttpError, type Net, send } from "./http";
import { fmtLooker } from "./util";

const api = (cfg: Config, path: string) => `${cfg.lookerBaseUrl}/api/4.0${path}`;

// Warm Cloud Run instances reuse the access token and the field validation across invocations.
const TOKEN_MARGIN_MS = 60_000;
const VALIDATION_TTL_MS = 60 * 60_000;
let tokenCache: { key: string; token: string; expiresAt: number } | undefined;
const validated = new Map<string, number>();
export function resetLookerCache(): void { tokenCache = undefined; validated.clear(); }

/** Cached login: one real login per token lifetime per warm instance. */
export async function getToken(net: Net, cfg: Config): Promise<string> {
  const key = `${cfg.lookerBaseUrl}|${cfg.lookerClientId}`;
  if (tokenCache && tokenCache.key === key && tokenCache.expiresAt > net.now()) return tokenCache.token;
  const { token, expiresInS } = await loginRaw(net, cfg);
  tokenCache = { key, token, expiresAt: net.now() + Math.max(0, expiresInS * 1000 - TOKEN_MARGIN_MS) };
  return token;
}

/** Run a Looker call with the cached token; on 401/403 drop the cache, log in again and retry once. */
export async function withToken<T>(net: Net, cfg: Config, fn: (token: string) => Promise<T>): Promise<T> {
  try { return await fn(await getToken(net, cfg)); }
  catch (e) {
    if (!(e instanceof HttpError) || (e.status !== 401 && e.status !== 403)) throw e;
    tokenCache = undefined; validated.clear();
    return fn(await getToken(net, cfg));
  }
}

/** Exchange the API3 client id/secret for a short-lived access token (one login per run). */
export async function loginRaw(net: Net, cfg: Config): Promise<{ token: string; expiresInS: number }> {
  const res = await send(net, "Looker", api(cfg, "/login"), {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: cfg.lookerClientId, client_secret: cfg.lookerClientSecret }).toString(),
  });
  if (!res.ok) throw new HttpError(`Looker login failed: HTTP ${res.status}`, res.status, true);
  const j = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!j.access_token) throw new HttpError("Looker login returned no access token", res.status, true);
  return { token: j.access_token, expiresInS: Number.isFinite(j.expires_in) ? (j.expires_in as number) : 300 };
}
export const login = async (net: Net, cfg: Config) => (await loginRaw(net, cfg)).token;

/** Fail with the exact list of unknown fields instead of an opaque query error. */
export async function validateFields(net: Net, cfg: Config, token: string, c: Catalog, fields: string[]): Promise<void> {
  const vkey = `${cfg.lookerBaseUrl}|${c.model}|${c.explore}|${fields.join(",")}`;
  const at = validated.get(vkey);
  if (at !== undefined && net.now() - at < VALIDATION_TTL_MS) return;
  const url = api(cfg, `/lookml_models/${encodeURIComponent(c.model)}/explores/${encodeURIComponent(c.explore)}?fields=fields`);
  const res = await send(net, "Looker", url, { headers: { Authorization: `token ${token}` } });
  if (!res.ok) throw new HttpError(`Looker explore lookup failed: HTTP ${res.status} (is see_system_activity granted?)`, res.status, true);
  const f = ((await res.json()) as { fields?: { dimensions?: { name: string }[]; measures?: { name: string }[] } }).fields ?? {};
  const known = new Set([...(f.dimensions ?? []), ...(f.measures ?? [])].map((x) => x.name));
  const missing = fields.filter((x) => !known.has(x));
  if (missing.length) throw new HttpError(`Unknown Looker fields (fix catalog.json): ${missing.join(", ")}`, undefined, true);
  validated.set(vkey, net.now());
}

/** Run the Explore query for [startMs, endMs) as JSON; the time filter is `<start> to <end>` in UTC, one row per Looker query. */
export async function queryRows(net: Net, cfg: Config, token: string, c: Catalog, fields: string[], startMs: number, endMs: number): Promise<Row[]> {
  const body = {
    model: c.model, view: c.explore, fields, limit: String(cfg.rowLimit), query_timezone: "UTC",
    filters: { [c.time]: `${fmtLooker(startMs)} to ${fmtLooker(endMs)}` }, sorts: [`${c.time} asc`],
  };
  net.stats.queries++;
  const res = await send(net, "Looker", api(cfg, `/queries/run/json${cfg.lookerBypassCache ? "?cache=false" : ""}`), {
    method: "POST", headers: { Authorization: `token ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  if (!res.ok) throw new HttpError(`Looker query failed: HTTP ${res.status}`, res.status, true);
  const rows = await res.json();
  if (!Array.isArray(rows)) throw new HttpError("Looker query returned an unexpected body", res.status, true);
  return rows as Row[];
}
