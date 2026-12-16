import { createPrivateKey, randomUUID, sign as edSign } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const holder = vi.hoisted(() => ({ pool: null as unknown as import("pg").Pool }));
vi.mock("@/lib/postgres", () => ({ getPgPool: () => holder.pool }));

import { canonicalJson, canonicalSignedMessage, sha256, verifyMessageSignature } from "@/lib/companyOs/auth";
import { addPackageToBundle, enrolPublisher, issueEnrolmentCode, upsertBundle } from "@/lib/companyOs/privateStore";
import { keyIdFor, loadEd25519PublicKey } from "@/lib/companyOs/publisherKeys";
import { enrol, storeCatalog, storeCheckoutSessions, storeInstallations, storeSubscriptionCancel, storeSubscriptions } from "@/app/api/company-os/v1/storeHandlers";
import { activationReceipts, billing, uninstallReceipts, uninstallRequests } from "@/app/api/company-os/v1/handlers";
import { POST as polarWebhook } from "@/app/api/company-os/v1/billing/polar/webhook/route";
import { createStoreDb, ed25519Pair, envelope, signedManifest, signedRequest, type Appliance } from "./helpers/companyOsStoreDb";
import { POLAR_TEST_SECRET, polarFixture, signPolarWebhook, type PolarSigningForm } from "./helpers/polarWebhook";

/**
 * The private store with Polar as the billing provider (T6b.1): the T6b flow end to end
 * against pg-mem, with Polar's API answers recorded and Polar's webhooks signed the way Polar
 * signs them. No Stripe variable is set anywhere in this suite.
 */

const MODEL_ID = "faivr.agent.example-reviewer";
const VERSION = "1.2.0";
const BUNDLE = "design-review";
const PAYLOAD = Buffer.from("deterministic payload bytes of the example reviewer package");
const PERMISSIONS = ["workspace.read", "workspace.write", "exec.sandbox", "net.allowlist", "model.lane:standard"];
const POLAR = {
  product: "55555555-5555-4555-8555-555555555555",
  checkout: "66666666-6666-4666-8666-666666666666",
  subscription: "77777777-7777-4777-8777-777777777777",
  customer: "88888888-8888-4888-8888-888888888888",
  organization: "99999999-9999-4999-8999-999999999999",
};
const PERIOD_END = "2026-10-30T12:00:00.000000Z";
const PERIOD_END_ISO = new Date(PERIOD_END).toISOString();

function jsonResponse(body: string, status = 200) {
  return new Response(body, { status, headers: { "Content-Type": "application/json" } });
}

async function bodyOf(response: Response) {
  return (await response.json()) as Record<string, unknown>;
}

