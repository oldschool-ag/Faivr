type GithubAsset = { id: number; name: string; size: number; url: string; digest?: string | null };
type GithubRelease = { tag_name: string; target_commitish: string; published_at: string | null; body: string | null; draft: boolean; prerelease: boolean; assets: GithubAsset[] };

const repository = "oldschool-ag/truchsess";
const downloadLifetimeSeconds = 70 * 60;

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

async function githubJson<T>(url: string): Promise<T> {
  const response = await fetch(url, { headers: githubHeaders(), cache: "no-store" });
  if (!response.ok) throw new ReleaseLookupError(response.status === 404 ? 404 : 502, "release_lookup_failed");
  return response.json() as Promise<T>;
}

type Approval = { pinned_tag: string; approved_tag: string; approved_commit: string; manifest_digest: string; approval_ref: string };
type Store = { query: (sql: string) => Promise<{ rows: Approval[] }> };

async function approvedRelease(pool: Store) {
  const { rows } = await pool.query(
    "SELECT pinned_tag, approved_tag, approved_commit, manifest_digest, approval_ref FROM company_os_release_channels WHERE channel='stable'",
  );
  const row = rows[0];
  if (rows.length !== 1 || !row || row.pinned_tag !== row.approved_tag ||
      !/^truchsess-iso-[A-Za-z0-9._-]+$/.test(row.approved_tag) ||
      !/^[0-9a-f]{40}$/.test(row.approved_commit) ||
      !/^sha256:[0-9a-f]{64}$/.test(row.manifest_digest) ||
      !/^https:\/\/github\.com\/oldschool-ag\/truchsess\/issues\/860#issuecomment-[1-9][0-9]*$/.test(row.approval_ref))
    throw new ReleaseLookupError(503, "release_approval_missing");
  return { tag: row.approved_tag, commit: row.approved_commit, manifestDigest: row.manifest_digest, reference: row.approval_ref };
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

export async function latestTruchsessRelease(pool: Store) {
  const approval = await approvedRelease(pool);
  const release = await githubJson<GithubRelease>(`https://api.github.com/repos/${repository}/releases/tags/${encodeURIComponent(approval.tag)}`);
  if (release.draft !== false || !release.published_at || release.tag_name !== approval.tag ||
      await immutableCommitForTag(approval.tag) !== approval.commit)
    throw new ReleaseLookupError(503, "release_approval_mismatch");
  const updateAssets = release.assets.filter(isUpdateAsset);
  const manifests = updateAssets.filter(asset => asset.name.endsWith(".release.json"));
  if (manifests.length !== 1 || manifests[0].digest?.toLowerCase() !== approval.manifestDigest ||
      !updateAssets.some(asset => asset.name === manifests[0].name + ".sig"))
    throw new ReleaseLookupError(503, "release_manifest_mismatch");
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
  // Preparing signed links takes time. A revoked or replaced approval invalidates the whole response.
  const current = await approvedRelease(pool);
  if (current.tag !== approval.tag || current.commit !== approval.commit ||
      current.manifestDigest !== approval.manifestDigest || current.reference !== approval.reference)
    throw new ReleaseLookupError(503, "release_approval_changed");
  return {
    channel: "stable",
    tag: release.tag_name,
    version: approval.commit,
    approval: { tag: approval.tag, commit: approval.commit, manifestDigest: approval.manifestDigest },
    publishedAt: release.published_at,
    releaseNotes: (release.body ?? "").slice(0, 1000),
    totalDownloadBytes: assets.reduce((total, asset) => total + asset.size, 0),
    assets,
  };
}
