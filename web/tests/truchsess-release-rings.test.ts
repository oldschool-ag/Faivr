import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const holder = vi.hoisted(() => ({ pool: null as unknown as import("pg").Pool }));
vi.mock("@/lib/postgres", () => ({ getPgPool: () => holder.pool }));

import { GET as latestRelease } from "@/app/api/company-os/v1/releases/latest/route";
import { enrol } from "@/app/api/company-os/v1/storeHandlers";
import { issueEnrolmentCode } from "@/lib/companyOs/privateStore";
import { releaseForBox, resetTruchsessReleaseCacheForTests } from "@/lib/companyOs/truchsessReleases";
import { holdNormalRing, promoteNormalRing, releaseNow, ringOf, setRing, WAITING_HELD, WAITING_SOON, WAITING_UNDATED } from "@/lib/companyOs/releaseRings.mjs";
import { runReleaseAdmin } from "../scripts/store-release-admin.mjs";
import { createStoreDb, ed25519Pair, signedRequest, type Appliance } from "./helpers/companyOsStoreDb";

/**
 * UR1 (CEO, 16 Nov 2026): box 2 gets every new release first; every other box only after the
 * release has run on box 2 for 24 hours with no problem. The store decides the ring.
 */
const TESTED = "truchsess-iso-20261128-aaaaaaa";
const NEWEST = "truchsess-iso-20261130-bbbbbbb";
const ADMIN = "the CEO";
const T0 = new Date("2026-12-01T03:00:00.000Z");
const at = (hours: number) => new Date(T0.getTime() + hours * 3_600_000);

function signedUrl(path: string) {
  const jwt = `x.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 300 })).toString("base64url")}.x`;
  return `https://objects.github.test/${path}?jwt=${jwt}&se=${encodeURIComponent(new Date(Date.now() + 300_000).toISOString())}`;
}

function github(releases: Array<{ tag: string; publishedAt: string }>) {
  const documents = releases.map((release, index) => ({
    tag_name: release.tag, target_commitish: "main", published_at: release.publishedAt, body: `Notes ${release.tag}`, draft: false, prerelease: false,
    assets: [{ id: 1000 + index, name: `truchsess-system-${index}.release.json`, size: 10, url: `https://api.github.com/repos/oldschool-ag/truchsess/releases/assets/${1000 + index}`, digest: `sha256:${"c".repeat(64)}` }],
  }));
  const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
  return vi.fn(async (input: string | URL) => {
    const url = String(input);
    if (url.includes("/releases?per_page=100")) return json(documents);
    const byTag = url.match(/\/releases\/tags\/([^/]+)$/);
    if (byTag) {
      const found = documents.find(document => document.tag_name === decodeURIComponent(byTag[1]));
      return found ? json(found) : new Response("{}", { status: 404 });
    }
    if (/\/git\/ref\/tags\//.test(url)) return json({ object: { type: "commit", sha: "1".repeat(40) } });
    const asset = documents.flatMap(document => document.assets).find(candidate => candidate.url === url);
    if (asset) return new Response(null, { status: 302, headers: { location: signedUrl(String(asset.id)) } });
    throw new Error(`unexpected fetch ${url}`);
  });
}

async function body(response: Response) { return await response.json() as Record<string, unknown>; }

async function enrolBox(label: string): Promise<Appliance> {
  const issued = await issueEnrolmentCode({ label, createdBy: "test" });
  const box: Appliance = { tenantId: issued.tenantId, instanceId: "", keyId: "", keys: ed25519Pair() };
  const response = await enrol(new NextRequest("https://store.faivr.test/api/company-os/v1/enrol", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enrolmentCode: issued.code, appliancePublicKeyPem: box.keys.publicPem, label }) }));
  const enrolled = await body(response);
  box.instanceId = enrolled.instanceId as string;
  box.keyId = enrolled.keyId as string;
  return box;
}

