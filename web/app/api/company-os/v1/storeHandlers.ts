import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { authenticatedJson, type AuthenticatedRequest } from "@/lib/companyOs/http";
import { activePublishers, StoreError, abandonBundleCheckout, applyDueOrderDates, topUpForAppliance, boxPlanForAppliance, billingBundle, bundleForCheckout, bundleSubscriptionRow, cancellableSubscription, catalogForAppliance, checkoutCopySelection, createBundleSubscription, createStoreInstallation, liveSubscriptionForCopy, ownerEmail, recordBundleCheckout, redeemEnrolmentCode, scheduleBundleCancellation, subscriptionViewOf } from "@/lib/companyOs/privateStore";
import { normalizePublicKeyPem, PublicKeyError } from "@/lib/companyOs/publisherKeys";
import { copyNumberSchema, enrolmentRequestSchema, storeAiTopUpSchema, storeCancelSchema, storeCheckoutSchema, storeInstallationSchema } from "@/lib/companyOs/storeSchemas";
import { uuidSchema } from "@/lib/companyOs/schemas";
import { idempotent } from "@/lib/companyOs/store";
import { billingProvider, billingProviderFor, BillingProviderError, paidCopyDescription } from "@/lib/companyOs/billing";
import { reconcilePendingCheckouts } from "@/lib/companyOs/checkoutReconciliation";
import { OrderError } from "@/lib/companyOs/subscriptionOrders.mjs";
import { OpenRouterKeyError } from "@/lib/companyOs/openrouterKeys.mjs";

/**
 * The private store routes of the Truchsess lifecycle API (T6b).
 *
 * Every route but enrolment is signed by the enrolled appliance key exactly like the
 * locked V1 routes (authenticatedJson). The catalog is visible to enrolled appliances
 * only; there is no public listing, no review, no third-party publisher and no on-chain
 * call anywhere behind these handlers (tests/company-os-frozen-boundaries pins the last
 * point). Money goes through the configured billing provider (T6b.1: Polar by default,
 * Stripe as the second implementation); the appliance never sees a provider.
 */

const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

/** T55: the signed catalog URL may include installedVersions=base64url(JSON([{installationId,versionId}])). */
function installedVersionsFromCatalog(req: NextRequest): Map<string, string> | undefined {
  const encoded = req.nextUrl.searchParams.get("installedVersions");
  if (encoded === null) return undefined;
  if (encoded.length > 16_384) throw new StoreError("installed_versions_invalid", 400);
  let entries: unknown;
  try { entries = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")); } catch { throw new StoreError("installed_versions_invalid", 400); }
  if (!Array.isArray(entries) || entries.length > 256) throw new StoreError("installed_versions_invalid", 400);
  const versions = new Map<string, string>();
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new StoreError("installed_versions_invalid", 400);
    const { installationId, versionId } = entry as Record<string, unknown>;
    if (typeof installationId !== "string" || typeof versionId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(installationId) || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(versionId) || versions.has(installationId)) throw new StoreError("installed_versions_invalid", 400);
    versions.set(installationId, versionId);
  }
  return versions;
}

function failure(error: unknown) {
  if (error instanceof StoreError) return json({ error: error.message }, error.status);
  if (error instanceof PublicKeyError) return json({ error: `public_key_invalid: ${error.message}` }, 400);
  if (error instanceof BillingProviderError) return json({ error: error.message }, error.status);
  if (error instanceof OrderError) return json({ error: error.code }, error.status);
  // AI1: OpenRouter's answer in a code only (never the management key, never OpenRouter's text)
  if (error instanceof OpenRouterKeyError) return json({ error: error.code }, [400, 404, 502, 503].includes(error.status) ? error.status : 502);
  const message = error instanceof Error ? error.message : "internal_error";
  const status = message.includes("not_configured") ? 503 : message.includes("not_found") ? 404 : message.includes("mismatch") || message.includes("reused") ? 409 : 502;
  return json({ error: message }, status);
}

