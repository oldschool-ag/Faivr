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

## Approve one release in GitHub

Ben needs only GitHub. No database action or terminal is needed. The existing
Vercel migration runner is unchanged. This feature adds no migration and ignores
the legacy pin. Do not use the previous pin instructions.

1. Before the first deployment, isolate client updates. An empty file (`{}`)
   stops stable offers with HTTP 503. A legacy pin proves neither who approved
   the release nor which bytes it named. An unpinned legacy store selects the
   newest build. All enrolled boxes share stable. Older updaters with GitHub
   credentials can bypass store errors until Truchsess #929. Do not deliver
   a client box on that basis.
2. After the required testing under Truchsess §8, open the prepared approval PR.
   In **Files changed**, check that only `web/truchsess-stable.json` changed.
   Match `tag`, `commit` (40 lowercase hex digits) and `manifestDigest`
   (`sha256:` plus 64 lowercase hex digits) against the tested signed manifest.
3. Check **stable-approval** and web CI on this exact revision. Stop on missing
   or failing checks. Only Ben (BvL13) merges. Wait for the main deployment
   to be Ready in Vercel. Confirm the offered version on an enrolled test box.
   Preview deployments refuse offers. A failed deployment leaves the old offer.
4. To go back, use **Revert** on the approval PR. Review its one-file diff and
   checks again before merging. Reverting the first approval restores `{}`.
   For an urgent stop isolate clients while the deployment changes. Old instances
   and issued links can outlive the merge. A revert cannot undo an installation.
   Never roll back the app to a build with a different or uncontrolled offer.

## Prerequisites for maintainers

Before relying on this, require the approval check and restrict merges and
bypasses to Ben. Protect the verifier, workflow, runtime and release public key.
A green job alone cannot identify a future merger. Give the isolated GitHub
Actions verifier read-only Contents access to private oldschool-ag/truchsess via
`TRUCHSESS_RELEASES_TOKEN`. Vercel variables do not supply Actions credentials.
The base-only workflow starts after this bootstrap lands. Confirm the
stable-approval status points at the trusted run for that exact PR head.
Protect credential access from arbitrary workflows before provisioning it.
Require branches to be up to date and verify access before the first approval.
Missing access blocks real approvals.

Prepare the approval as one regular file of JSON with two-space indentation
and a final newline. CI reads git objects from the PR and runs the base verifier.
It verifies the published tag target, manifest bytes, release signature and
signed identity with the pinned Truchsess public key. Review key rotation
separately. The runtime checks the tag and digest again on every offer.
Do not combine an approval with any other change.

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
