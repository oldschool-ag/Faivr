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

## Update rings (UR1, the CEO's decision of 16 Nov 2026)

Box 2 gets every new release first. Box 1 and every client box get a release only after it has
run on box 2 for 24 hours without a problem. The store decides which ring a box is in, from the
box's enrolment; a box cannot choose its ring, and Settings on the box has no ring switch.

- **Test ring:** at most one box (box 2), set by an administrator with `set-ring`. It gets the
  newest published `truchsess-iso-*` release, as every box did before UR1.
- **Normal ring:** every other box, and every new box. It gets the normal ring's release. That
  moves forward by itself to a newer release once box 2 has reported running it for at least
  24 hours, kept reporting it after the 24 hours, and reported no problem with it since that run
  began. A problem is box 2 leaving the release: a failed self-check (the box returns to the
  previous version by itself, also after a power cut during the switch) or someone pressing Roll
  back. When box 2 runs the release again, its day starts again.
- **What box 2 reports:** each release request of a box carries the release it runs and, after a
  failed self-check or a Roll back, the release it left (`?channel=stable&running=<tag>&problem=<tag>`,
  covered by the box's signature). The store keeps only box 2's reports; another box's report is
  checked and dropped. A box 2 that stops reporting holds the normal ring back: the 24 hours count
  only up to its last report. Box 2 asks the store at its daily check, at its night update and
  when someone opens Settings > Updates, so a release usually reaches the other boxes' night
  update one or two nights after box 2 installed it, never sooner than 24 hours. Boxes from before
  UR1 report nothing; until box 2 runs a release that reports, nothing moves by itself, and an
  administrator moves the normal ring with `release-now`.
- **The answer:** each answer names `ring` (`test` or `normal`). A normal-ring box whose release
  is older than the newest also gets `waiting`: `"A newer version is being tested and comes to
  this box after <date>."` (the date is 24 hours after box 2 first reported the newer release,
  in Swiss time; the box shows it in its own time zone), or, before box 2 runs it, `"... one day
  after the test box runs it."`, or, once the day has passed, `"A newer version has been tested and
  comes to this box soon."`, or, while the ring is held, box 2 reported a problem, or there is no
  test box, `"... It comes to this box when Old School releases it."`. A box that already runs the
  newest release gets no line.
- **Only published releases:** the normal ring moves by itself only to a release published on
  GitHub, even its first one (box 2 may run a build from a USB stick).
- **Never backwards:** the normal ring moves by itself only to a release published after its own.
- **Not ready:** a normal ring without a release yet (a new store with no stable pin) answers
  `503 release_ring_not_ready`; the boxes keep the release they run and ask again later.

From the repository root in the configured Store-admin environment. The database address is
typed at a hidden prompt, never on a command line (it would stay in the shell's history):

```sh
printf 'Database address: '; read -s DATABASE_URL; echo; export DATABASE_URL
```

Every command runs in one transaction and writes one line to `company_os_release_audit` with the
name given in `--by`:

```sh
node web/scripts/store-release-admin.mjs rings
node web/scripts/store-release-admin.mjs set-ring --tenant <tenant id> --instance <box id> --ring test --by "<your name>" --note "box 2"
node web/scripts/store-release-admin.mjs hold --by "<your name>" --reason "<why>"
node web/scripts/store-release-admin.mjs release-now truchsess-iso-20261130-bbbbbbb --by "<your name>"
```

- `rings` shows the test box (its label, the releases it reported and for how many hours), the
  normal ring's release, a hold, the stable pin and the last 20 log lines.
- `set-ring ... --ring normal` puts the test box back in the normal ring. A second test box is
  refused (`test_ring_taken:<box id>`): put the first one back first.
- `hold` keeps the normal ring on its release; nothing moves by itself until `release-now`.
- `release-now <tag>` gives the normal ring that release at once and ends a hold. The tag must be
  one box 2 reported running (see `rings`), the ring's own or the stable pin: a tag that does not
  exist would make every normal-ring box's check fail, and a box with the update tool from before
  UR1 then asks GitHub for its newest release. `--unreported` gives another tag after you checked
  it on GitHub (until box 2 runs a release with UR1's report, every tag is unreported).
- `release-now <older tag> --hold` takes the normal ring back to an older release and keeps it
  there (without `--hold` it would move forward again to box 2's newest tested release). Lift it
  later with `release-now <tag>`.

**First deploy.** Set the stable pin to the release box 2 runs **before** the merge: the
migration starts the normal ring on it, so no box is ever told "not ready" (an update tool from
before UR1, on box 1, would then ask GitHub). After the deploy: `set-ring` box 2 to test, check
`rings` (the normal ring names the pinned release), then `clear` the pin: while it is set, every
box, box 2 too, gets the pinned release and the rings do nothing.

## Emergency pin for every box (set-stable)

```sh
node web/scripts/store-release-admin.mjs set-stable truchsess-iso-20261011-8f10bc7 --by "<your name>"
node web/scripts/store-release-admin.mjs clear --by "<your name>"
```

`set-stable` pins every box, in both rings, to that exact release tag; the rings are not used
while it is set. `clear` ends the pin and the rings apply again. Both are logged.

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
links make the release unavailable. Metadata stays cached for five minutes; each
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