function principalMismatch(auth: AuthenticatedRequest, tenantId: string, instanceId: string) {
  return tenantId !== auth.principal.tenantId || instanceId !== auth.principal.instanceId;
}

function serviceKey() {
  const publicKey = process.env.FAIVR_BILLING_SIGNING_PUBLIC_KEY?.trim();
  const keyId = process.env.FAIVR_BILLING_SIGNING_KEY_ID?.trim();
  if (!publicKey || !keyId) return null;
  try {
    return { keyId, publicKeyPem: normalizePublicKeyPem(publicKey).pem };
  } catch {
    return null;
  }
}

/** POST /api/company-os/v1/enrol: the one unsigned call, gated by a one-time enrolment code. */
export async function enrol(req: NextRequest) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ error: "invalid_json" }, 400);
  }
  const parsed = enrolmentRequestSchema.safeParse(body);
  if (!parsed.success) return json({ error: "invalid_enrolment_request" }, 400);
  try {
    const result = await redeemEnrolmentCode({ code: parsed.data.enrolmentCode, appliancePublicKeyPem: parsed.data.appliancePublicKeyPem, label: parsed.data.label });
    const publishers = await activePublishers();
    return json(
      {
        tenantId: result.tenantId,
        instanceId: result.instanceId,
        keyId: result.keyId,
        label: result.label,
        enrolledAt: result.enrolledAt,
        storeOrigin: req.nextUrl.origin,
        serviceKey: serviceKey(),
        publishers: publishers.map((publisher) => ({ keyId: publisher.keyId, publicKeyPem: publisher.publicKeyPem, publisherId: publisher.publisherId, name: publisher.name })),
      },
      201,
    );
  } catch (error) {
    return failure(error);
  }
}

/** GET /api/company-os/v1/store/catalog: the bundles and packages this appliance may install. */
export async function storeCatalog(req: NextRequest) {
  const auth = await authenticatedJson(req);
  if (auth instanceof NextResponse) return auth;
  try {
    const provider = billingProvider();
    // ST1: an order's end date or an administrator's grace that has passed is applied first
    await applyDueOrderDates({ tenantId: auth.principal.tenantId, instanceId: auth.principal.instanceId });
    // A paid checkout with a delayed/lost webhook is repaired for this signed box before projection.
    await reconcilePendingCheckouts({ tenantId: auth.principal.tenantId, instanceId: auth.principal.instanceId, limit: 10 });
    const bundles = await catalogForAppliance(auth.principal.tenantId, auth.principal.instanceId, { priceConfigured: (bundle) => !("error" in provider.productReference(bundle)), installedVersions: installedVersionsFromCatalog(req) });
    const publishers = await activePublishers();
    return json({
      storeOrigin: req.nextUrl.origin,
      billingProvider: provider.name,
      publishers: publishers.map((publisher) => ({ keyId: publisher.keyId, publicKeyPem: publisher.publicKeyPem, publisherId: publisher.publisherId, name: publisher.name })),
      serviceKey: serviceKey(),
      bundles,
    });
  } catch (error) {
    return failure(error);
  }
}

function checkoutReturnUrls(req: NextRequest, successUrl?: string, cancelUrl?: string) {
  const origin = req.nextUrl.origin;
  return { successUrl: successUrl ?? `${origin}/store/checkout/success`, cancelUrl: cancelUrl ?? `${origin}/store/checkout/cancel` };
}