describe("UR1 update rings: the store decides which release each box gets", () => {
  let box2: Appliance;
  let client: Appliance;
  const ask = (box: Appliance, when: Date, query = "") => releaseForBox(holder.pool, box, new URLSearchParams(`channel=stable${query}`), () => when);
  const runs = (box: Appliance, when: Date) => ask(box, when, `&running=${box === box2 ? NEWEST : TESTED}`);
  const audit = async () => (await holder.pool.query("SELECT action,tag,administrator FROM company_os_release_audit ORDER BY created_at")).rows;

  beforeEach(async () => {
    holder.pool = createStoreDb().pool;
    process.env.TRUCHSESS_RELEASES_TOKEN = "test-token";
    vi.stubGlobal("fetch", github([{ tag: TESTED, publishedAt: "2026-11-28T10:00:00Z" }, { tag: NEWEST, publishedAt: "2026-11-30T10:00:00Z" }]));
    resetTruchsessReleaseCacheForTests();
    box2 = await enrolBox("box 2");
    client = await enrolBox("client box");
    await setRing(holder.pool, { tenantId: box2.tenantId, instanceId: box2.instanceId, ring: "test", administrator: ADMIN, note: "box 2", now: T0 });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    delete process.env.TRUCHSESS_RELEASES_TOKEN;
    resetTruchsessReleaseCacheForTests();
    await holder.pool.end();
  });

  it("puts a new box in the normal ring, which waits for its first release instead of taking the newest", async () => {
    expect(await ringOf(holder.pool, client)).toBe("normal");
    const response = await latestRelease(signedRequest(client, "GET", "/api/company-os/v1/releases/latest?channel=stable"));
    expect(response.status).toBe(503);
    expect(await body(response)).toEqual({ error: "release_ring_not_ready" });
  });

  it("gives the test ring the newest published release, as every box got it before", async () => {
    const response = await latestRelease(signedRequest(box2, "GET", "/api/company-os/v1/releases/latest?channel=stable"));
    const answer = await body(response);
    expect(response.status).toBe(200);
    expect([answer.tag, answer.ring, answer.waiting, answer.channel]).toEqual([NEWEST, "test", null, "stable"]);
  });

  it("keeps the normal ring on the tested release until box 2 has run the newer one for 24 hours, then gives it", async () => {
    await releaseNow(holder.pool, { tag: TESTED, administrator: ADMIN, unreported: true, now: T0 });
    expect((await runs(box2, T0)).tag).toBe(NEWEST);

    const waiting = await ask(client, at(23));
    expect([waiting.tag, waiting.ring]).toEqual([TESTED, "normal"]);
    expect(waiting.waiting).toEqual({ tag: NEWEST, after: at(24).toISOString(), line: "A newer version is being tested and comes to this box after 2 December 2026 at 04:00." });

    // box 2 last reported 23.5 hours in: the 24 hours are not proven yet, even at 24.5 hours
    await runs(box2, at(23.5));
    const notYet = await ask(client, at(24.5));
    expect(notYet.tag).toBe(TESTED);
    expect(notYet.waiting).toEqual({ tag: NEWEST, after: null, line: WAITING_SOON });

    await runs(box2, at(24.1));
    const moved = await ask(client, at(24.2));
    expect([moved.tag, moved.waiting]).toEqual([NEWEST, null]);
    expect((await audit()).map(row => [row.action, row.tag, row.administrator])).toEqual([
      ["ring-test", null, ADMIN], ["release-now", TESTED, ADMIN], ["promoted", NEWEST, "store"],
    ]);
  });

  it("keeps a release box 2 went back from away from the clients until box 2 has run it a full day again", async () => {
    await releaseNow(holder.pool, { tag: TESTED, administrator: ADMIN, unreported: true, now: T0 });
    await runs(box2, T0);
    // 20 hours in, the self-check failed (or someone pressed Roll back): box 2 returned to the tested release
    await ask(box2, at(20), `&running=${TESTED}&problem=${NEWEST}`);
    const held = await ask(client, at(30));
    expect([held.tag, held.waiting?.line]).toEqual([TESTED, WAITING_HELD]);
    // box 2 runs it again: the day starts again from that moment
    await runs(box2, at(31));
    const dated = await ask(client, at(40));
    expect([dated.tag, dated.waiting?.after]).toEqual([TESTED, at(55).toISOString()]);
    await runs(box2, at(55.5));
    expect((await ask(client, at(56))).tag).toBe(NEWEST);
  });

  it("starts a fresh 24 hours after a problem-only report for the running release", async () => {
    await releaseNow(holder.pool, { tag: TESTED, administrator: ADMIN, unreported: true, now: T0 });
    await runs(box2, T0);
    await ask(box2, at(20), `&problem=${NEWEST}`);
    await runs(box2, at(21));
    await runs(box2, at(44));
    expect((await ask(client, at(44))).tag).toBe(TESTED);
    await runs(box2, at(45));
    expect((await ask(client, at(45))).tag).toBe(NEWEST);
  });

  it("never promotes a release box 2 reports a problem with while the store asks GitHub for its date (Codex P1)", async () => {
    await releaseNow(holder.pool, { tag: TESTED, administrator: ADMIN, unreported: true, now: T0 });
    await runs(box2, T0);
    await runs(box2, at(24.5));
    const published: Record<string, number> = { [TESTED]: Date.parse("2026-11-28T10:00:00Z"), [NEWEST]: Date.parse("2026-11-30T10:00:00Z") };
    let reported = false;
    const state = await promoteNormalRing(holder.pool, {
      now: at(25),
      publishedAt: async (tag: string) => {
        // box 2's problem report lands while the store waits for GitHub
        if (!reported) { reported = true; await ask(box2, at(25), `&running=${TESTED}&problem=${NEWEST}`); }
        return published[tag] ?? null;
      },
    });
    expect(state.tag).toBe(TESTED);
    expect((await audit()).map(row => row.action)).not.toContain("promoted");
  });

  it("never moves the normal ring to a release that is not published, even its first one", async () => {
    const local = "truchsess-iso-dev-local";
    await ask(box2, T0, `&running=${local}`);
    await ask(box2, at(25), `&running=${local}`);
    const response = await latestRelease(signedRequest(client, "GET", "/api/company-os/v1/releases/latest?channel=stable"));
    expect([response.status, (await body(response)).error]).toEqual([503, "release_ring_not_ready"]);
    expect((await audit()).map(row => row.action)).not.toContain("promoted");
  });

  it("holds the normal ring back, and release now lets the release through and ends the hold", async () => {
    await releaseNow(holder.pool, { tag: TESTED, administrator: ADMIN, unreported: true, now: T0 });
    await runs(box2, T0);
    await holdNormalRing(holder.pool, { administrator: ADMIN, reason: "wait for the Monday check", now: at(1) });
    await runs(box2, at(25));
    const held = await ask(client, at(26));
    expect([held.tag, held.waiting?.line]).toEqual([TESTED, WAITING_HELD]);
    expect((await ask(box2, at(26))).tag, "a hold acts on the normal ring only").toBe(NEWEST);

    const released = await releaseNow(holder.pool, { tag: NEWEST, administrator: ADMIN, now: at(27) });
    expect([released.tag, released.held]).toEqual([NEWEST, false]);
    expect((await ask(client, at(27))).tag).toBe(NEWEST);
    expect((await audit()).map(row => row.action)).toEqual(["ring-test", "release-now", "hold", "release-now"]);
  });

  it("lets no box put itself in the test ring, and counts only box 2's reports", async () => {
    await releaseNow(holder.pool, { tag: TESTED, administrator: ADMIN, unreported: true, now: T0 });
    const response = await latestRelease(signedRequest(client, "GET", `/api/company-os/v1/releases/latest?channel=stable&ring=test&running=${NEWEST}`));
    const answer = await body(response);
    expect(response.status).toBe(200);
    expect([answer.tag, answer.ring]).toEqual([TESTED, "normal"]);
    expect((await holder.pool.query("SELECT instance_id FROM company_os_release_test_box")).rows).toEqual([{ instance_id: box2.instanceId }]);
    // the client box's report is checked but not kept: only box 2's counts, and no other box makes the store write rows
    await ask(client, at(30), `&running=${NEWEST}&problem=${TESTED}`);
    expect((await holder.pool.query("SELECT tag FROM company_os_release_runs")).rows).toEqual([]);
    expect((await holder.pool.query("SELECT tag FROM company_os_release_problems")).rows).toEqual([]);
    expect((await ask(client, at(31))).tag).toBe(TESTED);
  });

  it("keeps at most one test box, only an enrolled one, and only an administrator moves it", async () => {
    const put = (box: { tenantId: string; instanceId: string }, ring: string) => setRing(holder.pool, { tenantId: box.tenantId, instanceId: box.instanceId, ring, administrator: ADMIN, now: T0 });
    await expect(put(client, "test")).rejects.toMatchObject({ code: `test_ring_taken:${box2.instanceId}` });
    await expect(put(client, "normal")).rejects.toMatchObject({ code: "box_not_in_test_ring" });
    await expect(setRing(holder.pool, { tenantId: box2.tenantId, instanceId: box2.instanceId, ring: "test", administrator: "", now: T0 })).rejects.toMatchObject({ code: "administrator_required" });
    await put(box2, "normal");
    expect(await ringOf(holder.pool, box2)).toBe("normal");
    await expect(put({ tenantId: client.tenantId, instanceId: randomUUID() }, "test")).rejects.toMatchObject({ code: "box_not_enrolled" });
    await put(client, "test");
    expect(await ringOf(holder.pool, client)).toBe("test");
  });

  it("never moves the normal ring back to a release older than its own", async () => {
    await releaseNow(holder.pool, { tag: NEWEST, administrator: ADMIN, unreported: true, now: T0 });
    await ask(box2, T0, `&running=${TESTED}`);
    await ask(box2, at(25), `&running=${TESTED}`);
    expect((await ask(client, at(26))).tag).toBe(NEWEST);
    expect((await audit()).map(row => row.action)).not.toContain("promoted");
  });

  it.each(["missing tag", "missing date"])("keeps the current ring when its publication time is unknown (%s)", async scenario => {
    await releaseNow(holder.pool, { tag: NEWEST, administrator: ADMIN, unreported: true, now: T0 });
    await ask(box2, T0, `&running=${TESTED}`);
    await ask(box2, at(25), `&running=${TESTED}`);
    resetTruchsessReleaseCacheForTests();
    const releases = [{ tag: TESTED, publishedAt: "2026-11-28T10:00:00Z" }];
    if (scenario === "missing date") releases.push({ tag: NEWEST, publishedAt: "" });
    vi.stubGlobal("fetch", github(releases));

    if (scenario === "missing tag") await expect(ask(client, at(26))).rejects.toMatchObject({ status: 404 });
    else expect((await ask(client, at(26))).tag).toBe(NEWEST);
    expect((await holder.pool.query("SELECT tag FROM company_os_release_ring_state WHERE ring='normal'")).rows).toEqual([{ tag: NEWEST }]);
    expect((await audit()).map(row => row.action)).not.toContain("promoted");
  });

  it("keeps the stable pin as the emergency pin for both rings", async () => {
    await holder.pool.query("INSERT INTO company_os_release_channels(channel,pinned_tag) VALUES('stable',$1)", [TESTED]);
    expect((await ask(box2, T0)).tag).toBe(TESTED);
    expect((await ask(client, T0)).tag).toBe(TESTED);
  });

  it("tells a box that waits before box 2 runs the newer release, and nothing to a box that already runs it", async () => {
    await releaseNow(holder.pool, { tag: TESTED, administrator: ADMIN, unreported: true, now: T0 });
    expect((await ask(client, T0)).waiting).toEqual({ tag: NEWEST, after: null, line: WAITING_UNDATED });
    // a box that runs the newest already (a hotfix pinned earlier, or box 2 back in the normal ring)
    expect((await ask(client, T0, `&running=${NEWEST}`)).waiting).toBeNull();
    // with no test box, nothing moves by itself
    await setRing(holder.pool, { tenantId: box2.tenantId, instanceId: box2.instanceId, ring: "normal", administrator: ADMIN, now: T0 });
    expect((await ask(client, T0)).waiting?.line).toBe(WAITING_HELD);
  });

  it("takes the normal ring back to an older release with release-now --hold, and refuses a tag box 2 never ran", async () => {
    await releaseNow(holder.pool, { tag: TESTED, administrator: ADMIN, unreported: true, now: T0 });
    await runs(box2, T0);
    await runs(box2, at(24.5));
    expect((await ask(client, at(25))).tag).toBe(NEWEST);
    // the clients have trouble with it: back to the tested release, and it stays there
    await expect(releaseNow(holder.pool, { tag: "truchsess-iso-20261129-mistype", administrator: ADMIN, now: at(26) })).rejects.toMatchObject({ code: "release_not_reported_by_test_box:truchsess-iso-20261129-mistype" });
    await expect(releaseNow(holder.pool, { tag: TESTED, administrator: ADMIN, now: at(26) })).rejects.toMatchObject({ code: `release_not_reported_by_test_box:${TESTED}` });
    const back = await releaseNow(holder.pool, { tag: TESTED, administrator: ADMIN, hold: true, unreported: true, now: at(26) });
    expect([back.tag, back.held]).toEqual([TESTED, true]);
    await runs(box2, at(40));
    expect((await ask(client, at(41))).tag).toBe(TESTED);
  });

  it("runs every admin command in one transaction and logs it, set-stable too", async () => {
    const admin = async (...argv: string[]) => {
      const connection = await holder.pool.connect();
      try { return await runReleaseAdmin(argv, connection, { now: T0, user: "shell-user" }); } finally { connection.release(); }
    };
    expect((await admin("set-stable", TESTED, "--by", ADMIN)).code).toBe(0);
    expect((await admin("clear")).code).toBe(0);
    expect((await admin("bogus")).code).toBe(2);
    const refused = await admin("hold");
    expect([refused.code, refused.err]).toEqual([1, "administrator_required"]);
    const mistyped = await admin("release-now", "truchsess-iso-nope", "--by", ADMIN);
    expect([mistyped.code, mistyped.err]).toEqual([1, "release_not_reported_by_test_box:truchsess-iso-nope"]);
    expect((await admin("release-now", TESTED, "--by", ADMIN, "--unreported", "--hold")).code).toBe(0);
    const rings = JSON.parse((await admin("rings")).out);
    expect([rings.normalRing.tag, rings.normalRing.held, rings.testRing.instanceId]).toEqual([TESTED, true, box2.instanceId]);
    expect((await audit()).map(row => [row.action, row.tag, row.administrator])).toEqual([
      ["ring-test", null, ADMIN], ["stable-pinned", TESTED, ADMIN], ["stable-cleared", null, "shell-user"], ["release-now", TESTED, ADMIN],
    ]);
  });

  it("refuses a report that is not a release tag", async () => {
    const response = await latestRelease(signedRequest(client, "GET", "/api/company-os/v1/releases/latest?channel=stable&running=not-a-release"));
    expect(response.status).toBe(400);
    expect(await body(response)).toEqual({ error: "release_report_invalid" });
  });
});
