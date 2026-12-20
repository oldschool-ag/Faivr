import type { Pool, PoolClient } from "pg";
import { parseReleaseReport, promoteNormalRing, recordReleaseReport, RingError, ringOf, waitingFor } from "./releaseRings.mjs";
type GithubAsset = { id: number; name: string; size: number; url: string; digest?: string | null };
type GithubRelease = { tag_name: string; target_commitish: string; published_at: string | null; body: string | null; draft: boolean; prerelease: boolean; assets: GithubAsset[] };
type CachedRelease = GithubRelease;

const repository = "oldschool-ag/truchsess";
const tagPrefix = "truchsess-iso-";
const cacheTtlMs = 5 * 60 * 1000;
const downloadLifetimeSeconds = 70 * 60;
const cache = new Map<string, { expiresAt: number; release: CachedRelease }>();

export class ReleaseLookupError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}

function token() {
  const value = process.env.TRUCHSESS_RELEASES_TOKEN?.trim();
  if (!value) throw new ReleaseLookupError(503, "release_service_unavailable");
  return value;
}

function githubHeaders() {
  return { Accept: "application/vnd.github+json", Authorization: `Bearer ${token()}`, "X-GitHub-Api-Version": "2022-11-28" };
}

function isChecksumAsset(asset: GithubAsset) {
  return /(?:^|[-_.])(?:sha256(?:sums?)?|checksums?)(?:\.txt)?$/i.test(asset.name) || /\.sha256$/i.test(asset.name);
}

function isUpdateAsset(asset: GithubAsset) {
  return !isChecksumAsset(asset) && !/\.iso(?:\.|$)/i.test(asset.name);
}

function releaseIsEligible(release: GithubRelease) {
  return !release.draft && release.tag_name.startsWith(tagPrefix);
}

async function githubJson<T>(url: string): Promise<T> {
  const response = await fetch(url, { headers: githubHeaders(), cache: "no-store" });
  if (!response.ok) throw new ReleaseLookupError(response.status === 404 ? 404 : 502, "release_lookup_failed");
  return response.json() as Promise<T>;
}

async function newestPublishedRelease() {
  const releases: GithubRelease[] = [];
  for (let page = 1; page <= 20; page += 1) {
    const batch = await githubJson<GithubRelease[]>(`https://api.github.com/repos/${repository}/releases?per_page=100&page=${page}`);
    releases.push(...batch);
    if (batch.length < 100) break;
  }
  return releases.filter(releaseIsEligible).sort((left, right) => Date.parse(right.published_at ?? "") - Date.parse(left.published_at ?? ""))[0];
}

export async function stableTag(pool: { query: (sql: string, values?: unknown[]) => Promise<{ rows: Array<{ pinned_tag: string | null }> }> }) {
  const result = await pool.query("SELECT pinned_tag FROM company_os_release_channels WHERE channel='stable'");
  return result.rows[0]?.pinned_tag ?? null;
}

async function releaseForTag(tag: string | null): Promise<CachedRelease> {
  const cacheKey = tag ?? "newest";
  const existing = cache.get(cacheKey);
  if (existing && existing.expiresAt > Date.now()) return existing.release;
  const release = tag
    ? await githubJson<GithubRelease>(`https://api.github.com/repos/${repository}/releases/tags/${encodeURIComponent(tag)}`)
    : await newestPublishedRelease();
  if (!release || !releaseIsEligible(release)) throw new ReleaseLookupError(404, "release_not_found");
  cache.set(cacheKey, { expiresAt: Date.now() + cacheTtlMs, release });
  return release;
}

async function immutableCommitForTag(tag: string) {
  const ref = await githubJson<{ object: { type: string; sha: string } }>(`https://api.github.com/repos/${repository}/git/ref/tags/${encodeURIComponent(tag)}`);
  if (ref.object.type === "commit") return ref.object.sha;
  if (ref.object.type !== "tag") throw new ReleaseLookupError(502, "release_tag_resolution_failed");
  const annotated = await githubJson<{ object: { type: string; sha: string } }>(`https://api.github.com/repos/${repository}/git/tags/${ref.object.sha}`);
  if (annotated.object.type !== "commit") throw new ReleaseLookupError(502, "release_tag_resolution_failed");
  return annotated.object.sha;
}