/** POST /api/company-os/v1/store/checkout-sessions: one checkout per function bundle at the configured provider. */
export async function storeCheckoutSessions(req: NextRequest) {
  const auth = await authenticatedJson(req);
  if (auth instanceof NextResponse) return auth;
  const parsed = storeCheckoutSchema.safeParse(auth.json);
  if (!parsed.success) return json({ error: "invalid_store_checkout_request", issues: parsed.error.issues }, 400);
  if (principalMismatch(auth, parsed.data.tenantId, parsed.data.instanceId)) return json({ error: "principal_mismatch" }, 403);
  try {
    const provider = billingProvider();
    return json(
      await idempotent(auth.principal.tenantId, auth.principal.idempotencyKey, "store.checkout.create", auth.bodyHash, async () => {
        const row = await bundleForCheckout(parsed.data.bundleId);
        const bundle = billingBundle(row);
        const selected = await checkoutCopySelection(auth.principal.tenantId, auth.principal.instanceId, bundle.id, { copyNumber: parsed.data.copyNumber, installationId: parsed.data.installationId });
        await abandonBundleCheckout({ tenantId: auth.principal.tenantId, instanceId: auth.principal.instanceId, bundleId: bundle.id, copyNumber: selected.copyNumber });
        const existing = await liveSubscriptionForCopy(auth.principal.tenantId, auth.principal.instanceId, bundle.id, selected.copyNumber);
        if (existing) throw new StoreError(`subscription_exists:${existing.id}`, 409);
        const reference = provider.productReference(bundle);
        if ("error" in reference) throw new Error(reference.error);
        const description = paidCopyDescription(bundle.name, selected.copyNumber);
        const created = await createBundleSubscription({ tenantId: auth.principal.tenantId, instanceId: auth.principal.instanceId, bundleId: bundle.id, provider: provider.name, copyNumber: selected.copyNumber, requestedInstallationId: selected.requestedInstallationId, billingDescription: description });
        try {
          const urls = checkoutReturnUrls(req, parsed.data.successUrl, parsed.data.cancelUrl);
          const checkout = await provider.createCheckout({
            bundle,
            subscriptionId: created.subscriptionId,
            tenantId: auth.principal.tenantId,
            instanceId: auth.principal.instanceId,
            ownerAccountId: auth.principal.tenantId,
            ownerEmail: await ownerEmail(auth.principal.tenantId),
            copyNumber: selected.copyNumber,
            description,
            successUrl: urls.successUrl,
            cancelUrl: urls.cancelUrl,
          });
          await recordBundleCheckout(created.subscriptionId, checkout.checkoutId);
          return { subscriptionId: created.subscriptionId, checkoutSessionId: created.checkoutSessionId, bundleId: bundle.id, copyNumber: selected.copyNumber, installationId: selected.requestedInstallationId, description, hostedUrl: checkout.url, subscriptionState: "checkout_pending", monthlyPriceCents: bundle.monthlyPriceCents, currency: bundle.currency, billingProvider: provider.name };
        } catch (error) {
          await abandonBundleCheckout(created.subscriptionId);
          throw error;
        }
      }),
      201,
    );
  } catch (error) {
    return failure(error);
  }
}

/**
 * GET /api/company-os/v1/store/subscriptions?subscriptionId=|bundleId=[&customerPortal=1]:
 * the state the provider's webhook mirrored. With `customerPortal=1` the answer also carries a
 * fresh, short-lived link to the provider's customer portal for the owner (T6b.1); the
 * appliance asks for it only when the CEO clicks "Manage subscription".
 */
