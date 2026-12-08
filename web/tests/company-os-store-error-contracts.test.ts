import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const holder = vi.hoisted(() => ({ pool: null as unknown as import("pg").Pool }));
vi.mock("@/lib/postgres", () => ({ getPgPool: () => holder.pool }));

import { addPackageToBundle, enrolPublisher, issueEnrolmentCode, upsertBundle } from "@/lib/companyOs/privateStore";
import { keyIdFor, loadEd25519PublicKey } from "@/lib/companyOs/publisherKeys";
import { enrol, storeCatalog, storeInstallations } from "@/app/api/company-os/v1/storeHandlers";
import { activationReceipts, updateConfirmation } from "@/app/api/company-os/v1/handlers";
import { POST as polarWebhook } from "@/app/api/company-os/v1/billing/polar/webhook/route";
import { createStoreDb, ed25519Pair, envelope, signedManifest, signedRequest, type Appliance } from "./helpers/companyOsStoreDb";
import { POLAR_TEST_SECRET, signPolarWebhook } from "./helpers/polarWebhook";

/**
 * F17: the store's error answers to a Truchsess box, pinned.
 *
 * A box reads the HTTP status and the `error` code of a refused request. A library update
 * (zod, Next.js, the Polar SDK) must not change either for the same bad input. The success
 * answers of these routes are pinned in company-os-store.test.ts and company-os-polar-store.test.ts;
 * this file pins the refusals, one expectation per input.
 */

const MODEL_ID = "faivr.agent.example-reviewer";
const VERSION = "1.2.0";
const BUNDLE = "design-review";
const PAYLOAD = Buffer.from("deterministic payload bytes of the example reviewer package");

async function answer(response: Response) {
  const body = (await response.json()) as Record<string, unknown>;
  return { status: response.status, error: body.error };
}