describe("the private Truchsess store billed through Polar", () => {
  let publisher: { privatePem: string; publicPem: string; keyId: string };
  let versionId: string;
  let manifest: Record<string, unknown>;
  let appliance: Appliance;
  let enrolmentCode: string;
  let tenantId: string;
  let calls: Array<{ url: string; init: RequestInit }>;
  let answers: Response[];
  const billingKeys = ed25519Pair();

  beforeEach(async () => {
    const created = createStoreDb();
    holder.pool = created.pool;
    for (const key of ["FAIVR_BILLING_PROVIDER", "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"]) delete process.env[key];
    process.env.POLAR_ACCESS_TOKEN = "polar_oat_TESTtoken";
    process.env.POLAR_WEBHOOK_SECRET = POLAR_TEST_SECRET;
    process.env.POLAR_ENVIRONMENT = "sandbox";
    process.env.POLAR_ORGANIZATION_ID = POLAR.organization;
    process.env.FAIVR_BILLING_SIGNING_PRIVATE_KEY = billingKeys.privatePem;
    process.env.FAIVR_BILLING_SIGNING_PUBLIC_KEY = billingKeys.publicPem;
    process.env.FAIVR_BILLING_SIGNING_KEY_ID = "faivr-billing-2026-09";

    const pair = ed25519Pair();
    const keyId = keyIdFor(loadEd25519PublicKey(pair.publicPem));
    publisher = { ...pair, keyId };
    await enrolPublisher({ publicKeyPem: pair.publicPem, publisherId: "old-school", name: "Old School AG" });
    manifest = signedManifest({ modelId: MODEL_ID, version: VERSION, payload: PAYLOAD, publisherKeyId: keyId, publisherPrivatePem: pair.privatePem, permissions: PERMISSIONS });
    versionId = randomUUID();
    await holder.pool.query("INSERT INTO company_os_packages(id,slug,name,summary,status) VALUES($1,'example-reviewer','Example reviewer','Reviews supplied artifacts and returns findings.','active')", [MODEL_ID]);
    await holder.pool.query(
      "INSERT INTO company_os_package_versions(id,package_id,version,status,manifest,publisher_key_id,publisher_signature,artifact_url,artifact_sha256,monthly_price_cents,stripe_price_id,min_company_os_version,published_at) VALUES($1,$2,$3,'published',$4,$5,$6,$7,$8,1,NULL,'1.0.0',now())",
      [versionId, MODEL_ID, VERSION, JSON.stringify(manifest), keyId, (manifest.signature as { value: string }).value, `https://packages.faivr.test/company-os/v1/packages/${MODEL_ID}/${VERSION}/x.tar.gz`, manifest.packageDigest],
    );
    await holder.pool.query("INSERT INTO company_os_package_artifacts(version_id,artifact,artifact_bytes,artifact_sha256) VALUES($1,$2,$3,$4)", [versionId, PAYLOAD, PAYLOAD.length, manifest.packageDigest]);
    // one function bundle: the Polar product the CEO created in the sandbox dashboard, no Stripe price
    await upsertBundle({ id: BUNDLE, name: "Design review", description: "The design reviewer package, monthly.", stripePriceId: null, polarProductId: POLAR.product, monthlyPriceCents: 4900 });
    await addPackageToBundle(BUNDLE, MODEL_ID);
    const issued = await issueEnrolmentCode({ label: "CEO appliance", createdBy: "store-admin", ownerEmail: "owner@example.test" });
    enrolmentCode = issued.code;
    tenantId = issued.tenantId;
    appliance = { tenantId, instanceId: "", keyId: "", keys: ed25519Pair() };
    calls = [];
    answers = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL, init: RequestInit = {}) => {
      calls.push({ url: String(url), init });
      const next = answers.shift();
      if (!next) throw new Error(`unexpected Polar request ${init.method ?? "GET"} ${String(url)}`);
      return next;
    }));
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    for (const name of ["POLAR_ACCESS_TOKEN", "POLAR_WEBHOOK_SECRET", "POLAR_ENVIRONMENT", "POLAR_ORGANIZATION_ID", "FAIVR_BILLING_SIGNING_PRIVATE_KEY", "FAIVR_BILLING_SIGNING_PUBLIC_KEY", "FAIVR_BILLING_SIGNING_KEY_ID"]) delete process.env[name];
    await holder.pool.end();
  });

  function values(extra: Record<string, string> = {}, target: Appliance = appliance) {
    return { POLAR_SUBSCRIPTION_ID: POLAR.subscription, POLAR_CHECKOUT_ID: POLAR.checkout, POLAR_CUSTOMER_ID: POLAR.customer, POLAR_PRODUCT_ID: POLAR.product, POLAR_ORGANIZATION_ID: POLAR.organization, TENANT_ID: target.tenantId, INSTANCE_ID: target.instanceId, BUNDLE_ID: BUNDLE, PERIOD_END, POLAR_ORDER_ID: randomUUID(), BILLING_REASON: "subscription_create", ...extra };
  }

  async function enrolAppliance() {
    const response = await enrol(new NextRequest("https://store.faivr.test/api/company-os/v1/enrol", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enrolmentCode, appliancePublicKeyPem: appliance.keys.publicPem, label: "Bernd's box" }) }));
    const body = await bodyOf(response);
    expect(response.status, JSON.stringify(body)).toBe(201);
    appliance.instanceId = body.instanceId as string;
    appliance.keyId = body.keyId as string;
  }

  async function deliver(fixture: string, extra: Record<string, string> = {}, options: { id?: string; form?: PolarSigningForm } = {}) {
    const body = polarFixture(`webhooks/${fixture}`, values(extra));
    const response = await polarWebhook(new NextRequest("https://store.faivr.test/api/company-os/v1/billing/polar/webhook", { method: "POST", headers: signPolarWebhook(body, { id: options.id, form: options.form }), body }));
    return { status: response.status, body: await bodyOf(response) };
  }

  async function subscribe() {
    answers.push(jsonResponse(polarFixture("api/checkout.created", values({ FAIVR_SUBSCRIPTION_ID: "pending" })), 201));
    const checkoutBody = envelope(appliance, { bundleId: BUNDLE });
    const response = await storeCheckoutSessions(signedRequest(appliance, "POST", "/api/company-os/v1/store/checkout-sessions", checkoutBody, { idempotencyKey: checkoutBody.idempotencyKey as string }));
    const result = await bodyOf(response);
    expect(response.status, JSON.stringify(result)).toBe(201);
    return { subscriptionId: result.subscriptionId as string, result, checkoutBody };
  }

  async function enrolAdditionalBox(label: string): Promise<Appliance> {
    const keys = ed25519Pair();
    const issued = await issueEnrolmentCode({ tenantId, label, createdBy: "store-admin", ownerEmail: "owner@example.test" });
    const response = await enrol(new NextRequest("https://store.faivr.test/api/company-os/v1/enrol", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enrolmentCode: issued.code, appliancePublicKeyPem: keys.publicPem, label }) }));
    const body = await bodyOf(response);
    expect(response.status, JSON.stringify(body)).toBe(201);
    return { tenantId, instanceId: body.instanceId as string, keyId: body.keyId as string, keys };
  }

  async function checkoutCopy(target: Appliance, selector: { copyNumber?: number; installationId?: string }, checkoutId: string) {
    answers.push(jsonResponse(polarFixture("api/checkout.created", values({ POLAR_CHECKOUT_ID: checkoutId, FAIVR_SUBSCRIPTION_ID: "pending" }, target)), 201));
    const requestBody = envelope(target, { bundleId: BUNDLE, ...selector });
    const response = await storeCheckoutSessions(signedRequest(target, "POST", "/api/company-os/v1/store/checkout-sessions", requestBody, { idempotencyKey: requestBody.idempotencyKey as string }));
    const body = await bodyOf(response);
    expect(response.status, JSON.stringify(body)).toBe(201);
    return { body, providerBody: JSON.parse(String(calls.at(-1)?.init.body)) as Record<string, unknown> };
  }

  async function activateCopy(target: Appliance, input: { subscriptionId: string; checkoutId: string; providerSubscriptionId: string; copyNumber: number }) {
    const payload = JSON.parse(polarFixture("webhooks/subscription.active", values({ FAIVR_SUBSCRIPTION_ID: input.subscriptionId, POLAR_CHECKOUT_ID: input.checkoutId, POLAR_SUBSCRIPTION_ID: input.providerSubscriptionId }, target))) as { data: { metadata: Record<string, unknown> } };
    payload.data.metadata.faivr_copy_number = input.copyNumber;
    const body = JSON.stringify(payload);
    const response = await polarWebhook(new NextRequest("https://store.faivr.test/api/company-os/v1/billing/polar/webhook", { method: "POST", headers: signPolarWebhook(body), body }));
    return { status: response.status, body: await bodyOf(response) };
  }

  async function poll(query: string) {
    return (await bodyOf(await storeSubscriptions(signedRequest(appliance, "GET", `/api/company-os/v1/store/subscriptions?${query}`)))).subscription as Record<string, unknown>;
  }

  function attemptCheckout(body = envelope(appliance, { bundleId: BUNDLE })) {
    return storeCheckoutSessions(signedRequest(appliance, "POST", "/api/company-os/v1/store/checkout-sessions", body, { idempotencyKey: body.idempotencyKey }));
  }

  it("ends a hanging Polar checkout after ten seconds and accepts a same-key retry", async () => {
    await enrolAppliance();
    const body = envelope(appliance, { bundleId: BUNDLE });
    const started = Promise.withResolvers<AbortSignal>();
    vi.mocked(fetch).mockImplementationOnce((_url, init) => {
      started.resolve(init!.signal!);
      return new Promise<Response>(() => {}); // Never answers, even on abort.
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const first = attemptCheckout(body);
    try {
      const signal = await started.promise;
      await vi.advanceTimersByTimeAsync(9_999);
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signal.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    const response = await first;
    expect(response.status).toBe(504);
    expect(await bodyOf(response)).toEqual({ error: "polar_provider_timeout" });
    const beforeRetry = await holder.pool.query("SELECT subscription_state,provider_checkout_id FROM company_os_bundle_subscriptions");
    expect(beforeRetry.rows).toEqual([{ subscription_state: "cancelled", provider_checkout_id: null }]);
    answers.push(jsonResponse(JSON.stringify({ id: POLAR.checkout, url: "https://sandbox.polar.sh/checkout/retry" }), 201));
    expect((await attemptCheckout(body)).status).toBe(201);
  });

  async function interruptedCheckout(minutes: number, checkoutId: string | null = null, target = appliance, copy = 1) {
    const id = randomUUID();
    await holder.pool.query(
      "INSERT INTO company_os_bundle_subscriptions(id,tenant_id,instance_id,bundle_id,copy_number,billing_provider,provider_checkout_id,subscription_state,created_at) VALUES($1,$2,$3,$4,$5,'polar',$6,'checkout_pending',$7)",
      [id, target.tenantId, target.instanceId, BUNDLE, copy, checkoutId, new Date(Date.now() - minutes * 60_000)],
    );
    return id;
  }

  it("releases only the interrupted checkout for this box and copy after 15 minutes", async () => {
    await enrolAppliance();
    const other = await enrolAdditionalBox("Another box");
    const stuck = await interruptedCheckout(16);
    const otherBox = await interruptedCheckout(16, null, other);
    const otherCopy = await interruptedCheckout(16, null, appliance, 2);
    await subscribe();
    const cancelled = await holder.pool.query("SELECT id FROM company_os_bundle_subscriptions WHERE subscription_state='cancelled'");
    expect(cancelled.rows).toEqual([{ id: stuck }]);
    for (const id of [otherBox, otherCopy]) {
      const row = await holder.pool.query("SELECT subscription_state FROM company_os_bundle_subscriptions WHERE id=$1", [id]);
      expect(row.rows[0].subscription_state).toBe("checkout_pending");
    }
  });

  it.each([[5, null], [16, POLAR.checkout]] as const)("keeps the reservation at %i minutes with checkout ID %s", async (minutes, id) => {
    await enrolAppliance();
    const existing = await interruptedCheckout(minutes, id);
    const response = await attemptCheckout();
    expect(response.status).toBe(409);
    expect(await bodyOf(response)).toEqual({ error: `subscription_exists:${existing}` });
    expect(calls).toHaveLength(0);
  });

  it("recovers a killed checkout with the same key and body while protecting fresh keys and different bodies", async () => {
    await enrolAppliance();
    const body = envelope(appliance, { bundleId: BUNDLE });
    await interruptedCheckout(16);
    await holder.pool.query(
      "INSERT INTO company_os_idempotency(tenant_id,idempotency_key,operation,request_hash,status) VALUES($1,$2,'store.checkout.create',$3,'processing')",
      [tenantId, body.idempotencyKey, sha256(canonicalJson(body))],
    );
    expect(await bodyOf(await attemptCheckout(body))).toEqual({ error: "idempotency_request_in_progress" });
    await holder.pool.query("UPDATE company_os_idempotency SET created_at=now()-interval '16 minutes' WHERE idempotency_key=$1", [body.idempotencyKey]);
    expect(await bodyOf(await attemptCheckout({ ...body, requestId: randomUUID() }))).toEqual({ error: "idempotency_key_reused_with_different_body" });
    answers.push(jsonResponse(JSON.stringify({ id: POLAR.checkout, url: "https://sandbox.polar.sh/checkout/retry" }), 201));
    expect((await attemptCheckout(body)).status).toBe(201);
    expect((await attemptCheckout(body)).status).toBe(201);
    expect(calls).toHaveLength(1);
  });

  it("runs subscribe, Polar's activation, install, uninstall with receipt, cancellation and the end of billing in order", async () => {
    await enrolAppliance();

    // 1. subscribe: the store asks Polar for one checkout of the bundle's product for this owner; the appliance sees checkout_pending
    const { subscriptionId, result, checkoutBody } = await subscribe();
    expect(result).toMatchObject({ bundleId: BUNDLE, hostedUrl: "https://sandbox.polar.sh/checkout/polar_c_secret_TEST", subscriptionState: "checkout_pending", billingProvider: "polar" });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://sandbox-api.polar.sh/v1/checkouts/");
    const asked = JSON.parse(String(calls[0].init.body)) as Record<string, unknown>;
    expect(asked.products).toEqual([POLAR.product]);
    expect(asked.external_customer_id).toBe(tenantId);
    expect(asked.customer_email).toBe("owner@example.test");
    expect(asked.metadata).toEqual({ faivr_subscription_id: subscriptionId, faivr_tenant_id: tenantId, faivr_instance_id: appliance.instanceId, faivr_bundle_id: BUNDLE, faivr_copy_number: 1, faivr_description: "Design review" });
    expect(asked.success_url).toBe("https://store.faivr.test/store/checkout/success");
    // the same idempotency key replays the same answer without a second Polar call
    const replay = await storeCheckoutSessions(signedRequest(appliance, "POST", "/api/company-os/v1/store/checkout-sessions", checkoutBody, { idempotencyKey: checkoutBody.idempotencyKey as string }));
    expect(await bodyOf(replay)).toMatchObject({ subscriptionId });
    expect(calls).toHaveLength(1);
    expect(await poll(`subscriptionId=${subscriptionId}`)).toMatchObject({ subscriptionState: "checkout_pending" });
    // the catalog names the provider and marks the bundle subscribable
    const catalog = await bodyOf(await storeCatalog(signedRequest(appliance, "GET", "/api/company-os/v1/store/catalog")));
    expect(catalog.billingProvider).toBe("polar");
    expect((catalog.bundles as Array<Record<string, unknown>>)[0]).toMatchObject({ priceConfigured: true });
    // installing before the payment is refused
    const early = await storeInstallations(signedRequest(appliance, "POST", "/api/company-os/v1/store/installations", envelope(appliance, { bundleId: BUNDLE, faivrAgentModelId: MODEL_ID })));
    expect(early.status).toBe(409);

    // 2. Polar's events for the paid checkout: created (a refresh, nothing yet), active (the activation), order.paid (already active)
    const created = await deliver("subscription.created", { FAIVR_SUBSCRIPTION_ID: subscriptionId });
    expect(created).toMatchObject({ status: 202, body: { received: true, applied: false, action: "unknown_subscription" } });
    expect(await poll(`subscriptionId=${subscriptionId}`)).toMatchObject({ subscriptionState: "checkout_pending" });
    const active = await deliver("subscription.active", { FAIVR_SUBSCRIPTION_ID: subscriptionId });
    expect(active).toMatchObject({ status: 202, body: { received: true, applied: true, action: "activated" } });
    expect(await poll(`bundleId=${BUNDLE}`)).toMatchObject({ subscriptionId, subscriptionState: "active" });
    const paid = await deliver("order.paid", { FAIVR_SUBSCRIPTION_ID: subscriptionId });
    expect(paid.status).toBe(202);
    expect(await poll(`subscriptionId=${subscriptionId}`)).toMatchObject({ subscriptionState: "active" });
    const stored = await holder.pool.query("SELECT billing_provider,provider_checkout_id,provider_subscription_id,provider_customer_id FROM company_os_bundle_subscriptions WHERE id=$1", [subscriptionId]);
    expect(stored.rows[0]).toEqual({ billing_provider: "polar", provider_checkout_id: POLAR.checkout, provider_subscription_id: POLAR.subscription, provider_customer_id: POLAR.customer });

    // 3. install, activation acknowledged (the T6b path, unchanged)
    const installBody = envelope(appliance, { bundleId: BUNDLE, faivrAgentModelId: MODEL_ID });
    const installed = await bodyOf(await storeInstallations(signedRequest(appliance, "POST", "/api/company-os/v1/store/installations", installBody, { idempotencyKey: installBody.idempotencyKey as string })));
    expect(installed).toMatchObject({ subscriptionId, bundleId: BUNDLE, state: "entitled", subscriptionState: "active" });
    const installationId = installed.installationId as string;
    const ack = envelope(appliance, { messageType: "installation.acknowledged", installationId, modelId: MODEL_ID, version: VERSION, localAgentDefinitionId: "agdef_example_reviewer", packageDigest: manifest.packageDigest, activationResult: "active", compatibilityVerified: true, publisherSignatureVerified: true, packageChecksPassed: true, activatedAt: new Date().toISOString() });
    expect((await activationReceipts(signedRequest(appliance, "POST", "/api/company-os/v1/activation-receipts", ack, { idempotencyKey: ack.idempotencyKey as string }))).status).toBe(200);

    // 4. the Manage-subscription link: a fresh Polar customer session for the owner, only when asked for
    answers.push(jsonResponse(polarFixture("api/customer-session", values()), 201));
    const withPortal = await poll(`bundleId=${BUNDLE}&customerPortal=1`);
    expect(withPortal).toMatchObject({ subscriptionState: "active", customerPortalUrl: "https://sandbox.polar.sh/old-school/portal?customer_session_token=polar_cst_TESTtoken", customerPortalExpiresAt: "2026-09-30T13:30:00.000Z" });
    expect(calls.at(-1)?.url).toBe("https://sandbox-api.polar.sh/v1/customer-sessions/");
    expect(JSON.parse(String(calls.at(-1)?.init.body))).toEqual({ customer_id: POLAR.customer });
    expect(await poll(`bundleId=${BUNDLE}`)).not.toHaveProperty("customerPortalUrl");

    // 5. uninstall request and signed receipt: the last package of the bundle makes the store cancel at Polar at the period end
    const uninstallRequestId = randomUUID();
    const request = envelope(appliance, { requestId: uninstallRequestId, installationId, faivrAgentModelId: MODEL_ID, faivrPackageVersionId: versionId, reason: "operator uninstall" });
    expect((await uninstallRequests(signedRequest(appliance, "POST", "/api/company-os/v1/uninstall-requests", request, { idempotencyKey: request.idempotencyKey as string }))).status).toBe(200);
    const receiptUnsigned = envelope(appliance, {
      messageType: "package.uninstalled", installationId, modelId: MODEL_ID, version: VERSION, receiptId: randomUUID(), uninstallRequestId, subscriptionId,
      localAgentDefinitionId: "agdef_example_reviewer", packageDigest: manifest.packageDigest, removedManagedPaths: [`agents/${MODEL_ID}/${VERSION}`], result: "completed",
      verifiedEffects: { agentRegistrationAbsent: true, schedulesRevoked: true, toolGrantsRevoked: true, agentSecretsRevoked: true, packagePayloadRemoved: true, historicalCompanyDataPreserved: true },
      retainedData: { customerDataPurged: false, historicalCompanyData: "retained_read_only", backupDisposition: "retention_policy", userCopies: "not_verified", thirdPartyCopies: "not_verified" },
      completedAt: new Date().toISOString(), nonce: randomUUID(),
    });
    const signature = edSign(null, Buffer.from(canonicalSignedMessage({ ...receiptUnsigned, signature: undefined })), createPrivateKey(appliance.keys.privatePem)).toString("base64url");
    const receipt = { ...(receiptUnsigned as unknown as Record<string, unknown> & { idempotencyKey: string; receiptId: string }), signature: { keyId: appliance.keyId, algorithm: "Ed25519", value: signature } };
    answers.push(jsonResponse(polarFixture("api/subscription.active", values())), jsonResponse(polarFixture("api/subscription.cancel_at_period_end", values())));
    const accepted = await bodyOf(await uninstallReceipts(signedRequest(appliance, "POST", "/api/company-os/v1/uninstall-receipts", receipt, { idempotencyKey: receipt.idempotencyKey as string })));
    expect(accepted).toMatchObject({ state: "receipt_accepted", subscriptionState: "cancel_at_period_end", remainingInstallations: 0, effectiveAt: PERIOD_END_ISO });
    const patch = calls.at(-1)!;
    expect(patch.init.method).toBe("PATCH");
    expect(patch.url).toBe(`https://sandbox-api.polar.sh/v1/subscriptions/${POLAR.subscription}`);
    expect(JSON.parse(String(patch.init.body))).toEqual({ cancel_at_period_end: true });
    expect(await poll(`subscriptionId=${subscriptionId}`)).toMatchObject({ subscriptionState: "cancel_at_period_end", cancelEffectiveAt: PERIOD_END_ISO });

    // 6. the signed billing acknowledgement: cancellation scheduled
    const scheduled = await bodyOf(await billing(signedRequest(appliance, "GET", `/api/company-os/v1/billing?installationId=${installationId}`)));
    expect(scheduled).toMatchObject({ messageType: "billing.stop_acknowledged", receiptState: "accepted", subscriptionState: "cancel_at_period_end", subscriptionId, receiptId: receipt.receiptId });
    expect(verifyMessageSignature(scheduled as Record<string, unknown> & { signature: { value: string } }, billingKeys.publicPem)).toBe(true);

    // 7. Polar confirms the cancellation (canceled, then updated: both leave the state as it is), then revokes at the period end
    expect((await deliver("subscription.canceled", { FAIVR_SUBSCRIPTION_ID: subscriptionId })).body).toMatchObject({ applied: true, action: "cancel_scheduled" });
    expect((await deliver("subscription.updated.canceled", { FAIVR_SUBSCRIPTION_ID: subscriptionId })).body).toMatchObject({ applied: true, action: "refreshed" });
    expect(await poll(`subscriptionId=${subscriptionId}`)).toMatchObject({ subscriptionState: "cancel_at_period_end" });
    const revoked = await deliver("subscription.revoked", { FAIVR_SUBSCRIPTION_ID: subscriptionId }, { id: "msg_revoked_once" });
    expect(revoked.body).toMatchObject({ applied: true, action: "ended" });
    expect(await poll(`subscriptionId=${subscriptionId}`)).toMatchObject({ subscriptionState: "cancelled", stoppedAt: PERIOD_END_ISO });
    const stopped = await bodyOf(await billing(signedRequest(appliance, "GET", `/api/company-os/v1/billing?installationId=${installationId}`)));
    expect(stopped).toMatchObject({ subscriptionState: "cancelled", receiptState: "accepted" });
    // a redelivery of the same webhook id is acknowledged and changes nothing
    const again = await deliver("subscription.revoked", { FAIVR_SUBSCRIPTION_ID: subscriptionId }, { id: "msg_revoked_once" });
    expect(again).toEqual({ status: 202, body: { received: true, replayed: true } });
    const events = await holder.pool.query("SELECT count(*)::int AS n FROM company_os_webhook_events WHERE provider='polar'");
    expect(events.rows[0].n).toBe(6);
  });

  it("brings an uncancelled bundle back to active and a past-due bundle back when Polar says so", async () => {
    await enrolAppliance();
    const { subscriptionId } = await subscribe();
    await deliver("subscription.active", { FAIVR_SUBSCRIPTION_ID: subscriptionId });
    // the CEO cancels a bundle nothing is installed from
    answers.push(jsonResponse(polarFixture("api/subscription.active", values())), jsonResponse(polarFixture("api/subscription.cancel_at_period_end", values())));
    const cancelBody = envelope(appliance, { subscriptionId });
    expect(await bodyOf(await storeSubscriptionCancel(signedRequest(appliance, "POST", "/api/company-os/v1/store/subscriptions/cancel", cancelBody, { idempotencyKey: cancelBody.idempotencyKey as string })))).toMatchObject({ subscriptionState: "cancel_at_period_end", effectiveAt: PERIOD_END_ISO });
    // then reverts it in Polar's customer portal
    expect((await deliver("subscription.uncanceled", { FAIVR_SUBSCRIPTION_ID: subscriptionId })).body).toMatchObject({ applied: true, action: "uncancelled" });
    expect(await poll(`subscriptionId=${subscriptionId}`)).toMatchObject({ subscriptionState: "active", cancelEffectiveAt: null });
    // a payment fails: past due refuses new installations; the recovery through updated (a refresh) or active brings it back
    expect((await deliver("subscription.past_due", { FAIVR_SUBSCRIPTION_ID: subscriptionId })).body).toMatchObject({ applied: true, action: "past_due" });
    expect(await poll(`subscriptionId=${subscriptionId}`)).toMatchObject({ subscriptionState: "past_due" });
    const refused = await storeInstallations(signedRequest(appliance, "POST", "/api/company-os/v1/store/installations", envelope(appliance, { bundleId: BUNDLE, faivrAgentModelId: MODEL_ID })));
    expect(refused.status).toBe(409);
    expect((await deliver("subscription.updated.active", { FAIVR_SUBSCRIPTION_ID: subscriptionId })).body).toMatchObject({ applied: true, action: "refreshed" });
    expect(await poll(`subscriptionId=${subscriptionId}`)).toMatchObject({ subscriptionState: "active" });
    // an immediate revocation by Old School (canceled with status canceled) ends billing at once
    expect((await deliver("subscription.canceled.immediate", { FAIVR_SUBSCRIPTION_ID: subscriptionId })).body).toMatchObject({ applied: true, action: "ended" });
    expect(await poll(`subscriptionId=${subscriptionId}`)).toMatchObject({ subscriptionState: "cancelled" });
  });

  it("never activates a pending checkout from a catch-all update, and shrugs at subscriptions it does not know", async () => {
    await enrolAppliance();
    const { subscriptionId } = await subscribe();
    const updated = await deliver("subscription.updated.active", { FAIVR_SUBSCRIPTION_ID: subscriptionId });
    expect(updated).toMatchObject({ status: 202, body: { applied: false, action: "unknown_subscription" } });
    expect(await poll(`subscriptionId=${subscriptionId}`)).toMatchObject({ subscriptionState: "checkout_pending" });
    // an event about another organization's subscription is recorded and answered 202: Polar must not retry it
    const stranger = await deliver("subscription.revoked", { FAIVR_SUBSCRIPTION_ID: randomUUID(), POLAR_SUBSCRIPTION_ID: randomUUID(), POLAR_CHECKOUT_ID: randomUUID() });
    expect(stranger).toMatchObject({ status: 202, body: { applied: false, action: "unknown_subscription" } });
    // an activation whose checkout id the store never issued activates nothing
    const forged = await deliver("subscription.active", { FAIVR_SUBSCRIPTION_ID: subscriptionId, POLAR_CHECKOUT_ID: randomUUID() });
    expect(forged.body).toMatchObject({ applied: false, action: "unknown_subscription" });
    expect(await poll(`subscriptionId=${subscriptionId}`)).toMatchObject({ subscriptionState: "checkout_pending" });
    // no portal link while nothing was bought
    expect(await poll(`subscriptionId=${subscriptionId}&customerPortal=1`)).not.toHaveProperty("customerPortalUrl");
  });

  it("reconciles a lost paid webhook during the next signed catalog request", async () => {
    await enrolAppliance();
    const { subscriptionId } = await subscribe();
    await holder.pool.query("UPDATE company_os_bundle_subscriptions SET created_at=now()-interval '16 minutes',updated_at=now()-interval '16 minutes' WHERE id=$1", [subscriptionId]);
    answers.push(
      jsonResponse(JSON.stringify({ id: POLAR.checkout, status: "succeeded", subscription_id: POLAR.subscription, customer_id: POLAR.customer })),
      jsonResponse(JSON.stringify({ id: POLAR.subscription, customer_id: POLAR.customer, status: "active", cancel_at_period_end: false, current_period_end: PERIOD_END, ended_at: null })),
    );
    const catalog = await bodyOf(await storeCatalog(signedRequest(appliance, "GET", "/api/company-os/v1/store/catalog")));
    expect((catalog.bundles as Array<Record<string, unknown>>)[0].subscription).toMatchObject({ subscriptionId, state: "active", checkoutState: null });
    expect(await poll(`subscriptionId=${subscriptionId}`)).toMatchObject({ subscriptionState: "active" });
  });

  it("keeps a scheduled cancellation when derived recorded-event fixtures arrive out of order", async () => {
    await enrolAppliance();
    const { subscriptionId } = await subscribe();
    // Derived from accepted Polar webhook records; complete payloads remain synthetic and signed.
    await deliver("subscription.active", { FAIVR_SUBSCRIPTION_ID: subscriptionId }, { id: "f13-active" });
    answers.push(jsonResponse(polarFixture("api/subscription.active", values())), jsonResponse(polarFixture("api/subscription.cancel_at_period_end", values())));
    const cancel = envelope(appliance, { subscriptionId });
    await storeSubscriptionCancel(signedRequest(appliance, "POST", "/api/company-os/v1/store/subscriptions/cancel", cancel, { idempotencyKey: cancel.idempotencyKey as string }));
    await deliver("subscription.created", { FAIVR_SUBSCRIPTION_ID: subscriptionId }, { id: "f13-late-created" });
    expect(await poll(`subscriptionId=${subscriptionId}`)).toMatchObject({ subscriptionState: "cancel_at_period_end" });
    const replay = await deliver("subscription.created", { FAIVR_SUBSCRIPTION_ID: subscriptionId }, { id: "f13-late-created" });
    expect(replay).toEqual({ status: 202, body: { received: true, replayed: true } });
  });

  it("accepts both of Polar's signing keys, refuses bad signatures with 403 and unreadable payloads with 400", async () => {
    await enrolAppliance();
    const { subscriptionId } = await subscribe();
    const body = polarFixture("webhooks/subscription.created", values({ FAIVR_SUBSCRIPTION_ID: subscriptionId }));
    const post = (headers: Record<string, string>, payload = body) => polarWebhook(new NextRequest("https://store.faivr.test/api/company-os/v1/billing/polar/webhook", { method: "POST", headers, body: payload }));
    expect((await post(signPolarWebhook(body, { form: "standard" }))).status).toBe(202);
    expect((await post(signPolarWebhook(body, { form: "hmac" }))).status).toBe(202);
    expect((await post(signPolarWebhook(body, { secret: "whsec_c29tZW9uZSBlbHNlJ3Mgc2VjcmV0IGtleQ==" }))).status).toBe(403);
    expect((await post(signPolarWebhook(body, { timestamp: Math.floor(Date.now() / 1000) - 3600 }))).status).toBe(403);
    expect((await post({ "Content-Type": "application/json" })).status).toBe(403);
    const tampered = body.replace("subscription.created", "subscription.revoked");
    expect((await post(signPolarWebhook(body), tampered)).status).toBe(403);
    expect((await post(signPolarWebhook("not json"), "not json")).status).toBe(400);
    const unknown = JSON.stringify({ type: "benefit_grant.created", timestamp: "2026-09-30T12:00:00Z", api_version: "2026-10", data: { id: randomUUID() } });
    expect(await bodyOf(await post(signPolarWebhook(unknown), unknown))).toMatchObject({ received: true, action: "ignored" });
    expect(await poll(`subscriptionId=${subscriptionId}`)).toMatchObject({ subscriptionState: "checkout_pending" });
  });

  it("F12: keeps two boxes with the same email and function independent", async () => {
    await enrolAppliance();
    const secondBox = await enrolAdditionalBox("Second box");
    const first = await checkoutCopy(appliance, { copyNumber: 1 }, "11111111-1111-4111-8111-111111111111");
    const second = await checkoutCopy(secondBox, { copyNumber: 1 }, "22222222-2222-4222-8222-222222222222");
    expect(first.providerBody).toMatchObject({ external_customer_id: tenantId, customer_email: "owner@example.test", metadata: { faivr_instance_id: appliance.instanceId, faivr_copy_number: 1 } });
    expect(second.providerBody).toMatchObject({ external_customer_id: tenantId, customer_email: "owner@example.test", metadata: { faivr_instance_id: secondBox.instanceId, faivr_copy_number: 1 } });
    expect(first.body.subscriptionId).not.toBe(second.body.subscriptionId);
    const rows = await holder.pool.query("SELECT instance_id,copy_number FROM company_os_bundle_subscriptions ORDER BY instance_id");
    expect(rows.rows).toHaveLength(2);
    expect(new Set(rows.rows.map((row) => row.instance_id))).toEqual(new Set([appliance.instanceId, secondBox.instanceId]));
    expect(rows.rows.every((row) => Number(row.copy_number) === 1)).toBe(true);
  });

  it("F12: keeps copies 1 and 2 on one box independent", async () => {
    await enrolAppliance();
    const firstCheckout = "11111111-1111-4111-8111-111111111111";
    const secondCheckout = "22222222-2222-4222-8222-222222222222";
    const firstProviderSubscription = "33333333-3333-4333-8333-333333333333";
    const secondProviderSubscription = "44444444-4444-4444-8444-444444444444";
    const first = await checkoutCopy(appliance, { copyNumber: 1 }, firstCheckout);
    const second = await checkoutCopy(appliance, { copyNumber: 2 }, secondCheckout);
    const reservedInstallationId = randomUUID();
    const third = await checkoutCopy(appliance, { installationId: reservedInstallationId }, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    expect(first.body).toMatchObject({ copyNumber: 1, description: "Design review" });
    expect(second.body).toMatchObject({ copyNumber: 2, description: "Design review — second copy" });
    expect(third.body).toMatchObject({ copyNumber: 3, installationId: reservedInstallationId, description: "Design review — copy 3" });
    expect((second.providerBody.metadata as Record<string, unknown>)).toMatchObject({ faivr_copy_number: 2, faivr_description: "Design review — second copy" });
    await activateCopy(appliance, { subscriptionId: first.body.subscriptionId as string, checkoutId: firstCheckout, providerSubscriptionId: firstProviderSubscription, copyNumber: 1 });
    await activateCopy(appliance, { subscriptionId: second.body.subscriptionId as string, checkoutId: secondCheckout, providerSubscriptionId: secondProviderSubscription, copyNumber: 2 });

    const installBody = envelope(appliance, { bundleId: BUNDLE, faivrAgentModelId: MODEL_ID, subscriptionId: first.body.subscriptionId });
    const installation = await bodyOf(await storeInstallations(signedRequest(appliance, "POST", "/api/company-os/v1/store/installations", installBody, { idempotencyKey: installBody.idempotencyKey as string })));
    expect(installation).toMatchObject({ subscriptionId: first.body.subscriptionId, copyNumber: 1 });

    answers.push(
      jsonResponse(polarFixture("api/subscription.active", values({ POLAR_SUBSCRIPTION_ID: secondProviderSubscription }))),
      jsonResponse(polarFixture("api/subscription.cancel_at_period_end", values({ POLAR_SUBSCRIPTION_ID: secondProviderSubscription }))),
    );
    const cancelBody = envelope(appliance, { subscriptionId: second.body.subscriptionId });
    const cancel = await bodyOf(await storeSubscriptionCancel(signedRequest(appliance, "POST", "/api/company-os/v1/store/subscriptions/cancel", cancelBody, { idempotencyKey: cancelBody.idempotencyKey as string })));
    expect(cancel).toMatchObject({ subscriptionId: second.body.subscriptionId, copyNumber: 2, subscriptionState: "cancel_at_period_end" });
    expect(await poll(`subscriptionId=${first.body.subscriptionId as string}`)).toMatchObject({ copyNumber: 1, subscriptionState: "active" });
    expect(await poll(`subscriptionId=${second.body.subscriptionId as string}`)).toMatchObject({ copyNumber: 2, subscriptionState: "cancel_at_period_end" });
    const catalog = await bodyOf(await storeCatalog(signedRequest(appliance, "GET", "/api/company-os/v1/store/catalog")));
    const entitlements = (catalog.bundles as Array<{ entitlements: Array<Record<string, unknown>> }>)[0].entitlements;
    expect(entitlements).toEqual(expect.arrayContaining([
      expect.objectContaining({ copyNumber: 1, installationIds: [installation.installationId] }),
      expect.objectContaining({ copyNumber: 2, installationIds: [] }),
    ]));
  });

  it("F12: projects a legacy subscription fixture as copy 1", async () => {
    await enrolAppliance();
    const subscriptionId = randomUUID();
    await holder.pool.query("INSERT INTO company_os_bundle_subscriptions(id,tenant_id,instance_id,bundle_id,subscription_state,entitled_at) VALUES($1,$2,$3,$4,'active',now())", [subscriptionId, tenantId, appliance.instanceId, BUNDLE]);
    const legacy = await poll(`bundleId=${BUNDLE}`);
    expect(legacy).toMatchObject({ subscriptionId, copyNumber: 1, subscriptionState: "active" });
    const catalog = await bodyOf(await storeCatalog(signedRequest(appliance, "GET", "/api/company-os/v1/store/catalog")));
    expect((catalog.bundles as Array<{ entitlements: Array<Record<string, unknown>> }>)[0].entitlements).toEqual([expect.objectContaining({ subscriptionId, copyNumber: 1 })]);
  });

  it("F12: normalizes Polar's duplicate-subscription error and logs the setting once", async () => {
    await enrolAppliance();
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const raw = "Customer already has a secret active subscription payload";
    answers.push(jsonResponse(JSON.stringify({ error: "AlreadyActiveSubscriptionError", detail: raw }), 409));
    const requestBody = envelope(appliance, { bundleId: BUNDLE, copyNumber: 2 });
    const response = await storeCheckoutSessions(signedRequest(appliance, "POST", "/api/company-os/v1/store/checkout-sessions", requestBody, { idempotencyKey: requestBody.idempotencyKey as string }));
    const body = await bodyOf(response);
    expect(response.status).toBe(409);
    expect(body.error).toBe("Your store account does not allow a second subscription yet. Please contact Truchsess support.");
    expect(JSON.stringify(body)).not.toContain(raw);
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(String(errorLog.mock.calls[0][0])).toContain("Allow multiple subscriptions");
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain(raw);
    errorLog.mockRestore();
  });

  it("F12: isolates webhook activation to the matching box copy", async () => {
    await enrolAppliance();
    const firstCheckout = "11111111-1111-4111-8111-111111111111";
    const secondCheckout = "22222222-2222-4222-8222-222222222222";
    const first = await checkoutCopy(appliance, { copyNumber: 1 }, firstCheckout);
    const second = await checkoutCopy(appliance, { copyNumber: 2 }, secondCheckout);
    const activated = await activateCopy(appliance, { subscriptionId: second.body.subscriptionId as string, checkoutId: secondCheckout, providerSubscriptionId: "44444444-4444-4444-8444-444444444444", copyNumber: 2 });
    expect(activated).toMatchObject({ status: 202, body: { applied: true, action: "activated" } });
    expect(await poll(`subscriptionId=${first.body.subscriptionId as string}`)).toMatchObject({ subscriptionState: "checkout_pending" });
    expect(await poll(`subscriptionId=${second.body.subscriptionId as string}`)).toMatchObject({ subscriptionState: "active" });

    const crossed = await activateCopy(appliance, { subscriptionId: first.body.subscriptionId as string, checkoutId: secondCheckout, providerSubscriptionId: "55555555-5555-4555-8555-555555555555", copyNumber: 1 });
    expect(crossed).toMatchObject({ status: 202, body: { applied: false, action: "unknown_subscription" } });
    expect(await poll(`subscriptionId=${first.body.subscriptionId as string}`)).toMatchObject({ subscriptionState: "checkout_pending" });
    expect(await poll(`subscriptionId=${second.body.subscriptionId as string}`)).toMatchObject({ subscriptionState: "active" });
  });

  it("refuses to run the store when Polar's credentials are missing, and needs no Stripe account", async () => {
    await enrolAppliance();
    expect(process.env.STRIPE_SECRET_KEY).toBeUndefined();
    delete process.env.POLAR_ACCESS_TOKEN;
    const checkout = await storeCheckoutSessions(signedRequest(appliance, "POST", "/api/company-os/v1/store/checkout-sessions", envelope(appliance, { bundleId: BUNDLE })));
    expect(checkout.status).toBe(503);
    expect((await bodyOf(checkout)).error).toBe("billing_provider_not_configured:polar:POLAR_ACCESS_TOKEN");
    const webhook = await polarWebhook(new NextRequest("https://store.faivr.test/api/company-os/v1/billing/polar/webhook", { method: "POST", headers: signPolarWebhook("{}"), body: "{}" }));
    expect(webhook.status).toBe(503);
    expect(calls).toHaveLength(0);
    // a bundle without a Polar product is listed but not subscribable
    process.env.POLAR_ACCESS_TOKEN = "polar_oat_TESTtoken";
    await upsertBundle({ id: "unpriced", name: "Unpriced", description: "no product yet", stripePriceId: "price_onlyStripe", polarProductId: null, monthlyPriceCents: 0 });
    const catalog = await bodyOf(await storeCatalog(signedRequest(appliance, "GET", "/api/company-os/v1/store/catalog")));
    expect((catalog.bundles as Array<Record<string, unknown>>).find((b) => b.bundleId === "unpriced")).toMatchObject({ priceConfigured: false });
    const unpriced = await storeCheckoutSessions(signedRequest(appliance, "POST", "/api/company-os/v1/store/checkout-sessions", envelope(appliance, { bundleId: "unpriced" })));
    expect(unpriced.status).toBe(503);
    expect((await bodyOf(unpriced)).error).toBe("polar_product_not_configured");
    expect(calls).toHaveLength(0);
  });
});