export function signedUrlExpiry(urlText: string) {
  const url = new URL(urlText);
  const jwt = url.searchParams.get("jwt"), se = url.searchParams.get("se");
  if (!jwt || !se) throw new ReleaseLookupError(502, "release_asset_url_expiry_unknown");
  const payload = jwt.split(".")[1];
  if (!payload) throw new ReleaseLookupError(502, "release_asset_url_expiry_unknown");
  let exp: unknown;
  try { exp = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")).exp; } catch { throw new ReleaseLookupError(502, "release_asset_url_expiry_unknown"); }
  const expiry = Math.min(typeof exp === "number" ? exp * 1000 : NaN, Date.parse(se));
  if (!Number.isFinite(expiry) || expiry <= Date.now() || expiry - Date.now() > downloadLifetimeSeconds * 1000) throw new ReleaseLookupError(502, "release_asset_url_expiry_invalid");
  return new Date(expiry).toISOString();
}

async function redirectUrl(asset: GithubAsset) {
  const response = await fetch(asset.url, { headers: { ...githubHeaders(), Accept: "application/octet-stream" }, redirect: "manual", cache: "no-store" });
  const location = response.headers.get("location");
  if (response.status < 300 || response.status >= 400 || !location) throw new ReleaseLookupError(502, "release_asset_url_failed");
  const url = new URL(location);
  if (url.protocol !== "https:") throw new ReleaseLookupError(502, "release_asset_url_failed");
  return url.toString();
}

function checksumMap(text: string) {
  // Preserve every entry: a conflicting duplicate must not be overwritten.
  const entries: Array<[string, string]> = [];
  for (const line of text.split(/\r?\n/)) {
    const standard = line.match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    const bsd = line.match(/^SHA256 \((.+)\) = ([a-fA-F0-9]{64})$/);
    if (standard) entries.push([standard[2], `sha256:${standard[1].toLowerCase()}`]);
    if (bsd) entries.push([bsd[1], `sha256:${bsd[2].toLowerCase()}`]);
  }
  return entries;
}

async function checksums(release: GithubRelease) {
  const maps = await Promise.all(release.assets.filter(isChecksumAsset).map(async checksum => {
    const url = await redirectUrl(checksum);
    const response = await fetch(url, { cache: "no-store" });
    if (!response.ok) throw new ReleaseLookupError(502, "release_checksums_failed");
    return checksumMap(await response.text());
  }));
  return maps.flat();
}

async function releaseAnswer(release: CachedRelease, logMissingManifest: boolean) {
  const updateAssets = release.assets.filter(isUpdateAsset);
  if (logMissingManifest && !updateAssets.some(asset => asset.name.endsWith(".release.json")))
    console.error(`Truchsess release ${release.tag_name} has no .release.json update asset after filtering`);
  const checksumEntries = await checksums(release);
  const assets = await Promise.all(updateAssets.map(async (asset) => {
    if (typeof asset.digest !== "string" || !/^sha256:[a-fA-F0-9]{64}$/.test(asset.digest))
      throw new ReleaseLookupError(502, "release_asset_digest_invalid");
    const sha256 = asset.digest.toLowerCase();
    if (checksumEntries.some(([name, checksum]) => name === asset.name && checksum !== sha256))
      throw new ReleaseLookupError(502, "release_asset_checksum_mismatch");
    const downloadUrl = await redirectUrl(asset);
    return { name: asset.name, size: asset.size, sha256, downloadUrl, downloadUrlExpiresAt: signedUrlExpiry(downloadUrl) };
  }));
  if (!assets.length) throw new ReleaseLookupError(502, "release_assets_missing");
  return {
    channel: "stable",
    tag: release.tag_name,
    version: await immutableCommitForTag(release.tag_name),
    publishedAt: release.published_at,
    releaseNotes: (release.body ?? "").slice(0, 1000),
    totalDownloadBytes: assets.reduce((total, asset) => total + asset.size, 0),
    assets,
  };
}

type RingPool = Pool;
export type ReleaseBox = { tenantId: string; instanceId: string };

async function inTransaction<T>(pool: RingPool, work: (client: PoolClient) => Promise<T>) {
  const client = await (pool as Pool).connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function publishedAt(tag: string): Promise<number | null> {
  try {
    const parsed = Date.parse((await releaseForTag(tag)).published_at ?? "");
    return Number.isFinite(parsed) ? parsed : null;
  } catch (error) {
    if (error instanceof ReleaseLookupError && error.status === 404) return null;
    throw error;
  }
}

/**
 * UR1: the release for this box, by the ring the store keeps for it (never one the box names).
 * The stable pin, when set, is the emergency pin for both rings (D2). The test ring gets the newest
 * published release; the normal ring gets its own release (moved forward first, when the test box
 * has run a newer one for 24 hours with no problem) and, while a newer one waits, the waiting line.
 * The test box's report (running, problem) is recorded first; another box's report is checked and
 * not kept (only the test box's counts, and no other box makes the store write rows). A report never
 * decides the ring.
 */
export async function releaseForBox(pool: RingPool, box: ReleaseBox, params: URLSearchParams, clock: () => Date = () => new Date()) {
  let report: { running: string | null; problem: string | null };
  try { report = parseReleaseReport(params); }
  catch (error) { if (error instanceof RingError) throw new ReleaseLookupError(400, error.code); throw error; }
  const now = clock();
  const ring = await ringOf(pool, box) as "test" | "normal";
  if (ring === "test" && (report.running || report.problem)) {
    // a report that cannot be written never stops the box's update check
    try { await inTransaction(pool, client => recordReleaseReport(client, { ...box, ...report, now })); }
    catch (error) { console.error(`[company-os-release] box=${box.instanceId} report not recorded: ${error instanceof Error ? error.message : String(error)}`); }
  }
  const pinnedTag = await stableTag(pool);
  if (pinnedTag) return { ...await releaseAnswer(await releaseForTag(pinnedTag), false), ring, waiting: null };
  if (ring === "test") return { ...await releaseAnswer(await releaseForTag(null), true), ring, waiting: null };
  const state = await inTransaction(pool, client => promoteNormalRing(client, { now, publishedAt }));
  if (!state.tag) throw new ReleaseLookupError(503, "release_ring_not_ready");
  const release = await releaseForTag(state.tag);
  const answer = await releaseAnswer(release, false);
  let waiting: { tag: string; after: string | null; line: string } | null = null;
  try {
    const newest = await releaseForTag(null);
    // nothing waits for a box that already runs the newest release (a hotfix pinned earlier, or box 2 back in the normal ring)
    if (newest.tag_name !== release.tag_name && newest.tag_name !== report.running && Date.parse(newest.published_at ?? "") > Date.parse(release.published_at ?? ""))
      waiting = await waitingFor(pool, { newestTag: newest.tag_name, now });
  } catch (error) {
    // the waiting line is information; the box still gets its release
    console.error(`[company-os-release] box=${box.instanceId} waiting line unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
  return { ...answer, ring, waiting };
}

export function resetTruchsessReleaseCacheForTests() { cache.clear(); }