describe("store error answers to a box (status and error code)", () => {
  let appliance: Appliance;
  let enrolmentCode: string;
  let manifest: Record<string, unknown>;

  beforeEach(async () => {
    holder.pool = createStoreDb().pool;
    process.env.FAIVR_BILLING_PROVIDER = "stripe";
    process.env.STRIPE_SECRET_KEY = "sk_test_local";
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_local";
    const publisher = ed25519Pair();
    const keyId = keyIdFor(loadEd25519PublicKey(publisher.publicPem));
    await enrolPublisher({ publicKeyPem: publisher.publicPem, publisherId: "old-school", name: "Old School AG" });
    manifest = signedManifest({ modelId: MODEL_ID, version: VERSION, payload: PAYLOAD, publisherKeyId: keyId, publisherPrivatePem: publisher.privatePem, permissions: ["workspace.read"] });
    await holder.pool.query("INSERT INTO company_os_packages(id,slug,name,summary,status) VALUES($1,'example-reviewer','Example reviewer','Reviews supplied artifacts.','active')", [MODEL_ID]);
    await holder.pool.query(
      "INSERT INTO company_os_package_versions(id,package_id,version,status,manifest,publisher_key_id,publisher_signature,artifact_url,artifact_sha256,monthly_price_cents,stripe_price_id,min_company_os_version,published_at) VALUES($1,$2,$3,'published',$4,$5,$6,$7,$8,1,NULL,'1.0.0',now())",
      [randomUUID(), MODEL_ID, VERSION, JSON.stringify(manifest), keyId, (manifest.signature as { value: string }).value, `https://packages.faivr.test/company-os/v1/packages/${MODEL_ID}/${VERSION}/x.tar.gz`, manifest.packageDigest],
    );
    await upsertBundle({ id: BUNDLE, name: "Design review", description: "The design reviewer package, monthly.", stripePriceId: "price_TESTdesignreview", monthlyPriceCents: 4900 });
    await addPackageToBundle(BUNDLE, MODEL_ID);
    const issued = await issueEnrolmentCode({ label: "test box", createdBy: "store-admin" });
    enrolmentCode = issued.code;
    appliance = { tenantId: issued.tenantId, instanceId: "", keyId: "", keys: ed25519Pair() };
    const enrolled = await enrol(new NextRequest("https://store.faivr.test/api/company-os/v1/enrol", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enrolmentCode, appliancePublicKeyPem: appliance.keys.publicPem }) }));
    const body = (await enrolled.json()) as Record<string, string>;
    expect(enrolled.status, JSON.stringify(body)).toBe(201);
    appliance.instanceId = body.instanceId;
    appliance.keyId = body.keyId;
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("no network in contract tests"); }));
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    for (const name of ["FAIVR_BILLING_PROVIDER", "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "POLAR_ACCESS_TOKEN", "POLAR_WEBHOOK_SECRET", "POLAR_ENVIRONMENT", "POLAR_ORGANIZATION_ID"]) delete process.env[name];
    await holder.pool.end();
  });

  describe("signed request checks (every box route)", () => {
    it("answers 400 when the signed identity headers are missing", async () => {
      expect(await answer(await storeCatalog(new NextRequest("https://store.faivr.test/api/company-os/v1/store/catalog")))).toEqual({ status: 400, error: "Missing signed identity headers" });
    });

    it("answers 401 for a box the store does not know", async () => {
      const stranger = { ...appliance, instanceId: randomUUID(), keyId: "ed25519-0000000000000000" };
      expect(await answer(await storeCatalog(signedRequest(stranger, "GET", "/api/company-os/v1/store/catalog")))).toEqual({ status: 401, error: "Invalid Company OS signature" });
    });

    it("answers 401 when the signature is made with another key", async () => {
      const forged = { ...appliance, keys: ed25519Pair() };
      expect(await answer(await storeCatalog(signedRequest(forged, "GET", "/api/company-os/v1/store/catalog")))).toEqual({ status: 401, error: "Invalid Company OS signature" });
    });

    it("answers 409 to a replayed request (same nonce)", async () => {
      const first = signedRequest(appliance, "GET", "/api/company-os/v1/store/catalog");
      const replay = new NextRequest(first.url, { method: "GET", headers: first.headers });
      expect((await storeCatalog(first)).status).toBe(200);
      expect(await answer(await storeCatalog(replay))).toEqual({ status: 409, error: "Request replay rejected" });
    });

    it("answers 400 to a mutation without an Idempotency-Key", async () => {
      const request = signedRequest(appliance, "POST", "/api/company-os/v1/store/installations", envelope(appliance, { bundleId: BUNDLE, faivrAgentModelId: MODEL_ID }));
      const headers = new Headers(request.headers);
      headers.delete("idempotency-key");
      const bare = new NextRequest(request.url, { method: "POST", headers, body: await request.text() });
      expect(await answer(await storeInstallations(bare))).toEqual({ status: 400, error: "Idempotency-Key is required for mutations" });
    });
  });

  describe("install (POST /v1/store/installations)", () => {
    const install = (body: unknown) => storeInstallations(signedRequest(appliance, "POST", "/api/company-os/v1/store/installations", body));

    it("answers 400 invalid_store_installation_request for a malformed body", async () => {
      expect(await answer(await install(envelope(appliance, { bundleId: BUNDLE })))).toEqual({ status: 400, error: "invalid_store_installation_request" });
      expect(await answer(await install(envelope(appliance, { bundleId: BUNDLE, faivrAgentModelId: MODEL_ID, unexpected: true })))).toEqual({ status: 400, error: "invalid_store_installation_request" });
      expect(await answer(await install(envelope(appliance, { bundleId: BUNDLE, faivrAgentModelId: MODEL_ID, installationId: "not-a-uuid" })))).toEqual({ status: 400, error: "invalid_store_installation_request" });
    });

    it("keeps the zod issue list on a malformed body (field path and code)", async () => {
      const response = await install(envelope(appliance, { bundleId: BUNDLE }));
      const body = (await response.json()) as { issues: Array<{ path: unknown[]; code: string }> };
      expect(body.issues.map((issue) => ({ path: issue.path, code: issue.code }))).toEqual([{ path: ["faivrAgentModelId"], code: "invalid_type" }]);
    });

    it("answers 403 principal_mismatch when the body names another box", async () => {
      expect(await answer(await install(envelope(appliance, { bundleId: BUNDLE, faivrAgentModelId: MODEL_ID, tenantId: randomUUID() })))).toEqual({ status: 403, error: "principal_mismatch" });
      expect(await answer(await install(envelope(appliance, { bundleId: BUNDLE, faivrAgentModelId: MODEL_ID, instanceId: randomUUID() })))).toEqual({ status: 403, error: "principal_mismatch" });
    });

    it("answers 409 subscription_scope_mismatch for an install without a subscription", async () => {
      expect(await answer(await install(envelope(appliance, { bundleId: BUNDLE, faivrAgentModelId: MODEL_ID })))).toEqual({ status: 409, error: "subscription_scope_mismatch" });
    });
  });

  describe("activation receipt (POST /v1/activation-receipts)", () => {
    const receipt = (extra: Record<string, unknown> = {}) => envelope(appliance, { messageType: "installation.acknowledged", installationId: randomUUID(), modelId: MODEL_ID, version: VERSION, localAgentDefinitionId: "agdef_example_reviewer", packageDigest: manifest.packageDigest, activationResult: "active", compatibilityVerified: true, publisherSignatureVerified: true, packageChecksPassed: true, activatedAt: new Date().toISOString(), ...extra });
    const send = (body: unknown) => activationReceipts(signedRequest(appliance, "POST", "/api/company-os/v1/activation-receipts", body));

    it("answers 400 invalid_activation_receipt for a malformed body", async () => {
      expect(await answer(await send(receipt({ installationId: "not-a-uuid" })))).toEqual({ status: 400, error: "invalid_activation_receipt" });
      const withoutTime: Record<string, unknown> = receipt();
      delete withoutTime.activatedAt;
      expect(await answer(await send(withoutTime))).toEqual({ status: 400, error: "invalid_activation_receipt" });
    });

    it("answers 403 principal_mismatch when the receipt names another box", async () => {
      expect(await answer(await send(receipt({ tenantId: randomUUID() })))).toEqual({ status: 403, error: "principal_mismatch" });
      expect(await answer(await send(receipt({ instanceId: randomUUID() })))).toEqual({ status: 403, error: "principal_mismatch" });
    });

    it("answers 409 activation_scope_mismatch for an installation the box does not have", async () => {
      expect(await answer(await send(receipt()))).toEqual({ status: 409, error: "activation_scope_mismatch" });
    });
  });

  describe("update confirmation (POST /v1/installations/{id}/updated)", () => {
    const confirmation = (installationId: string, extra: Record<string, unknown> = {}) => ({
      ...envelope(appliance, { installationId, modelId: MODEL_ID, versionId: randomUUID(), version: "1.2.1", localAgentDefinitionId: "local-updated-reviewer", packageDigest: manifest.packageDigest }),
      messageType: "installation.updated",
      activationResult: "active",
      compatibilityVerified: true,
      publisherSignatureVerified: true,
      packageChecksPassed: true,
      updatedAt: new Date().toISOString(),
      ...extra,
    });
    const send = (id: string, body: unknown) => updateConfirmation(signedRequest(appliance, "POST", `/api/company-os/v1/installations/${id}/updated`, body), { params: Promise.resolve({ id }) });

    it("answers 400 invalid_installation_id for a path id that is not a UUID", async () => {
      expect(await answer(await send("not-a-uuid", confirmation(randomUUID())))).toEqual({ status: 400, error: "invalid_installation_id" });
    });

    it("answers 400 invalid_update_confirmation for a malformed body", async () => {
      const id = randomUUID();
      expect(await answer(await send(id, confirmation(id, { messageType: "installation.acknowledged" })))).toEqual({ status: 400, error: "invalid_update_confirmation" });
      expect(await answer(await send(id, confirmation(id, { versionId: "not-a-uuid" })))).toEqual({ status: 400, error: "invalid_update_confirmation" });
    });

    it("answers 403 principal_mismatch when the body names another installation or box", async () => {
      const id = randomUUID();
      expect(await answer(await send(id, confirmation(randomUUID())))).toEqual({ status: 403, error: "principal_mismatch" });
      expect(await answer(await send(id, confirmation(id, { tenantId: randomUUID() })))).toEqual({ status: 403, error: "principal_mismatch" });
      expect(await answer(await send(id, confirmation(id, { instanceId: randomUUID() })))).toEqual({ status: 403, error: "principal_mismatch" });
    });

    it("answers 409 update_confirmation_scope_mismatch for an installation the box does not have", async () => {
      const id = randomUUID();
      expect(await answer(await send(id, confirmation(id)))).toEqual({ status: 409, error: "update_confirmation_scope_mismatch" });
    });
  });

  describe("Polar webhook signature check (POST /v1/billing/polar/webhook)", () => {
    const post = (headers: Record<string, string>, body: string) => polarWebhook(new NextRequest("https://store.faivr.test/api/company-os/v1/billing/polar/webhook", { method: "POST", headers, body }));
    const body = JSON.stringify({ type: "subscription.updated", timestamp: new Date().toISOString(), data: {} });

    it("answers 503 while Polar is not configured", async () => {
      expect((await post(signPolarWebhook(body), body)).status).toBe(503);
    });

    it("answers 403 invalid_signature for a wrong key, an old timestamp, missing headers or a changed body", async () => {
      process.env.POLAR_ACCESS_TOKEN = "polar_oat_TESTtoken";
      process.env.POLAR_WEBHOOK_SECRET = POLAR_TEST_SECRET;
      process.env.POLAR_ENVIRONMENT = "sandbox";
      process.env.POLAR_ORGANIZATION_ID = "99999999-9999-4999-8999-999999999999";
      const refused = { status: 403, error: "invalid_signature" };
      expect(await answer(await post(signPolarWebhook(body, { secret: "whsec_c29tZW9uZSBlbHNlJ3Mgc2VjcmV0IGtleQ==" }), body))).toEqual(refused);
      expect(await answer(await post(signPolarWebhook(body, { timestamp: Math.floor(Date.now() / 1000) - 3600 }), body))).toEqual(refused);
      expect(await answer(await post({ "Content-Type": "application/json" }, body))).toEqual(refused);
      expect(await answer(await post(signPolarWebhook(body), body.replace("subscription.updated", "subscription.revoked")))).toEqual(refused);
    });
  });
});
