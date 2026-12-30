# Truchsess stable release channel (CEO runbook)

The Store reads release metadata for enrolled Truchsess boxes from the private
`oldschool-ag/truchsess` repository. It never stores or streams the release bytes.

The Vercel production deployment needs `TRUCHSESS_RELEASES_TOKEN` scoped to
read-only Contents for oldschool-ag/truchsess. Never expose it to PR code.

## Approve one release in GitHub

1. Isolate clients first. All boxes share stable. The empty record (`{}`) stops offers with HTTP 503.
   Legacy pins cannot prove approval and no pin selects newest. Older updaters can bypass errors
   via GitHub until Truchsess #929. Keep them isolated. No database action is needed.
2. After Truchsess §8 testing, open the prepared PR. In **Files changed** expect only
   `web/truchsess-stable.json`. Match `tag`, `commit` (40 lowercase hex digits) and
   `manifestDigest` (`sha256:` plus 64 lowercase hex digits) to the tested signed manifest.
3. Only Ben (BvL13) merges after **stable-approval** and web CI pass on that revision.
   Wait for Vercel Production to show Ready. Confirm the version on an enrolled test box.
   Preview refuses offers. A failed deployment leaves the old offer.
4. Use **Revert** on the approval PR and repeat the checks. The first revert restores `{}`.
   Isolate clients during emergencies. Old instances and links can outlive a merge.
   Reverting cannot undo installation. Rolling back the app can restore uncontrolled offers.

## Prerequisites for maintainers

Require the Actions stable-approval check and current branches. Reserve merges and bypasses for Ben.
Protect the workflow, verifier, runtime and pinned public key. The base workflow starts after merge.
Ben must verify the linked main workflow run for the exact head before merging.
Isolate the Actions credential from PR code before provisioning. Do not use a broadly accessible repository secret.
Actions needs separate read-only access to Truchsess via `TRUCHSESS_RELEASES_TOKEN`.
Vercel variables do not supply it. Missing access blocks approval.

Use one regular JSON file with two-space indentation and a final newline. CI reads PR data
through the GitHub API and verifies the published tag, manifest bytes, signature and signed
identity with the pinned Truchsess key. Review key rotation separately. Each offer rechecks tag and digest.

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