export async function storeSubscriptions(req: NextRequest) {
  const auth = await authenticatedJson(req);
  if (auth instanceof NextResponse) return auth;
  const subscriptionId = req.nextUrl.searchParams.get("subscriptionId") ?? undefined;
  const bundleId = req.nextUrl.searchParams.get("bundleId") ?? undefined;
  const copyNumberValue = req.nextUrl.searchParams.get("copyNumber");
  const installationId = req.nextUrl.searchParams.get("installationId") ?? undefined;
  const parsedCopyNumber = copyNumberValue === null ? undefined : copyNumberSchema.safeParse(Number(copyNumberValue));
  const wantsPortal = ["1", "true", "yes"].includes((req.nextUrl.searchParams.get("customerPortal") ?? "").toLowerCase());
  if (!subscriptionId && !bundleId && !installationId) return json({ error: "subscription_bundle_or_installation_required" }, 400);
  if (parsedCopyNumber && !parsedCopyNumber.success) return json({ error: "copy_number_invalid" }, 400);
  if (installationId && !uuidSchema.safeParse(installationId).success) return json({ error: "installation_id_invalid" }, 400);
  try {
    await applyDueOrderDates({ tenantId: auth.principal.tenantId, instanceId: auth.principal.instanceId });
    const row = await bundleSubscriptionRow(auth.principal.tenantId, auth.principal.instanceId, { subscriptionId, bundleId, copyNumber: parsedCopyNumber?.data, installationId });
    if (!row) return json({ error: "subscription_not_found" }, 404);
    const view: Record<string, unknown> = subscriptionViewOf(row);
    if (wantsPortal && row.billing_provider === "invoice") {
      // ST1: billed by invoice; there is no provider portal to open (the box says "Ask Old School")
      view.customerPortalUrl = null;
      view.customerPortalExpiresAt = null;
    } else if (wantsPortal && row.subscription_state !== "checkout_pending") {
      const portal = await billingProviderFor(row.billing_provider).customerPortalUrl({ ownerAccountId: row.tenant_id, providerCustomerId: row.provider_customer_id, returnUrl: null });
      view.customerPortalUrl = portal?.url ?? null;
      view.customerPortalExpiresAt = portal?.expiresAt ?? null;
    }
    return json({ subscription: view });
  } catch (error) {
    return failure(error);
  }
}

/** POST /api/company-os/v1/store/subscriptions/cancel: cancel a bundle nothing is installed from. */
export async function storeSubscriptionCancel(req: NextRequest) {
  const auth = await authenticatedJson(req);
  if (auth instanceof NextResponse) return auth;
  const parsed = storeCancelSchema.safeParse(auth.json);
  if (!parsed.success) return json({ error: "invalid_store_cancel_request" }, 400);
  if (principalMismatch(auth, parsed.data.tenantId, parsed.data.instanceId)) return json({ error: "principal_mismatch" }, 403);
  try {
    return json(
      await idempotent(auth.principal.tenantId, auth.principal.idempotencyKey, "store.subscription.cancel", auth.bodyHash, async () => {
        const subscription = await cancellableSubscription(auth.principal.tenantId, auth.principal.instanceId, parsed.data.subscriptionId);
        // ST1: a subscription by order ends by Old School's order (the admin's end), never at a provider
        if (subscription.billing_provider === "invoice") throw new StoreError("subscription_by_order_ask_old_school", 409);
        if (!subscription.provider_subscription_id) throw new Error("billing_subscription_not_configured");
        const cancellation = await billingProviderFor(subscription.billing_provider).cancelAtPeriodEnd(subscription.provider_subscription_id, `faivr-store-cancel-${subscription.id}`);
        const scheduled = await scheduleBundleCancellation(subscription.id, cancellation.effectiveAt);
        // ST1: an administrator ended it while the provider was asked: the store's end stands
        if (scheduled.adminEnded) return { subscriptionId: subscription.id, bundleId: subscription.bundle_id, copyNumber: Number(subscription.copy_number), description: subscription.billing_description, subscriptionState: scheduled.subscriptionState, effectiveAt: scheduled.effectiveAt };
        return { subscriptionId: subscription.id, bundleId: subscription.bundle_id, copyNumber: Number(subscription.copy_number), description: subscription.billing_description, subscriptionState: "cancel_at_period_end", effectiveAt: cancellation.effectiveAt };
      }),
    );
  } catch (error) {
    return failure(error);
  }
}

