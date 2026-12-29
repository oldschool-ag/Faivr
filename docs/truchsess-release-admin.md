# Truchsess stable release channel (CEO runbook)

The Store reads release metadata for enrolled Truchsess boxes from the private
`oldschool-ag/truchsess` repository. It never stores or streams the release bytes.

## GitHub token and Vercel configuration

In GitHub, open **Settings → Developer settings → Personal access tokens → Fine-grained
tokens → Generate new token**. Set the resource owner to **oldschool-ag**, select
**Only select repositories** and choose **truchsess** only. Under repository
permissions, set **Contents** to **Read-only**. Do not grant any other permission.

Copy the token directly into Vercel as the production and preview environment
variable named `TRUCHSESS_RELEASES_TOKEN`. Do not put it in Git, a shell command,
or a build log.

## Database migration

No manual SQL step is required. Every Vercel production and preview deployment runs
the Store migration runner before Next.js builds. Neon’s Vercel integration provides
the matching deployment-scoped direct URL as `DATABASE_URL_UNPOOLED`; it is never
printed. The runner verifies it targets the same Neon host, port, and database path as
`DATABASE_URL` after normalizing only Neon’s `-pooler` hostname suffix. `STORE_MIGRATIONS_DATABASE_URL`
is an optional documented override for a separately scoped direct URL and is held to
the same deployment-database check.

## Approve or stop stable offers

Stable covers every enrolled box. Missing approval stops offers, including for
existing tag-only pins. There is no automatic promotion. Test candidates offline.
Before rollout, keep the old store pinned to an approved build until every old
instance is drained. Do not clear a pin on the old store or roll back to it
without first restoring and verifying an approved pin. Old code selects newest
when unpinned. Keep clients offline if this cannot be verified.

Ben records the exact tag, full commit and SHA-256 of the signed
`.release.json` file on oldschool-ag/truchsess#860 after testing. The trusted
operator must verify the original BvL13 comment and all three values. The
command records the URL for audit. It cannot authenticate a GitHub comment.
Use the configured store-admin environment at the repository root.

```sh
node web/scripts/store-release-admin.mjs set-stable "$TAG" "$COMMIT" "sha256:$MANIFEST_SHA256" "$COMMENT_URL"
```

Use lowercase hex. Check the returned row and confirm the same offer on an
enrolled test box. A missing or changed artifact blocks offers. To revoke,
run `node web/scripts/store-release-admin.mjs clear` on REL1. Editing a GitHub
comment alone does not revoke. Previously issued URLs may remain valid until
expiry. Keep alternate update sources off client boxes.

## GitHub release integrity and download links

Each update asset must have a valid `sha256:<64 hex digits>` digest in GitHub's
release-asset metadata. That digest supplies the response's `sha256` value.
Checksum files are optional. If a checksum file lists an update asset, every entry
for that asset must match GitHub's digest; a mismatch makes the release unavailable.
A release with GitHub digests and no checksum files can be served. Missing or
invalid GitHub digests are refused even if a checksum file lists the asset.

GitHub normally returns download links lasting about 60 minutes for large assets.
The Store accepts links with valid `jwt` and `se` expiry values whose earlier expiry
is still in the future and at most 70 minutes away. It reports that actual expiry,
without extending it or rewriting signed URLs. Expired, unverifiable, or longer-lived
links make the release unavailable. Metadata is fetched on every check. Each
request fetches fresh download links and the response remains `private, no-store`.

The response includes the closure, its signature, the release manifest and its
signature, plus release assets whose names start with `truchsess-embedding-`.
ISO, checksum, and every other asset name remain excluded. Embedding assets follow
the same accepted-release, enrolled-box authorization, GitHub digest, and optional
checksum-file consistency rules as the other update assets.

A 587 MB embedding payload must not be proxied through a Vercel Function. It is
too large to rely on Vercel's function response and execution limits, and proxying
would also move a download that already has an expiring, authenticated origin URL
through an unnecessary second hop. Publish it with the established Truchsess
installer large-part naming (`truchsess-embedding-*`). FAIVR returns each part's
fresh GitHub URL, byte size, and SHA-256; the installer streams each part directly
to disk and verifies that SHA-256 before using it. FAIVR does not join, buffer, or
stream the parts and never passes its GitHub token to a box.