/**
 * GET /api/company-os/v1/store/plan[?month=YYYY-MM] (ST1): the box's plan (box price or own
 * hardware, early bird, what it includes, its workflows, VAT basis) and the month's lines: the box,
 * each workflow and single agent at its price, the early-bird discount, one-time lines, net, VAT
 * and total, all in CHF. `aiAllowance` is what the box enforces this month (USD, never shown) and
 * the top-ups bought (CHF); AI1: `managed` (the store holds the box's key limit) and `topUp` (the
 * amounts the box's administrator may buy this month, each with the USD it buys at the plan's rate). The same lines Old School invoices from (store admin `invoice-csv`), so
 * the box's Plan and costs page and the invoice agree.
 */
export async function storePlan(req: NextRequest) {
  const auth = await authenticatedJson(req);
  if (auth instanceof NextResponse) return auth;
  const month = req.nextUrl.searchParams.get("month") ?? undefined;
  if (month !== undefined && !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return json({ error: "month_invalid" }, 400);
  try {
    await applyDueOrderDates({ tenantId: auth.principal.tenantId, instanceId: auth.principal.instanceId });
    return json(await boxPlanForAppliance(auth.principal.tenantId, auth.principal.instanceId, month, undefined, new Date(), { ledger: req.nextUrl.searchParams.get("ai") === "ledger" }));
  } catch (error) {
    return failure(error);
  }
}

/**
 * POST /api/company-os/v1/store/ai-top-up (AI1): the box's administrator said Yes to a top-up. One
 * step: the invoice line (CHF, this month), the record, and the key's new limit at OpenRouter; an
 * amount the plan does not offer, or above the month's cap, is refused ("Ask Old School").
 */
export async function storeAiTopUp(req: NextRequest) {
  const auth = await authenticatedJson(req);
  if (auth instanceof NextResponse) return auth;
  const parsed = storeAiTopUpSchema.safeParse(auth.json);
  if (!parsed.success) return json({ error: "invalid_store_ai_top_up_request" }, 400);
  if (principalMismatch(auth, parsed.data.tenantId, parsed.data.instanceId)) return json({ error: "principal_mismatch" }, 403);
  try {
    return json(
      await idempotent(auth.principal.tenantId, auth.principal.idempotencyKey, "store.ai.top_up", auth.bodyHash, () =>
        topUpForAppliance({ tenantId: auth.principal.tenantId, instanceId: auth.principal.instanceId, amountChfCents: parsed.data.amountChfCents, requestedBy: parsed.data.requestedBy },
          { idempotencyKey: auth.principal.idempotencyKey, operation: "store.ai.top_up" }),
      ),
      201,
    );
  } catch (error) {
    return failure(error);
  }
}

/** POST /api/company-os/v1/store/installations: an entitled installation of one package of a subscribed bundle. */
export async function storeInstallations(req: NextRequest) {
  const auth = await authenticatedJson(req);
  if (auth instanceof NextResponse) return auth;
  const parsed = storeInstallationSchema.safeParse(auth.json);
  if (!parsed.success) return json({ error: "invalid_store_installation_request", issues: parsed.error.issues }, 400);
  if (principalMismatch(auth, parsed.data.tenantId, parsed.data.instanceId)) return json({ error: "principal_mismatch" }, 403);
  try {
    // ST1: an order or an administrator's grace that has ended reserves no new install
    await applyDueOrderDates({ tenantId: auth.principal.tenantId, instanceId: auth.principal.instanceId });
    return json(
      await idempotent(auth.principal.tenantId, auth.principal.idempotencyKey, "store.installation.create", auth.bodyHash, () =>
        createStoreInstallation({ tenantId: auth.principal.tenantId, instanceId: auth.principal.instanceId, bundleId: parsed.data.bundleId, modelId: parsed.data.faivrAgentModelId, subscriptionId: parsed.data.subscriptionId, copyNumber: parsed.data.copyNumber, installationId: parsed.data.installationId }),
      ),
      201,
    );
  } catch (error) {
    return failure(error);
  }
}
